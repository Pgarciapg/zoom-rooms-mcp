import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { changesInPlace } from "../src/changes-place.ts";
import { DemoZoomRoomsClient } from "../src/client.ts";
import { MemorySnapshotStore } from "../src/changes.ts";
import { createServer } from "../src/server.ts";

const NOW = Date.parse("2026-03-28T17:00:00Z");
const reading = (ids: string[]): any => ({ rooms: new Map(ids.map((id) => [id, { name: `Room ${id}`, status: "Available", health: "Healthy" }])), details: new Map(), fullList: true, couldNotCheck: [], skippedDetail: [] });
const report = (changes: any[], extra: any = {}): any => ({ summary: "", text: "", changes, notCompared: [], firstRun: false, ...extra });
const places = (pairs: [string, string | null][]) => new Map(pairs);

test("only the place's changes, in the report's order", () => {
  const v = changesInPlace(
    report([{ room: "Room a", roomId: "a", direction: "worse", text: "Went offline." }, { room: "Room b", roomId: "b", direction: "worse", text: "Health Warning." }, { room: "Room c", roomId: "c", direction: "better", text: "Back online." }]),
    reading(["a", "b", "c"]),
    places([["a", "Building 1, 4th Floor"], ["b", "Building 10, 1st Floor"], ["c", "Building 1, 2nd Floor"]]),
    "Building 1",
  );
  assert.deepEqual(v.changes.map((c) => c.roomId), ["a", "c"]);
  assert.equal(v.text, '2 changes in places matching "Building 1" since the last check (2 rooms there):\n- Room a: [worse] Went offline.\n- Room c: [better] Back online.');
});

test("nothing changed in a place: said plainly, with its room count", () => {
  const v = changesInPlace(report([{ room: "Room b", roomId: "b", direction: "worse", text: "x" }]), reading(["a", "b"]), places([["a", "Building 1, 4th Floor"], ["b", "Building 2, 1st Floor"]]), "building 1 floor 4");
  assert.equal(v.text, "Nothing changed in Building 1, 4th Floor since the last check (1 room there).");
});

test("no earlier saved check: never an invented baseline", () => {
  const v = changesInPlace(report([], { firstRun: true }), reading(["a"]), places([["a", "Building 1, 4th Floor"]]), "Building 1");
  assert.equal(v.text, "Building 1, 4th Floor: no earlier saved check to compare against, so nothing there can be called changed yet. 1 room there was read this time.");
});

test("a place that matches nothing names the places present; a blank place asks for one", () => {
  const p = places([["a", "Building 1, 4th Floor"], ["b", "Building 2, 1st Floor"], ["c", null]]);
  assert.equal(changesInPlace(report([]), reading(["a", "b", "c"]), p, "Annex").text, `No room is in a place matching "Annex" right now. Places with rooms right now: Building 1, 4th Floor; Building 2, 1st Floor. 1 room has no place in Zoom's room list, so it could be there too.`);
  assert.match(changesInPlace(report([]), reading(["a"]), p, "  ").text, /^Give a building or floor to look in/);
});

test("changes that cannot be placed, rooms with no place and gaps are said; 'nothing changed' says 'in what could be compared'", () => {
  const v = changesInPlace(
    report([{ room: "Gone", roomId: "z", direction: "changed", text: "Removed." }], { notCompared: ["Room a: its devices could not be read", "Room list: more rooms exist than were read"] }),
    reading(["a", "b"]),
    places([["a", "Building 1, 4th Floor"], ["b", null]]),
    "Building 1",
  );
  assert.match(v.text, /^Nothing changed in Building 1, 4th Floor since the last check in what could be compared \(1 room there\)\.\n1 change elsewhere could not be placed .* 1 room has no place in Zoom.s room list, so it could be there too\. Not compared here: Room a: its devices could not be read; Room list: more rooms exist than were read\.$/);
});

const connect = async () => {
  const server = createServer({ client: new DemoZoomRoomsClient(), source: "demo", now: () => NOW } as any);
  const client = new Client({ name: "t", version: "0" });
  const [x, y] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(x), server.connect(y)]);
  return client;
};
const call = async (c: Client, args: Record<string, unknown>) => (await c.callTool({ name: "what_changed", arguments: args })) as any;

