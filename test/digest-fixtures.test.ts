// Room health digest, run on fake data (Muse confirmed 12/24): the prompt branches on exact phrases from what_changed
// and get_rooms_needing_attention. These tests call the real tools through the MCP server on a fake account, in the
// cases the prompt names, and check each phrase the prompt quotes is what the tool really says in that case. Prompt
// tests that only read the prompt's wording let a mismatch through twice this week (find_room, the digest).
import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { DemoZoomRoomsClient, ZoomApiError } from "../src/client.ts";
import { MOCK_ROOMS } from "../src/demo-data.ts";
import { MemorySnapshotStore } from "../src/changes.ts";
import { createServer } from "../src/server.ts";

const NOW = Date.parse("2026-12-24T15:00:00Z");
class FakeAccount extends DemoZoomRoomsClient {
  rooms = structuredClone(MOCK_ROOMS);
  fail = false;
  set(id: string, status: string, health: string) {
    const r = this.rooms.rooms.find((x) => x.id === id)!;
    Object.assign(r, { status, health });
  }
  override async listRooms() {
    if (this.fail) throw new ZoomApiError(503, "Zoom returned 503 Service Unavailable.");
    return this.rooms as any;
  }
}
const setup = async () => {
  const zoom = new FakeAccount();
  let at = NOW;
  const server = createServer({ client: zoom, source: "zoom", cardHtml: null, snapshots: new MemorySnapshotStore(), account: "fake", now: () => at });
  const c = new Client({ name: "t", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([c.connect(a), server.connect(b)]);
  const call = async (name: string, args: Record<string, unknown>) => {
    const r: any = await c.callTool({ name, arguments: args });
    return (r.content as any[]).filter((x) => x.type === "text").map((x) => x.text).join("\n");
  };
  const raw = (name: string, args: Record<string, unknown>) => c.callTool({ name, arguments: args });
  return { zoom, call, raw, later: (ms: number) => (at += ms) };
};
const first = (t: string) => t.split("\n")[0]!;
const P = "Building 1";

test("first run: the place view says the step 1 phrase, the no-place view says the step 2 phrase", async () => {
  const s = await setup();
  assert.match(await s.call("what_changed", { save: false, place: P }), /no earlier saved check to compare against/);
  assert.equal(first(await s.call("what_changed", { save: false })), "No previous check to compare against.");
});

test("a room back online: [better] lines the Recovered part names; the span only from the no-place view", async () => {
  const s = await setup();
  await s.call("what_changed", { save: true });
  s.later(3_600_000);
  s.zoom.set("rm-001", "Available", "Healthy");
  const place = await s.call("what_changed", { save: false, place: P });
  assert.match(place, /^- Conference 4B: \[better\] Back online \(now Available; was Offline\)\.$/m);
  assert.match(place, /^- Conference 4B: \[better\] Health better: Healthy \(was Critical\)\.$/m);
  // The place view's bracket is a room count, never a time: that is why step 2 makes a second call.
  assert.match(first(place), /since the last check \(20 rooms there\):$/);
  assert.match(first(await s.call("what_changed", { save: false })), /since the last check \(1 hour ago\)\.$/);
  // Covers: "how many rooms what_changed says are there".
  assert.match(first(place), /\(\d+ rooms there\)/);
  // Still out: the attention check's own first line and count; the room that came back is not in it.
  const att = await s.call("get_rooms_needing_attention", { place: P });
  assert.match(first(att), /^2 problem rooms in .+ right now, worst first:$/);
  assert.doesNotMatch(att, /Conference 4B/);
});

test("nothing changed: the no-place first line still gives the span", async () => {
  const s = await setup();
  await s.call("what_changed", { save: true });
  s.later(600_000);
  assert.equal(first(await s.call("what_changed", { save: false })), "Nothing changed since the last check (10 minutes ago).");
});

test("a repeat problem: the place view (save false) names it as Repeat problems reads it", async () => {
  const s = await setup();
  for (let i = 0; i < 2; i++) { await s.call("what_changed", { save: true }); s.later(3_600_000); }
  const place = await s.call("what_changed", { save: false, place: P });
  assert.match(place, /^- Room 212: \[worse\] Now a repeat problem: .*, 3 checks in a row\.$/m);
  // Step 2's first line keeps "since the last check (" a time ")" even when it leads with repeats.
  assert.match(first(await s.call("what_changed", { save: false })), /since the last check \(1 hour ago\)\.$/);
});

test("a long problem cleared: \"Recovered: \" in the place view, and the room is not still out", async () => {
  const s = await setup();
  s.zoom.set("rm-004", "Offline", "Critical");
  for (let i = 0; i < 3; i++) { await s.call("what_changed", { save: true }); s.later(3_600_000); }
  s.zoom.set("rm-004", "Available", "Healthy");
  const place = await s.call("what_changed", { save: false, place: P });
  assert.match(place, /^- Huddle A: \[better\] Recovered: the room list showed a problem in each of the last 3 saved checks/m);
  assert.doesNotMatch(await s.call("get_rooms_needing_attention", { place: P }), /Huddle A/);
});

test("better but not recovered: health better while a device is still down is never Recovered", async () => {
  const s = await setup();
  for (let i = 0; i < 3; i++) { await s.call("what_changed", { save: true }); s.later(3_600_000); }
  s.zoom.set("rm-003", "Available", "Healthy");
  const place = await s.call("what_changed", { save: false, place: P });
  assert.match(place, /^- Room 212: \[better\] Health better: Healthy \(was Warning\)\.$/m);
  assert.doesNotMatch(place, /Room 212: \[better\] (Recovered: |Back online \(now )/);
  // Found by this harness (12/24, logged for Muse): get_rooms_needing_attention goes by the list's health, so Room 212
  // is left out of Still out although its controller is still down; the digest then says only "health better".
});

test("a place that matches nothing: the step 1 and step 3 phrases, with the places listed", async () => {
  const s = await setup();
  const changed = await s.call("what_changed", { save: false, place: "Building 9" });
  assert.match(changed, /^No room is in a place matching "Building 9" right now\. Places with rooms right now: Building 1, 1st Floor;/);
  const att = await s.call("get_rooms_needing_attention", { place: "Building 9" });
  assert.match(att, /either every room there is fine, or the place is named differently/);
});

test("Zoom down: what_changed is an error (step 1 stops), the attention check says \"Could not read the room list\"", async () => {
  const s = await setup();
  s.zoom.fail = true;
  const r: any = await s.raw("what_changed", { save: false, place: P });
  assert.equal(r.isError, true);
  assert.match(await s.call("get_rooms_needing_attention", { place: P }), /^Could not read the room list/);
});

// Both ends: each tool phrase the tests above read from a real run is still the phrase the digest prompt quotes.
test("the digest prompt quotes the phrases these tool runs produce", async () => {
  const { PROMPT_NAMES } = await import("../src/prompts.ts");
  assert.ok(PROMPT_NAMES.includes("room_health_digest"));
  const server = createServer({ client: new FakeAccount(), source: "zoom", cardHtml: null, snapshots: new MemorySnapshotStore(), account: "fake", now: () => NOW });
  const c = new Client({ name: "p", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([c.connect(a), server.connect(b)]);
  const r: any = await c.getPrompt({ name: "room_health_digest", arguments: { place: P } });
  const text = r.messages[0].content.text as string;
  for (const q of ["no earlier saved check to compare against", "No previous check to compare against.", "since the last check (", "No room is in a place matching", "either every room there is fine, or the place is named differently", "Could not read the room list", "[better]", "Recovered: ", "Back online (now ", "Health better: ", "Now a repeat problem", "right now, worst first:"])
    assert.ok(text.includes(q), `the prompt quotes ${q}`);
});
