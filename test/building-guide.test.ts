// Building room guide (Muse assignment 12/22): rooms_by_location's every_room view names every room read in each place
// with its status and seats, and the building_room_guide prompt turns that into a paste-ready guide. A room's status is
// said only from what was read; seats only from its Zoom profile; anything not read is could not check, never fine.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { DemoZoomRoomsClient, type ZoomRoomsClient } from "../src/client.ts";
import { locationSummary, EVERY_ROOM_SEATS } from "../src/location-summary.ts";
import { createServer } from "../src/server.ts";
import { PROMPT_NAMES } from "../src/prompts.ts";

const room = (id: string, name: string, location_id: string, status = "Available", health: string | null = "Healthy") => ({ id, name, status, location_id, ...(health === null ? {} : { health }) });
const TREE = {
  locations: [
    { id: "b1", name: "Building 1", type: "building", parent_location_id: "" },
    { id: "f1", name: "1st Floor", type: "floor", parent_location_id: "b1" },
    { id: "f2", name: "2nd Floor", type: "floor", parent_location_id: "b1" },
  ],
};
const fake = (rooms: unknown[], seats: Record<string, number | "fail"> = {}, more = false): ZoomRoomsClient & { reads: string[] } => {
  const reads: string[] = [];
  return {
    reads,
    listRooms: async () => ({ rooms, ...(more ? { next_page_token: "x" } : {}) }),
    getRoom: async (id: string) => {
      reads.push(id);
      const s = seats[id];
      if (s === "fail") throw new Error("boom");
      return s ? { basic: { capacity: s } } : {};
    },
    getRoomDevices: async () => {
      throw new Error("rooms_by_location must not read devices");
    },
    listLocations: async () => TREE,
  };
};

test("every_room names every room read in each place with status, health and seats", async () => {
  const c = fake([room("a", "Huddle A", "f1"), room("b", "Huddle B", "f1", "In Meeting"), room("c", "Room 10", "f2", "Offline", "Critical"), room("d", "Room 2", "f2", "Available", null)], { a: 4, b: 8, c: "fail" });
  const a = await locationSummary(c, { place: "Building 1", everyRoom: true });
  assert.match(a.summary, /^  - Huddle A: available, healthy, seats 4\.$/m);
  assert.match(a.summary, /^  - Huddle B: in a meeting, healthy, seats 8\.$/m);
  assert.match(a.summary, /^  - Room 10: offline, critical, needs attention( \([^)]*\))?, seats could not be read\.$/m);
  assert.match(a.summary, /^  - Room 2: available, no health from Zoom, seats unknown \(Zoom gives no capacity\)\.$/m);
  // "Room 2" before "Room 10"; problem rooms are not named twice.
  assert.ok(a.summary.indexOf("  - Room 2:") < a.summary.indexOf("  - Room 10:"));
  assert.equal(a.summary.match(/^  - Room 10:/gm)?.length, 1);
  assert.match(a.summary, /Could not check:\n(- .*\n)*- Seats: 1 room's size could not be read \(Room 10 in Building 1, 2nd Floor\)\./);
  // Seats share one read per room; a problem room's profile is also read for its kind of problem (the standing lookup).
  const fine = c.reads.filter((id) => id !== "c");
  assert.equal(new Set(fine).size, fine.length, "each room's profile read once for seats");
});

test("every_room caps profile reads; the rest say seats not looked up", async () => {
  const rooms = Array.from({ length: EVERY_ROOM_SEATS + 3 }, (_, i) => room(`r${i}`, `Room ${i}`, "f1", "In Meeting"));
  const c = fake(rooms);
  const a = await locationSummary(c, { place: "Building 1", everyRoom: true });
  assert.equal(new Set(c.reads).size, EVERY_ROOM_SEATS);
  assert.equal(a.summary.match(/seats not looked up\.$/gm)?.length, 3);
  assert.match(a.summary, new RegExp(`Seats: only the first ${EVERY_ROOM_SEATS} rooms' sizes were looked up; 3 more say seats not looked up`));
});

test("every_room on a partial list says some rooms may be missing; without it the view is unchanged", async () => {
  const rooms = [room("a", "Huddle A", "f1")];
  const part = await locationSummary(fake(rooms, {}, true), { place: "Building 1", everyRoom: true });
  assert.match(part.summary, /Huddle A: available, healthy/);
  assert.match(part.summary, /some rooms here may be missing/);
  const plain = await locationSummary(fake(rooms), { place: "Building 1" });
  assert.doesNotMatch(plain.summary, /^  - Huddle A:/m);
});

