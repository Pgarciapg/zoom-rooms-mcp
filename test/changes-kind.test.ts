// what_changed by kind (Muse assignment, 12/15): the attention list's kind words; a kind view shows that kind's changes,
// says it is filtered and how many were left out, keeps changes of unknown kind visible and marked, and never saves.
// No kind: unchanged.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { DemoZoomRoomsClient } from "../src/client.ts";
import { createServer } from "../src/server.ts";
import { changeKinds, changesOfKind } from "../src/changes-kind.ts";

const NOW = Date.parse("2026-03-28T17:00:00Z");
const connect = async () => {
  const server = createServer({ client: new DemoZoomRoomsClient(), source: "demo", account: "demo", now: () => NOW } as any);
  const client = new Client({ name: "t", version: "0" });
  const [x, y] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(x), server.connect(y)]);
  return client;
};
const call = async (c: Client, args: Record<string, unknown>) => (await c.callTool({ name: "what_changed", arguments: args })) as any;
const ch = (text: string, extra: any = {}) => ({ room: "R", roomId: "r", direction: "worse" as const, text, ...extra });

test("each change line gets its kind from its own words; whole-room changes are kind unknown", () => {
  assert.deepEqual(changeKinds(ch("Went offline (was Available).")), ["offline"]);
  assert.deepEqual(changeKinds(ch("Back online (now Available; was Offline).")), ["offline"]);
  assert.deepEqual(changeKinds(ch("New issue: USB camera disconnected.")), ["camera"]);
  assert.deepEqual(changeKinds(ch("Issue closed: Mic muted.")), ["audio"]);
  assert.deepEqual(changeKinds(ch("New issue: Room computer offline.")), ["offline"]);
  assert.deepEqual(changeKinds(ch("Logitech Rally (Camera): Disconnected (was online).")), ["camera"]);
  assert.deepEqual(changeKinds(ch("Controller high CPU (92%) (was online).")), ["performance"]);
  assert.ok(changeKinds(ch("Rally Bar (Camera): firmware now 1.2 (was 1.1)."))!.includes("firmware"));
  // No kind word: unknown, never "other" (Sonnet review of a959e52).
  assert.equal(changeKinds(ch("New issue: Something odd.")), null);
  assert.equal(changeKinds(ch("Rally Bar: Offline (was online).")), null);
  for (const t of ["Health worse: Critical (was Healthy).", "Renamed from \"X\".", "New room in the account (Available, Healthy).", "No longer in the account's room list (removed or renamed to a new id).", "Recovered: the room list showed a problem in each of the last 3 saved checks; it now shows none."])
    assert.equal(changeKinds(ch(t)), null, t);
  assert.equal(changeKinds(ch("Now a repeat problem: ...", { kind: "repeat" })), null);
});

test("a filtered list keeps unknown-kind changes, marked, and counts what it left out", () => {
  const list = [ch("Went offline (was Available)."), ch("Health worse: Critical (was Healthy)."), ch("New issue: USB camera disconnected.")];
  const v = changesOfKind(list, "camera");
  assert.deepEqual(v.changes.map((c) => c.text), [list[1]!.text, list[2]!.text]);
  assert.equal(v.unknown, 1);
  assert.equal(v.leftOut, 1);
  assert.match(v.text, /^Filtered to camera changes: 1 change of that kind, plus 1 change whose kind cannot be told \(shown, marked kind unknown\); 1 change of other kinds left out\./);
  assert.match(v.text, /\n- R: \[worse\] \[kind unknown\] Health worse/);
  assert.equal(changesOfKind(list, "screen").kind, "display");
  assert.match(changesOfKind(list, "banana").text, /^"banana" is not a kind of problem\. Kinds: offline, camera/);
});

test("through the server: kind filters, never saves, and no kind is unchanged", async () => {
  const c = await connect();
  const before = await call(c, { save: false });
  const cam = await call(c, { kind: "camera" });
  assert.match(cam.content[0].text, /^Filtered to camera changes: 2 changes of that kind, plus 3 changes whose kind cannot be told/);
  assert.match(cam.content[0].text, /This check was NOT saved: a kind view never saves/);
  assert.equal(cam.structuredContent.kindView.kind, "camera");
  assert.equal(cam.structuredContent.kindView.leftOut, 4);
  assert.equal(cam.structuredContent.changes.length, 5);
  // Never saved: the next full check still sees every change, exactly as before.
  const after = await call(c, { save: false });
  assert.equal(after.content[0].text, before.content[0].text);
  assert.equal(after.structuredContent.kindView, undefined);
  // With place too.
  const both = await call(c, { kind: "mic", place: "Building 1" });
  assert.match(both.content[0].text, /^Filtered to audio \(microphone or speaker\) changes in places matching "Building 1": /);
  assert.match(both.content[0].text, /a place or kind view never saves/);
});

test("after a save: a repeat problem line has no kind, so it stays shown and marked", async () => {
  const c = await connect();
  await call(c, {});
  const again = await call(c, { kind: "camera" });
  assert.match(again.content[0].text, /^Filtered to camera changes: 0 changes of that kind, plus 1 change whose kind cannot be told \(shown, marked kind unknown\); 0 changes of other kinds left out\./);
  assert.match(again.content[0].text, /\[kind unknown\] Now a repeat problem/);
});

test("a word that is not a kind is said even when the place matches nothing", async () => {
  const c = await connect();
  const r = await call(c, { kind: "banana", place: "Annex 9" });
  assert.match(r.content[0].text, /^"banana" is not a kind of problem\./);
});
