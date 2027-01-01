// rooms_by_location (2026-12-03): "how are the rooms in each building and floor doing?" in one answer. Per place: how
// many rooms, how many in a meeting, available, offline, and which have problems, worst place first. It only reads.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { DemoZoomRoomsClient, type ZoomRoomsClient } from "../src/client.ts";
import { locationSummary } from "../src/location-summary.ts";
import { createServer, TOOL_NAMES } from "../src/server.ts";

const room = (id: string, name: string, location_id: string, status = "Available", health: string | null = "Healthy") => ({ id, name, status, location_id, ...(health === null ? {} : { health }) });
const TREE = {
  locations: [
    { id: "b1", name: "Building 1", type: "building", parent_location_id: "" },
    { id: "f1", name: "1st Floor", type: "floor", parent_location_id: "b1" },
    { id: "f2", name: "2nd Floor", type: "floor", parent_location_id: "b1" },
  ],
};
const fake = (rooms: unknown[], opts: { more?: boolean; locations?: unknown; failList?: Error } = {}): ZoomRoomsClient => ({
  listRooms: async () => {
    if (opts.failList) throw opts.failList;
    return { rooms, ...(opts.more ? { next_page_token: "x" } : {}) };
  },
  // Free rooms' profiles are read for their seats (largest free room, 12/10); these rooms give none.
  getRoom: async () => ({}),
  getRoomDevices: async () => {
    throw new Error("rooms_by_location must not read devices");
  },
  ...(opts.locations === undefined ? { listLocations: async () => TREE } : opts.locations === null ? {} : { listLocations: async () => opts.locations }),
});

test("rooms_by_location is a tool", () => {
  assert.ok((TOOL_NAMES as readonly string[]).includes("rooms_by_location"));
});

test("counts per place, worst place first, problem rooms named", async () => {
  const a = await locationSummary(
    fake([
      room("a", "Huddle A", "f1"),
      room("b", "Huddle B", "f1", "In Meeting"),
      room("c", "Board", "f2", "Offline", "Critical"),
      room("d", "Room 212", "f2", "Available", "Warning"),
      room("e", "Room 214", "f2", "In Meeting"),
    ]),
  );
  assert.deepEqual(
    a.places.map((p) => [p.name, p.rooms, p.inMeeting, p.available, p.offline, p.critical, p.warning]),
    [
      ["Building 1, 2nd Floor", 3, 1, 1, 1, 1, 1],
      ["Building 1, 1st Floor", 2, 1, 1, 0, 0, 0],
    ],
  );
  assert.match(a.summary, /^5 rooms in 2 places\. 1 place has a problem: Building 1, 2nd Floor\./);
  assert.match(a.summary, /2 in a meeting, 2 available, 1 offline/);
  assert.match(a.summary, /- Building 1, 2nd Floor: 3 rooms, 2 need attention: 1 in a meeting, 1 available, 1 offline\. Problems: Board \(offline, critical\), Room 212 \(warning\)\./);
  assert.match(a.summary, /- Building 1, 1st Floor: 2 rooms, none needs attention: 1 in a meeting, 1 available\. No problems\./);
  assert.deepEqual(a.couldNotCheck, []);
});

test("a room Zoom lists twice counts once, with its worse row", async () => {
  const a = await locationSummary(fake([room("a", "Huddle A", "f1"), room("a", "Huddle A", "f1", "Offline", "Critical"), room("b", "Huddle B", "f1")]));
  const p = a.places[0]!;
  assert.equal(p.rooms, 2);
  assert.equal(p.offline, 1);
  assert.equal(p.available, 1);
  assert.equal(p.critical, 1);
});

test("rooms with no Zoom id are each their own room", async () => {
  const a = await locationSummary(fake([room("", "Nook", "f1"), room("", "Nook", "f1")]));
  assert.equal(a.places[0]!.rooms, 2);
});

test("rooms with no Zoom location are grouped apart, never guessed onto a floor", async () => {
  const a = await locationSummary(fake([room("a", "Huddle A", "f1"), room("z", "Pop-up", "", "Offline")]));
  const none = a.places.find((p) => p.code === "");
  assert.ok(none);
  assert.equal(none.name, "No Zoom location");
  assert.equal(none.offline, 1);
});

