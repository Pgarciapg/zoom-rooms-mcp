// Reliability notes in find_free_room (Muse assignment, 12/11): a free room the saved checks (what_changed saves one each
// time it saves) showed with a problem in 3 or more checks in a row says so on its line, so a flaky room is never shown
// as a clean pick. A free room with no such run gets no note; with fewer than 3 saved checks no claim is made either
// way. The order stays as shipped.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { DemoZoomRoomsClient, type ZoomRoomsClient } from "../src/client.ts";
import { findFreeRoom } from "../src/free-room.ts";
import { MemorySnapshotStore, nextSnapshot, type Reading } from "../src/changes.ts";
import { createServer } from "../src/server.ts";

const NOW = Date.parse("2026-12-11T15:00:00Z");
const room = (id: string, name: string, extra: Record<string, unknown> = {}) => ({ id, name, status: "Available", health: "Healthy", location_id: "L4", ...extra });
const fake = (rooms: unknown[], seats: Record<string, number> = {}): ZoomRoomsClient => ({
  listRooms: async () => ({ rooms }),
  getRoom: async (id: string) => (seats[id] === undefined ? { id } : { id, basic: { capacity: seats[id] } }),
  getRoomDevices: async () => ({ devices: [] }),
});
const checks = (...problems: string[][]) => ({ checks: problems.map((p, i) => ({ at: new Date(NOW - (problems.length - i) * 3_600_000).toISOString(), problems: p })) });
const ROOMS = [room("a", "Alpha"), room("b", "Bravo"), room("c", "Charlie")];
const SEATS = { a: 4, b: 8, c: 12 };
const line = (summary: string, name: string) => summary.split("\n").find((l) => l.startsWith(`- ${name} `)) ?? "";

test("a free room with a problem in 3 saved checks in a row says so; the others get no note; the order is unchanged", async () => {
  const plain = await findFreeRoom(fake(ROOMS, SEATS), { attendees: 6 });
  const a = await findFreeRoom(fake(ROOMS, SEATS), { attendees: 6, history: checks(["b"], ["b"], ["b"]), now: NOW });
  assert.deepEqual(a.rooms.map((r) => r.id), plain.rooms.map((r) => r.id));
  const bravo = a.rooms.find((r) => r.id === "b")!;
  assert.deepEqual(bravo.problemRun, { checks: 3, from: checks([], [], [])!.checks[0]!.at, to: checks([], [], [])!.checks[2]!.at, ongoing: true, later: 0, again: 0 });
  assert.match(line(a.summary, "Bravo"), /; reliability: the room list showed a problem in 3 saved checks in a row \(from about 3 h ago to about 1 h ago\), so confirm it works before you use it$/);
  assert.doesNotMatch(line(a.summary, "Charlie"), /reliability/);
  assert.equal(a.rooms.find((r) => r.id === "c")!.problemRun, undefined);
  assert.match(a.summary, /Reliability: 1 free room had a problem in 3 or more saved checks in a row \(marked\), from the last 3 saved checks; the newest ran about 1 h ago\./);
});

test("a run that ended before the newest save still counts: the room is flaky, not just broken now", async () => {
  const a = await findFreeRoom(fake(ROOMS, SEATS), { history: checks(["c"], ["c"], ["c"], ["c"], []), now: NOW });
  assert.equal(a.rooms.find((r) => r.id === "c")!.problemRun!.checks, 4);
  assert.match(line(a.summary, "Charlie"), /a problem in 4 saved checks in a row \(from about 5 h ago to about 2 h ago\)/);
});

test("two problems with a gap are not a run of 3", async () => {
  const a = await findFreeRoom(fake(ROOMS, SEATS), { history: checks(["a"], ["a"], [], ["a"], ["a"]), now: NOW });
  assert.equal(a.rooms.find((r) => r.id === "a")!.problemRun, undefined);
  assert.match(a.summary, /Reliability: none of these free rooms had a problem in 3 saved checks in a row \(from the last 5 saved checks; the newest ran about 1 h ago\)\./);
});

test("fewer than 3 saved checks: no reliability claim either way", async () => {
  const a = await findFreeRoom(fake(ROOMS, SEATS), { history: checks(["a"], ["a"]), now: NOW });
  assert.ok(a.rooms.every((r) => r.problemRun === undefined));
  assert.doesNotMatch(a.summary, /reliability:/);
  assert.match(a.summary, /Reliability: not checked; only 2 saved checks; 3 are needed \(what_changed saves one each time it saves\)\./);
  const none = await findFreeRoom(fake(ROOMS, SEATS), { history: { checks: [] }, now: NOW });
  assert.match(none.summary, /only 0 saved checks; 3 are needed/);
});

test("saved checks that could not be read are said; without history nothing is said", async () => {
  const a = await findFreeRoom(fake(ROOMS, SEATS), { history: { error: "bad file" }, now: NOW });
  assert.match(a.summary, /Reliability: not checked; the saved checks could not be read \(bad file\)\./);
  const plain = await findFreeRoom(fake(ROOMS, SEATS));
  assert.doesNotMatch(plain.summary, /Reliability/);
});

