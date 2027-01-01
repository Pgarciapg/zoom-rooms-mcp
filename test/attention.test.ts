import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { roomsNeedingAttention, nextStep } from "../src/attention.ts";
import { DemoZoomRoomsClient, type ZoomRoomsClient } from "../src/client.ts";
import { createServer } from "../src/server.ts";

const demo = () => new DemoZoomRoomsClient();
const withRooms = (rooms: any[], overrides: Partial<ZoomRoomsClient> = {}): ZoomRoomsClient => ({
  listRooms: async () => ({ rooms }),
  getRoom: async (id) => ({ id, issues: [] }),
  getRoomDevices: async () => ({ devices: [] }),
  ...overrides,
});

test("demo: 3 of 32 rooms, critical first, each with issues, failing devices and a next step", async () => {
  // A fixed clock, so the age is pinned (the demo's sample times are from March 2026).
  const a = await roomsNeedingAttention(demo(), undefined, Date.parse("2026-03-30T09:20:00Z"));
  assert.equal(a.total, 32);
  assert.equal(a.needAttention, 3);
  assert.deepEqual(a.counts, { critical: 1, warning: 2 });
  assert.deepEqual(a.rooms.map((r) => [r.level, r.name]), [["critical", "Conference 4B"], ["warning", "Room 212"], ["warning", "Boardroom East"]]);
  assert.deepEqual(a.rooms[0]!.devices, ["Logitech Rally (Camera): Disconnected"]);
  assert.match(a.rooms[0]!.next, /^The room computer is offline \(last online 2026-03-28T09:20:00Z, about 2 days ago\).*Then: Reseat the camera/);
  assert.match(a.rooms[2]!.next, /microphone's network or PoE/);
  assert.equal(a.allClear, false);
  assert.match(a.summary, /^3 of 32 rooms need attention: 1 critical, 2 warning\./);
});

test("all healthy reads as a real all-clear", async () => {
  const a = await roomsNeedingAttention(withRooms([{ id: "a", name: "A", status: "Available", health: "Healthy" }, { id: "b", name: "B", status: "In Meeting", health: "Healthy" }]));
  assert.equal(a.allClear, true);
  assert.equal(a.summary, "All 2 rooms are healthy and none is offline.");
});

test("rooms in a meeting are flagged so nobody walks in mid-call", async () => {
  const a = await roomsNeedingAttention(withRooms([{ id: "m", name: "Meet", status: "In Meeting", health: "Warning" }]));
  assert.equal(a.rooms[0]!.inMeeting, true);
  assert.match(a.summary, /in a meeting right now \(fix after it ends\)/);
});

test("could not read: a failing room detail or an unknown health is never an all-clear", async () => {
  const unreadable = await roomsNeedingAttention(withRooms([{ id: "x", name: "X", status: "Available", health: "Warning" }], { getRoomDevices: async () => { throw new Error("Zoom API 429: rate limited"); } }));
  assert.deepEqual(unreadable.couldNotCheck, ["X devices: Zoom API 429: rate limited"]);
  assert.equal(unreadable.allClear, false);
  const odd = await roomsNeedingAttention(withRooms([{ id: "y", name: "Y", status: "Available", health: "" }]));
  assert.equal(odd.allClear, false);
  assert.match(odd.summary, /not an all-clear/);
  const down = await roomsNeedingAttention(withRooms([], { listRooms: async () => { throw new Error("Zoom rejected the token (401)."); } }));
  assert.match(down.summary, /^Could not read the room list: Zoom rejected the token \(401\)\./);
  assert.equal(down.allClear, false);
});

test("offline beats warning, and offline rooms lead within critical; the detail cap names the rest", async () => {
  const rooms = [
    { id: "w", name: "W", status: "Available", health: "Warning" },
    { id: "c", name: "C", status: "Available", health: "Critical" },
    { id: "o", name: "O", status: "Offline", health: "Healthy" },
  ];
  const a = await roomsNeedingAttention(withRooms(rooms), 2);
  assert.deepEqual(a.rooms.map((r) => r.name), ["O", "C"]);
  assert.match(a.summary, /1 more problem room not read in detail: W\./);
});

test("next steps: specific device rules, generic fallback", () => {
  const base = { status: "Available", lastOnline: null, devices: [] as string[] };
  assert.match(nextStep({ ...base, issues: [{ issue: "Controller high CPU (92%)", severity: "warning", since: null }] }), /Restart the controller/);
  assert.match(nextStep({ ...base, issues: [{ issue: "Something odd", severity: "warning", since: null }] }), /Zoom admin portal/);
});

test("over MCP: plain-English text, structured rooms, read-only", async () => {
  const server = createServer({ client: demo(), source: "demo" });
  const client = new Client({ name: "t", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(a), server.connect(b)]);
  const tool = (await client.listTools()).tools.find((t) => t.name === "get_rooms_needing_attention");
  assert.equal(tool?.annotations?.readOnlyHint, true);
  const r = (await client.callTool({ name: "get_rooms_needing_attention", arguments: {} })) as any;
  assert.match(r.content[0].text, /^3 of 32 rooms need attention/);
  assert.equal(r.structuredContent.source, "demo");
  assert.equal(r.structuredContent.rooms.length, 3);
});

// Codex review of 8cbfc99 (HIGH): Zoom's documented room list has no health field.
test("an Available room with no health field and an offline controller is read and listed", async () => {
  const client: any = {
    listRooms: async () => ({ rooms: [{ id: "b", name: "Board", status: "Available" }, { id: "q", name: "Quiet", status: "Available" }] }),
    getRoom: async (id: string) => ({ id, basic: { name: id } }),
    getRoomDevices: async (id: string) => ({ devices: [{ device_hostname: `${id}-ctl`, device_type: "Controller", status: id === "b" ? "Offline" : "Online" }] }),
  };
  const a = await roomsNeedingAttention(client);
  assert.deepEqual(a.rooms.map((r) => r.name), ["Board"], a.summary);
  assert.match(a.summary, /b-ctl \(Controller\): Offline/);
  assert.equal(a.needAttention, 1);
  assert.equal(a.allClear, false);
});

// Codex review of 2942407 (MEDIUM, attention.ts:123): one room on two pages is one room.
test("review: a room listed twice counts once, keeping its worse row", async () => {
  const client = {
    listRooms: async () => ({ rooms: [{ id: "a", name: "A", status: "Offline", health: "Critical" }, { id: "a", name: "A", status: "Offline", health: "Critical" }, { id: "b", name: "B", status: "Available", health: "Healthy" }] }),
    getRoom: async (id: string) => ({ id, issues: [] }),
    getRoomDevices: async () => ({ devices: [{ name: "C", device_type: "Controller", status: "Online" }] }),
  } as any;
  const d = await roomsNeedingAttention(client, 15, Date.parse("2026-11-27T15:00:00Z"));
  assert.equal(d.total, 2);
  assert.equal(d.needAttention, 1);
  assert.ok(d.couldNotCheck.some((n: string) => /room id a appeared twice/.test(n)), JSON.stringify(d.couldNotCheck));
});

test("review: a null row in the room list is noted and skipped, never a crash", async () => {
  const client = {
    listRooms: async () => ({ rooms: [null, { id: "b", name: "B", status: "Offline", health: "Critical" }] }),
    getRoom: async (id: string) => ({ id, issues: [] }),
    getRoomDevices: async () => ({ devices: [] }),
  } as any;
  const d = await roomsNeedingAttention(client, 15, Date.parse("2026-11-27T15:00:00Z"));
  assert.equal(d.total, 1);
  assert.ok(d.couldNotCheck.some((n: string) => /1 row could not be read and was skipped/.test(n)), JSON.stringify(d.couldNotCheck));
});

// Codex review (11/30, attention.ts:131).
test("a malformed object id never crashes the attention tool", async () => {
  const rows = [{ id: { toString: null }, name: "Odd", status: "Available", health: "Healthy" }, { id: "b", name: "B", status: "Offline", health: "Critical" }];
  const client = { listRooms: async () => ({ rooms: rows }), getRoom: async (id: string) => ({ id, name: id, issues: [] }), getRoomDevices: async () => ({ devices: [] }) } as any;
  const r: any = await roomsNeedingAttention(client, 15, Date.parse("2026-11-30T15:00:00Z"));
  assert.equal(r.needAttention, 1, r.summary);
});

test("an Offline duplicate with only room_id is read by that id, never a blank one", async () => {
  const asked: string[] = [];
  const rows = [{ id: "a", name: "A", status: "Available", health: "Healthy" }, { room_id: "a", name: "A", status: "Offline", health: "Critical" }];
  const client = { listRooms: async () => ({ rooms: rows }), getRoom: async (id: string) => (asked.push(id), { id, name: id, issues: [] }), getRoomDevices: async (id: string) => (asked.push(`dev:${id}`), { devices: [] }) } as any;
  const r: any = await roomsNeedingAttention(client, 15, Date.parse("2026-11-30T15:00:00Z"));
  assert.equal(r.needAttention, 1, r.summary);
  assert.ok(!asked.includes("") && !asked.includes("dev:"), JSON.stringify(asked));
  assert.ok(asked.includes("a") && asked.includes("dev:a"), JSON.stringify(asked));
  assert.deepEqual([...new Set(asked)].sort(), ["a", "dev:a"], JSON.stringify(asked));
});

test("an Offline row with no usable id requests nothing with a blank id and says so", async () => {
  const asked: string[] = [];
  const rows = [{ id: {}, name: "Ghost", status: "Offline", health: "Critical" }];
  const client = { listRooms: async () => ({ rooms: rows }), getRoom: async (id: string) => (asked.push(id), { id }), getRoomDevices: async (id: string) => (asked.push(`dev:${id}`), { devices: [] }) } as any;
  const r: any = await roomsNeedingAttention(client, 15, Date.parse("2026-11-30T15:00:00Z"));
  assert.deepEqual(asked, []);
  assert.ok(r.couldNotCheck.some((n: string) => /^Ghost: no usable Zoom id/.test(n)), JSON.stringify(r.couldNotCheck));
});

// Follow-up MEDIUM (src/attention.ts:145, 1/1): an issue Zoom marks Resolved is not open, as diagnose_room and
// what_changed already read it, so a room with no list health and only a resolved issue is not on the list.
test("a resolved issue is not an open issue: the room is not put on the attention list for it", async () => {
  const { setup } = await import("./fake-account.ts");
  const s = await setup();
  s.zoom.set("rm-029", "Available", "");
  s.zoom.roomPatch["rm-029"] = { issues: [{ issue: "Camera disconnected", status: "Resolved", severity: "warning" }] };
  const t = await s.call("get_rooms_needing_attention", {});
  assert.doesNotMatch(t, /Bldg 3 Huddle/);
  // Codex review of 9d55d4e: spaces around the status word change nothing.
  s.zoom.roomPatch["rm-029"] = { issues: [{ issue: "Camera disconnected", status: " Resolved ", severity: "warning" }] };
  assert.doesNotMatch(await s.call("get_rooms_needing_attention", {}), /Bldg 3 Huddle/);
  s.zoom.roomPatch["rm-029"] = { issues: [{ issue: "Camera disconnected", status: "Open", severity: "warning" }] };
  assert.match(await s.call("get_rooms_needing_attention", {}), /\[Warning\] Bldg 3 Huddle .*\n   Issue: Camera disconnected\./);
});

test("rooms_by_location's standing lines skip a resolved issue too", async () => {
  const { setup } = await import("./fake-account.ts");
  const s = await setup();
  s.zoom.set("rm-029", "Available", "Warning");
  s.zoom.roomPatch["rm-029"] = { issues: [{ issue: "Camera disconnected", status: " Resolved ", severity: "warning" }, { issue: "Speaker disconnected", status: "Open", severity: "warning" }] };
  const t = await s.call("rooms_by_location", { place: "Building 3" });
  assert.match(t, /Bldg 3 Huddle: needs attention[^\n]*audio/, "the open speaker issue is kept");
  assert.doesNotMatch(t, /Bldg 3 Huddle: needs attention[^\n]*camera/);
});

// Follow-up MEDIUM (src/attention.ts:151, 1/1): a room this same answer lists as needing attention (its controller is
// offline, though the list gives it no health) is never offered as the room to move a meeting to.
test("a meeting is never told to move to a room the same answer lists as needing attention", async () => {
  const { setup } = await import("./fake-account.ts");
  const s = await setup();
  s.zoom.set("rm-001", "In Meeting", "Critical");
  s.zoom.set("rm-017", "Available", "");
  s.zoom.set("rm-016", "In Meeting", "Healthy");
  s.zoom.extra["rm-017"] = { detail: { id: "rm-017", name: "Room 402", status: "Available", issues: [] }, devices: [{ id: "x", device_type: "Controller", name: "Zoom Rooms Controller", status: "Offline" }] };
  const t = await s.call("get_rooms_needing_attention", {});
  assert.match(t, /\[Warning\] Room 402 /);
  assert.doesNotMatch(t, /move it to Room 402/);
  // Not a backup pick either: its own listing is the only place the answer names it (Codex review of d5e1e03).
  assert.equal(t.split("Room 402").length - 1, 1, t);
});
