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
  assert.match(a.summary, /^Found Conference 4B\. Conference 4B \(Building 1, 4th Floor\): 2 critical\. Start with Room computer offline/);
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
  const rows = Array.from({ length: 14 }, (_, i) => ({ id: `r${i}`, name: `Room ${100 + i}`, status: "Available", health: "Healthy" }));
  const a = await findRoom(list({ rooms: rows }), "room", NOW);
  assert.equal(a.matches.length, MATCH_LIST_LIMIT);
  assert.equal(a.more, 4);
  assert.match(a.summary, /^14 rooms match "room": .*; and 4 more\./);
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
  assert.match(a.summary, /^Found Huddle A by its exact name\./);
  assert.match(a.summary, /Also matching "huddle a": Huddle AB \(Offline, Critical\)\./);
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
  assert.match(one.summary, /not read in full, so another room could match too\.$/);
  const two = await findRoom(list({ rooms: rows, next_page_token: "x" }), "lobby", NOW);
  assert.match(two.summary, /not read in full, so another room could match too\.$/);
});

test("a room listed twice keeps its worse row; ids match with any case (Sonnet review)", async () => {
  const rows = [{ id: "AbC", name: "Lab", status: "Available", health: "Healthy" }, { id: "AbC", name: "Lab", status: "Offline", health: "Critical" }];
  const a = await findRoom(list({ rooms: rows }), "abc", NOW);
  assert.equal(a.outcome, "one");
  assert.equal(a.matches[0]!.needsAttention, true);
});
