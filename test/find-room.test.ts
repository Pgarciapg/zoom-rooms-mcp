import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { findRoom, normalize, MATCH_LIST_LIMIT } from "../src/find-room.ts";
import { DemoZoomRoomsClient, type ZoomRoomsClient } from "../src/client.ts";
import { createServer, TOOL_NAMES } from "../src/server.ts";

const NOW = Date.parse("2026-03-28T17:00:00Z");
const demo = () => new DemoZoomRoomsClient();
const list = (rooms: unknown, extra: Partial<ZoomRoomsClient> = {}): ZoomRoomsClient => ({
  listRooms: async () => rooms,
  getRoom: async (id) => ({ ...(((Array.isArray(rooms) ? rooms : (rooms as any)?.rooms) ?? []) as any[]).find((r) => r?.id === id), issues: [] }),
  getRoomDevices: async () => ({ devices: [] }),
  ...extra,
});

test("one match by part of the name: the room's status and the first thing to check", async () => {
  const a = await findRoom(demo(), "4b", NOW);
  assert.equal(a.outcome, "one");
  assert.equal(a.matches[0]!.name, "Conference 4B");
  assert.equal(a.matches[0]!.needsAttention, true);
  assert.match(a.summary, /^Standing: [^\n]*?\sFound Conference 4B \(id rm-001\): Offline, Critical, needs attention\. Conference 4B \(Building 1, 4th Floor\): 2 critical\. Start with Room computer offline/);
  assert.equal(a.diagnosis?.room?.id, "rm-001");
});

test("case, accents and punctuation do not matter", async () => {
  assert.equal((await findRoom(demo(), "CAFE", NOW)).matches[0]?.name, "Café Meeting");
  assert.equal((await findRoom(demo(), "boardroom-east", NOW)).matches[0]?.name, "Boardroom East");
  assert.equal(normalize("  Café​  Meeting! "), "cafe meeting");
});

test("a healthy single match says it is fine", async () => {
  const a = await findRoom(demo(), "executive", NOW);
  assert.equal(a.outcome, "one");
  assert.equal(a.matches[0]!.needsAttention, false);
  assert.equal(a.diagnosis?.findings.length, 0);
});

test("several matches: all listed with status and id, none picked", async () => {
  const a = await findRoom(demo(), "boardroom", NOW);
  assert.equal(a.outcome, "several");
  assert.equal(a.diagnosis, null);
  assert.deepEqual(a.matches.map((m) => m.name), ["Boardroom East", "Boardroom West"]);
  assert.match(a.summary, /^2 rooms match "boardroom", 1 needing attention: Boardroom East \(Available, Warning, needs attention, id rm-002\); Boardroom West \(Available, Healthy, id rm-010\)\. Say which one/);
});

test("many matches are capped and the rest counted", async () => {
  const rows = Array.from({ length: 29 }, (_, i) => ({ id: `r${i}`, name: `Room ${100 + i}`, status: "Available", health: "Healthy" }));
  const a = await findRoom(list({ rooms: rows }), "room", NOW);
  assert.equal(a.matches.length, MATCH_LIST_LIMIT);
  assert.equal(a.more, 4);
  assert.match(a.summary, /^29 rooms match "room": .*; and 4 more\./);
});

test("names starting with the query come before names that only contain it", async () => {
  const rows = [
    { id: "a", name: "Big Huddle", status: "Available", health: "Healthy" },
    { id: "b", name: "Huddle Two", status: "Available", health: "Healthy" },
  ];
  assert.deepEqual((await findRoom(list(rows), "huddle", NOW)).matches.map((m) => m.name), ["Huddle Two", "Big Huddle"]);
});

