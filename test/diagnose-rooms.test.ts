import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { diagnoseRooms } from "../src/diagnose-rooms.ts";
import { DemoZoomRoomsClient, type ZoomRoomsClient } from "../src/client.ts";
import { createServer } from "../src/server.ts";

const NOW = Date.parse("2026-03-28T17:00:00Z");
const floor4 = { building: "Building 1", floor: "4th Floor" };

/** A fake account: rows for listRooms, details and devices per room id. */
const account = (rows: any[], details: Record<string, any>, devices: Record<string, any[]>, overrides: Partial<ZoomRoomsClient> = {}): ZoomRoomsClient => ({
  listRooms: async () => ({ rooms: rows }),
  getRoom: async (id) => {
    if (!(id in details)) throw new Error(`Zoom API 404 on /rooms/${id}`);
    return details[id];
  },
  getRoomDevices: async (id) => ({ devices: devices[id] ?? [] }),
  ...overrides,
});
const row = (id: string, status: string, health: string) => ({ id, name: id.toUpperCase(), status, health });
const detail = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: id.toUpperCase(), issues: [], ...extra });
const ok = [{ name: "Zoom Rooms Controller", device_type: "Controller", status: "Online", firmware: "5.17.0" }];

test("demo campus: 3 problem rooms, no shared cause, per-room list, not an all-clear", async () => {
  const d = await diagnoseRooms(new DemoZoomRoomsClient(), NOW);
  assert.equal(d.total, 32);
  assert.equal(d.needAttention, 3);
  assert.deepEqual(d.patterns, []);
  assert.match(d.summary, /^3 of 32 rooms need attention\. No shared cause across the rooms: each problem looks local/);
  assert.deepEqual(d.rooms.map((r) => [r.name, r.level, r.top]), [
    ["Conference 4B", "critical", "Room computer offline"],
    ["Boardroom East", "warning", "Shure MXA920 (Microphone): Offline"],
    ["Room 212", "warning", "Controller high CPU (92%)"],
  ]);
  assert.equal(d.allClear, false);
});

test("three room computers offline on one floor within minutes: one location group, first", async () => {
  const rows = [row("a", "Offline", "Critical"), row("b", "Offline", "Critical"), row("c", "Offline", "Critical"), row("d", "Available", "Warning")];
  const details = {
    a: detail("a", { location: floor4, last_online: "2026-03-28T09:20:00Z" }),
    b: detail("b", { location: floor4, last_online: "2026-03-28T09:24:00Z" }),
    c: detail("c", { location: floor4, last_online: "2026-03-28T09:27:00Z" }),
    d: detail("d", { location: { building: "Building 1", floor: "2nd Floor" }, issues: [{ issue: "Firmware update available", severity: "warning" }] }),
  };
  const d = await diagnoseRooms(account(rows, details, { a: ok, b: ok, c: ok, d: ok }), NOW);
  assert.equal(d.patterns.length, 1);
  const p = d.patterns[0]!;
  assert.equal(p.kind, "location-offline");
  assert.equal(p.title, "3 room computers offline on Building 1, 4th Floor, last online within 7 min of each other");
  assert.deepEqual(p.rooms, ["A", "B", "C"]);
  assert.match(p.check, /network switch and power that serve Building 1, 4th Floor/);
  assert.match(d.summary, /1 shared cause found across the rooms; start with: 3 room computers offline on Building 1, 4th Floor/);
});

test("offline rooms on one floor hours apart are still grouped, without the same-event claim", async () => {
  const rows = [row("a", "Offline", "Critical"), row("b", "Offline", "Critical")];
  const details = { a: detail("a", { location: floor4, last_online: "2026-03-28T09:00:00Z" }), b: detail("b", { location: floor4, last_online: "2026-03-28T14:00:00Z" }) };
  const d = await diagnoseRooms(account(rows, details, { a: ok, b: ok }), NOW);
  assert.equal(d.patterns[0]!.title, "2 room computers offline on Building 1, 4th Floor");
});

test("the same camera model failing in two rooms, same firmware, is one model group", async () => {
  const rally = (status: string) => [{ name: "Logitech Rally", device_type: "Camera", status, firmware: "1.8.230" }];
  const rows = [row("a", "Available", "Warning"), row("b", "Available", "Warning"), row("c", "Available", "Warning")];
  const details = { a: detail("a"), b: detail("b"), c: detail("c", { issues: [{ issue: "Controller high CPU (92%)", severity: "warning" }] }) };
  const d = await diagnoseRooms(account(rows, details, { a: rally("Disconnected"), b: rally("Offline"), c: ok }), NOW);
  assert.deepEqual(d.patterns.map((p) => [p.kind, p.title, p.rooms]), [["same-model", "Logitech Rally (Camera) failing in 2 rooms, all on firmware 1.8.230", ["A", "B"]]]);
});

test("different mic models on one firmware: a firmware group; generic device names are not a model", async () => {
  const rows = [row("a", "Available", "Warning"), row("b", "Available", "Warning")];
  const devices = {
    a: [{ name: "Shure MXA920", device_type: "Microphone", status: "Offline", firmware: "4.6.12" }, { name: "Display", device_type: "Display", status: "No signal" }],
    b: [{ name: "Shure MXA710", device_type: "Microphone", status: "Offline", firmware: "4.6.12" }, { name: "Display", device_type: "Display", status: "No signal" }],
  };
  const d = await diagnoseRooms(account(rows, { a: detail("a"), b: detail("b") }, devices), NOW);
  const kinds = d.patterns.map((p) => p.kind).sort();
  assert.deepEqual(kinds, ["same-firmware", "same-problem"]);
  assert.equal(d.patterns.find((p) => p.kind === "same-firmware")!.title, "2 failing microphones on firmware 4.6.12 across 2 rooms");
  assert.equal(d.patterns.find((p) => p.kind === "same-problem")!.title, "Display problems in 2 rooms");
});

test("a same-problem group is not repeated when a model group already names the same rooms", async () => {
  const rally = [{ name: "Logitech Rally", device_type: "Camera", status: "Disconnected", firmware: "1.8.230" }];
  const rows = [row("a", "Available", "Warning"), row("b", "Available", "Warning")];
  const d = await diagnoseRooms(account(rows, { a: detail("a"), b: detail("b") }, { a: rally, b: rally }), NOW);
  assert.deepEqual(d.patterns.map((p) => p.kind), ["same-model"]);
});