test("a room with only a room_id never takes another room's saved run", async () => {
  const rooms = [room("a", "Alpha"), { room_id: "b", name: "Only RoomId", status: "Available", health: "Healthy", location_id: "L4" }];
  const a = await findFreeRoom(fake(rooms), { history: checks(["b"], ["b"], ["b"]), now: NOW });
  assert.equal(a.rooms.find((r) => r.name === "Only RoomId")!.problemRun, undefined);
});

test("rooms past the seat lookup limit still get their note", async () => {
  const many = Array.from({ length: 30 }, (_, i) => room(`r${String(i).padStart(2, "0")}`, `Room ${String(i).padStart(2, "0")}`));
  const a = await findFreeRoom(fake(many), { history: checks(["r29"], ["r29"], ["r29"]), now: NOW });
  const last = a.rooms.find((r) => r.id === "r29")!;
  assert.equal(last.fit, "not_looked_up");
  assert.equal(last.problemRun!.checks, 3);
  assert.match(line(a.summary, "Room 29"), /reliability: /);
});

test("find_free_room reads what_changed's saved checks (demo)", async () => {
  const demo = new DemoZoomRoomsClient();
  const list: any = await demo.listRooms();
  const free = list.rooms.find((r: any) => /^available$/i.test(r.status) && /^healthy$/i.test(r.health));
  assert.ok(free, "the demo has a free room");
  let snap = null as ReturnType<typeof nextSnapshot> | null;
  for (let i = 0; i < 3; i++) {
    const reading: Reading = { rooms: new Map([[free.id, { name: free.name, status: "Offline", health: "Critical" }]]), details: new Map(), fullList: true, couldNotCheck: [], skippedDetail: [] };
    snap = nextSnapshot(reading, snap, "demo", NOW - (3 - i) * 3_600_000);
  }
  const server = createServer({ client: demo, source: "demo", cardHtml: null, snapshots: new MemorySnapshotStore(snap!), account: "demo", now: () => NOW });
  const [x, y] = InMemoryTransport.createLinkedPair();
  await server.connect(x);
  const c = new Client({ name: "t", version: "0" });
  await c.connect(y);
  const res: any = await c.callTool({ name: "find_free_room", arguments: {} });
  const r = res.structuredContent.rooms.find((q: any) => q.id === free.id);
  assert.equal(r.problemRun.checks, 3);
  assert.match(res.content[0].text, /reliability: the room list showed a problem in 3 saved checks in a row/);
  await c.close();
});

// Sonnet review of 2870e46 (12/11).
test("review: the named room itself, free, carries its own reliability note", async () => {
  const a = await findFreeRoom(fake(ROOMS, SEATS), { near: "Bravo", history: checks(["b"], ["b"], ["b"], ["b"]), now: NOW });
  assert.match(a.summary, /^Bravo itself is free and healthy right now; reliability: the room list showed a problem in 4 saved checks in a row \(from about 4 h ago to about 1 h ago\), so confirm it works before you use it\. /);
  assert.equal((a.near as any).problemRun.checks, 4);
});

test("review: nothing else free, or no location: the named room's note and the history line are still said", async () => {
  const only = await findFreeRoom(fake([room("b", "Bravo")]), { near: "Bravo", history: checks(["b"], ["b"], ["b"]), now: NOW });
  assert.match(only.summary, /^Bravo itself is free and healthy right now; reliability: /);
  assert.match(only.summary, /Reliability: 1 free room had a problem in 3 or more saved checks in a row/);
  const short = await findFreeRoom(fake([room("b", "Bravo")]), { near: "Bravo", history: checks(["b"]), now: NOW });
  assert.match(short.summary, /Reliability: not checked; only 1 saved check; 3 are needed/);
  const noLoc = await findFreeRoom(fake([room("b", "Bravo", { location_id: "" })]), { near: "Bravo", history: checks(["b"], ["b"], ["b"]), now: NOW });
  assert.match(noLoc.summary, /^Bravo itself is free and healthy right now; reliability: .*, but it has no Zoom location/);
});

test("review: rooms listed only by room_id are said as not checked, never under 'none had a problem'", async () => {
  const rooms = [room("a", "Alpha"), { room_id: "b", name: "Only RoomId", status: "Available", health: "Healthy", location_id: "L4" }];
  const a = await findFreeRoom(fake(rooms), { history: checks([], [], []), now: NOW });
  assert.match(a.summary, /Reliability: none of the 1 free room checked had a problem in 3 saved checks in a row \(from the last 3 saved checks; the newest ran about 1 h ago\); 1 free room listed without the id the saved checks use was not checked\./);
});

test("review: a room_id-only free room never takes the run of another room whose id is the same text", async () => {
  const rooms = [{ room_id: "b", name: "Only RoomId", status: "Available", health: "Healthy", location_id: "L4" }, room("b", "Other", { location_id: "L9" })];
  const a = await findFreeRoom(fake(rooms), { history: checks(["b"], ["b"], ["b"]), now: NOW });
  assert.equal(a.rooms.length, 1);
  assert.equal(a.rooms[0]!.name, "Only RoomId");
  assert.equal(a.rooms[0]!.problemRun, undefined);
});

