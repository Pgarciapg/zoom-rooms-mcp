// Manager status report, run on fake data (12/29, after the digest, shift handoff and morning check harnesses):
// manager_status_report branches on exact phrases from rooms_by_location and diagnose_rooms. These tests call the
// real tools through the MCP server on a fake account, in the cases the report names, and check each phrase it quotes
// is what the tool really says then. The report never calls what_changed; the saved checks here are set up for it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
  // The location view says it too (Codex review of 5227b56), and the report gives that reason, never too few checks.
  const r2: any = await c.callTool({ name: "rooms_by_location", arguments: {} });
  assert.match((r2.content as any[]).map((x) => x.text).join("\n"), /^Repeat problems: not counted; the saved checks could not be read /m);
  assert.match(part(await report(), "Repeat problems"), /saved checks that "could not be read" means the history could not be read, never that there is too little of it/);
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
  assert.match(overall, /If only diagnose_rooms did not, give rooms_by_location's count of rooms and say how many need attention could not be told/);
  // A timeout is not the room-list words, so the report names it too (Codex review of 5227b56).
  assert.match(overall, /says "Zoom was too slow", returns an error or fails counts as not reading the room list/);
  assert.ok(readFileSync(new URL("../src/server.ts", import.meta.url), "utf8").includes("`Zoom was too slow to answer within "));
});