test("an unreadable room is listed as could not be read and blocks the all-clear", async () => {
  const rows = [row("a", "Available", "Warning"), row("gone", "Offline", "Critical")];
  const d = await diagnoseRooms(account(rows, { a: detail("a") }, { a: ok }, { getRoomDevices: async (id) => { if (id === "gone") throw new Error("Zoom API 404"); return { devices: ok }; } }), NOW);
  const gone = d.rooms.find((r) => r.id === "gone")!;
  assert.notEqual(gone.couldNotCheck, 0);
  assert.equal(d.allClear, false);
  assert.match(d.summary, /\nCould not check:\n/);
  assert.ok(d.couldNotCheck.some((c) => c.startsWith("GONE: Room details: Zoom API 404")));
});

test("room list failure, empty account, unknown health: never an all-clear", async () => {
  const down = await diagnoseRooms(account([], {}, {}, { listRooms: async () => { throw new Error("Zoom rejected the token (401)."); } }), NOW);
  assert.equal(down.allClear, false);
  assert.match(down.summary, /^Could not read the room list/);
  const empty = await diagnoseRooms(account([], {}, {}), NOW);
  assert.equal(empty.allClear, false);
  assert.match(empty.summary, /no rooms to diagnose/);
  const odd = await diagnoseRooms(account([row("a", "Available", "Degraded")], {}, {}), NOW);
  assert.equal(odd.allClear, false);
  assert.match(odd.summary, /not an all-clear/);
});

test("all healthy is a real all-clear and diagnoses nothing", async () => {
  let detailCalls = 0;
  const d = await diagnoseRooms(account([row("a", "Available", "Healthy")], {}, {}, { getRoom: async () => { detailCalls++; return {}; } }), NOW);
  assert.equal(d.allClear, true);
  assert.equal(detailCalls, 0);
  assert.equal(d.summary, "The 1 room is healthy and not offline.");
});

test("the detail cap names the rest, and the room list is read only once", async () => {
  let listCalls = 0;
  const rows = ["a", "b", "c"].map((id) => row(id, "Available", "Warning"));
  const base = account(rows, { a: { id: "a", name: "A", issues: [] }, b: { id: "b", name: "B", issues: [] }, c: { id: "c", name: "C", issues: [] } }, { a: ok, b: ok, c: ok });
  const d = await diagnoseRooms({ ...base, listRooms: async () => { listCalls++; return { rooms: rows }; } }, NOW, 2);
  assert.equal(listCalls, 1, "status and health come from the listed row");
  assert.deepEqual(d.notDiagnosed, ["C"]);
  assert.match(d.summary, /1 more problem room not diagnosed in this call: C\./);
});

test("over MCP: read-only, plain text, structured result", async () => {
  const server = createServer({ client: new DemoZoomRoomsClient(), source: "demo" });
  const client = new Client({ name: "t", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(a), server.connect(b)]);
  const tool = (await client.listTools()).tools.find((t) => t.name === "diagnose_rooms");
  assert.equal(tool?.annotations?.readOnlyHint, true);
  assert.match(tool?.description ?? "", /demo data/);
  const r = (await client.callTool({ name: "diagnose_rooms", arguments: {} })) as any;
  assert.ok(!r.isError);
  assert.match(r.content[0].text, /^3 of 32 rooms need attention/);
  assert.equal(r.structuredContent.view, "rooms-diagnosis");
  assert.equal(r.structuredContent.source, "demo");
});

// Regressions from the adversarial review (2026-11-20).
const off = (id: string, location: unknown, last = "2026-03-28T09:20:00Z") => detail(id, { location, last_online: last });

test("review: rooms past the limit or unread are named in the no-shared-cause line", async () => {
  const rows = ["a", "b", "c"].map((id) => row(id, "Offline", "Critical"));
  const details = { a: off("a", floor4), b: off("b", floor4), c: off("c", floor4) };
  const d = await diagnoseRooms(account(rows, details, { a: ok, b: ok, c: ok }), NOW, 1);
  // Three rooms down on one floor, two past the limit: never "each problem looks local" (follow-up, 12/2).
  assert.match(d.summary, /No shared cause found among the 1 room diagnosed in what could be read, so work down the list\. 2 problem rooms could not be included \(2 past the limit\), so a shared cause involving them would not show here\./, d.summary);
  assert.doesNotMatch(d.summary, /looks local/, d.summary);
  // Codex review of 0ce4755: a room whose details could not be read, within the limit, does the same.
  const unread = await diagnoseRooms(account(rows, details, { a: ok, b: ok, c: ok }, { getRoom: async (id) => { if (id !== "a") throw new Error("Zoom API 500"); return details.a; } }), NOW);
  assert.match(unread.summary, /- B: Room details: Zoom API 500/, unread.summary);
  assert.match(unread.summary, /2 offline rooms have no full location/, unread.summary);
  assert.doesNotMatch(unread.summary, /looks local/, unread.summary);
});

test("review: a room listed twice counts once", async () => {
  const rows = [row("a", "Offline", "Critical"), row("a", "Offline", "Critical")];
  const d = await diagnoseRooms(account(rows, { a: off("a", floor4) }, { a: ok }), NOW);
  assert.equal(d.needAttention, 1);
  assert.deepEqual(d.patterns, []);
});

test("review: partial locations never group; case and spacing do not split a place; text and id locations work", async () => {
  const partial = await diagnoseRooms(account([row("a", "Offline", "Critical"), row("b", "Offline", "Critical")], { a: off("a", { floor: "2nd Floor" }), b: off("b", { floor: "2nd Floor" }) }, { a: ok, b: ok }), NOW);
  assert.deepEqual(partial.patterns, []);
  const cased = await diagnoseRooms(account([row("a", "Offline", "Critical"), row("b", "Offline", "Critical")], { a: off("a", { building: "HQ", floor: "2nd Floor" }), b: off("b", { building: "hq", floor: "2nd  floor" }) }, { a: ok, b: ok }), NOW);
  assert.equal(cased.patterns.length, 1);
  const text = await diagnoseRooms(account([row("a", "Offline", "Critical"), row("b", "Offline", "Critical")], { a: off("a", "HQ 2nd"), b: off("b", "HQ 2nd") }, { a: ok, b: ok }), NOW);
  assert.match(text.patterns[0]!.title, /offline on HQ 2nd/);
  const listId = await diagnoseRooms(account([{ ...row("a", "Offline", "Critical"), location_id: "L1" }, { ...row("b", "Offline", "Critical"), location_id: "L1" }], { a: off("a", {}), b: off("b", {}) }, { a: ok, b: ok }), NOW);
  assert.match(listId.patterns[0]!.title, /offline on L1/);
});

