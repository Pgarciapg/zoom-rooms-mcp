// find_free_room min_seats (Muse assignment, 12/15): only rooms read as seating at least that many are offered; a room
// with no known capacity is named apart, never counted as fitting; with none fitting it says so, never a smaller room.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { findFreeRoom } from "../src/free-room.ts";
import { DemoZoomRoomsClient, type ZoomRoomsClient } from "../src/client.ts";
import { createServer } from "../src/server.ts";

const rows = [
  { id: "a", name: "Big", status: "Available", health: "Healthy", location_id: "L" },
  { id: "b", name: "Mid", status: "Available", health: "Healthy", location_id: "L" },
  { id: "c", name: "Small", status: "Available", health: "Healthy", location_id: "L" },
  { id: "d", name: "Unknown", status: "Available", health: "Healthy", location_id: "L" },
  { id: "e", name: "Broken", status: "Available", health: "Healthy", location_id: "L" },
];
const seats: Record<string, number | undefined> = { a: 12, b: 8, c: 4 };
const zoom: ZoomRoomsClient = {
  listRooms: async () => ({ rooms: rows }),
  getRoom: async (id) => {
    if (id === "e") throw new Error("Zoom said 500");
    return { id, ...(seats[id] ? { basic: { capacity: seats[id] } } : {}) };
  },
  getRoomDevices: async () => ({ devices: [] }),
};

test("only rooms read as seating the floor, smallest first; unknown capacity apart; smaller left out", async () => {
  const a = await findFreeRoom(zoom, { minSeats: 8 });
  assert.deepEqual(a.rooms.map((r) => r.id), ["b", "a", "e", "d"]);
  assert.deepEqual(a.minSeats, { floor: 8, fitting: 2, tooSmall: 1, unknown: 2 });
  const head = a.summary.split("\n")[0]!;
  assert.equal(head, "2 free rooms seat at least 8 people; the smallest is Mid (seats 8). 1 smaller free room was left out. 2 free rooms have no known capacity, so they are named below and not counted as fitting.");
  assert.match(a.summary, /\n- Mid \(Zoom room b\): seats 8\n/);
  assert.match(a.summary, /\n- Unknown \(Zoom room d\): capacity unknown, not counted as seating 8 \(/);
  assert.doesNotMatch(a.summary, /- Small/);
});

test("none fits: said plainly, never a smaller room offered", async () => {
  const a = await findFreeRoom(zoom, { minSeats: 20 });
  assert.match(a.summary, /^No free room that was read seats at least 20 people\. 3 smaller free rooms were left out\./);
  assert.equal(a.largestTooSmall, null);
  assert.deepEqual(a.rooms.map((r) => r.id), ["e", "d"]);
  assert.doesNotMatch(a.summary, /- (Big|Mid|Small) /);
});

test("no floor: unchanged, and the demo through the server", async () => {
  const plain = await findFreeRoom(zoom, {});
  assert.equal(plain.minSeats, undefined);
  assert.equal(plain.rooms.length, 5);
  const server = createServer({ client: new DemoZoomRoomsClient(), source: "demo", now: () => Date.parse("2026-03-28T17:00:00Z") } as any);
  const client = new Client({ name: "t", version: "0" });
  const [x, y] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(x), server.connect(y)]);
  const r = (await client.callTool({ name: "find_free_room", arguments: { min_seats: 6 } })) as any;
  assert.match(r.content[0].text, /^1 free room seats at least 6 people; the smallest is Bldg 2 Huddle \(seats 6\)\./);
  assert.equal(r.structuredContent.minSeats.floor, 6);
  const none = (await client.callTool({ name: "find_free_room", arguments: {} })) as any;
  assert.equal(none.structuredContent.minSeats, undefined);
});

test("the named room is held to the floor too, with or without a Zoom location (Sonnet review of 7fec290)", async () => {
  const near = [{ id: "n", name: "Nook", status: "Available", health: "Healthy", location_id: "L" }, ...rows];
  const z: ZoomRoomsClient = { ...zoom, listRooms: async () => ({ rooms: near }), getRoom: async (id) => (id === "n" ? { id, basic: { capacity: 2 } } : zoom.getRoom(id)) };
  const a = await findFreeRoom(z, { near: "Nook", minSeats: 8 });
  assert.match(a.summary, /^Nook itself is free and healthy right now \(seats 2, fewer than 8, so it does not meet the floor\)\. 2 free rooms seat at least 8/);
  const noLoc = [{ id: "n", name: "Nook", status: "Available", health: "Healthy" }, ...rows];
  const b = await findFreeRoom({ ...z, listRooms: async () => ({ rooms: noLoc }) }, { near: "Nook", minSeats: 8 });
  assert.match(b.summary, /^Nook itself is free and healthy right now \(seats 2, fewer than 8, so it does not meet the floor\), but it has no Zoom location/);
});