test("a partial room list is said, and never reads as all clear", async () => {
  const a = await locationSummary(fake([room("a", "Huddle A", "f1")], { more: true }));
  assert.doesNotMatch(a.summary, /No place has a problem\./);
  assert.match(a.summary, /in the part of Zoom's room list that could be read/);
  assert.ok(a.couldNotCheck.some((c) => /Zoom has more pages/.test(c)));
});

test("unreadable list entries are counted under could not check", async () => {
  const a = await locationSummary(fake([room("a", "Huddle A", "f1"), "junk", null]));
  assert.equal(a.places[0]!.rooms, 1);
  assert.ok(a.couldNotCheck.some((c) => /2 entries could not be read/.test(c)));
  assert.doesNotMatch(a.summary, /No place has a problem\./);
});

test("all clear only when everything was read and every room has health", async () => {
  const a = await locationSummary(fake([room("a", "Huddle A", "f1"), room("b", "Huddle B", "f2", "In Meeting")]));
  assert.match(a.summary, /No place has a problem\./);
});

test("rooms with no health from Zoom: problems there are not known, so no all-clear", async () => {
  const a = await locationSummary(fake([room("a", "Huddle A", "f1", "Available", null), room("b", "Huddle B", "f1", "In Meeting", null)]));
  assert.doesNotMatch(a.summary, /No place has a problem\./);
  assert.match(a.summary, /Zoom gives no health for 2 rooms, so only offline rooms count as problems there\./);
  assert.match(a.summary, /no health from Zoom for 2/);
});

test("an unknown or missing status is counted apart, never as available", async () => {
  const a = await locationSummary(fake([room("a", "Huddle A", "f1", "Rebooting"), room("b", "Huddle B", "f1", "")]));
  const p = a.places[0]!;
  assert.equal(p.available, 0);
  assert.equal(p.unknownStatus, 2);
  assert.match(a.summary, /2 status unknown/);
  assert.doesNotMatch(a.summary, /No place has a problem\./);
});

test("place names fall back to the code, with the reason, when the location list can't be read", async () => {
  const a = await locationSummary(fake([room("a", "Huddle A", "f1")], { locations: null }));
  assert.equal(a.places[0]!.name, "f1");
  assert.ok(a.couldNotCheck.some((c) => /^Place names:/.test(c)));
});

test("more than 3 problem rooms in a place: first 3 named, the rest counted", async () => {
  const rooms = ["r1", "r2", "r3", "r4", "r5"].map((id) => room(id, `Room ${id}`, "f1", "Offline"));
  const a = await locationSummary(fake(rooms));
  assert.match(a.summary, /Problems: Room r1 \(offline\), Room r2 \(offline\), Room r3 \(offline\) and 2 more\./);
});

test("the room list cannot be read: says so, no counts", async () => {
  const a = await locationSummary(fake([], { failList: new Error("Zoom said 401") }));
  assert.deepEqual(a.places, []);
  assert.match(a.summary, /^Could not read the room list/);
});

test("demo campus: worst place first, every room counted once", async () => {
  const a = await locationSummary(new DemoZoomRoomsClient());
  assert.equal(a.places.reduce((n, p) => n + p.rooms, 0), 32);
  assert.equal(a.places[0]!.name, "Building 1, 4th Floor");
  assert.equal(a.places[1]!.name, "Building 1, 2nd Floor");
});

test("served over MCP, read-only", async () => {
  const server = createServer({ client: new DemoZoomRoomsClient(), source: "demo", cardHtml: null });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "t", version: "0" });
  await client.connect(b);
  const tool = (await client.listTools()).tools.find((t) => t.name === "rooms_by_location");
  assert.ok(tool);
  assert.equal(tool.annotations?.readOnlyHint, true);
  const res: any = await client.callTool({ name: "rooms_by_location", arguments: {} });
  assert.match(res.content[0].text, /^32 rooms in \d+ places\./);
  assert.equal(res.structuredContent.source, "demo");
  await client.close();
});

// Sonnet review of 746e168 (12/3).
test("a partial list never says \"No problems\" on a place line", async () => {
  const a = await locationSummary(fake([room("a", "Huddle A", "f1")], { more: true }));
  assert.doesNotMatch(a.summary, /No problems\./);
  assert.match(a.summary, /- Building 1, 1st Floor: 1 room, none needs attention in what was read \(some rooms here may be missing\): 1 available\. No offline room and no Warning or Critical health found; not an all-clear\./);
});