test("an exact name wins over longer names, which are named too", async () => {
  const rows = [
    { id: "a", name: "Huddle A", status: "Available", health: "Healthy" },
    { id: "b", name: "Huddle AB", status: "Offline", health: "Critical" },
  ];
  const a = await findRoom(list(rows), "huddle a", NOW);
  assert.equal(a.outcome, "one");
  assert.equal(a.diagnosis?.room?.id, "a");
  assert.match(a.summary, /^Standing: [^\n]*?\sFound Huddle A by its exact name \(id a\): Available, Healthy\./);
  assert.match(a.summary, /Also matching "huddle a": Huddle AB \(Offline, Critical, needs attention, id b\)\./);
});

test("a room id finds that room", async () => {
  const a = await findRoom(demo(), "room-212", NOW);
  assert.equal(a.outcome, "one");
  assert.equal(a.matches[0]!.name, "Room 212");
});

test("no match: says so and names the closest names for a typo", async () => {
  const a = await findRoom(demo(), "bordroom east", NOW);
  assert.equal(a.outcome, "none");
  assert.equal(a.closest[0], "Boardroom East");
  assert.match(a.summary, /^No room matches "bordroom east" among \d+ rooms\. Closest names: Boardroom East/);
});

test("no match and nothing close: says that, never names far-off rooms", async () => {
  const a = await findRoom(demo(), "zzzzqqqq", NOW);
  assert.deepEqual(a.closest, []);
  assert.match(a.summary, /No room name is close to it either\.$/);
});

test("a partial room list is said, so a missed room is not taken as missing", async () => {
  const a = await findRoom(list({ rooms: [{ id: "a", name: "Lab", status: "Available", health: "Healthy" }], next_page_token: "x" }), "studio", NOW);
  assert.match(a.summary, /among 1 rooms that were read/);
  assert.ok(a.couldNotCheck.some((c) => /more pages/.test(c)));
});

test("a room listed twice is one match; unreadable rows are counted", async () => {
  const row = { id: "a", name: "Lab", status: "Available", health: "Healthy" };
  const a = await findRoom(list({ rooms: [row, { ...row }, null, 7] }), "lab", NOW);
  assert.equal(a.outcome, "one");
  assert.ok(a.couldNotCheck.includes("Room list: 2 rows could not be read and were skipped."));
});

test("blank query and a failed room list are plain errors", async () => {
  assert.equal((await findRoom(demo(), "  ", NOW)).outcome, "error");
  const a = await findRoom(list(null, { listRooms: async () => { throw new Error("Zoom said 401"); } }), "lab", NOW);
  assert.equal(a.outcome, "error");
  assert.match(a.summary, /^Could not read the room list: Zoom said 401/);
});

test("through the server: registered, read-only, answers in words", async () => {
  assert.ok((TOOL_NAMES as readonly string[]).includes("find_room"));
  const server = createServer({ client: demo(), source: "demo", now: () => NOW } as any);
  const client = new Client({ name: "t", version: "0" });
  const [x, y] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(x), server.connect(y)]);
  const { tools } = await client.listTools();
  assert.equal(tools.find((t) => t.name === "find_room")!.annotations?.readOnlyHint, true);
  const r = (await client.callTool({ name: "find_room", arguments: { name: "huddle" } })) as any;
  assert.match(r.content[0].text, /^4 rooms match "huddle": Huddle A .*; Huddle B .*; Bldg 2 Huddle/);
  assert.equal(r.structuredContent.outcome, "several");
});

test("a long name matches on its whole name; only the shown name is cut (Sonnet review)", async () => {
  const name = "Headquarters Building North Wing Third Floor Executive Boardroom Alpha";
  const a = await findRoom(list([{ id: "a", name, status: "Available", health: "Healthy" }]), "alpha", NOW);
  assert.equal(a.outcome, "one");
  assert.doesNotMatch(a.summary, /now names it/);
});

test("no rename note when only spacing differs (Sonnet review)", async () => {
  const a = await findRoom(list([{ id: "a", name: "  Room\tA ", status: "Available", health: "Healthy" }]), "room a", NOW);
  assert.equal(a.outcome, "one");
  assert.doesNotMatch(a.summary, /now names it/);
});