test("through the server: a place view does not move the starting point unless asked; no place keeps the full list", async () => {
  const c = await connect();
  const placed = await call(c, { place: "Building 1" });
  assert.match(placed.content[0].text, /in places matching "Building 1" since the last check|Nothing changed in places matching "Building 1"/);
  assert.match(placed.content[0].text, /This check was NOT saved: a place view never saves/);
  assert.ok(placed.structuredContent.changes.every((ch: any) => ch.roomId));
  const full = await call(c, { save: false });
  assert.equal(full.structuredContent.placeView, undefined);
  // The full view still has every change the place view had, since the place view saved nothing.
  const fullIds = new Set(full.structuredContent.changes.map((ch: any) => ch.roomId));
  for (const ch of placed.structuredContent.changes) assert.ok(fullIds.has(ch.roomId));
  assert.ok(full.structuredContent.changes.length >= placed.structuredContent.changes.length);
  const none = await call(c, { place: "Annex" });
  assert.match(none.content[0].text, /^No room is in a place matching "Annex" right now\. Places with rooms right now: .*Building 1/);
});

test("through the server with no saved check: the place says there is nothing to compare against", async () => {
  const server = createServer({ client: new DemoZoomRoomsClient(), source: "zoom", account: "acct", cardHtml: null, snapshots: new MemorySnapshotStore(null), now: () => NOW } as any);
  const c = new Client({ name: "t", version: "0" });
  const [x, y] = InMemoryTransport.createLinkedPair();
  await Promise.all([c.connect(x), server.connect(y)]);
  const r = (await c.callTool({ name: "what_changed", arguments: { place: "Building 2" } })) as any;
  assert.match(r.content[0].text, /no earlier saved check to compare against, so nothing there can be called changed yet/);
});

test("a location name that could not be read is said; a first place view says how to save a starting point (Sonnet review)", () => {
  const p = places([["a", "F4"]]);
  const miss = changesInPlace(report([]), reading(["a"]), p, "Building 1", "Places show a Zoom location code because the location list could not be read.");
  assert.match(miss.text, /could not be read\.$/);
  const first = changesInPlace(report([], { firstRun: true, notCompared: ["Room list: more rooms exist"] }), reading(["a"]), places([["a", "Building 1, 4th Floor"]]), "Building 1", null, false);
  assert.match(first.text, /Not everything could be read this time \(1\)\. Run what_changed without a place to save a starting point\.$/);
});

test("not-compared notes: this place's rooms and account-wide notes, never another room's (Sonnet review)", () => {
  const v = changesInPlace(
    report([], { notCompared: ["Open issues for Lab: not read", "Open issues for Lab East: not read", "3 rooms were compared with an older reading"] }),
    { rooms: new Map([["a", { name: "Lab", status: "", health: "" }], ["b", { name: "Lab East", status: "", health: "" }]]) } as any,
    places([["a", "Building 1, 1st Floor"], ["b", "Building 2, 1st Floor"]]),
    "Building 1",
  );
  assert.match(v.text, /Not compared here: Open issues for Lab: not read; 3 rooms were compared with an older reading\.$/);
});

const connectWith = async (client: any) => {
  const server = createServer({ client, source: "demo", now: () => NOW } as any);
  const c = new Client({ name: "t", version: "0" });
  const [x, y] = InMemoryTransport.createLinkedPair();
  await Promise.all([c.connect(x), server.connect(y)]);
  return c;
};

test("a place view never saves, even with save: true, so no change outside it is lost (Codex reviews)", async () => {
  const c = await connectWith(new DemoZoomRoomsClient());
  const placed = await call(c, { place: "Building 1", save: true });
  assert.match(placed.content[0].text, /This check was NOT saved: a place view never saves/);
  const full = await call(c, { save: false });
  const notRepeat = full.structuredContent.changes.filter((ch: any) => ch.kind !== "repeat");
  assert.ok(notRepeat.some((ch: any) => ch.room === "Conference 4B"), "Building 1's changes are still there");
  assert.ok(notRepeat.length >= placed.structuredContent.changes.length, "every change the place view showed is still there");
});

test("place with save: true never saves when place names could not be read, so no change is lost (Codex review)", async () => {
  const demo = new DemoZoomRoomsClient();
  const broken = { listRooms: () => demo.listRooms(), getRoom: (id: string) => demo.getRoom(id), getRoomDevices: (id: string) => demo.getRoomDevices(id), listLocations: async () => { throw new Error("Zoom was slow"); } };
  const c = await connectWith(broken);
  const r = await call(c, { place: "Building 1", save: true });
  assert.match(r.content[0].text, /This check was NOT saved: a place view never saves/);
  const full = await call(c, { save: false });
  assert.ok(full.structuredContent.changes.length > 0, "the changes are still there for the next check");
});
