// Is my room ready?, run on fake data (12/29, after the digest, handoff, morning, manager and event harnesses):
// room_ready_check branches on exact phrases from list_zoom_rooms, diagnose_room and find_free_room. These tests call
// the real tools through the MCP server on a fake account, in the cases the check names, and check each phrase it
// quotes is what the tool really says then.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MemorySnapshotStore } from "../src/changes.ts";
import { createServer } from "../src/server.ts";
import { FakeAccount, NOW, setup } from "./fake-account.ts";

const PH = {
  nextPage: "next_page_token",
  listError: "Zoom returned 503",
  itselfFree: "itself is free",
  reliability: "reliability:",
  relNot: "Reliability: not checked",
  tooFew: "3 are needed",
  relUnread: "could not be read",
  noLocation: "has no Zoom location",
} as const;
const seen = new Set<keyof typeof PH>();
const saw = (t: string, ...keys: (keyof typeof PH)[]) => {
  for (const k of keys) {
    assert.ok(t.includes(PH[k]), `the tool said ${JSON.stringify(PH[k])}`);
    seen.add(k);
  }
};
const ready = async (args: Record<string, string> = { room: "Huddle A" }) => {
  const server = createServer({ client: new FakeAccount(), source: "zoom", cardHtml: null, snapshots: new MemorySnapshotStore(), account: "fake", now: () => NOW });
  const c = new Client({ name: "p", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([c.connect(a), server.connect(b)]);
  const r: any = await c.getPrompt({ name: "room_ready_check", arguments: args });
  return r.messages[0].content.text as string;
};
const step = (text: string, n: string) => text.split("\n").find((l) => l.startsWith(`${n}. `)) ?? "";

test("the room list partly read: list_zoom_rooms gives a next_page_token, and step 1 names it", async () => {
  const s = await setup();
  assert.doesNotMatch(await s.call("list_zoom_rooms", {}), /next_page_token/);
  (s.zoom.rooms as any).next_page_token = "more";
  const l = await s.call("list_zoom_rooms", {});
  assert.match(l, /"next_page_token": "more"/);
  saw(l, "nextPage");
  assert.match(step(await ready(), "1"), /If the room list was only partly read \(its answer has a "next_page_token" that is not empty\), say so and do not say the room does not exist\./);
});

test("Zoom down: list_zoom_rooms returns Zoom's error, and step 1 stops with readiness not checked", async () => {
  const s = await setup();
  s.zoom.fail = true;
  const l = await s.call("list_zoom_rooms", {});
  assert.match(l, /^Zoom returned 503 Service Unavailable\.$/);
  saw(l, "listError");
  assert.match(step(await ready(), "1"), /If it fails or returns an error \(such as "Zoom returned 503"\), say the room list could not be read, so the room's readiness was not checked, and stop\./);
});

test("a ready room with three saved problem checks: itself is free with a reliability note", async () => {
  const s = await setup();
  s.zoom.set("rm-004", "Offline", "Critical");
  for (let i = 0; i < 3; i++) { await s.call("what_changed", { save: true }); s.later(86_400_000); }
  s.zoom.set("rm-004", "Available", "Healthy");
  assert.match((await s.call("diagnose_room", { roomId: "rm-004" })).split("\n")[0]!, /^Huddle A \(Building 1, 1st Floor\): all clear\./);
  const free = await s.call("find_free_room", { near: "rm-004" });
  assert.match(free.split("\n")[0]!, /^Huddle A itself is free and healthy right now; reliability: the room list showed a problem in 3 saved checks in a row /);
  saw(free, "itselfFree", "reliability");
});

test("too few saved checks, and saved checks unreadable: the Reliability: not checked line gives each reason", async () => {
  const s = await setup();
  const few = await s.call("find_free_room", { near: "rm-004" });
  assert.match(few, /^Reliability: not checked; only 0 saved checks; 3 are needed /m);
  saw(few, "relNot", "tooFew");
  const broken = { where: "test", load: () => { throw new Error("bad file"); }, save: () => {} };
  const server = createServer({ client: new FakeAccount(), source: "zoom", cardHtml: null, snapshots: broken as any, account: "fake", now: () => NOW });
  const c = new Client({ name: "t", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([c.connect(a), server.connect(b)]);
  const r: any = await c.callTool({ name: "find_free_room", arguments: { near: "rm-004" } });
  const t = (r.content as any[]).map((x) => x.text).join("\n");
  assert.match(t, /^Reliability: not checked; the saved checks could not be read /m);
  saw(t, "relNot", "relUnread");
});

test("the room in a meeting after step 2: find_free_room gives no itself is free line", async () => {
  const s = await setup();
  s.zoom.set("rm-004", "In Meeting", "Healthy");
  const free = await s.call("find_free_room", { near: "rm-004" });
  assert.doesNotMatch(free, /itself is free/);
  assert.match(step(await ready(), "2b"), /If it gives no "itself is free" line for the room .*if it is no longer free, say it is not ready after all\./);
});

// Step 3 searches near the room step 1 found, by its id: by name, a room sharing it makes find_free_room stop.
test("two rooms named Conference 4B: near by name matches both, near by id names one; step 3 uses the id", async () => {
  const s = await setup();
  (s.zoom.rooms as any).rooms.find((x: any) => x.id === "rm-016").name = "Conference 4B";
  assert.match(await s.call("find_free_room", { near: "Conference 4B" }), /^2 rooms match "Conference 4B" by name or Zoom id /);
  assert.match(await s.call("find_free_room", { near: "rm-001" }), /in the same Zoom location as Conference 4B right now/);
  const three = step(await ready({ room: "Conference 4B" }), "3");
  assert.match(three, /call find_free_room with near set to that room's id from step 1 \(not its name, which another room or a place could share\)/);
});

test("a not-ready room with no Zoom location: find_free_room says so, a could-not-search case", async () => {
  const s = await setup();
  delete (s.zoom.rooms as any).rooms.find((x: any) => x.id === "rm-002").location_id;
  const free = await s.call("find_free_room", { near: "rm-002" });
  assert.match(free, /^Boardroom East has no Zoom location, so no room can be called nearby\./);
  saw(free, "noLocation");
});

// Sonnet review of 786baac: a room with no Zoom id would leave step 2 and step 3 with an empty id, which the tools
// refuse as bad input; step 1 stops first and says why.
test("a room with no Zoom id: list_zoom_rooms shows no id, an empty near is refused, so step 1 stops", async () => {
  const s = await setup();
  const r = (s.zoom.rooms as any).rooms.find((x: any) => x.id === "rm-004");
  delete r.id;
  const listed = await s.call("list_zoom_rooms", {});
  assert.doesNotMatch(listed, /"id": "rm-004"/);
  // The room is still listed, by name, with no id (Codex review of 6ae874a); an empty id shows as "id": "".
  assert.match(listed, /"name": "Huddle A"/);
  r.id = "";
  assert.match(await s.call("list_zoom_rooms", {}), /"id": ""/);
  // An empty near is refused as bad input, never a search (Codex review of 52fb182 checked this run's shape).
  assert.match(await s.call("find_free_room", { near: "" }), /^MCP error -32602: Input validation error: .* at near$/);
  const one = step(await ready(), "1");
  assert.match(one, /If the room it lists has no "id", or an empty one, say the room cannot be checked without its Zoom id, and stop: never call a tool with an empty id\./);
  assert.match(step(await ready(), "3a"), /the room was not found or its id matched more than one room or place/);
});

// Kept last: node runs a file's tests in order, so every run above has filled `seen` first.
test("the ready check quotes the phrases these tool runs produce", async (t) => {
  const text = await ready();
  if (seen.size === 0) {
    for (const k of Object.keys(PH) as (keyof typeof PH)[]) assert.ok(text.includes(PH[k]), `the check quotes ${JSON.stringify(PH[k])}`);
    t.skip("run with the whole file: no tool run above filled the phrases it saw");
    return;
  }
  for (const k of Object.keys(PH) as (keyof typeof PH)[]) {
    assert.ok(seen.has(k), `a tool run above produced ${JSON.stringify(PH[k])}`);
    assert.ok(text.includes(PH[k]), `the check quotes ${JSON.stringify(PH[k])}`);
  }
});