test("one room listed in two places is counted once and said", async () => {
  const a = await locationSummary(fake([room("a", "Huddle A", "f1", "Offline"), room("a", "Huddle A", "f2")]));
  assert.equal(a.places.reduce((n, p) => n + p.rooms, 0), 1);
  assert.ok(a.couldNotCheck.some((c) => c === "Huddle A (Zoom room a): Zoom lists it in 2 places (Building 1, 1st Floor; Building 1, 2nd Floor); it is counted once, under Building 1, 1st Floor."), a.couldNotCheck.join(" | "));
});

test("long place names are never cut, so two places never read as one", async () => {
  // Same first 60 characters, different endings: a cut at 60 would make them one name (Codex review of d5672bd).
  const tree = { locations: [{ id: "p1", name: `${"X".repeat(60)} North`, type: "floor", parent_location_id: "" }, { id: "p2", name: `${"X".repeat(60)} South`, type: "floor", parent_location_id: "" }] };
  const a = await locationSummary(fake([room("a", "A", "p1"), room("b", "B", "p2")], { locations: tree }));
  assert.deepEqual(a.places.map((p) => p.name).sort(), [`${"X".repeat(60)} North`, `${"X".repeat(60)} South`]);
});

test("a place literally named \"No Zoom location\" never reads like rooms with no location", async () => {
  const tree = { locations: [{ id: "nz", name: "No Zoom location", type: "floor", parent_location_id: "" }] };
  const a = await locationSummary(fake([room("a", "A", "nz"), room("b", "B", "")], { locations: tree }));
  assert.equal(new Set(a.places.map((p) => p.name)).size, 2);
});

test("a health word Zoom gives is shown as given, never relabelled as a warning", async () => {
  const a = await locationSummary(fake([room("a", "Huddle A", "f1", "Available", "Unknown")]));
  assert.equal(a.places[0]!.warning, 0);
  assert.match(a.summary, /other health from Zoom for 1 \(Huddle A: unknown\)\. No offline room and no Warning or Critical health found; not an all-clear\./);
  assert.doesNotMatch(a.summary, /No place has a problem/);
});

