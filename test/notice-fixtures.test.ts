// Out-of-order notice, run on fake data (12/29, after the ticket harness): room_out_of_order_notice branches on exact
// phrases from find_room, diagnose_room and find_free_room. These tests call the real tools through the MCP server on a
// fake account, in the cases the notice names, and check each phrase it quotes is what the tool really says then.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MemorySnapshotStore } from "../src/changes.ts";
import { createServer } from "../src/server.ts";
import { FakeAccount, NOW, setup } from "./fake-account.ts";

const PH = {
  thatWereRead: "that were read",
  listFailed: "Could not read the room list",
  giveName: "Give part of a room's name",
  found: "Found",
  byExact: "by its exact name",
  notInFull: "was not read in full",
  cannotRoom: "Could not check room ",
  allClear: ": all clear",
  findings: "Findings, worst first:",
  lastOnline: "(last online ",
  since: "since ",
  zoomRoom: "(Zoom room ",
  noHealth: "(Zoom gives no health)",
  noLocation: "has no Zoom location",
  couldNotCheck: "Could not check:",
} as const;
const seen = new Set<keyof typeof PH>();
const saw = (t: string, ...keys: (keyof typeof PH)[]) => {
  for (const k of keys) {
    assert.ok(t.includes(PH[k]), `the tool said ${JSON.stringify(PH[k])}`);
    seen.add(k);
  }
};
const notice = async (room = "Conference 4B") => {
  const server = createServer({ client: new FakeAccount(), source: "zoom", cardHtml: null, snapshots: new MemorySnapshotStore(), account: "fake", now: () => NOW });
  const c = new Client({ name: "p", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([c.connect(a), server.connect(b)]);
  const r: any = await c.getPrompt({ name: "room_out_of_order_notice", arguments: { room } });
  return r.messages[0].content.text as string;
};
const step = (text: string, n: string) => text.split("\n").find((l) => l.startsWith(`${n}. `)) ?? "";

test("the problem room: Found by its exact name, findings with last online and since times, a free room with its Zoom id", async () => {
  const s = await setup();
  saw(await s.call("find_room", { name: "Conference 4B" }), "found", "byExact");
  const d = await s.call("diagnose_room", { roomId: "rm-001" });
  assert.match(d, /^   Zoom sees the room computer as offline \(last online 2026-03-28T09:20:00Z, /m);
  assert.match(d, /^   Open issue: USB camera disconnected \(since 2026-03-28T09:22:00Z\)\./m);
  saw(d, "findings", "lastOnline", "since");
  const free = await s.call("find_free_room", { near: "rm-001" });
  assert.match(free, /^- Room 401 \(Zoom room rm-016\): /m);
  saw(free, "zoomRoom");
});

test("a free room Zoom gives no health for: marked so, which the notice says as a caveat", async () => {
  const s = await setup();
  delete (s.zoom.rooms as any).rooms.find((x: any) => x.id === "rm-016").health;
  const free = await s.call("find_free_room", { near: "rm-001" });
  assert.match(free, /^- Room 401 \(Zoom gives no health\) \(Zoom room rm-016\): /m);
  saw(free, "noHealth");
});

test("no match on a partial list or with Zoom down: find_room's own words, never that the room is missing", async () => {
  const s = await setup();
  (s.zoom.rooms as any).next_page_token = "more";
  const none = await s.call("find_room", { name: "Nowhere" });
  assert.match(none, /^No room matches "Nowhere" among 32 rooms that were read\. Zoom's room list was not read in full/);
  saw(none, "thatWereRead", "notInFull");
  s.zoom.fail = true;
  saw(await s.call("find_room", { name: "Nowhere" }), "listFailed");
});

test("a refused name and a room Zoom cannot find: their own words, and the notice writes nothing", async () => {
  const s = await setup();
  saw(await s.call("find_room", { name: "!!!" }), "giveName");
  // The error rule comes before the no-match rule, so a timeout is never read as no room matching (Codex review of a48151c).
  assert.match(step(await notice(), "1"), /^1\. Call find_room with name "Conference 4B"\. If it says "Zoom was too slow", says "Give part of a room's name", returns any other error or fails, write no notice and say why as it says it; never call that no room matching\. If it lists several rooms/);
  const d = await s.call("diagnose_room", { roomId: "rm-999" });
  assert.match(d, /^Could not check room rm-999: /);
  saw(d, "cannotRoom", "couldNotCheck");
  assert.match(step(await notice(), "2"), /If it says "Could not check room " \(it could not check the room at all\), says "Zoom was too slow", returns any other error or fails, write no notice and say why\./);
});

test("a healthy room: all clear, so no notice; a problem room with no Zoom location: could not check for a free room", async () => {
  const s = await setup();
  assert.match((await s.call("diagnose_room", { roomId: "rm-004" })).split("\n")[0]!, /^Huddle A \(Building 1, 1st Floor\): all clear\./);
  saw(await s.call("diagnose_room", { roomId: "rm-004" }), "allClear");
  delete (s.zoom.rooms as any).rooms.find((x: any) => x.id === "rm-002").location_id;
  saw(await s.call("find_free_room", { near: "rm-002" }), "noLocation");
});

// Kept last: node runs a file's tests in order, so every run above has filled `seen` first.
test("the notice quotes the phrases these tool runs produce", async (t) => {
  const text = await notice();
  if (seen.size === 0) {
    for (const k of Object.keys(PH) as (keyof typeof PH)[]) assert.ok(text.includes(PH[k]), `the notice quotes ${JSON.stringify(PH[k])}`);
    t.skip("run with the whole file: no tool run above filled the phrases it saw");
    return;
  }
  for (const k of Object.keys(PH) as (keyof typeof PH)[]) {
    assert.ok(seen.has(k), `a tool run above produced ${JSON.stringify(PH[k])}`);
    assert.ok(text.includes(PH[k]), `the notice quotes ${JSON.stringify(PH[k])}`);
  }
});