test("review: a run that ended before the newest save says the newer checks did not show it", async () => {
  const a = await findFreeRoom(fake(ROOMS, SEATS), { history: checks(["c"], ["c"], ["c"], [], []), now: NOW });
  assert.equal(a.rooms.find((r) => r.id === "c")!.problemRun!.ongoing, false);
  assert.match(line(a.summary, "Charlie"), /in a row \(from about 5 h ago to about 3 h ago\), not in the 2 newer saved checks, so confirm it works before you use it$/);
});

// Codex review of 2f08b70 (12/11).
test("review: a problem again in the newest check after the run is said, never 'not in the newer checks'", async () => {
  const a = await findFreeRoom(fake(ROOMS, SEATS), { history: checks(["c"], ["c"], ["c"], [], ["c"]), now: NOW });
  const run = a.rooms.find((r) => r.id === "c")!.problemRun!;
  assert.equal(run.ongoing, false);
  assert.match(line(a.summary, "Charlie"), /in a row \(from about 5 h ago to about 3 h ago\), and 1 of the 2 newer saved checks showed a problem again, so confirm/);
  assert.doesNotMatch(line(a.summary, "Charlie"), /not in the/);
});

test("review: two checks with one timestamp never make an ended run ongoing", async () => {
  const at = new Date(NOW - 3_600_000).toISOString();
  const history = { checks: [{ at: new Date(NOW - 3 * 3_600_000).toISOString(), problems: ["c"] }, { at: new Date(NOW - 2 * 3_600_000).toISOString(), problems: ["c"] }, { at, problems: ["c"] }, { at, problems: [] }] };
  const a = await findFreeRoom(fake(ROOMS, SEATS), { history, now: NOW });
  assert.equal(a.rooms.find((r) => r.id === "c")!.problemRun!.ongoing, false);
});

test("review: a free room with no id at all is counted as not checked", async () => {
  const rooms = [room("a", "Alpha"), { name: "No Ids", status: "Available", health: "Healthy", location_id: "L4" }];
  const a = await findFreeRoom(fake(rooms), { history: checks([], [], []), now: NOW });
  assert.match(a.summary, /Reliability: none of the 1 free room checked had a problem in 3 saved checks in a row .*; 1 free room listed without the id the saved checks use was not checked\./);
});

test("review: a row freeRoomsIn rejected (its room_id is busy) never lends its id's run", async () => {
  const rooms = [
    { id: "a", room_id: "b", name: "Rejected", status: "Available", health: "Healthy", location_id: "L4" },
    { room_id: "b", name: "Busy", status: "In Meeting", health: "Healthy", location_id: "L4" },
    { room_id: "a", name: "Fallback", status: "Available", health: "Healthy", location_id: "L4" },
  ];
  const a = await findFreeRoom(fake(rooms), { history: checks(["a"], ["a"], ["a"]), now: NOW });
  assert.deepEqual(a.rooms.map((r) => r.name), ["Fallback"]);
  assert.equal(a.rooms[0]!.problemRun, undefined);
});

// Codex review of be2f171 (12/11).
test("review: newer checks that showed a problem again are counted, never 'not in the newer checks'", async () => {
  const a = await findFreeRoom(fake(ROOMS, SEATS), { history: checks(["c"], ["c"], ["c"], [], ["c"], []), now: NOW });
  assert.match(line(a.summary, "Charlie"), /in a row \(from about 6 h ago to about 4 h ago\), and 1 of the 3 newer saved checks showed a problem again, so confirm/);
});

test("review: a room listed by room_id is said as not checked by that reason, not as having no Zoom id", async () => {
  const rooms = [room("a", "Alpha"), { room_id: "b", name: "Only RoomId", status: "Available", health: "Healthy", location_id: "L4" }];
  const a = await findFreeRoom(fake(rooms), { history: checks([], [], []), now: NOW });
  assert.match(a.summary, /; 1 free room listed without the id the saved checks use was not checked\./);
});

test("review: with only an id-less free room, the reliability line still says it was not checked", async () => {
  const rooms = [{ name: "No Ids", status: "Available", health: "Healthy", location_id: "L4" }];
  const a = await findFreeRoom(fake(rooms), { history: checks([], [], []), now: NOW });
  assert.deepEqual(a.history, { checks: 3, note: null, unchecked: 1 });
  assert.match(a.summary, /Reliability: .*1 free room listed without the id the saved checks use was not checked\./);
});

test("review: the named room's own rows never lend a run to a listed room", async () => {
  const rooms = [{ id: "b", room_id: "a", name: "Named", status: "Available", health: "Healthy", location_id: "L4" }, { room_id: "b", name: "Fallback", status: "Available", health: "Healthy", location_id: "L4" }];
  const a = await findFreeRoom(fake(rooms), { near: "Named", history: checks(["b"], ["b"], ["b"]), now: NOW });
  assert.equal(a.near?.name, "Named");
  assert.ok(a.rooms.every((r) => r.problemRun === undefined));
});