test("a partial list is said in the headline for one and several matches (Sonnet review)", async () => {
  const rows = [{ id: "a", name: "Lobby East", status: "Available", health: "Healthy" }, { id: "b", name: "Lobby West", status: "Available", health: "Healthy" }];
  const one = await findRoom(list({ rooms: rows, next_page_token: "x" }), "lobby east", NOW);
  assert.match(one.summary, /was not read in full: it has more pages than were read, so another room could match too\.$/);
  const two = await findRoom(list({ rooms: rows, next_page_token: "x" }), "lobby", NOW);
  assert.match(two.summary, /was not read in full: it has more pages than were read, so another room could match too\.$/);
});

test("a room listed twice keeps its worse row and is found by either name (Sonnet and Codex reviews)", async () => {
  const rows = [{ id: "x1", name: "Old Lab", status: "Available", health: "Healthy" }, { id: "x1", name: "New Lab", status: "Offline", health: "Critical" }];
  const c = list({ rooms: rows }, { getRoom: async () => ({ ...rows[1], issues: [] }) });
  for (const q of ["old lab", "new lab"]) {
    const a = await findRoom(c, q, NOW);
    assert.equal(a.outcome, "one", q);
    assert.equal(a.matches[0]!.needsAttention, true);
  }
});

test("ids: exact case first; ids that differ only in case are both listed (Codex review)", async () => {
  const rows = [{ id: "AbC", name: "One", status: "Available", health: "Healthy" }, { id: "aBc", name: "Two", status: "Available", health: "Healthy" }];
  const exact = await findRoom(list({ rooms: rows }), "AbC", NOW);
  assert.equal(exact.outcome, "one");
  assert.equal(exact.diagnosis?.room?.id, "AbC");
  const loose = await findRoom(list({ rooms: rows }), "abc", NOW);
  assert.equal(loose.outcome, "several");
  assert.deepEqual(loose.matches.map((m) => m.id).sort(), ["AbC", "aBc"]);
  assert.equal((await findRoom(list({ rooms: [rows[0]] }), "abc", NOW)).outcome, "one");
});

test("the picked room's status comes from its detail when the list row is older (Codex review)", async () => {
  const row = { id: "a", name: "Lab", status: "Available", health: "Healthy" };
  const a = await findRoom(list({ rooms: [row] }, { getRoom: async () => ({ ...row, status: "Offline", health: "Critical", issues: [] }) }), "lab", NOW);
  assert.equal(a.matches[0]!.status, "Offline");
  assert.equal(a.matches[0]!.needsAttention, true);
  assert.match(a.summary, /^Standing: [^\n]*?\sFound Lab by its exact name \(id a\): Offline, Critical, needs attention\./);
});

test("an open device problem on a healthy-looking room still needs attention (Codex review)", async () => {
  const row = { id: "a", name: "Lab", status: "Available", health: "Healthy" };
  const c = list({ rooms: [row] }, { getRoomDevices: async () => ({ devices: [{ device_type: "Camera", device_name: "Cam", status: "Offline" }] }) });
  const a = await findRoom(c, "lab", NOW);
  assert.ok(a.diagnosis!.findings.length > 0);
  assert.equal(a.matches[0]!.needsAttention, true);
  assert.match(a.summary, /^Standing: [^\n]*?\sFound Lab by its exact name \(id a\): Available, Healthy, needs attention\./);
});

test("hyphens and spaces inside names do not block a match (Codex review)", async () => {
  const rows = [{ id: "a", name: "Board-room", status: "Available", health: "Healthy" }, { id: "b", name: "Bigroom", status: "Available", health: "Healthy" }];
  assert.equal((await findRoom(list(rows), "boardroom", NOW)).matches[0]?.name, "Board-room");
  assert.equal((await findRoom(list(rows), "big room", NOW)).matches[0]?.name, "Bigroom");
});

