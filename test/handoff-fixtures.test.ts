// End-of-shift handoff, run on fake data (12/28, the digest harness's next prompt): shift_handoff branches on exact
// phrases from get_rooms_needing_attention and what_changed. These tests call the real tools through the MCP server on a
// fake account, in the cases the handoff names, and check each phrase it quotes is what the tool really says then.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MemorySnapshotStore } from "../src/changes.ts";
import { createServer } from "../src/server.ts";
import { FakeAccount, NOW, setup, first } from "./fake-account.ts";

// The phrases the handoff quotes and branches on. Each must come out of a real tool run below (saw) and be quoted by
// the handoff (last test): one list links the two ends.
const PH = {
  repeat: "Now a repeat problem",
  streak: "Problem streak",
  listFailed: "Could not read the room list",
  morePages: "more pages of rooms than were read",
  recovered: "Recovered",
  backOnline: "Back online (now ",
  healthBetter: "Health better: ",
  notFixed: "; not fixed: ",
  notConfirmed: "; not confirmed fixed: ",
  deviceBack: "back online",
  worse: "[worse]",
  zoomId: " (Zoom room ",
} as const;
const seen = new Set<keyof typeof PH>();
const saw = (t: string, ...keys: (keyof typeof PH)[]) => {
  for (const k of keys) {
    assert.ok(t.includes(PH[k]), `the tool said ${JSON.stringify(PH[k])}`);
    seen.add(k);
  }
};
const handoff = async () => {
  const server = createServer({ client: new FakeAccount(), source: "zoom", cardHtml: null, snapshots: new MemorySnapshotStore(), account: "fake", now: () => NOW });
  const c = new Client({ name: "p", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([c.connect(a), server.connect(b)]);
  const r: any = await c.getPrompt({ name: "shift_handoff", arguments: {} });
  return r.messages[0].content.text as string;
};
const heading = (text: string, n: number) => text.split("\n").find((l) => l.startsWith(`${n}. `)) ?? "";

test("two saved problem checks: what_changed says Now a repeat problem, the attention check a 2-check streak", async () => {
  const s = await setup();
  for (let i = 0; i < 2; i++) { await s.call("what_changed", { save: true }); s.later(3_600_000); }
  const att = await s.call("get_rooms_needing_attention", {});
  assert.match(att, /^1\. \[Critical\] Conference 4B .*\n   Problem streak: a problem in each of the last 2 saved checks /m);
  const wc = await s.call("what_changed", { save: false });
  assert.match(wc, /^- \[worse\] Now a repeat problem: .* 3 checks in a row\.$/m);
  saw(att, "streak");
  saw(wc, "repeat");
});

test("three saved problem checks: nothing new from what_changed, so the repeat mark comes from the streak of 3", async () => {
  const s = await setup();
  for (let i = 0; i < 3; i++) { await s.call("what_changed", { save: true }); s.later(3_600_000); }
  assert.match(await s.call("get_rooms_needing_attention", {}), /Problem streak: a problem in each of the last 3 saved checks /);
  const wc = await s.call("what_changed", { save: false });
  assert.equal(first(wc), "Nothing changed since the last check (1 hour ago).");
  assert.doesNotMatch(wc, /Now a repeat problem/);
  // The handoff marks a repeat from either tool, so this room is still marked.
  assert.match(heading(await handoff(), 1), /"Problem streak" of 3 or more saved checks as a repeat problem/);
});

test("a room fixed after three problem checks: Recovered, with its device back online", async () => {
  const s = await setup();
  for (let i = 0; i < 3; i++) { await s.call("what_changed", { save: true }); s.later(3_600_000); }
  s.zoom.set("rm-001", "Available", "Healthy");
  s.zoom.renamedCam = true;
  const wc = await s.call("what_changed", { save: false });
  assert.match(wc, /^- \[better\] Back online \(now Available; was Offline\)\.$/m);
  assert.match(wc, /^- \[better\] Recovered: /m);
  assert.match(wc, /^- \[better\] Rally Camera \(Camera\): back online \(was Disconnected\)\.$/m);
  saw(wc, "recovered", "backOnline", "deviceBack");
});

// The case the handoff missed (12/28): the room list reads Available and Healthy, so get_rooms_needing_attention does
// not list the room, while what_changed reads its camera still down. The note must not leave it out of Still open.
test("back online but not fixed, and not in the attention list: the handoff keeps it under Still open, apart from the count", async () => {
  const s = await setup();
  await s.call("what_changed", { save: true });
  s.later(3_600_000);
  s.zoom.set("rm-001", "Available", "Healthy");
  const att = await s.call("get_rooms_needing_attention", {});
  assert.match(att, /^2 of 32 rooms need attention/);
  assert.doesNotMatch(att, /Conference 4B/);
  const wc = await s.call("what_changed", { save: false });
  assert.match(wc, /^- \[better\] Back online \(now Available; was Offline\); not fixed: its details still show Logitech Rally \(Camera\): Disconnected; USB camera disconnected\.$/m);
  assert.match(wc, /^- \[better\] Health better: Healthy \(was Critical\); not fixed: /m);
  saw(wc, "backOnline", "healthBetter", "notFixed");
  const one = heading(await handoff(), 1);
  assert.match(one, /If what_changed says a room get_rooms_needing_attention does not list came back but is not fixed or not confirmed fixed .*, add it here after the listed rooms, marked "not fixed" or "not confirmed fixed" with what_changed's reason, and leave it out of the count/);
  // Both triggers named, so a Health better line alone also keeps the room (Codex review of 40fa2f9).
  assert.match(one, /came back but is not fixed or not confirmed fixed \(a "Back online \(now " or "Health better: " line that goes on "; not fixed: " or "; not confirmed fixed: "/);
});

// Codex review of 40fa2f9: a room Healthy at the attention check that goes Offline before what_changed reads it. The
// attention list does not have it; what_changed reads it worse. The note must not leave it out of Still open.
test("healthy at the attention check, offline at the second read: the handoff adds it to Still open, apart from the count", async () => {
  const s = await setup();
  s.zoom.set("rm-001", "Available", "Healthy");
  await s.call("what_changed", { save: true });
  s.later(3_600_000);
  const att = await s.call("get_rooms_needing_attention", {});
  assert.match(att, /^2 of 32 rooms need attention/);
  assert.doesNotMatch(att, /Conference 4B/);
  s.zoom.set("rm-001", "Offline", "Critical");
  const wc = await s.call("what_changed", { save: false });
  assert.match(wc, /^Conference 4B:\n- \[worse\] Went offline \(was Available\)\.$/m);
  saw(wc, "worse");
  const one = heading(await handoff(), 1);
  assert.match(one, /If what_changed gives a room get_rooms_needing_attention does not list a "\[worse\]" line, add it here after the listed rooms, marked "not in the attention list; what_changed reads it worse" with what_changed's worse lines, and leave it out of the count \(what_changed compares with the last saved check, so never say when it went wrong\)/);
  // A worse line can be hours old (since the saved check), so no mark says it went wrong after the attention check.
  assert.doesNotMatch(one, /went wrong after the attention check/);
  assert.match(one, /A room both of these rules add is named once here, with both marks\./);
});

// Sonnet review of e13f46c: the attention check cannot read the list, what_changed still compares. Every room it reads
// worse (a repeat problem included) is "not listed", so the handoff names them with no count and no timing claim.
test("attention list unread, what_changed compares: rooms it reads worse are named with no count", async () => {
  const s = await setup();
  for (let i = 0; i < 2; i++) { await s.call("what_changed", { save: true }); s.later(3_600_000); }
  s.zoom.listOk = 0;
  assert.match(await s.call("get_rooms_needing_attention", {}), /^Could not read the room list: /);
  s.zoom.listOk = Infinity;
  const wc = await s.call("what_changed", { save: false });
  assert.match(wc, /^- \[worse\] Now a repeat problem: /m);
  const one = heading(await handoff(), 1);
  assert.match(one, /If it says "Could not read the room list", or the tool failed, say the open rooms were not checked and give no count\./);
  assert.match(one, /If get_rooms_needing_attention could not read the room list or failed, still name each such room here, with no count, marked only "what_changed reads it worse" \(whether it is in the attention list could not be checked\)\./);
});

// Codex review of 12d16f8: health better while the room computer was already online (no Back online line), and a
// device newly down in the same room, so one room is picked by both added-room rules.
test("health better but not fixed, a device newly down, not in the attention list: named once with both marks", async () => {
  const s = await setup();
  s.zoom.set("rm-001", "Available", "Critical");
  await s.call("what_changed", { save: true });
  s.later(3_600_000);
  s.zoom.set("rm-001", "Available", "Healthy");
  s.zoom.deviceStatus = { "dev-002": "Offline" };
  const att = await s.call("get_rooms_needing_attention", {});
  assert.doesNotMatch(att, /Conference 4B/);
  const wc = await s.call("what_changed", { save: false });
  assert.match(wc, /^Conference 4B:\n- \[worse\] Rally Speaker \(Speaker\): Offline \(was online\)\.\n- \[better\] Health better: Healthy \(was Critical\); not fixed: /m);
  assert.doesNotMatch(wc, /Back online/);
  saw(wc, "worse", "healthBetter", "notFixed");
  assert.match(heading(await handoff(), 1), /A room both of these rules add is named once here, with both marks\./);
});

// Codex review of 12d16f8: two rooms share a name. what_changed tells them apart by Zoom id over the whole list; the
// attention list only among the rooms it lists. The handoff matches them so one room is not given twice.
test("two rooms named Conference 4B, only one listed: both tools add its Zoom id; the handoff matches by it", async () => {
  const s = await setup();
  const twin = (s.zoom.rooms as any).rooms.find((x: any) => x.id !== "rm-001" && x.health === "Healthy");
  twin.name = "Conference 4B";
  s.zoom.set("rm-001", "Available", "Healthy");
  await s.call("what_changed", { save: true });
  s.later(3_600_000);
  s.zoom.set("rm-001", "Offline", "Critical");
  // The listed room carries its id although its twin is healthy and unlisted (Sonnet review of d6145c2).
  assert.match(await s.call("get_rooms_needing_attention", {}), /^1\. \[Critical\] Conference 4B \(Building 1, 4th Floor, Zoom room rm-001\): Offline\.$/m);
  const wc = await s.call("what_changed", { save: false });
  assert.match(wc, /^Conference 4B \(Zoom room rm-001\):\n- \[worse\] Went offline/m);
  saw(wc, "zoomId");
  assert.match(heading(await handoff(), 1), /Where both tools give a room's Zoom room id, match by that id; never match a room what_changed names with an id to a listed room shown without one\./);
});

test("two rooms named Conference 4B, the listed one unchanged and its unlisted twin worse: the ids tell them apart", async () => {
  const s = await setup();
  const twin = (s.zoom.rooms as any).rooms.find((x: any) => x.id !== "rm-001" && x.health === "Healthy");
  twin.name = "Conference 4B";
  await s.call("what_changed", { save: true });
  s.later(3_600_000);
  const att = await s.call("get_rooms_needing_attention", {});
  assert.match(att, /^1\. \[Critical\] Conference 4B \(Building 1, 4th Floor, Zoom room rm-001\): Offline\.$/m);
  twin.status = "Offline";
  const wc = await s.call("what_changed", { save: false });
  assert.match(wc, new RegExp(`^Conference 4B \\(Zoom room ${twin.id}\\):\\n- \\[worse\\] Went offline`, "m"));
  assert.doesNotMatch(wc, /Conference 4B \(Zoom room rm-001\)/);
});

test("rooms named \"Lobby\" and \"Lobby \": the attention list adds the id, as what_changed does (Codex review of 190b2f3)", async () => {
  const s = await setup();
  const twin = (s.zoom.rooms as any).rooms.find((x: any) => x.id !== "rm-001" && x.health === "Healthy");
  twin.name = "Conference 4B ";
  await s.call("what_changed", { save: true });
  s.later(3_600_000);
  assert.match(await s.call("get_rooms_needing_attention", {}), /^1\. \[Critical\] Conference 4B \(Building 1, 4th Floor, Zoom room rm-001\): Offline\.$/m);
  twin.status = "Offline";
  assert.match(await s.call("what_changed", { save: false }), new RegExp(`^Conference 4B \\(Zoom room ${twin.id}\\):$`, "m"));
});

test("a room sharing a name but with no Zoom id: no empty Zoom room label (Codex review of 1d858a9)", async () => {
  const s = await setup();
  const twin = (s.zoom.rooms as any).rooms.find((x: any) => x.id !== "rm-001" && x.health === "Healthy");
  twin.name = "Conference 4B";
  const room = (s.zoom.rooms as any).rooms.find((x: any) => x.id === "rm-001");
  delete room.id;
  room.room_id = "";
  const att = await s.call("get_rooms_needing_attention", {});
  assert.match(att, /^1\. \[Critical\] Conference 4B \(Building 1, 4th Floor\): Offline\.$/m);
  assert.doesNotMatch(att, /Zoom room \)|Zoom room ,|Zoom room $/m);
});

test("two problem rooms sharing a name past the detail limit: the not-read line gives each its Zoom id (Codex review of 1d858a9)", async () => {
  const s = await setup();
  const rows = (s.zoom.rooms as any).rooms;
  // Every room a warning, so more problem rooms than are read in detail; the last two (read last) share a name.
  for (const r of rows) if (r.health !== "Critical") r.health = "Warning";
  const [a, b] = rows.slice(-2);
  a.name = "Lobby";
  b.name = "Lobby";
  const att = await s.call("get_rooms_needing_attention", {});
  // Each of the two, by its own id (Sonnet review of 019463b: either id twice must not pass).
  const unread = att.split("\n").find((l) => / more problem rooms not read in detail: /.test(l)) ?? "";
  assert.ok(unread.includes(`Lobby (Zoom room ${a.id})`), unread);
  assert.ok(unread.includes(`Lobby (Zoom room ${b.id})`), unread);
  assert.notEqual(a.id, b.id);
});

test("a large account: the shared-name check stays linear (Codex review of 7e56a61)", async () => {
  const s = await setup();
  const rows = (s.zoom.rooms as any).rooms;
  const base = rows[rows.length - 1];
  for (let i = 0; i < 20_000; i++) rows.push({ ...base, id: `big-${i}`, room_id: `big-${i}`, name: `Huddle ${i}`, status: "Available", health: "Warning" });
  (s.zoom.rooms as any).total_records = rows.length;
  const t0 = performance.now();
  const att = await s.call("get_rooms_needing_attention", {});
  assert.match(att, /more problem rooms not read in detail: /);
  assert.ok(performance.now() - t0 < 4000, `took ${Math.round(performance.now() - t0)} ms`);
});

test("the device status knob leaves the shared demo data alone (Sonnet review of e13f46c)", async () => {
  const a = await setup();
  a.zoom.deviceStatus = { "dev-001": "Online" };
  const set: any = await a.zoom.getRoomDevices("rm-001");
  assert.equal(set.devices.find((x: any) => x.id === "dev-001").status, "Online");
  const b = await setup();
  const d: any = await b.zoom.getRoomDevices("rm-001");
  assert.equal(d.devices.find((x: any) => x.id === "dev-001").status, "Disconnected");
});

test("back online with its details unread: not confirmed fixed", async () => {
  const s = await setup();
  await s.call("what_changed", { save: true });
  s.later(3_600_000);
  s.zoom.set("rm-001", "Available", "Healthy");
  s.zoom.detailsFail = true;
  const wc = await s.call("what_changed", { save: false });
  assert.match(wc, /^- \[better\] Back online \(now Available; was Offline\); not confirmed fixed: /m);
  saw(wc, "notConfirmed");
});

test("Zoom down: the attention check says it could not read the room list, and what_changed fails", async () => {
  const s = await setup();
  await s.call("what_changed", { save: true });
  s.zoom.fail = true;
  const att = await s.call("get_rooms_needing_attention", {});
  assert.match(att, /^Could not read the room list: .*503/);
  saw(att, "listFailed");
  const wc: any = await s.raw("what_changed", { save: false });
  assert.equal(wc.isError, true);
});

test("Zoom has more pages than were read: the attention check says so", async () => {
  const s = await setup();
  (s.zoom.rooms as any).next_page_token = "more";
  const att = await s.call("get_rooms_needing_attention", {});
  assert.match(att, /Room list: Zoom has more pages of rooms than were read\./);
  saw(att, "morePages");
});

// Kept last: node runs a file's tests in order, so every run above has filled `seen` first. Run alone, the link to
// real runs cannot be checked: skipped then, said as skipped, never passed.
test("the handoff quotes the phrases these tool runs produce", async (t) => {
  const text = await handoff();
  if (seen.size === 0) {
    for (const k of Object.keys(PH) as (keyof typeof PH)[]) assert.ok(text.includes(PH[k]), `the handoff quotes ${JSON.stringify(PH[k])}`);
    t.skip("run with the whole file: no tool run above filled the phrases it saw");
    return;
  }
  for (const k of Object.keys(PH) as (keyof typeof PH)[]) {
    assert.ok(seen.has(k), `a tool run above produced ${JSON.stringify(PH[k])}`);
    assert.ok(text.includes(PH[k]), `the handoff quotes ${JSON.stringify(PH[k])}`);
  }
});
