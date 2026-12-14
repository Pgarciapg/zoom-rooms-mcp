import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { placeFilter, placeText, noPlaceText } from "../src/place-filter.ts";
import { DemoZoomRoomsClient } from "../src/client.ts";
import { createServer } from "../src/server.ts";

const NOW = Date.parse("2026-03-28T17:00:00Z");
const issue = (text: string) => ({ issue: text, severity: "warning", since: null });
const room = (id: string, where: string | null, extra: any = {}) => ({ id, name: `Room ${id}`, level: "warning", status: "Available", health: "Warning", where, inMeeting: false, lastOnline: null, issues: [issue("Camera offline")], devices: [], next: `Check ${id}.`, moveTo: [], moveToNote: null, moveToSize: null, seats: null, ...extra });
const att = (rooms: any[], extra: any = {}): any => ({ summary: "full list", total: 30, needAttention: rooms.length, counts: { critical: 0, warning: rooms.length }, rooms, notReadInDetail: [], couldNotCheck: [], allClear: false, devicesClear: false, placeNote: null, ...extra });

const connect = async () => {
  const server = createServer({ client: new DemoZoomRoomsClient(), source: "demo", now: () => NOW } as any);
  const client = new Client({ name: "t", version: "0" });
  const [x, y] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(x), server.connect(y)]);
  return client;
};
const call = async (c: Client, args: Record<string, unknown>) => (await c.callTool({ name: "get_rooms_needing_attention", arguments: args })) as any;

test("a place narrows the list, keeping the worst-first order and first checks", () => {
  const a = att([room("a", "Building 1, 4th Floor", { level: "critical" }), room("b", "Building 2, 1st Floor"), room("c", "Building 1, 2nd Floor")]);
  const f = placeFilter(a, "building 1");
  assert.deepEqual(f.attention.rooms.map((r) => r.id), ["a", "c"]);
  assert.equal(placeText(f, a), 'Problem rooms in places matching "building 1" right now, worst first:\n1. Room a (Building 1, 4th Floor), id a, critical: Check a.\n2. Room c (Building 1, 2nd Floor), id c, warning: Check c.'.replace("Problem rooms", "2 problem rooms"));
});

test("whole words only: Building 1 is never Building 10", () => {
  const a = att([room("a", "Building 10, 1st Floor"), room("b", "Building 1, 1st Floor")]);
  assert.deepEqual(placeFilter(a, "Building 1").attention.rooms.map((r) => r.id), ["b"]);
  assert.deepEqual(placeFilter(a, "1st floor").attention.rooms.map((r) => r.id), ["a", "b"]);
});

test("one matching place is named by its label", () => {
  const a = att([room("a", "Building 2, 1st Floor")]);
  assert.match(placeText(placeFilter(a, "building 2"), a), /^1 problem room in Building 2, 1st Floor right now, worst first:\n1\. Room a/);
});

test("a place that matches nothing names the places with a problem room now", () => {
  const a = att([room("a", "Building 1, 4th Floor"), room("b", "Building 2, 1st Floor")]);
  assert.equal(noPlaceText(placeFilter(a, "Annex"), a), 'No problem room is in a place matching "Annex" right now: either every room there is fine, or the place is named differently. Places with a problem room right now: Building 1, 4th Floor; Building 2, 1st Floor.');
});

test("rooms with no place and unread rooms are said, never guessed", () => {
  const a = att([room("a", "Building 1, 4th Floor"), room("b", null)], { notReadInDetail: ["Z"] });
  const t = placeText(placeFilter(a, "building 1"), a);
  assert.match(t, /1 problem room has no place from Zoom, so it could be here too\. 1 more problem room was not read in detail, so its place is not known\./);
  assert.match(noPlaceText(placeFilter(a, "Annex"), a), /^No problem room that could be read is in a place matching "Annex"/);
});

test("a failed room list answers with its error", () => {
  const a = att([], { total: 0, summary: "Could not read the room list: Zoom said 401", couldNotCheck: ["Room list: Zoom said 401"] });
  assert.equal(noPlaceText(placeFilter(a, "Building 1"), a), "Could not read the room list: Zoom said 401");
});

test("through the server: place alone, place with kind, unknown place, and no place keeps the full list", async () => {
  const c = await connect();
  const full = await call(c, {});
  assert.equal(full.structuredContent.placeView, undefined);
  const places: string[] = [...new Set<string>(full.structuredContent.rooms.map((r: any) => r.where).filter(Boolean))];
  assert.ok(places.length >= 2);
  const first = full.structuredContent.rooms[0];
  const one = await call(c, { place: first.where });
  assert.match(one.content[0].text, new RegExp(`^\\d+ problem rooms? in ${first.where.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} right now, worst first:\\n1\\. ${first.name}`));
  assert.ok(one.structuredContent.rooms.every((r: any) => r.where === first.where));
  assert.deepEqual(one._meta.card.rooms.map((r: any) => r.id), one.structuredContent.rooms.map((r: any) => r.id));
  const both = await call(c, { place: "Building 1", kind: "camera" });
  assert.match(both.content[0].text, /^In places matching "Building 1": \d+ rooms? with a camera problem right now/);
  assert.ok(both.structuredContent.rooms.every((r: any) => /Building 1\b/.test(r.where)));
  const none = await call(c, { place: "Annex" });
  assert.match(none.content[0].text, /^No problem room is in a place matching "Annex" right now: either every room there is fine, or the place is named differently\. Places with a problem room right now: /);
  assert.equal(none.structuredContent.rooms.length, 0);
  assert.equal(none.structuredContent.allClear, false);
});

test("natural phrasings match: any order, ordinals, bldg; Building 1 is still never Building 10 (Sonnet review)", () => {
  const a = att([room("a", "Building 1, 4th Floor"), room("b", "Building 10, 1st Floor")]);
  const ids = (q: string) => placeFilter(a, q).attention.rooms.map((r) => r.id);
  assert.deepEqual(ids("Building 1 Floor 4"), ["a"]);
  assert.deepEqual(ids("Bldg. 1 – Floor 4"), ["a"]);
  assert.deepEqual(ids("4th floor, building 1"), ["a"]);
  assert.deepEqual(ids("Floor 1"), ["b"]);
  assert.deepEqual(ids("Building 1"), ["a"]);
});

test("a blank place asks for one (Sonnet review)", () => {
  const a = att([room("a", "Building 1, 4th Floor")]);
  assert.match(noPlaceText(placeFilter(a, "   "), a), /^Give a building or floor to look in/);
});

test("place with kind keeps the unread-place caveat (Sonnet review)", async () => {
  const c = await connect();
  const r = await call(c, { place: "Building 1", kind: "camera" });
  assert.match(r.content[0].text, /^In places matching "Building 1": /);
});

test("a named building keeps its words; long names match themselves (Codex review)", () => {
  const long = "The Very Long Named Corporate Headquarters Campus North Tower Executive Wing Floor 12";
  const a = att([room("a", "North Building, Floor 4"), room("b", "Building B2, 1st Floor"), room("c", long)]);
  const ids = (q: string) => placeFilter(a, q).attention.rooms.map((r) => r.id);
  assert.deepEqual(ids("North Building"), ["a"]);
  assert.deepEqual(ids("north building floor 4"), ["a"]);
  assert.deepEqual(ids("bldg b2"), ["b"]);
  assert.deepEqual(ids(long), ["c"]);
});