test("two swapped letters are one slip for the closest names (Codex review)", async () => {
  const a = await findRoom(list([{ id: "a", name: "Lab", status: "Available", health: "Healthy" }]), "lba", NOW);
  assert.deepEqual(a.closest, ["Lab"]);
});

test("an empty partial list or only unreadable rows is never 'Zoom listed no rooms' (Codex review)", async () => {
  const partial = await findRoom(list({ rooms: [], next_page_token: "x" }), "lab", NOW);
  assert.doesNotMatch(partial.summary, /Zoom listed no rooms/);
  const junk = await findRoom(list({ rooms: [{ name: "Lab" }] }), "lab", NOW);
  assert.match(junk.summary, /No room could be read/);
  assert.match((await findRoom(list({ rooms: [] }), "lab", NOW)).summary, /Zoom listed no rooms\.$/);
});

test("text and structured matches agree on how many are shown (Codex review)", async () => {
  const rows = [{ id: "x", name: "Lab", status: "Available", health: "Healthy" }, ...Array.from({ length: 30 }, (_, i) => ({ id: `r${i}`, name: `Lab ${i + 10}`, status: "Available", health: "Healthy" }))];
  const a = await findRoom(list({ rooms: rows }), "lab", NOW);
  assert.equal(a.matches.length, MATCH_LIST_LIMIT);
  assert.equal(a.more, 31 - MATCH_LIST_LIMIT);
  assert.match(a.summary, new RegExp(`; and ${31 - MATCH_LIST_LIMIT} more\\.`));
});

test("one room's tool text carries the full diagnosis, firmware notice included (Codex review)", async () => {
  const server = createServer({ client: demo(), source: "demo", now: () => NOW } as any);
  const client = new Client({ name: "t", version: "0" });
  const [x, y] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(x), server.connect(y)]);
  const r = (await client.callTool({ name: "find_room", arguments: { name: "4b" } })) as any;
  assert.match(r.content[0].text, /^Standing: [^\n]*?\sFound Conference 4B \(id rm-001\): Offline, Critical, needs attention\.\n\nConference 4B/);
  assert.match(r.content[0].text, /Findings, worst first:/);
});

test("a spaced query never matches across words in the middle of a name (Sonnet review)", async () => {
  const rows = [{ id: "a", name: "Cabin", status: "Available", health: "Healthy" }, { id: "b", name: "Big Huddle", status: "Available", health: "Healthy" }];
  assert.equal((await findRoom(list(rows), "g h", NOW)).outcome, "none");
  assert.equal((await findRoom(list(rows), "a b", NOW)).outcome, "none");
  assert.equal((await findRoom(list(rows), "big hud", NOW)).matches[0]?.name, "Big Huddle");
  assert.equal((await findRoom(list(rows), "hud", NOW)).matches[0]?.name, "Big Huddle");
  assert.equal((await findRoom(list([{ id: "c", name: "Collaboration Hub", status: "Available", health: "Healthy" }]), "lab", NOW)).outcome, "none");
});

test("a matched room opens with its standing: problems by kind, clean only off a complete read (Muse assignment, 12/15)", async () => {
  const one = await findRoom(demo(), "4b", NOW);
  assert.equal(one.standing!.text, "Standing: 2 problems read right now, by kind: room computer offline 1; camera 1.");
  assert.deepEqual(one.standing!.kinds, [{ kind: "offline", findings: 1 }, { kind: "camera", findings: 1 }]);
  assert.equal(one.standing!.complete, true);
  // A clean, complete read.
  const okRow = [{ id: "a", name: "Huddle A", status: "Available", health: "Healthy" }];
  const clean: any = { listRooms: async () => ({ rooms: okRow }), getRoom: async (id: string) => ({ id, name: "Huddle A", status: "Available", health: "Healthy", issues: [] }), getRoomDevices: async () => ({ devices: [{ name: "Controller", device_type: "Controller", status: "Online" }] }) };
  assert.equal((await findRoom(clean, "huddle", NOW)).standing!.text, "Standing: no problems read; its details, alerts and devices read clean.");
  // Devices could not be read: never "no problems".
  const noDevices: any = { ...clean, getRoomDevices: async () => { throw new Error("Zoom said 500"); } };
  const t = (await findRoom(noDevices, "huddle", NOW)).standing!;
  assert.equal(t.complete, false);
  assert.match(t.text, /^Standing: not known; not everything about this room could be read/);
  // Details could not be read at all.
  const noDetail: any = { ...clean, getRoom: async () => { throw new Error("Zoom said 500"); } };
  assert.doesNotMatch((await findRoom(noDetail, "huddle", NOW)).standing!.text, /no problems read/);
  // Several or no matches: no standing, answers unchanged.
  assert.equal((await findRoom(demo(), "zzzz", NOW)).standing, undefined);
});

