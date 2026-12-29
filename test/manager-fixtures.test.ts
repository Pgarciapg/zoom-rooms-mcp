// Manager status report, run on fake data (12/29, after the digest, shift handoff and morning check harnesses):
// manager_status_report branches on exact phrases from rooms_by_location and diagnose_rooms. These tests call the
// real tools through the MCP server on a fake account, in the cases the report names, and check each phrase it quotes
// is what the tool really says then. The report never calls what_changed; the saved checks here are set up for it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MemorySnapshotStore } from "../src/changes.ts";
import { createServer } from "../src/server.ts";
import { FakeAccount, NOW, setup } from "./fake-account.ts";

const PH = {
  listFailed: "Could not read the room list",
  morePages: "more pages of rooms than were read",
  notEvery: "not every room was read",
  sharedLocal: "each problem looks local",
  sharedRead: "in what could be read",
  repeatNot: "Repeat problems: not",
  repeatTooFew: "3 are needed",
  repeatUnread: "could not be read",
  checkFirst: "check first",
  couldNotCheck: "Could not check:",
  couldNotBeRead: "Could not be read:",
  notAllClear: "not an all-clear",
  mayBeMissing: "some rooms here may be missing",
  kindUnknown: "the kind of problem is not known",
  noProblems: "No problems.",
  healthUnknown: "with status or health unknown, not counted as fine",
} as const;
const seen = new Set<keyof typeof PH>();
const saw = (t: string, ...keys: (keyof typeof PH)[]) => {
  for (const k of keys) {
    assert.ok(t.includes(PH[k]), `the tool said ${JSON.stringify(PH[k])}`);
    seen.add(k);
  }
};
const report = async () => {
  const server = createServer({ client: new FakeAccount(), source: "zoom", cardHtml: null, snapshots: new MemorySnapshotStore(), account: "fake", now: () => NOW });
  const c = new Client({ name: "p", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([c.connect(a), server.connect(b)]);
  const r: any = await c.getPrompt({ name: "manager_status_report", arguments: {} });
  return r.messages[0].content.text as string;
};
const part = (text: string, head: string) => text.split("\n").find((l) => l.startsWith(`${head}:`)) ?? "";

test("a normal morning: local problems, too few saved checks, a check first for each room", async () => {
  const s = await setup();
  saw(await s.call("diagnose_rooms", {}), "sharedLocal", "repeatNot", "repeatTooFew", "checkFirst");
});

test("three saved checks: both tools date the newest one by the server's clock, the same age", async () => {
  const s = await setup();
  for (let i = 0; i < 3; i++) { await s.call("what_changed", { save: true }); s.later(86_400_000); }
  const dr = await s.call("diagnose_rooms", {});
  assert.match(dr, /The newest saved check ran about 24 h ago\./);
  // The location view read the computer's clock, not the server's, so its age was days off on the fake clock.
  assert.match(await s.call("rooms_by_location", {}), /; the newest ran about 24 h ago\./);
});

test("saved checks unreadable: both tools say so, and the report gives that reason, never too little history", async () => {
  const broken = { where: "test", load: () => { throw new Error("bad file"); }, save: () => {} };
  const server = createServer({ client: new FakeAccount(), source: "zoom", cardHtml: null, snapshots: broken as any, account: "fake", now: () => NOW });
  const c = new Client({ name: "t", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([c.connect(a), server.connect(b)]);
  const r: any = await c.callTool({ name: "diagnose_rooms", arguments: {} });
  const dr = (r.content as any[]).map((x) => x.text).join("\n");
  assert.match(dr, /^Repeat problems: not checked; the saved checks could not be read /m);
  saw(dr, "repeatUnread");
});

test("Zoom down: both tools say the room list could not be read", async () => {
  const s = await setup();
  s.zoom.fail = true;
  saw(await s.call("rooms_by_location", {}), "listFailed");
  saw(await s.call("diagnose_rooms", {}), "listFailed");
});

// The two tools read the room list a moment apart, so one can read it while the other cannot.
test("the room list read once, then Zoom down: the location view counts rooms, the diagnosis could not read them", async () => {
  const s = await setup();
  s.zoom.listOk = 1;
  assert.match(await s.call("rooms_by_location", {}), /^32 rooms in 9 places\./);
  saw(await s.call("diagnose_rooms", {}), "listFailed");
  const overall = part(await report(), "Overall");
  // The report must not say the rooms were not checked when rooms_by_location counted them.
  assert.match(overall, /If only diagnose_rooms says "Could not read the room list", give rooms_by_location's count of rooms and say how many need attention could not be told/);
  assert.match(overall, /If only rooms_by_location says it, use diagnose_rooms' count and say the places could not be summed up/);
});

test("more pages than were read: each tool's own words, and places with no problem found are not an all-clear", async () => {
  const s = await setup();
  for (let i = 0; i < 3; i++) { await s.call("what_changed", { save: true }); s.later(86_400_000); }
  (s.zoom.rooms as any).next_page_token = "more";
  const rbl = await s.call("rooms_by_location", {});
  saw(rbl, "notEvery", "notAllClear", "mayBeMissing", "couldNotCheck");
  saw(await s.call("diagnose_rooms", {}), "morePages", "sharedRead");
  const by = part(await report(), "By building");
  // A place the tool calls "not an all-clear" was never counted as reporting no problem.
  assert.match(by, /A place whose line says "not an all-clear" is never in that count/);
});

test("room details unreadable: the diagnosis lists rooms under Could not be read, the location view says the kind is not known", async () => {
  const s = await setup();
  s.zoom.detailsFail = true;
  const dr = await s.call("diagnose_rooms", {});
  assert.match(dr, /^Could not be read:\n- Boardroom East/m);
  saw(dr, "couldNotBeRead", "couldNotCheck");
  saw(await s.call("rooms_by_location", {}), "kindUnknown");
  const text = await report();
  assert.match(part(text, "Not checked"), /every room under diagnose_rooms' "Could not be read:" heading/);
  assert.match(part(text, "By building"), /"the kind of problem is not known"/);
});

// Sonnet review of 5a2fd62: a full read can also give "not an all-clear", for a room Zoom gives no health or status.
test("a full read with one room of unknown health: its place is not an all-clear, the others say No problems.", async () => {
  const s = await setup();
  const room = (s.zoom.rooms as any).rooms.find((x: any) => x.health === "Healthy" && x.status === "Available");
  delete room.health;
  room.status = "Unknown";
  const rbl = await s.call("rooms_by_location", {});
  assert.doesNotMatch(rbl, /not every room was read/);
  saw(rbl, "notAllClear", "healthUnknown", "noProblems");
  const by = part(await report(), "By building");
  assert.match(by, /how many other places report "No problems\.", counting only places whose line says exactly that/);
});

// Kept last: node runs a file's tests in order, so every run above has filled `seen` first.
test("the manager report quotes the phrases these tool runs produce", async (t) => {
  const text = await report();
  if (seen.size === 0) {
    for (const k of Object.keys(PH) as (keyof typeof PH)[]) assert.ok(text.includes(PH[k]), `the report quotes ${JSON.stringify(PH[k])}`);
    t.skip("run with the whole file: no tool run above filled the phrases it saw");
    return;
  }
  for (const k of Object.keys(PH) as (keyof typeof PH)[]) {
    assert.ok(seen.has(k), `a tool run above produced ${JSON.stringify(PH[k])}`);
    assert.ok(text.includes(PH[k]), `the report quotes ${JSON.stringify(PH[k])}`);
  }
});
