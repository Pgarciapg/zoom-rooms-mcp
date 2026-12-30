// Back-in-service notice, run on fake data (12/30, after the out-of-order notice harness): room_back_in_service_notice
// branches on exact phrases from find_room, diagnose_room and what_changed. These tests call the real tools through the
// MCP server on a fake account, in the cases the notice names, and check each phrase it quotes is what the tool says.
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
  byId: "by its id",
  notInFull: "was not read in full",
  cannotRoom: "Could not check room ",
  allClear: ": all clear",
  findings: "Findings, worst first:",
  couldNotCheck: "Could not check:",
  noPrevious: "No previous check to compare against.",
  backOnline: "Back online (now ",
  healthBetter: "Health better: ",
  notFixed: "; not fixed: ",
  tooSlow: "Zoom was too slow",
} as const;
const seen = new Set<keyof typeof PH>();
const saw = (t: string, ...keys: (keyof typeof PH)[]) => {
  for (const k of keys) {
    assert.ok(t.includes(PH[k]), `the tool said ${JSON.stringify(PH[k])}`);
    seen.add(k);
  }
};
const notice = async (room = "Huddle A") => {
  const server = createServer({ client: new FakeAccount(), source: "zoom", cardHtml: null, snapshots: new MemorySnapshotStore(), account: "fake", now: () => NOW });
  const c = new Client({ name: "p", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([c.connect(a), server.connect(b)]);
  const r: any = await c.getPrompt({ name: "room_back_in_service_notice", arguments: { room } });
  return r.messages[0].content.text as string;
};
const step = (text: string, n: string) => text.split("\n").find((l) => l.startsWith(`${n}. `)) ?? "";
const kase = (text: string, k: string) => text.split("\n").find((l) => l.startsWith(`${k}. `)) ?? "";
// A room that was out at the saved check and reads all clear now.
const recovered = async () => {
  const s = await setup();
  s.zoom.set("rm-004", "Offline", "Critical");
  await s.call("what_changed", { save: true });
  s.later(3_600_000);
  s.zoom.set("rm-004", "Available", "Healthy");
  return s;
};

test("a room back from out: Found by exact name or id, all clear, and what_changed's lines fit case A", async () => {
  const s = await recovered();
  saw(await s.call("find_room", { name: "Huddle A" }), "found", "byExact");
  saw(await s.call("find_room", { name: "rm-004" }), "byId");
  const d = await s.call("diagnose_room", { roomId: "rm-004" });
  assert.match(d.split("\n")[0]!, /^Huddle A \(Building 1, 1st Floor\): all clear\./);
  assert.ok(!d.includes(PH.couldNotCheck));
  saw(d, "allClear");
  const wc = await s.call("what_changed", { save: false });
  // The heading is the list name with no bracketed place, as step 3 says.
  assert.match(wc, /^Huddle A:\n- \[better\] Back online \(now Available; was Offline\)\.\n- \[better\] Health better: Healthy \(was Critical\)\.$/m);
  saw(wc, "backOnline", "healthBetter");
  assert.match(kase(await notice(), "A"), /starts "Back online \(now " or "Health better: Healthy" \(any capitals\) with nothing after its closing bracket but the full stop/);
});

// Codex review of 8d1d777: the camera case below stops at step 2, so case W needs the two reads to disagree. The room
// reads all clear at diagnose_room, then its health drops before what_changed reads it.
test("all clear at diagnose_room, health Warning by what_changed: back online but not fixed, which is case W", async () => {
  // Codex review of 0a85415: saved as Warning, so health does not change and only the "; not fixed: " rule makes it W.
  const s = await setup();
  s.zoom.set("rm-004", "Offline", "Warning");
  await s.call("what_changed", { save: true });
  s.later(3_600_000);
  s.zoom.set("rm-004", "Available", "Healthy");
  const d = await s.call("diagnose_room", { roomId: "rm-004" });
  assert.match(d.split("\n")[0]!, /^Huddle A \(Building 1, 1st Floor\): all clear\./);
  assert.ok(!d.includes(PH.couldNotCheck));
  s.zoom.set("rm-004", "Available", "Warning");
  const wc = await s.call("what_changed", { save: false });
  // The line sits under Huddle A's own heading, the only one in the answer (Codex review of 0a85415).
  assert.match(wc, /^1 room changed since the last check/);
  assert.match(wc, /\n\nHuddle A:\n- \[better\] Back online \(now Available; was Offline\); not fixed: its health reads Warning\.\n\n/);
  assert.ok(!wc.includes(PH.healthBetter), "no health line, so only the not-fixed rule applies");
  saw(wc, "backOnline", "notFixed");
  const text = await notice();
  assert.match(kase(text, "W"), /^W\. .*any "Health better: " or "Back online \(now " line that goes on "; not fixed: " .*Write no notice, and tell me to run diagnose_room again in a few minutes\./);
  // The cases are followed in order, first fit wins: W must come before C, A and B, or B would catch this room
  // (Codex review of f8c89e0).
  assert.match(step(text, "3"), /check these in order and follow the first that fits:$/);
  const at = (k: string) => text.split("\n").findIndex((l) => l.startsWith(`${k}. `));
  assert.ok(at("3") < at("W") && at("W") < at("C") && at("C") < at("A") && at("A") < at("B"), "step 3, then W, C, A, B");
});

// Codex review of 8d1d777: a slow Zoom really makes find_room and diagnose_room say the phrase steps 1 and 2 quote.
test("a Zoom slower than the answer budget: find_room and diagnose_room say Zoom was too slow, and the notice writes nothing", async () => {
  const nap = () => new Promise((r) => setTimeout(r, 300));
  class Slow extends FakeAccount {
    override async listRooms() { await nap(); return super.listRooms(); }
    override async getRoom(id: string) { await nap(); return super.getRoom(id); }
    override async getRoomDevices(id: string) { await nap(); return super.getRoomDevices(id); }
  }
  const server = createServer({ client: new Slow(), source: "zoom", cardHtml: null, snapshots: new MemorySnapshotStore(), account: "fake", now: () => NOW, answerBudgetMs: 50 });
  const c = new Client({ name: "t", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([c.connect(a), server.connect(b)]);
  const say = async (name: string, args: Record<string, unknown>) => ((await c.callTool({ name, arguments: args })) as any).content[0].text as string;
  const f = await say("find_room", { name: "Huddle A" });
  assert.match(f, /^Zoom was too slow to answer within /);
  saw(f, "tooSlow");
  const d = await say("diagnose_room", { roomId: "rm-004" });
  assert.match(d, /^Zoom was too slow to answer within /);
  saw(d, "tooSlow");
  const text = await notice();
  assert.match(step(text, "1"), /If it says "Zoom was too slow", .*write no notice and say why as it says it/);
  assert.match(step(text, "2"), /says "Zoom was too slow", returns any other error or fails, write no notice and say why\./);
});

test("back online with a camera still down in its details: what_changed says not fixed, but step 2 stops first", async () => {
  const s = await setup();
  await s.call("what_changed", { save: true });
  s.later(3_600_000);
  s.zoom.set("rm-001", "Available", "Healthy");
  s.zoom.deviceStatus = { "dev-001": "Online" };
  const wc = await s.call("what_changed", { save: false });
  assert.match(wc, /^- \[better\] Back online \(now Available; was Offline\); not fixed: its details still show USB camera disconnected\.$/m);
  saw(wc, "notFixed");
  // diagnose_room still reads the problem from the room's details, so step 2 stops before step 3 anyway.
  saw(await s.call("diagnose_room", { roomId: "rm-001" }), "findings");
  assert.match(kase(await notice(), "W"), /any "Health better: " or "Back online \(now " line that goes on "; not fixed: "/);
});

test("no saved check yet, or nothing changed: case C or B, never works again", async () => {
  const s = await setup();
  saw(await s.call("what_changed", { save: false }), "noPrevious");
  await s.call("what_changed", { save: true });
  s.later(3_600_000);
  assert.match(await s.call("what_changed", { save: false }), /^Nothing changed since the last check/);
  const text = await notice();
  assert.match(kase(text, "C"), /it says "No previous check to compare against\." \(there is no earlier saved check, so tell me that\)/);
  assert.match(kase(text, "B"), /^B\. Otherwise \(what_changed compared, and the room has no such line\)/);
  // Codex review of 8d1d777: what C and B tell the model to write, not only when they apply.
  assert.match(kase(text, "C"), /Write the notice as working now, not as back, and tell me why it could not be checked\.$/);
  assert.match(kase(text, "B"), /Write the notice as working now, not as back/);
  assert.match(text, /^Never write "back in service", "fixed", "working again", "works again" or "repaired" in case B or C\./m);
});

test("no match on a partial list or with Zoom down: find_room's own words, never that the room is missing", async () => {
  const s = await setup();
  (s.zoom.rooms as any).next_page_token = "more";
  const none = await s.call("find_room", { name: "Nowhere" });
  assert.match(none, /^No room matches "Nowhere" among 32 rooms that were read\. Zoom's room list was not read in full/);
  saw(none, "thatWereRead", "notInFull");
  s.zoom.fail = true;
  saw(await s.call("find_room", { name: "Nowhere" }), "listFailed");
  // Codex review of 8d1d777: on those words the notice says the room could not be checked, never that it is missing.
  assert.match(step(await notice(), "1"), /when its answer says "that were read", "could not be read" or "Could not read the room list", say the room could not be checked in the room list, not that it is missing; otherwise say no room matches\. Write no notice either way\./);
});

test("a refused name or a find_room error: the notice writes nothing and says why, never no room matching", async () => {
  const s = await setup();
  saw(await s.call("find_room", { name: "!!!" }), "giveName");
  // Same rule as the out-of-order notice (Codex review of a48151c): the error rule comes before the no-match rule.
  assert.match(step(await notice(), "1"), /^1\. Call find_room with name "Huddle A"\. If it says "Zoom was too slow", says "Give part of a room's name", returns any other error or fails, write no notice and say why as it says it; never call that no room matching\. If it lists several rooms/);
});

test("a room diagnose_room cannot check, or one read only in part: their own words, and no notice", async () => {
  const s = await setup();
  const gone = await s.call("diagnose_room", { roomId: "rm-999" });
  assert.match(gone, /^Could not check room rm-999: /);
  saw(gone, "cannotRoom");
  s.zoom.detailsFail = true;
  const part = await s.call("diagnose_room", { roomId: "rm-004" });
  assert.match(part, /This is not an all-clear\.\n\nCould not check:\n- Room details: /);
  assert.ok(!part.includes(PH.allClear));
  saw(part, "couldNotCheck");
  assert.match(step(await notice(), "2"), /If it says "Could not check room " \(it could not check the room at all\), says "Zoom was too slow", returns any other error or fails, write no notice and say why\./);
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
