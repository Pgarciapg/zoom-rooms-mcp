// A place past the detail limit (Muse assignment, 12/15): with more than 15 worse problem rooms elsewhere, a place's own
// problem rooms are still read in detail and listed, using the location code on Zoom's room list. No place: unchanged.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { roomsNeedingAttention } from "../src/attention.ts";
import type { ZoomRoomsClient } from "../src/client.ts";
import { placeMatcher } from "../src/place-filter.ts";
import { createServer } from "../src/server.ts";

const NOW = Date.parse("2026-03-28T17:00:00Z");
const TREE = [
  { id: "C1", name: "United States", type: "country", parent_location_id: "" },
  { id: "B1", name: "Building 1", type: "building", parent_location_id: "C1" },
  { id: "B2", name: "Building 2", type: "building", parent_location_id: "C1" },
  { id: "F1", name: "4th Floor", type: "floor", parent_location_id: "B1" },
  { id: "F2", name: "1st Floor", type: "floor", parent_location_id: "B2" },
];
// 20 critical rooms in Building 2 rank above 3 warning rooms in Building 1, so the old cut read none of Building 1.
const rows = [
  ...Array.from({ length: 20 }, (_, i) => ({ id: `b2-${i}`, name: `B2 Room ${i}`, status: "Offline", health: "critical", location_id: "F2" })),
  ...Array.from({ length: 3 }, (_, i) => ({ id: `b1-${i}`, name: `B1 Room ${i}`, status: "Available", health: "warning", location_id: "F1" })),
  { id: "x-0", name: "Nowhere Room", status: "Available", health: "warning" },
];
const account = (): ZoomRoomsClient => ({
  listRooms: async () => ({ rooms: rows }),
  getRoom: async (id) => ({ id, name: rows.find((r) => r.id === id)!.name, issues: [{ issue: "Camera offline", severity: "warning" }] }),
  getRoomDevices: async () => ({ devices: [{ name: "Controller", device_type: "Controller", status: "Online" }] }),
  listLocations: async () => ({ locations: TREE }),
});

const connect = async () => {
  const server = createServer({ client: account(), source: "live", now: () => NOW } as any);
  const client = new Client({ name: "t", version: "0" });
  const [x, y] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(x), server.connect(y)]);
  return client;
};
const call = async (c: Client, args: Record<string, unknown>) => (await c.callTool({ name: "get_rooms_needing_attention", arguments: args })) as any;

test("no place: the worst 15 are read, exactly as before", async () => {
  const a = await roomsNeedingAttention(account(), 15, NOW);
  assert.equal(a.rooms.length, 15);
  assert.ok(a.rooms.every((r) => r.id.startsWith("b2-")));
  assert.equal(a.notReadInDetail.length, 9);
});

test("a place reads its own rooms first, then unknown-place rooms, then the rest", async () => {
  const a = await roomsNeedingAttention(account(), 15, NOW, { place: placeMatcher("Building 1") });
  const ids = a.rooms.map((r) => r.id);
  for (const id of ["b1-0", "b1-1", "b1-2", "x-0"]) assert.ok(ids.includes(id), id);
  assert.equal(a.rooms.length, 15);
  // Unread rooms are never claimed to be elsewhere: their own detail was not read.
  assert.equal(a.notReadInDetail.length, 9);
  // Counts and the total are the whole account's, unchanged by the place.
  assert.equal(a.needAttention, 24);
});

test("through the server: Building 1 lists its 3 rooms past the limit, unread rooms still could be here", async () => {
  const c = await connect();
  const got = await call(c, { place: "Building 1" });
  const text = got.content[0].text as string;
  assert.match(text, /^3 problem rooms in Building 1, 4th Floor right now, worst first:/);
  for (const n of ["B1 Room 0", "B1 Room 1", "B1 Room 2"]) assert.ok(text.includes(n), n);
  assert.match(text, /9 more problem rooms were not read in detail, so their place is not known\./);
  assert.match(text, /1 problem room has no place from Zoom, so it could be here too\./);
  assert.deepEqual(got.structuredContent.rooms.map((r: any) => r.id).sort(), ["b1-0", "b1-1", "b1-2"]);
  // With kind too.
  const k = await call(c, { place: "Building 1", kind: "camera" });
  assert.ok(k.structuredContent.rooms.length >= 3);
  // Unfiltered answer unchanged: Building 2's worst 15.
  const full = await call(c, {});
  assert.ok(full.structuredContent.rooms.every((r: any) => r.id.startsWith("b2-")));
});

test("a place whose rooms are unread and unknown still says they could be here", async () => {
  const many = Array.from({ length: 18 }, (_, i) => ({ id: `u-${i}`, name: `U ${i}`, status: "Offline", health: "critical" }));
  const client: ZoomRoomsClient = { ...account(), listRooms: async () => ({ rooms: many }), getRoom: async (id) => ({ id, issues: [] }) };
  const a = await roomsNeedingAttention(client, 15, NOW, { place: placeMatcher("Building 1") });
  assert.equal(a.notReadInDetail.length, 3);
});

test("a building-only or country code is 'maybe', never pushed behind other buildings (Sonnet review of 84eb80f)", () => {
  const m = placeMatcher("Building 1 4th floor")!;
  assert.equal(m("Building 1, 4th Floor"), "here");
  assert.equal(m("Building 1"), "maybe");
  assert.equal(m("United States"), "maybe");
  assert.equal(m("Building 2, 1st Floor"), "elsewhere");
  assert.equal(m("Building 1, 2nd Floor"), "elsewhere");
});

test("a coarse-coded room is read before rooms coded to another building", async () => {
  const mixed = [
    ...Array.from({ length: 16 }, (_, i) => ({ id: `o-${i}`, name: `O ${i}`, status: "Offline", health: "critical", location_id: "F2" })),
    { id: "c-0", name: "Coarse", status: "Available", health: "warning", location_id: "B1" },
  ];
  const client: ZoomRoomsClient = { ...account(), listRooms: async () => ({ rooms: mixed }), getRoom: async (id) => ({ id, issues: [] }) };
  const a = await roomsNeedingAttention(client, 15, NOW, { place: placeMatcher("Building 1 4th floor") });
  assert.ok(a.rooms.some((r) => r.id === "c-0"));
});