const connect = async (source: "demo" | "zoom" = "demo") => {
  const server = createServer({ client: new DemoZoomRoomsClient(), source });
  const c = new Client({ name: "t", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([c.connect(a), server.connect(b)]);
  return c;
};
const textOf = (r: { messages: { role: string; content: any }[] }) => r.messages[0]!.content.text as string;
const namedTools = (text: string) => [...text.matchAll(/\b[a-z]+(?:_[a-z]+)+\b/g)].map((m) => m[0]);

test("rooms_by_location takes every_room over MCP", async () => {
  const c = await connect();
  const r: any = await c.callTool({ name: "rooms_by_location", arguments: { place: "Building 1", every_room: true } });
  assert.match(r.content[0].text, /^  - Huddle A: available, healthy, seats 4\.$/m);
});

test("building_room_guide is listed, quotes the place, uses only rooms_by_location with every_room", async () => {
  assert.ok((PROMPT_NAMES as readonly string[]).includes("building_room_guide"));
  const p = (await (await connect()).listPrompts()).prompts.find((x) => x.name === "building_room_guide");
  assert.equal(p!.title, "Building room guide");
  assert.deepEqual(p!.arguments?.map((a) => [a.name, a.required ?? false]), [["place", true]]);
  assert.match(p!.description ?? "", /demo data/);
  const c = await connect("zoom");
  const text = textOf(await c.getPrompt({ name: "building_room_guide", arguments: { place: ' Building\n"1" ' } }));
  assert.match(text, /place "Building \\"1\\""/);
  assert.deepEqual([...new Set(namedTools(text))].sort(), ["every_room", "rooms_by_location"]);
  await assert.rejects(c.getPrompt({ name: "building_room_guide", arguments: { place: "  " } }));
  await assert.rejects(c.getPrompt({ name: "building_room_guide", arguments: { place: "x".repeat(201) } }));
});

test("building_room_guide: status and seats only as read, unread is could not check, nothing sent", async () => {
  const text = textOf(await (await connect()).getPrompt({ name: "building_room_guide", arguments: { place: "Building 1" } }));
  const src = readFileSync(new URL("../src/location-summary.ts", import.meta.url), "utf8");
  for (const [w, out] of [
    ["matches more than one place", "matches more than one place ("],
    ["Could not read the room list", "Could not read the room list"],
    ["seats not looked up", "seats not looked up"],
    ["seats could not be read", "seats could not be read"],
    ["no health from Zoom", "no health from Zoom"],
    ["some rooms here may be missing", "some rooms here may be missing"],
    ["Could not check:", '"Could not check:"'],
  ]) {
    assert.ok(text.includes(w!), `prompt: ${w}`);
    assert.ok(src.includes(out!), `tool output: ${out}`);
  }
  assert.match(text, /Working now: only for a room the tool calls available or in a meeting with healthy health/);
  assert.match(text, /never call a room working when its health is not given/);
  assert.match(text, /write seats as not known; never guess a size/);
  assert.match(text, /say the guide may be missing rooms/);
  assert.match(text, /no room ids \(except the note that tells two rooms of one name apart\), error codes, firmware or device models/);
  assert.match(text, /Do not send, post or email it/);
  assert.match(text, /calendar/);
  assert.match(text, /Never say all clear/);
  assert.match(text, /demo mode/);
});

test("README lists the guide and every_room, and counts the prompts right", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const section = readme.slice(readme.indexOf("## Ready-made prompts"), readme.indexOf("## Development"));
  const rows = [...section.matchAll(/^\| `([a-z_]+)` \|/gm)].map((m) => m[1]);
  assert.deepEqual(rows.sort(), [...PROMPT_NAMES].sort());
  const words = ["Zero", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve", "Thirteen", "Fourteen"];
  assert.match(section, new RegExp(`\\b${words[PROMPT_NAMES.length]} prompts show up`));
  assert.match(readme, /every_room/);
});

// Sonnet review of 8dc9ce1: rooms of one name never read alike; one with no id still needs attention when offline.
test("every_room tells two rooms of one name apart, and an id-less offline room needs attention", async () => {
  const rows = [
    { name: "Nook", status: "Offline", health: "Healthy", location_id: "f1" },
    { name: "nook", status: "Available", health: "Healthy", location_id: "f1" },
    room("x", "Desk", "f1"),
    room("y", "Desk", "f1", "In Meeting"),
  ];
  const a = await locationSummary(fake(rows), { place: "Building 1", everyRoom: true });
  assert.match(a.summary, /^  - Nook \(no Zoom id, #\d\): offline, healthy, needs attention, seats not looked up \(no Zoom id\)\.$/m);
  assert.match(a.summary, /^  - nook \(no Zoom id, #\d\): available, healthy, seats not looked up \(no Zoom id\)\.$/m);
  assert.match(a.summary, /^  - Desk \(Zoom room x\): available/m);
  assert.match(a.summary, /^  - Desk \(Zoom room y\): in a meeting/m);
});

test("building_room_guide keeps the twin note and names a room Zoom lists in two places", async () => {
  const text = textOf(await (await connect()).getPrompt({ name: "building_room_guide", arguments: { place: "Building 1" } }));
  assert.match(text, /keep that note so the two are told apart, and never merge them/);
  assert.match(text, /says "Zoom lists it in" more than one place, name that room in the guide as not checked/);
  assert.ok(readFileSync(new URL("../src/location-summary.ts", import.meta.url), "utf8").includes(": Zoom lists it in ${codes.size} places"));
});