// Codex review of d5672bd (12/3).
test("a reply with no room list is never an empty account", async () => {
  const c = fake([]);
  c.listRooms = async () => ({ total_records: 2 });
  const a = await locationSummary(c);
  assert.match(a.summary, /^No rooms in the part of Zoom's room list that could be read\./);
  assert.ok(a.couldNotCheck.some((x) => /no list of rooms/.test(x)));
});

test("an empty entry is unreadable, not an unnamed room", async () => {
  const a = await locationSummary(fake([room("a", "Huddle A", "f1"), {}]));
  assert.equal(a.places.reduce((n, p) => n + p.rooms, 0), 1);
  assert.ok(a.couldNotCheck.some((x) => /1 entry could not be read/.test(x)));
});

test("a count higher than the rooms sent is not called more pages", async () => {
  const c = fake([]);
  c.listRooms = async () => ({ total_records: 3, next_page_token: "", rooms: [room("a", "A", "f1"), room("b", "B", "f1")] });
  const a = await locationSummary(c);
  assert.ok(a.couldNotCheck.some((x) => /not every room was read \(Zoom has more pages, or counts more rooms than it sent\)/.test(x)));
});

test("a room in two places is counted where its worse row puts it, and neither place says No problems", async () => {
  const a = await locationSummary(fake([room("a", "Huddle A", "f1"), room("a", "Huddle A", "f2", "Offline", "Critical"), room("b", "Huddle B", "f1")]));
  const f2 = a.places.find((p) => p.code === "f2")!;
  const f1 = a.places.find((p) => p.code === "f1")!;
  assert.equal(f2.offline, 1);
  assert.equal(f1.rooms, 1);
  assert.equal(f1.offline, 0);
  assert.doesNotMatch(a.summary, /No problems\./);
  assert.ok(a.couldNotCheck.some((x) => /counted once, under Building 1, 2nd Floor\.$/.test(x)), a.couldNotCheck.join(" | "));
});

test("two offline id-less rooms with one name read differently", async () => {
  const a = await locationSummary(fake([room("", "Nook", "f1", "Offline"), room("", "Nook", "f1", "Offline")]));
  assert.deepEqual(a.places[0]!.problems.map((p) => p.text), ["Nook (no Zoom id, #1) (offline)", "Nook (no Zoom id, #2) (offline)"]);
});

test("place labels stay unique even when one is literally named like another's label", async () => {
  const tree = { locations: [{ id: "nz", name: "No Zoom location (location nz2)", type: "floor", parent_location_id: "" }, { id: "nz2", name: "No Zoom location", type: "floor", parent_location_id: "" }] };
  const a = await locationSummary(fake([room("a", "A", "nz"), room("b", "B", "nz2"), room("c", "C", "")], { locations: tree }));
  assert.equal(new Set(a.places.map((p) => p.name.toLowerCase())).size, 3);
});

test("worst-first counts each room once: offline+warning room does not outrank offline plus a separate warning", async () => {
  const tree = { locations: [{ id: "A", name: "Alpha", type: "floor", parent_location_id: "" }, { id: "B", name: "Beta", type: "floor", parent_location_id: "" }] };
  const a = await locationSummary(fake([room("a1", "A1", "A", "Offline", "Warning"), room("b1", "B1", "B", "Offline"), room("b2", "B2", "B", "Available", "Warning")], { locations: tree }));
  assert.equal(a.places[0]!.name, "Beta");
});

// Sonnet review of 78e71b7 (12/3).
test("a room in two places: its problem line names the other place, by name even when that place has no rooms left", async () => {
  const a = await locationSummary(fake([room("a", "Huddle A", "f1", "Offline"), room("a", "Huddle A", "f2", "Available", "Critical")]));
  assert.match(a.summary, /Problems: Huddle A \(offline, critical; Zoom also lists it in Building 1, 2nd Floor\)\./);
  assert.ok(a.couldNotCheck.some((x) => /Zoom lists it in 2 places \(Building 1, 1st Floor; Building 1, 2nd Floor\)/.test(x)), a.couldNotCheck.join(" | "));
});

// Codex review of 65abedd (12/3).
test("a room in two places goes where it is Critical, not where it is merely in a meeting", async () => {
  const a = await locationSummary(fake([room("a", "Huddle A", "f1", "In Meeting"), room("a", "Huddle A", "f2", "Available", "Critical")]));
  assert.equal(a.places.find((p) => p.code === "f2")?.critical, 1);
  assert.ok(!a.places.some((p) => p.code === "f1"));
});

test("an alternate place with no rooms left never shares a label with a counted place", async () => {
  const tree = { locations: [{ id: "a", name: "East Wing", type: "floor", parent_location_id: "" }, { id: "b", name: "East Wing (location a)", type: "floor", parent_location_id: "" }] };
  const a = await locationSummary(fake([room("r", "R", "b", "Offline"), room("r", "R", "a")], { locations: tree }));
  const note = a.couldNotCheck.find((x) => /Zoom lists it in 2 places/.test(x))!;
  const inner = note.match(/places \((.*)\); it is counted/)![1]!.split("; ");
  assert.equal(new Set(inner.map((x) => x.toLowerCase())).size, 2, note);
});

// place (12/3): one building or campus only.
const CAMPUS = {
  locations: [
    { id: "b1", name: "Building 1", type: "building", parent_location_id: "" },
    { id: "b2", name: "Building 2", type: "building", parent_location_id: "" },
    { id: "f1", name: "1st Floor", type: "floor", parent_location_id: "b1" },
    { id: "f2", name: "2nd Floor", type: "floor", parent_location_id: "b1" },
    { id: "g1", name: "1st Floor", type: "floor", parent_location_id: "b2" },
  ],
};
const CAMPUS_ROOMS = [room("a", "A", "f1"), room("b", "B", "f2", "Offline"), room("c", "C", "g1", "Offline", "Critical")];

test("place: only the floors under that building", async () => {
  const a = await locationSummary(fake(CAMPUS_ROOMS, { locations: CAMPUS }), { place: "building 1" });
  assert.deepEqual(a.places.map((p) => p.code).sort(), ["f1", "f2"]);
  assert.match(a.summary, /^2 rooms in 2 places in Building 1\. 1 place has a problem: Building 1, 2nd Floor\./);
  assert.doesNotMatch(a.summary, /Building 2/);
});

test("place: a name two places share asks which, by code", async () => {
  const a = await locationSummary(fake(CAMPUS_ROOMS, { locations: CAMPUS }), { place: "1st Floor" });
  assert.deepEqual(a.places, []);
  assert.match(a.summary, /matches more than one place .*location code f1.*location code g1/);
});

test("place: an unknown place says so and never falls back to every place", async () => {
  const a = await locationSummary(fake(CAMPUS_ROOMS, { locations: CAMPUS }), { place: "Building 9" });
  assert.deepEqual(a.places, []);
  assert.match(a.summary, /^No place called "Building 9" has rooms in Zoom's room list\./);
});

test("place: no location list means no place can be picked", async () => {
  const a = await locationSummary(fake(CAMPUS_ROOMS, { locations: null }), { place: "Building 1" });
  assert.deepEqual(a.places, []);
  assert.match(a.summary, /cannot read Zoom's location list/);
});

test("place: a blank place is refused", async () => {
  const a = await locationSummary(fake(CAMPUS_ROOMS, { locations: CAMPUS }), { place: "   " });
  assert.match(a.summary, /^The place is blank\./);
});

test("place: a partial list is said in the head", async () => {
  const a = await locationSummary(fake(CAMPUS_ROOMS, { locations: CAMPUS, more: true }), { place: "Building 1" });
  assert.match(a.summary, /^2 rooms in 2 places in Building 1, in the part of Zoom's room list that could be read\./);
});

test("place: a room listed inside and outside the place is still said", async () => {
  const a = await locationSummary(fake([room("a", "A", "f1"), room("a", "A", "g1", "Offline")], { locations: CAMPUS }), { place: "Building 1" });
  assert.ok(a.couldNotCheck.some((x) => /Zoom lists it in 2 places/.test(x)), a.couldNotCheck.join(" | "));
  assert.doesNotMatch(a.summary, /No place has a problem/);
});

test("place over MCP: demo Building 2", async () => {
  const server = createServer({ client: new DemoZoomRoomsClient(), source: "demo", cardHtml: null });
  const [x, y] = InMemoryTransport.createLinkedPair();
  await server.connect(x);
  const client = new Client({ name: "t", version: "0" });
  await client.connect(y);
  const res: any = await client.callTool({ name: "rooms_by_location", arguments: { place: "Building 2" } });
  assert.match(res.content[0].text, /^7 rooms in 2 places in Main Campus, Building 2\. No place has a problem\./);
  await client.close();
});

// Sonnet review of 739f5aa (12/3).
test("place: a partly read location list never gives an all-clear", async () => {
  const tree = { locations: [{ id: "b1", name: "Building 1", type: "building", parent_location_id: "" }, { id: "f1", name: "F1", type: "floor", parent_location_id: "b1" }], next_page_token: "x" };
  const a = await locationSummary(fake([room("a", "A", "f1"), room("b", "B", "f2", "Offline")], { locations: tree }), { place: "Building 1" });
  assert.doesNotMatch(a.summary, /No place has a problem|No problems\./);
  assert.match(a.summary, /Zoom's location list was only partly read/);
});

test("place: its only room counted elsewhere is never a bare \"no rooms\"", async () => {
  const a = await locationSummary(fake([room("a", "A", "f1"), room("a", "A", "g1", "Offline")], { locations: CAMPUS }), { place: "Building 1" });
  assert.match(a.summary, /^No room is counted in Building 1: Zoom also lists a room here, counted in another place/);
});

// Codex review of 90cbc50 (12/3).
test("place: an offline room Zoom does not place anywhere blocks the all-clear and is said", async () => {
  const a = await locationSummary(fake([room("a", "A", "f1"), room("z", "Z", "zz", "Offline")], { locations: CAMPUS }), { place: "Building 1" });
  assert.doesNotMatch(a.summary, /No place has a problem|No problems\./);
  assert.ok(a.couldNotCheck.some((x) => /^1 room has no Zoom location or one Zoom's location list does not place, so it may be in Building 1 \(1 of them offline or unhealthy\)/.test(x)), a.couldNotCheck.join(" | "));
});

test("place: a room with no Zoom location also blocks the all-clear", async () => {
  const a = await locationSummary(fake([room("a", "A", "f1"), room("z", "Z", "")], { locations: CAMPUS }), { place: "Building 1" });
  assert.doesNotMatch(a.summary, /No place has a problem/);
});

test("place: an empty location list read fine says no such place, not a failed read", async () => {
  const a = await locationSummary(fake(CAMPUS_ROOMS, { locations: { locations: [] } }), { place: "Building 1" });
  assert.match(a.summary, /^No place called "Building 1" has rooms in Zoom's room list that Zoom places, but 3 rooms could be anywhere/);
});

// Sonnet review of ffedc91 (12/3).
test("place: no placed rooms, but an offline room with no location: hedged, never a flat no", async () => {
  const a = await locationSummary(fake([room("a", "A", "", "Offline")], { locations: CAMPUS }), { place: "Building 1" });
  // Building 1 is a real place with no placed rooms (1/1): "No rooms in" it, never "No place called".
  assert.match(a.summary, /^No rooms in Building 1 in Zoom's room list that Zoom places, but 1 room could be anywhere \(see below\)\./);
  assert.ok(a.couldNotCheck.some((x) => /may be in Building 1 /.test(x)));
});

test("place: unplaced rooms never claim the location list was partly read", async () => {
  const a = await locationSummary(fake([room("a", "A", "f1"), room("b", "B", "")], { locations: CAMPUS }), { place: "Building 1" });
  assert.doesNotMatch(a.summary, /only partly read/);
  assert.doesNotMatch(a.summary, /No place has a problem/);
});

// Codex review of c3b83da (12/3).
test("place: a room Zoom lists twice at one unknown code is one unplaced room", async () => {
  const a = await locationSummary(fake([room("z", "Z", "zz", "Offline"), room("z", "Z", "zz", "Offline")], { locations: CAMPUS }), { place: "Building 1" });
  assert.match(a.summary, /but 1 room could be anywhere/);
});

test("place: a room counted in Building 2 but also listed at an unknown code blocks Building 1's all-clear", async () => {
  const a = await locationSummary(fake([room("a", "A", "f1"), room("z", "Z", "g1", "Offline"), room("z", "Z", "zz", "Offline")], { locations: CAMPUS }), { place: "Building 1" });
  assert.doesNotMatch(a.summary, /No place has a problem|No problems\./);
  assert.ok(a.couldNotCheck.some((x) => /may be in Building 1 \(1 of them offline or unhealthy\)/.test(x)), a.couldNotCheck.join(" | "));
});

test("place: an unnamed floor with a missing parent may be in the place", async () => {
  const tree = { locations: [...CAMPUS.locations, { id: "u", name: "", type: "floor", parent_location_id: "gone" }] };
  const a = await locationSummary(fake([room("a", "A", "f1"), room("u1", "U", "u", "Offline")], { locations: tree }), { place: "Building 1" });
  assert.doesNotMatch(a.summary, /No place has a problem/);
  // The reader is told why, not only spared the all-clear (Codex review of a9ee2a6).
  assert.ok(a.couldNotCheck.some((x) => /^1 room has no Zoom location or one Zoom's location list does not place, so it may be in Building 1 \(1 of them offline or unhealthy\)/.test(x)), a.couldNotCheck.join(" | "));
});

test("place: a filtered-out code is never said to be shown as its code", async () => {
  const a = await locationSummary(fake([room("a", "A", "f1"), room("z", "Z", "zz", "Offline")], { locations: CAMPUS }), { place: "Building 1" });
  assert.ok(!a.couldNotCheck.some((x) => /^Place names:/.test(x)), a.couldNotCheck.join(" | "));
});

test("each place's counts say how many need attention, and rooms with unknown status or health are never counted as fine (Muse assignment, 12/15)", async () => {
  const a = await locationSummary(
    fake([
      room("a", "Huddle A", "f1", "Offline", "Critical"),
      room("b", "Huddle B", "f1", "Available", null),
      room("c", "Huddle C", "f1", "Weird", "Healthy"),
      room("d", "Huddle D", "f1", "Available", "Unknown"),
      room("e", "Room 1", "f2"),
    ]),
  );
  const f1 = a.places.find((p) => p.code === "f1")!;
  assert.equal(f1.needAttention, 1);
  assert.equal(f1.notKnown, 3);
  assert.match(a.summary, /\n- Building 1, 1st Floor: 4 rooms, 1 needs attention \(3 more with status or health unknown, not counted as fine\): /);
  assert.match(a.summary, /\n- Building 1, 2nd Floor: 1 room, none needs attention: 1 available\. No problems\./);
  // Place order unchanged: worst place first.
  assert.deepEqual(a.places.map((p) => p.code), ["f1", "f2"]);
});