test("review: model groups need real failures, a real model name, matching firmware, and skip offline rooms", async () => {
  const two = (devA: any, devB: any, status = "Available", health = "Warning") =>
    diagnoseRooms(account([row("a", status, health), row("b", status, health)], { a: off("a", { building: "X", floor: "1" }), b: off("b", { building: "Y", floor: "2" }) }, { a: [devA], b: [devB] }), NOW);
  const rally = (extra: any) => ({ name: "Logitech Rally", device_type: "Camera", status: "Disconnected", ...extra });
  assert.doesNotMatch((await two(rally({ firmware: "1.0" }), rally({}))).patterns[0]!.title, /all on firmware/);
  assert.deepEqual((await two(rally({ status: "Updating" }), rally({ status: "Updating" }))).patterns, []);
  assert.ok(!(await two(rally({}), rally({}), "Offline", "Critical")).patterns.some((p) => p.kind === "same-model"));
  const cam1 = { name: "Camera 1", device_type: "Camera", status: "Offline", firmware: "1.0" };
  assert.ok(!(await two(cam1, { ...cam1, firmware: "9.9" })).patterns.some((p) => p.kind === "same-model"));
  const na = await two({ name: "Logitech Rally", device_type: "Camera", status: "Offline", firmware: "N/A" }, { name: "Poly Studio", device_type: "Camera", status: "Offline", firmware: "N/A" });
  assert.ok(!na.patterns.some((p) => p.kind === "same-firmware"));
  const cased = await two(rally({}), rally({ name: "logitech  rally" }));
  assert.deepEqual(cased.patterns.map((p) => p.kind), ["same-model"]);
});

test("review: two rooms with the same name are still two rooms", async () => {
  const rally = [{ name: "Logitech Rally", device_type: "Camera", status: "Disconnected" }];
  const rows = [{ ...row("1", "Available", "Warning"), name: "Huddle" }, { ...row("2", "Available", "Warning"), name: "Huddle" }];
  const d = await diagnoseRooms(account(rows, { 1: detail("1", { name: "Huddle" }), 2: detail("2", { name: "Huddle" }) }, { 1: rally, 2: rally }), NOW);
  assert.deepEqual(d.patterns[0]?.roomIds, ["1", "2"]);
});

test("review: 'Microsoft' and 'Michigan' are not microphones", async () => {
  const rows = [row("a", "Available", "Warning"), row("b", "Available", "Warning")];
  const details = { a: detail("a", { issues: [{ issue: "Microsoft Teams sign-in failed", severity: "warning" }] }), b: detail("b", { issues: [{ issue: "Michigan dial plan error", severity: "warning" }] }) };
  const d = await diagnoseRooms(account(rows, details, { a: ok, b: ok }), NOW);
  assert.deepEqual(d.patterns, []);
});

test("review: more pages, unreadable list entries, or an odd status block the all-clear", async () => {
  const healthy = row("a", "Available", "Healthy");
  const paged = await diagnoseRooms({ ...account([healthy], {}, {}), listRooms: async () => ({ rooms: [healthy], next_page_token: "abc" }) }, NOW);
  assert.equal(paged.allClear, false);
  assert.ok(paged.couldNotCheck.includes("Room list: Zoom has more pages of rooms than were read."));
  const junk = await diagnoseRooms(account([healthy, null, "x"], {}, {}), NOW);
  assert.equal(junk.allClear, false);
  assert.ok(junk.couldNotCheck.includes("Room list: 2 entries could not be read."));
  const odd = await diagnoseRooms(account([row("a", "Unknown", "Healthy")], {}, {}), NOW);
  assert.equal(odd.allClear, false);
});

test("review: grammar for one room", async () => {
  const d = await diagnoseRooms(account([row("a", "Available", "Warning")], { a: detail("a") }, { a: ok }), NOW);
  assert.match(d.summary, /^1 of 1 room needs attention\./);
});

test("documented device rows (device_hostname, device_firmware) still form a same-model group with their firmware", async () => {
  const cam = { device_hostname: "Logitech Rally", device_type: "Camera", status: "Disconnected", device_firmware: "1.4.3" };
  const r = await diagnoseRooms(account([row("a", "Available", "Warning"), row("b", "Available", "Warning")], { a: detail("a"), b: detail("b") }, { a: [cam], b: [cam] }), NOW);
  const p = r.patterns.find((x: any) => x.kind === "same-model");
  assert.ok(p, JSON.stringify(r.patterns));
  assert.match(p!.title, /Logitech Rally \(Camera\) failing in 2 rooms, all on firmware 1\.4\.3/);
});

// Codex review of b4974a8 (HIGH): Zoom's documented room list has no health field.
test("an Available room with no health field whose controller is Offline is diagnosed, not skipped", async () => {
  const rows = [{ id: "br", name: "Boardroom", status: "Available" }, { id: "q", name: "Quiet", status: "Available" }];
  const devs = { br: [{ name: "Zoom Rooms Controller", device_type: "Controller", status: "Offline" }], q: ok };
  const d = await diagnoseRooms(account(rows, { br: detail("br"), q: detail("q") }, devs), NOW);
  assert.equal(d.needAttention, 1, d.summary);
  assert.match(d.summary, /\(id br\): warning, 1 finding; first: Zoom Rooms Controller \(Controller\): Offline/);
  assert.doesNotMatch(d.summary, /\(id q\)/);
});

test("review: a critical room found by reading a no-health room is listed before warning rooms", async () => {
  const rows = [row("w1", "Available", "Warning"), { id: "nh", name: "NH", status: "Available" }];
  const devs = { w1: ok, nh: [{ name: "Rally", device_type: "Camera", status: "Offline" }] };
  const details = { w1: detail("w1", { issues: [{ issue: "Controller high CPU (92%)", severity: "warning" }] }), nh: detail("nh", { issues: [{ issue: "Camera disconnected", severity: "critical" }] }) };
  const d = await diagnoseRooms(account(rows, details, devs), NOW);
  assert.deepEqual(d.rooms.map((r) => r.id), ["nh", "w1"], d.summary);
});

test("review: a no-health room that could not be read says so; one read cleanly is not flagged", async () => {
  const rows = [{ id: "bad", name: "Bad", status: "Available" }, { id: "good", name: "Good", status: "Available" }];
  const d = await diagnoseRooms(account(rows, { good: detail("good") }, { good: ok }, { getRoomDevices: async (id) => { if (id === "bad") throw new Error("Zoom API 500"); return { devices: ok }; } }), NOW);
  const text = d.couldNotCheck.join(" | ");
  assert.match(text, /BAD|Bad/);
  assert.match(text, /could not be read/);
  assert.doesNotMatch(text, /GOOD: Zoom gives no health and/);
  assert.equal(d.allClear, false);
});