test("standing follows the attention list's rules: side-effect devices and the health word are not extra problems (Sonnet review of cba80d6)", async () => {
  const row = [{ id: "a", name: "Huddle A", status: "Offline", health: "Critical" }];
  const dev = (name: string, type: string) => ({ name, device_type: type, status: "Offline" });
  const offline: any = { listRooms: async () => ({ rooms: row }), getRoom: async (id: string) => ({ id, name: "Huddle A", status: "Offline", health: "Critical", issues: [] }), getRoomDevices: async () => ({ devices: [dev("Cam", "Camera"), dev("Mic", "Microphone"), dev("TV", "Display")] }) };
  const s1 = (await findRoom(offline, "huddle", NOW)).standing!;
  assert.equal(s1.text, "Standing: 1 problem read right now, by kind: room computer offline 1. 3 devices also read offline with the room computer and are not counted.");
  // The health word with one real alert: one problem, not two.
  const odd: any = { ...offline, listRooms: async () => ({ rooms: [{ ...row[0], status: "Available" }] }), getRoom: async (id: string) => ({ id, name: "Huddle A", status: "Available", health: "Critical", issues: [{ issue: "Something odd", severity: "warning" }] }), getRoomDevices: async () => ({ devices: [{ name: "Controller", device_type: "Controller", status: "Online" }] }) };
  assert.equal((await findRoom(odd, "huddle", NOW)).standing!.text, "Standing: 1 problem read right now, by kind: other problem (no camera, audio, display or other known kind in the alert) 1.");
  // A device is classed by its type, never its name.
  const named: any = { ...odd, getRoom: async (id: string) => ({ id, name: "Huddle A", status: "Available", health: "Warning", issues: [] }), getRoomDevices: async () => ({ devices: [dev("Camera Room Display Mic", "Microphone")] }) };
  assert.equal((await findRoom(named, "huddle", NOW)).standing!.text, "Standing: 1 problem read right now, by kind: audio (microphone or speaker) 1.");
});

// The contract event_rooms_check and room_out_of_order_notice rely on (Sonnet review of ce6260b): "by its exact name"
// for every exact name, alone or not (capitals, spaces and accents aside), and never for a lone part-name match.
test("find_room says by its exact name for a lone exact name, never for a lone part-name match", async () => {
  const rooms = { rooms: [{ id: "a", name: "Lab 2", status: "Available", health: "Healthy" }, { id: "b", name: "Café Meeting", status: "Available", health: "Healthy" }] };
  assert.match((await findRoom(list(rooms), "lab 2", NOW)).summary, /Found Lab 2 by its exact name \(id a\)/);
  assert.match((await findRoom(list(rooms), "  CAFE  meeting ", NOW)).summary, /Found Café Meeting by its exact name \(id b\)/);
  const part = await findRoom(list(rooms), "Lab", NOW);
  assert.equal(part.outcome, "one");
  assert.match(part.summary, /Found Lab 2 \(id a\)/);
  assert.doesNotMatch(part.summary, /by its exact name|by its id/);
  assert.match((await findRoom(list(rooms), "a", NOW)).summary, /Found Lab 2 by its id \(id a\)/);
});