// The reverse order, run for real (Codex review of 5227b56): the diagnosis reads the list, then the location view cannot.
test("the diagnosis reads the room list, then Zoom down: the location view could not sum up the places", async () => {
  const s = await setup();
  // The report's own order (Codex review of b0bcfa0): the location view first, failing, then the diagnosis, reading.
  s.zoom.fail = true;
  assert.match(await s.call("rooms_by_location", {}), /^Could not read the room list, so no place can be summed up/);
  s.zoom.fail = false;
  assert.match(await s.call("diagnose_rooms", {}), /^3 of 32 rooms need attention\./);
  assert.match(part(await report(), "Overall"), /If only rooms_by_location did not, use diagnose_rooms' count and say the places could not be summed up, so leave out By building\./);
});

test("the location view reads the whole list, the diagnosis only part: the whole list's total is kept", async () => {
  const s = await setup();
  assert.match(await s.call("rooms_by_location", {}), /^32 rooms in 9 places\./);
  assert.doesNotMatch(await s.call("rooms_by_location", {}), /not every room was read/);
  // The diagnosis really reads fewer rooms (Codex review of b0bcfa0): 20 of the 32, with more pages left.
  (s.zoom.rooms as any).rooms = (s.zoom.rooms as any).rooms.slice(0, 20);
  (s.zoom.rooms as any).next_page_token = "more";
  const dr = await s.call("diagnose_rooms", {});
  assert.match(dr, /^\d+ of 20 rooms need attention\./);
  assert.match(dr, /Zoom has more pages of rooms than were read/);
  const overall = part(await report(), "Overall");
  assert.match(overall, /when rooms_by_location read the whole list \(it does not say "not every room was read" and [^)]*\), keep its total as the number of rooms/);
  // Never "3 of 32" when only part was diagnosed (Sonnet review of 6382bd1).
  assert.match(overall, /If diagnose_rooms says Zoom has "more pages of rooms than were read", its count of rooms needing attention covers only the rooms it read: give it as at least that many, never as that many of a whole total/);
  // Only the diagnosis's own partial read makes its count a floor (Codex review of b0bcfa0).
  assert.match(overall, /If only rooms_by_location says "not every room was read", its place counts cover only the rooms it read, and diagnose_rooms' counts stand as it gives them\./);
});

test("Zoom's reply has no room list: the location view says so, the diagnosis finds no rooms, neither an all-clear", async () => {
  const s = await setup();
  (s.zoom as any).rooms = {};
  assert.match(await s.call("rooms_by_location", {}), /Zoom's reply had no list of rooms in it/);
  assert.match(await s.call("diagnose_rooms", {}), /The account has no rooms to diagnose\. This is not an all-clear/);
  const overall = part(await report(), "Overall");
  assert.match(overall, /so does rooms_by_location when it says Zoom's reply "had no list of rooms"/);
  // Both replies empty: both count as unread, so the rooms were not checked (Codex review of b0bcfa0).
  assert.match(overall, /and diagnose_rooms when it says the account "has no rooms to diagnose" \(say no room was diagnosed, never that none needs attention\)\./);
  assert.match(overall, /Otherwise, if both tools did not read it, say the rooms were not checked and give no count\./);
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
  // Boardroom East is in both lists, so the report names it once (Codex review of 5227b56).
  assert.match(dr, /^- Boardroom East: Room details: /m);
  assert.match(part(await report(), "Not checked"), /Name each room once, even when it shows up in more than one of these lists/);
  saw(await s.call("rooms_by_location", {}), "kindUnknown");
  const text = await report();
  assert.match(part(text, "Not checked"), /every room under diagnose_rooms' "Could not be read:" heading/);
  assert.match(part(text, "By building"), /"the kind of problem is not known"/);
});

// Sonnet review of 5a2fd62: a full read can also give "not an all-clear", for a room Zoom gives no health or status.
test("a full read with one room of unknown health: its place is not an all-clear, the others say No problems.", async () => {
  const s = await setup();
  const room = (s.zoom.rooms as any).rooms.find((x: any) => x.health === "Healthy" && x.status === "Available");
  // The one place line that changes is that room's own place (Codex review of b0bcfa0).
  const before = new Set((await s.call("rooms_by_location", {})).split("\n"));
  delete room.health;
  room.status = "Unknown";
  const rbl = await s.call("rooms_by_location", {});
  const changed = rbl.split("\n").filter((l) => l.startsWith("- ") && !before.has(l));
  assert.equal(changed.length, 1, `one place line changed: ${changed.join(" | ")}`);
  assert.doesNotMatch(rbl, /not every room was read/);
  saw(rbl, "notAllClear", "healthUnknown", "noProblems");
  // That room's own place says it, never No problems. (Codex review of 5227b56).
  const own = changed[0]!;
  assert.match(own, /\(1 more with status or health unknown, not counted as fine\).* not an all-clear\./);
  assert.doesNotMatch(own, /No problems\./);
  assert.match(rbl, /^- [^\n]*: \d+ rooms?, none needs attention: [^\n]* No problems\./m);
  const by = part(await report(), "By building");
  assert.match(by, /how many other places report "No problems\.", counting only places whose line has "No problems\." in it/);
});

// Sonnet review of 02312ab: a truly empty account is a read, empty list, never a failed read or an all-clear.
test("an account with no rooms: both tools read an empty list, and the report says Zoom lists no rooms", async () => {
  const s = await setup();
  (s.zoom as any).rooms = { rooms: [] };
  const rbl = await s.call("rooms_by_location", {});
  assert.equal(rbl, "No rooms are in Zoom's room list.");
  assert.match(await s.call("diagnose_rooms", {}), /^The account has no rooms to diagnose\./);
  assert.match(part(await report(), "Overall"), /But if rooms_by_location says "No rooms are in Zoom's room list\." and diagnose_rooms says the account "has no rooms to diagnose", and neither says [^:]*, the list was read and is empty: say Zoom lists no rooms for this account, so there is nothing to report on, never that the rooms are fine, and write no other heading\./);
});

// Codex review of 9f0ca76: one rule for every branch, so a partial read is never dropped, and the reverse order run for real.
test("the location view reads part, the diagnosis all: its counts stand, and Overall says rooms may be missing", async () => {
  const s = await setup();
  (s.zoom.rooms as any).next_page_token = "more";
  assert.match(await s.call("rooms_by_location", {}), /not every room was read/);
  delete (s.zoom.rooms as any).next_page_token;
  const dr = await s.call("diagnose_rooms", {});
  assert.match(dr, /^3 of 32 rooms need attention\./);
  assert.doesNotMatch(dr, /more pages/);
  const overall = part(await report(), "Overall");
  assert.match(overall, /Whichever of these applies, if either tool says "more pages of rooms than were read" or "not every room was read", or lists the room list under "Could not check:", end Overall by saying some rooms may be missing from these counts\./);
  assert.match(overall, /and neither says "more pages of rooms than were read" or "not every room was read", the list was read and is empty/);
  assert.match(overall, /lists nothing about the room list under "Could not check:"\), keep its total/);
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