test("review: no-health rooms past the limit are counted as not read", async () => {
  const rows = ["a", "b", "c"].map((id) => ({ id, name: id, status: "Available" }));
  const d = await diagnoseRooms(account(rows, { a: detail("a"), b: detail("b"), c: detail("c") }, { a: ok, b: ok, c: ok }), NOW, 2);
  assert.match(d.couldNotCheck.join(" | "), /1 more room with no health from Zoom was not read/);
});

// Codex review of b4974a8 (MEDIUM, 11/25): two campuses with the same building and floor labels were one outage.
test("review: offline rooms with the same building and floor text but different location codes are not one outage", async () => {
  const rows = [row("a", "Offline", "Critical"), row("b", "Offline", "Critical")];
  const details = { a: detail("a", { location: floor4, location_id: "CAMPUS-1-F4" }), b: detail("b", { location: floor4, location_id: "CAMPUS-2-F4" }) };
  const d = await diagnoseRooms(account(rows, details, { a: ok, b: ok }), NOW);
  assert.ok(!d.patterns.some((p) => p.kind === "location-offline"), JSON.stringify(d.patterns.map((p) => p.title)));
  const same = { a: detail("a", { location: floor4, location_id: "F4" }), b: detail("b", { location: floor4, location_id: "F4" }) };
  const d2 = await diagnoseRooms(account(rows, same, { a: ok, b: ok }), NOW);
  assert.ok(d2.patterns.some((p) => p.kind === "location-offline"), JSON.stringify(d2.patterns.map((p) => p.title)));
});

test("review: rooms on two floors under one building code are not one floor's outage", async () => {
  const rows = [row("a", "Offline", "Critical"), row("b", "Offline", "Critical")];
  const details = { a: detail("a", { location: { building: "Building 1", floor: "2nd Floor" }, location_id: "BLDG" }), b: detail("b", { location: floor4, location_id: "BLDG" }) };
  const d = await diagnoseRooms(account(rows, details, { a: ok, b: ok }), NOW);
  assert.ok(!d.patterns.some((p) => p.kind === "location-offline"), JSON.stringify(d.patterns.map((p) => p.title)));
});

// Codex review of cdd6d8e (MEDIUM, diagnose-rooms.ts:291): failed device reads must not leave "each problem looks local".
test("review: when two problem rooms' device reads fail, the summary does not call each problem local", async () => {
  const rows = [row("a", "Available", "Warning"), row("b", "Available", "Warning"), row("c", "Available", "Healthy")];
  const details = { a: detail("a", floor4), b: detail("b", { building: "Building 2", floor: "1st Floor" }), c: detail("c") };
  const d = await diagnoseRooms(account(rows, details, {}, { getRoomDevices: async () => { throw new Error("Zoom API 500"); } }), NOW);
  assert.doesNotMatch(d.summary, /each problem looks local/, d.summary);
  assert.match(d.summary, /2 problem rooms' devices could not be read, so shared device causes here may leave out those rooms or be missed entirely\./, d.summary);
});

// Codex review of cdd6d8e (MEDIUM, diagnose-rooms.ts:244): an Offline room with only room_id.
test("review: an Offline room listed with only room_id is diagnosed by that id", async () => {
  const asked: string[] = [];
  const rows = [{ room_id: "z9", name: "Z9", status: "Offline", health: "Critical" }];
  const d = await diagnoseRooms(account(rows, { z9: detail("z9") }, { z9: ok }, { getRoom: async (id) => (asked.push(id), detail(id)) }), NOW);
  assert.ok(asked.includes("z9"), JSON.stringify(asked));
  assert.ok(!asked.includes(""), JSON.stringify(asked));
  assert.equal(d.rooms.length, 1);
  assert.equal(d.rooms[0]!.id, "z9");
  assert.notEqual(d.rooms[0]!.level, "could_not_check");
});

// Codex review (11/27, diagnose-rooms.ts:344): a shared cause found plus an unreadable device entry must not then say a
// shared device cause "would not show": it says another could be missed.
test("a found shared camera cause and a malformed device entry do not contradict each other", async () => {
  const rally = (status: string) => [{ name: "Logitech Rally", device_type: "Camera", status, firmware: "1.8.230" }, 42];
  const rows = [row("a", "Available", "Warning"), row("b", "Available", "Warning")];
  const d = await diagnoseRooms(account(rows, { a: detail("a"), b: detail("b") }, { a: rally("Offline") as any[], b: rally("Offline") as any[] }), NOW);
  assert.deepEqual(d.patterns.map((p) => p.kind), ["same-model"], d.summary);
  assert.match(d.summary, /so shared device causes here may leave out those rooms or be missed entirely\./);
});

// Codex review (11/27, diagnose-rooms.ts:359): two offline rooms with no known location cannot be grouped, so the
// summary never says each problem looks local.
test("two offline rooms with no known location are not called local", async () => {
  const rows = [{ id: "a", name: "A", status: "Offline", health: "Critical" }, { id: "b", name: "B", status: "Offline", health: "Critical" }];
  const d = await diagnoseRooms(account(rows, {}, { a: ok, b: ok }), NOW);
  assert.doesNotMatch(d.summary, /each problem looks local/, d.summary);
  assert.match(d.summary, /2 offline rooms have no full location \(building and floor, or a Zoom location code\), so a shared outage involving them would not show here/);
});

test("one offline room with no known location still reads as local", async () => {
  const rows = [{ id: "a", name: "A", status: "Offline", health: "Critical" }, row("b", "Available", "Warning")];
  // A's profile is read and has no location; a failed read would rightly keep "looks local" off (Codex, b47518f).
  const d = await diagnoseRooms(account(rows, { a: detail("a"), b: detail("b") }, { a: ok, b: ok }), NOW);
  assert.doesNotMatch(d.summary, /no known location/, d.summary);
  assert.match(d.summary, /each problem looks local/, d.summary);
});

// Sonnet review (11/30): an outage pattern is not a device cause, so the unread-devices note never says "another".
test("an outage pattern plus unreadable devices says a shared device cause, not another", async () => {
  const rows = [{ id: "a", name: "A", status: "Offline", health: "Critical" }, { id: "b", name: "B", status: "Offline", health: "Critical" }, row("c", "Available", "Warning")];
  const details = { a: detail("a", { location: floor4 }), b: detail("b", { location: floor4 }), c: detail("c") };
  const d = await diagnoseRooms(account(rows, details, { a: ok, b: ok }, { getRoomDevices: async (id) => { if (id === "c") throw new Error("Zoom API 500"); return { devices: ok }; } }), NOW);
  assert.deepEqual(d.patterns.map((p) => p.kind), ["location-offline"], d.summary);
  assert.match(d.summary, /so shared device causes here may leave out that room or be missed entirely\./);
});

// Codex review of cb62648 (11/30).
test("high CPU in two rooms plus unreadable devices is not called a device cause", async () => {
  const cpu = { issues: [{ issue: "High CPU (92%)", severity: "warning" }] };
  const rows = [row("a", "Available", "Warning"), row("b", "Available", "Warning"), row("c", "Available", "Warning")];
  const d = await diagnoseRooms(account(rows, { a: detail("a", cpu), b: detail("b", cpu), c: detail("c") }, { a: ok, b: ok }, { getRoomDevices: async (id) => { if (id === "c") throw new Error("Zoom API 500"); return { devices: ok }; } }), NOW);
  assert.ok(d.patterns.length > 0 && d.patterns.every((p) => p.kind === "same-problem"), d.summary);
  assert.match(d.summary, /so shared device causes here may leave out that room or be missed entirely\./, d.summary);
});

test("one placeless offline room beside one placed offline room is not called local", async () => {
  const rows = [{ id: "a", name: "A", status: "Offline", health: "Critical" }, { id: "b", name: "B", status: "Offline", health: "Critical" }];
  const d = await diagnoseRooms(account(rows, { b: detail("b", { location: floor4 }) }, { a: ok, b: ok }), NOW);
  assert.doesNotMatch(d.summary, /each problem looks local/, d.summary);
  assert.match(d.summary, /1 offline room has no full location \(building and floor, or a Zoom location code\), so a shared outage involving it would not show here/);
});

// Sonnet review of da44dfd (11/30): cameras of different models failing in two rooms are a device cause too.
test("a camera problem group across models plus unreadable devices says the cause could involve them", async () => {
  const cam = (name: string) => [{ name, device_type: "Camera", status: "Offline", firmware: name === "Poly Studio" ? "4.2" : "1.0" }];
  const rows = [row("a", "Available", "Warning"), row("b", "Available", "Warning"), row("c", "Available", "Warning")];
  const d = await diagnoseRooms(account(rows, { a: detail("a"), b: detail("b"), c: detail("c") }, { a: cam("Logitech Rally"), b: cam("Poly Studio") }, { getRoomDevices: async (id) => { if (id === "c") throw new Error("Zoom API 500"); return { devices: id === "a" ? cam("Logitech Rally") : cam("Poly Studio") }; } }), NOW);
  assert.deepEqual(d.patterns.map((p) => p.kind), ["same-problem"], d.summary);
  assert.match(d.summary, /so shared device causes here may leave out that room or be missed entirely\./);
});

// Codex review of f66a839 (11/30).
test("controller high CPU in two rooms is computer load, not a device cause", async () => {
  const cpu = { issues: [{ issue: "Controller high CPU (92%)", severity: "warning" }] };
  const rows = [row("a", "Available", "Warning"), row("b", "Available", "Warning"), row("c", "Available", "Warning")];
  const d = await diagnoseRooms(account(rows, { a: detail("a", cpu), b: detail("b", cpu), c: detail("c") }, {}, { getRoomDevices: async (id) => { if (id === "c") throw new Error("Zoom API 500"); return { devices: ok }; } }), NOW);
  assert.ok(d.patterns.length > 0, d.summary);
  assert.match(d.summary, /so shared device causes here may leave out that room or be missed entirely\./, d.summary);
});

test("an unread device row in a room already in the camera group is not told it could join it", async () => {
  const rally = [{ name: "Logitech Rally", device_type: "Camera", status: "Offline", firmware: "1.8.230" }];
  const rows = [row("a", "Available", "Warning"), row("b", "Available", "Warning")];
  const d = await diagnoseRooms(account(rows, { a: detail("a"), b: detail("b") }, { a: [...rally, 42] as any[], b: rally }), NOW);
  assert.ok(d.patterns.some((p) => p.kind === "same-model"), d.summary);
  assert.match(d.summary, /so shared device causes here may leave out that room or be missed entirely\./);
});

// Sonnet review of a947e1a (11/30): a room named "Memory Lab" does not make a camera group computer load.
test("a room's name never makes a camera group read as computer load", async () => {
  const cam = (name: string, fw: string) => [{ name, device_type: "Camera", status: "Offline", firmware: fw }];
  const rows = [{ id: "a", name: "Memory Lab", status: "Available", health: "Warning" }, row("b", "Available", "Warning"), row("c", "Available", "Warning")];
  const d = await diagnoseRooms(account(rows, { a: detail("a", { name: "Memory Lab" }), b: detail("b"), c: detail("c") }, {}, { getRoomDevices: async (id) => { if (id === "c") throw new Error("Zoom API 500"); return { devices: id === "a" ? cam("Logitech Rally", "1.0") : cam("Poly Studio", "4.2") }; } }), NOW);
  assert.deepEqual(d.patterns.map((p) => p.kind), ["same-problem"], d.summary);
  assert.match(d.summary, /so shared device causes here may leave out that room or be missed entirely\./, d.summary);
});

// Codex review of fe2cda7 (11/30): a camera model named "Memory Camera" changes nothing (the note no longer classifies).
test("a camera model with Memory in its name still gets the neutral unread-devices note", async () => {
  const cam = (name: string, fw: string) => [{ name, device_type: "Camera", status: "Offline", firmware: fw }];
  const rows = [row("a", "Available", "Warning"), row("b", "Available", "Warning"), row("c", "Available", "Warning")];
  const d = await diagnoseRooms(account(rows, { a: detail("a"), b: detail("b"), c: detail("c") }, {}, { getRoomDevices: async (id) => { if (id === "c") throw new Error("Zoom API 500"); return { devices: id === "a" ? cam("Memory Camera", "1.0") : cam("Poly Studio", "4.2") }; } }), NOW);
  assert.ok(d.patterns.length > 0, d.summary);
  assert.match(d.summary, /1 problem room's devices could not be read, so shared device causes here may leave out that room or be missed entirely\./);
});

test("a malformed object id never crashes diagnose_rooms", async () => {
  const rows = [{ id: { toString: null }, name: "Odd", status: "Available", health: "Healthy" }, row("b", "Offline", "Critical")];
  const d = await diagnoseRooms(account(rows, { b: detail("b") }, { b: ok }), NOW);
  assert.equal(d.needAttention, 1, d.summary);
});

// Follow-up diagnose-rooms.ts:354 (12/2): with problem rooms past the limit or unread, "looks local" is never said.
test("problem rooms past the limit keep the summary from calling each problem local", async () => {
  const rows = [{ id: "a", name: "A", status: "Offline", health: "Critical" }, ...Array.from({ length: 3 }, (_, i) => ({ id: `o${i}`, name: `O${i}`, status: "Offline", health: "Critical" }))];
  const details = Object.fromEntries(rows.map((r, i) => [r.id, detail(r.id, i ? { location: { building: "HQ", floor: `${i}F` } } : {})]));
  const d = await diagnoseRooms(account(rows, details, { a: ok }), NOW, 1);
  assert.doesNotMatch(d.summary, /each problem looks local/, d.summary);
  assert.match(d.summary, /No shared cause found among the 1 room diagnosed in what could be read, so work down the list\./, d.summary);
  assert.match(d.summary, /3 problem rooms could not be included \(3 past the limit\)/, d.summary);
  // With every problem room diagnosed, a lone placeless outage still reads as local.
  const all = await diagnoseRooms(account(rows.slice(0, 1), details, { a: ok }), NOW, 1);
  assert.match(all.summary, /each problem looks local/, all.summary);
});

// Codex review of 0ce4755: a room with no health left unread past the limit keeps "looks local" from being said.
test("an unread room with no health keeps the summary from calling each problem local", async () => {
  const rows = [{ id: "a", name: "A", status: "Offline", health: "Critical" }, { id: "q", name: "Q", status: "Available" }];
  const d = await diagnoseRooms(account(rows, { a: detail("a"), q: detail("q") }, { a: ok, q: ok }), NOW, 1);
  assert.match(d.summary, /not read \(past the limit/, d.summary);
  assert.doesNotMatch(d.summary, /each problem looks local/, d.summary);
});

// Codex review of 9a60238: a failed probe of a room with no health, and a partial room list, each keep "looks local" off.
test("a failed probe or a partial room list keeps the summary from calling each problem local", async () => {
  const rows = [{ id: "a", name: "A", status: "Offline", health: "Critical" }, { id: "q", name: "Q", status: "Available" }];
  const failQ = { getRoom: async (id: string) => { if (id === "q") throw new Error("Zoom API 500"); return detail(id); } };
  const d = await diagnoseRooms(account(rows, { a: detail("a") }, { a: ok, q: ok }, failQ), NOW);
  assert.match(d.summary, /Q: Zoom gives no health and/, d.summary);
  assert.doesNotMatch(d.summary, /each problem looks local/, d.summary);
  const one = [rows[0]];
  const paged = await diagnoseRooms(account(one, { a: detail("a") }, { a: ok }, { listRooms: async () => ({ rooms: one, next_page_token: "more" }) }), NOW);
  assert.match(paged.summary, /Zoom has more pages of rooms than were read/, paged.summary);
  assert.doesNotMatch(paged.summary, /each problem looks local/, paged.summary);
  // The same lone room on a complete list still reads as local.
  const whole = await diagnoseRooms(account(one, { a: detail("a") }, { a: ok }), NOW);
  assert.match(whole.summary, /each problem looks local/, whole.summary);
});

// Codex review of b47518f: a null list entry, a Pending room with no health, or unread alerts keep "looks local" off.
test("anything not read keeps the summary from calling each problem local", async () => {
  const a = { id: "a", name: "A", status: "Offline", health: "Critical" };
  const nul = await diagnoseRooms(account([a], { a: detail("a") }, { a: ok }, { listRooms: async () => ({ rooms: [a, null] }) }), NOW);
  assert.match(nul.summary, /1 entry could not be read/, nul.summary);
  assert.doesNotMatch(nul.summary, /each problem looks local/, nul.summary);
  const pending = await diagnoseRooms(account([a, { id: "p", name: "P", status: "Pending" }], { a: detail("a"), p: detail("p") }, { a: ok, p: ok }), NOW);
  assert.doesNotMatch(pending.summary, /each problem looks local/, pending.summary);
});

// Codex review of e602f38: an empty profile, or one with no issues list, keeps "looks local" off and says why.
test("an offline room with an empty profile or no issues list is not called local", async () => {
  const a = { id: "a", name: "A", status: "Offline", health: "Critical" };
  const empty = await diagnoseRooms(account([a], {}, { a: ok }, { getRoom: async () => null as any }), NOW);
  assert.match(empty.summary, /A: Room details: Zoom answered with no room profile, so its open issues could not be read/, empty.summary);
  assert.doesNotMatch(empty.summary, /location could not be read/, empty.summary);
  assert.match(empty.summary, /location come from the room list where it has them/, empty.summary);
  // Codex review of f028eab: with a null profile, a location on the list row still groups two outages.
  const two = [{ ...a, location_id: "floor-4" }, { id: "b", name: "B", status: "Offline", health: "Critical", location_id: "floor-4" }];
  const grouped = await diagnoseRooms(account(two, {}, { a: ok, b: ok }, { getRoom: async () => null as any }), NOW);
  assert.equal(grouped.patterns[0]?.kind, "location-offline", grouped.summary);
  assert.doesNotMatch(empty.summary, /each problem looks local/, empty.summary);
  const noIssues = await diagnoseRooms(account([a], {}, { a: ok }, { getRoom: async (id: string) => ({ id, name: "A" }) }), NOW);
  assert.match(noIssues.summary, /A: Open issues: the room detail has no issues list/, noIssues.summary);
  assert.doesNotMatch(noIssues.summary, /each problem looks local/, noIssues.summary);
});

// Triage order (Muse assignment, 12/9): rooms with something offline first, then other faults, then rooms whose data
// could not be read; each with its first check; healthy rooms as a count; never an all-clear with data unread.
test("rooms are triaged: offline devices first, then faults, then rooms that could not be read, each with a first check", async () => {
  const rows = [row("crit", "Available", "Critical"), row("mic", "Available", "Warning"), row("gone", "Offline", "Critical"), row("unread", "Available", "Critical"), row("fine1", "Available", "Healthy"), row("fine2", "In Meeting", "Healthy")];
  const details = {
    crit: detail("crit", { issues: [{ issue: "Controller high CPU (97%)", severity: "critical" }] }),
    mic: detail("mic"),
    gone: detail("gone"),
  };
  const devices = { crit: ok, mic: [...ok, { name: "Shure MXA920", device_type: "Microphone", status: "Offline", firmware: "4.6" }], gone: ok };
  const d = await diagnoseRooms(account(rows, details, devices), NOW);
  assert.deepEqual(d.rooms.map((r) => [r.id, r.triage]), [["gone", "offline"], ["mic", "offline"], ["crit", "faulted"], ["unread", "unread"]]);
  // Every room has a first check, the unread one too (open it in the Zoom admin portal).
  for (const r of d.rooms) assert.ok(r.firstCheck && r.firstCheck.length > 10, `${r.id}: ${r.firstCheck}`);
  const lines = d.summary.split("\n").filter((l) => /^- [A-Z]+, location not reported \(id /.test(l));
  assert.deepEqual(lines.map((l) => l.match(/\(id (\w+)\)/)![1]), ["gone", "mic", "crit", "unread"]);
  assert.match(lines[0]!, /^- GONE, location not reported \(id gone\): critical, .*; check first: /);
  assert.match(d.summary, /Offline \(the room computer or a device\):\n- GONE[\s\S]*Other faults:\n- CRIT[\s\S]*Could not be read:\n- UNREAD/);
  assert.match(lines[2]!, /^- CRIT, location not reported \(id crit\): critical, .*; check first: /);
  assert.match(lines[3]!, /^- UNREAD, location not reported \(id unread\): .*could not be read/);
  assert.match(d.summary, /2 other rooms report no problem \(not listed\)\./);
  assert.equal(d.allClear, false);
});

test("triage with partial data: an unread room is listed last and the answer is never an all-clear", async () => {
  const rows = [row("unread", "Available", "Warning"), row("fine", "Available", "Healthy")];
  const d = await diagnoseRooms(account(rows, {}, {}), NOW);
  assert.deepEqual(d.rooms.map((r) => [r.id, r.triage]), [["unread", "unread"]]);
  assert.equal(d.allClear, false);
  assert.doesNotMatch(d.summary, /healthy and none is offline|all-clear\./i);
  assert.match(d.summary, /1 other room reports no problem \(not listed\)\./);
});

// Sonnet review of b6ad4f3.
test("review: rooms that could not be fully read are never counted as reporting no problem", async () => {
  const nh = (id: string) => ({ id, name: id.toUpperCase(), status: "Available" });
  const rows = [row("p", "Offline", "Critical"), nh("nh1"), nh("nh2")];
  const d = await diagnoseRooms(account(rows, { p: detail("p") }, { p: ok }), NOW, 2);
  // nh1 was probed and could not be read; nh2 was past the limit: neither is "no problem".
  assert.doesNotMatch(d.summary, /other rooms? reports? no problem/, d.summary);
});

test("review: an offline room's first check is for what is offline, not a critical finding that sorts first", async () => {
  const rows = [row("u", "Available", "Critical")];
  const d = await diagnoseRooms(account(rows, {}, { u: [...ok, { name: "Rally", device_type: "Camera", status: "Offline", firmware: "1.8" }] }), NOW);
  const r = d.rooms[0]!;
  assert.equal(r.triage, "offline");
  assert.doesNotMatch(r.firstCheck ?? "", /admin portal and read its full alert/, r.firstCheck ?? "");
  // One starting point: the line names the camera, and its check is the camera's (Codex review of 80080f4).
  assert.equal(r.top, "Rally (Camera): Offline");
  assert.match(r.firstCheck ?? "", /camera/i, r.firstCheck ?? "");
});

test("review: with a partial room list the healthy count is a floor", async () => {
  const rows = [row("p", "Offline", "Critical"), row("fine", "Available", "Healthy")];
  const d = await diagnoseRooms(account(rows, { p: detail("p") }, { p: ok }, { listRooms: async () => ({ rooms: rows, next_page_token: "x" }) }), NOW);
  assert.match(d.summary, /At least 1 other room reports no problem \(not listed\); Zoom has more rooms than were read\./, d.summary);
});

// Codex review of 80080f4.
test("review: a disconnected-device alert is offline even when the device list could not be read", async () => {
  const rows = [row("a", "Available", "Critical")];
  const d = await diagnoseRooms(account(rows, { a: detail("a", { issues: [{ issue: "USB camera disconnected", severity: "critical" }] }) }, {}, { getRoomDevices: async () => { throw new Error("Zoom API 500"); } }), NOW);
  assert.equal(d.rooms[0]!.triage, "offline");
  assert.match(d.rooms[0]!.top ?? "", /disconnected/i);
});

test("review: a device fault read despite a failed profile stays a fault, not unread", async () => {
  const rows = [row("a", "Available", "Warning")];
  const d = await diagnoseRooms(account(rows, {}, { a: [...ok, { name: "Rally", device_type: "Camera", status: "Error", firmware: "1.8" }] }), NOW);
  assert.equal(d.rooms[0]!.triage, "faulted", JSON.stringify(d.rooms[0]));
});

test("review: within a group, rooms go by their own reading's severity, not the list's order", async () => {
  // Both listed Warning; the second one's reading has a critical alert, so it comes first.
  const rows = [row("mild", "Available", "Warning"), row("severe", "Available", "Warning")];
  const details = {
    mild: detail("mild", { issues: [{ issue: "Controller high CPU (90%)", severity: "warning" }] }),
    severe: detail("severe", { issues: [{ issue: "Controller high CPU (99%)", severity: "critical" }] }),
  };
  const d = await diagnoseRooms(account(rows, details, { mild: ok, severe: ok }), NOW);
  assert.deepEqual(d.rooms.map((r) => [r.id, r.level]), [["severe", "critical"], ["mild", "warning"]]);
});

// Codex review of 364a1e3.
test("review: a device named 'Offline ...' in Error is a fault, and 'not  connected' (two spaces) is offline", async () => {
  const rows = [row("a", "Available", "Warning"), row("b", "Available", "Warning")];
  const details = { a: detail("a"), b: detail("b", { issues: [{ issue: "USB camera not  connected", severity: "warning" }] }) };
  const d = await diagnoseRooms(account(rows, details, { a: [...ok, { name: "Offline Studio", device_type: "Camera", status: "Error", firmware: "1" }], b: ok }), NOW);
  assert.deepEqual(d.rooms.map((r) => [r.id, r.triage]), [["b", "offline"], ["a", "faulted"]]);
});

test("review: at one level, a room whose computer is offline goes first in the offline group", async () => {
  const rows = [row("cam", "Available", "Critical"), row("pc", "Available", "Warning")];
  const details = {
    cam: detail("cam", { issues: [{ issue: "USB camera disconnected", severity: "critical" }] }),
    pc: detail("pc", { status: "Offline", health: "Critical" }),
  };
  const d = await diagnoseRooms(account(rows, details, { cam: ok, pc: ok }), NOW);
  assert.deepEqual(d.rooms.map((r) => [r.id, r.level, r.top]), [["pc", "critical", "Room computer offline"], ["cam", "critical", "USB camera disconnected"]]);
});

// Location on the triage lines (Muse assignment, 12/10): each problem room shows its building and floor next to its name,
// or "location not reported"; order and wording otherwise unchanged.
test("triage lines show each room's building and floor, or say location not reported", async () => {
  const rows = [
    row("gone", "Offline", "Critical"),
    row("mic", "Available", "Warning"),
    { ...row("crit", "Available", "Critical"), location_id: "f2" },
  ];
  const details = {
    gone: detail("gone", { location: floor4 }),
    mic: detail("mic"),
    crit: detail("crit", { issues: [{ issue: "Controller high CPU (97%)", severity: "critical" }] }),
  };
  const devices = { gone: ok, mic: [...ok, { name: "Shure MXA920", device_type: "Microphone", status: "Offline", firmware: "4.6" }], crit: ok };
  const tree = { locations: [{ id: "b1", name: "Building 1", type: "building", parent_location_id: "" }, { id: "f2", name: "2nd Floor", type: "floor", parent_location_id: "b1" }] };
  const d = await diagnoseRooms(account(rows, details, devices, { listLocations: async () => tree }), NOW);
  assert.deepEqual(d.rooms.map((r) => [r.id, r.where]), [["gone", "Building 1, 4th Floor"], ["mic", null], ["crit", "Building 1, 2nd Floor"]]);
  assert.match(d.summary, /^- GONE, Building 1, 4th Floor \(id gone\): critical/m);
  assert.match(d.summary, /^- MIC, location not reported \(id mic\): warning/m);
  assert.match(d.summary, /^- CRIT, Building 1, 2nd Floor \(id crit\): critical/m);
});

test("a room whose details could not be read still shows its place from the room list", async () => {
  const rows = [{ ...row("unread", "Available", "Critical"), location_id: "f2" }, row("lost", "Offline", "Critical")];
  const tree = { locations: [{ id: "b1", name: "Building 1", type: "building", parent_location_id: "" }, { id: "f2", name: "2nd Floor", type: "floor", parent_location_id: "b1" }] };
  const d = await diagnoseRooms(account(rows, {}, {}, { listLocations: async () => tree, getRoomDevices: async () => { throw new Error("Zoom API 500"); } }), NOW);
  const byId = Object.fromEntries(d.rooms.map((r) => [r.id, r]));
  assert.equal(byId.unread!.where, "Building 1, 2nd Floor");
  assert.equal(byId.lost!.where, null);
  assert.match(d.summary, /^- UNREAD, Building 1, 2nd Floor \(id unread\): /m);
  assert.match(d.summary, /^- LOST, location not reported \(id lost\): /m);
  assert.equal(d.allClear, false);
});

// Sonnet review of 9063986 (12/10).
test("triage: a building or floor alone is said as partial, a list place that differs is said too, newlines are flattened", async () => {
  const rows = [row("a", "Offline", "Critical"), row("b", "Offline", "Critical"), { ...row("c", "Offline", "Critical"), location_id: "f2" }, row("d", "Offline", "Critical")];
  const details = {
    a: detail("a", { location: { building: "Building 1" } }),
    b: detail("b", { location: { floor: "2nd Floor" } }),
    c: detail("c", { location: floor4 }),
    d: detail("d", { name: "D\nFake: line", location: { building: "Building 1", floor: "3rd\nFloor" } }),
  };
  const tree = { locations: [{ id: "b1", name: "Building 1", type: "building", parent_location_id: "" }, { id: "f2", name: "2nd Floor", type: "floor", parent_location_id: "b1" }] };
  const d = await diagnoseRooms(account(rows, details, { a: ok, b: ok, c: ok, d: ok }, { listLocations: async () => tree }), NOW);
  assert.match(d.summary, /^- A, Building 1, floor not reported \(id a\): /m);
  assert.match(d.summary, /^- B, 2nd Floor, building not reported \(id b\): /m);
  assert.match(d.summary, /^- C, Building 1, 4th Floor \(the room list says Building 1, 2nd Floor\) \(id c\): /m);
  assert.match(d.summary, /^- D Fake: line, Building 1, 3rd Floor \(id d\): /m);
});

// Codex review of 3b3df9f (12/10).
test("triage: a room-list code for the whole building agrees with the profile's floor; a floor-only profile shows the code's place", async () => {
  const rows = [{ ...row("a", "Offline", "Critical"), location_id: "b1" }, { ...row("b", "Offline", "Critical"), location_id: "b1" }];
  const details = { a: detail("a", { location: floor4 }), b: detail("b", { location: { floor: "4th Floor" }, location_id: "b1" }) };
  const tree = { locations: [{ id: "b1", name: "Building 1", type: "building", parent_location_id: "" }] };
  const d = await diagnoseRooms(account(rows, details, { a: ok, b: ok }, { listLocations: async () => tree }), NOW);
  assert.match(d.summary, /^- A, Building 1, 4th Floor \(id a\): /m);
  // A floor-only profile under a building code shows the code's place, never a floor that could merge two rooms' titles.
  assert.match(d.summary, /^- B, Building 1 \(id b\): /m);
});

// Codex review of d9179bd (12/10).
test("two offline rooms on one building code with floor-only profiles are never titled as one floor", async () => {
  const rows = [{ ...row("a", "Offline", "Critical"), location_id: "hq" }, { ...row("b", "Offline", "Critical"), location_id: "hq" }];
  const details = { a: detail("a", { location: { floor: "2nd Floor" }, location_id: "hq" }), b: detail("b", { location: { floor: "4th Floor" }, location_id: "hq" }) };
  const tree = { locations: [{ id: "hq", name: "HQ", type: "building", parent_location_id: "" }] };
  const d = await diagnoseRooms(account(rows, details, { a: ok, b: ok }, { listLocations: async () => tree }), NOW);
  assert.doesNotMatch(d.summary, /2nd Floor|4th Floor/);
  // The shared outage is still found, titled by the building code's place (Codex review of 0670e7c).
  assert.equal(d.patterns[0]?.kind, "location-offline");
  assert.match(d.patterns[0]!.title, /offline on HQ\b/);
});
