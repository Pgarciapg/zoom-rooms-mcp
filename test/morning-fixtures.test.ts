// Morning room check, run on fake data (12/28, after the digest and shift handoff harnesses): morning_room_check
// branches on exact phrases from get_rooms_needing_attention and what_changed. These tests call the real tools through
// the MCP server on a fake account, in the cases the morning check names, and check each phrase it quotes is what the
// tool really says then. The morning check saves (what_changed's default), unlike the handoff.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MemorySnapshotStore } from "../src/changes.ts";
import { createServer } from "../src/server.ts";
import { FakeAccount, NOW, setup } from "./fake-account.ts";

const PH = {
  repeat: "Now a repeat problem",
  streak: "Problem streak",
  recovered: "Recovered",
  backOnline: "Back online (now ",
  healthBetter: "Health better: ",
  notFixed: "; not fixed: ",
  notConfirmed: "; not confirmed fixed: ",
  zoomId: " (Zoom room ",
  listFailed: "Could not read the room list",
  morePages: "more pages of rooms than were read",
} as const;
const seen = new Set<keyof typeof PH>();
const saw = (t: string, ...keys: (keyof typeof PH)[]) => {
  for (const k of keys) {
    assert.ok(t.includes(PH[k]), `the tool said ${JSON.stringify(PH[k])}`);
    seen.add(k);
  }
};
const morning = async () => {
  const server = createServer({ client: new FakeAccount(), source: "zoom", cardHtml: null, snapshots: new MemorySnapshotStore(), account: "fake", now: () => NOW });
  const c = new Client({ name: "p", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([c.connect(a), server.connect(b)]);
  const r: any = await c.getPrompt({ name: "morning_room_check", arguments: {} });
  return r.messages[0].content.text as string;
};
const step = (text: string, n: number) => text.split("\n").find((l) => l.startsWith(`${n}. `)) ?? "";

test("two saved problem checks, then the morning check: Now a repeat problem, and the attention check's streak of 2", async () => {
  const s = await setup();
  for (let i = 0; i < 2; i++) { await s.call("what_changed", { save: true }); s.later(86_400_000); }
  const att = await s.call("get_rooms_needing_attention", {});
  assert.match(att, /Conference 4B .*\n   Problem streak: a problem in each of the last 2 saved checks /);
  const wc = await s.call("what_changed", {});
  assert.match(wc, /^- \[worse\] Now a repeat problem: .* 3 checks in a row\.$/m);
  saw(att, "streak");
  saw(wc, "repeat");
});

test("a room fixed overnight after three problem checks: Recovered; a room back online but not fixed: never recovered", async () => {
  let s = await setup();
  for (let i = 0; i < 3; i++) { await s.call("what_changed", { save: true }); s.later(86_400_000); }
  s.zoom.set("rm-001", "Available", "Healthy");
  s.zoom.renamedCam = true;
  saw(await s.call("what_changed", {}), "recovered", "backOnline");
  // Three saved problem checks, so a wrong Recovered could show here (Codex review of dd0f4f4).
  s = await setup();
  for (let i = 0; i < 3; i++) { await s.call("what_changed", { save: true }); s.later(86_400_000); }
  s.zoom.set("rm-001", "Available", "Healthy");
  const wc = await s.call("what_changed", {});
  assert.match(wc, /^- \[better\] Back online \(now Available; was Offline\); not fixed: /m);
  assert.doesNotMatch(wc, /Recovered: /);
  saw(wc, "healthBetter", "notFixed");
});

test("back online with its details unread: not confirmed fixed", async () => {
  const s = await setup();
  await s.call("what_changed", { save: true });
  s.later(86_400_000);
  s.zoom.set("rm-001", "Available", "Healthy");
  s.zoom.detailsFail = true;
  saw(await s.call("what_changed", {}), "notConfirmed");
});

test("saved checks unreadable: the attention check says its problem streaks could not be read", async () => {
  const zoom = new FakeAccount();
  const broken = { where: "test", load: () => { throw new Error("bad file"); }, save: () => {} };
  const server = createServer({ client: zoom, source: "zoom", cardHtml: null, snapshots: broken as any, account: "fake", now: () => NOW });
  const c = new Client({ name: "t", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([c.connect(a), server.connect(b)]);
  const r: any = await c.callTool({ name: "get_rooms_needing_attention", arguments: {} });
  const att = (r.content as any[]).map((x) => x.text).join("\n");
  assert.match(att, /^Problem streaks: not shown; the saved checks could not be read /m);
  assert.match(step(await morning(), 0), /if get_rooms_needing_attention says its problem streaks could not be read/);
});

// The handoff's twin case (Sonnet review of d6145c2), in the morning check: step 0 names each room once across both
// tools, so a room what_changed names with an id must be matched by that id, never to its twin.
test("two rooms named Conference 4B, both offline, both newly repeat problems: each carries its own Zoom id in both tools", async () => {
  const s = await setup();
  const twin = (s.zoom.rooms as any).rooms.find((x: any) => x.id !== "rm-001" && x.health === "Healthy");
  twin.name = "Conference 4B";
  twin.status = "Offline";
  for (let i = 0; i < 2; i++) { await s.call("what_changed", { save: true }); s.later(86_400_000); }
  const att = await s.call("get_rooms_needing_attention", {});
  assert.match(att, /Conference 4B \(Building 1, 4th Floor, Zoom room rm-001\)/);
  // One more saved check: both twins now have a streak of 3 in the attention list as well, so step 0 gets each room
  // from both tools and must match them by id (Codex review of dd0f4f4).
  {
    const s3 = await setup();
    const t3 = (s3.zoom.rooms as any).rooms.find((x: any) => x.id === twin.id);
    t3.name = "Conference 4B";
    t3.status = "Offline";
    for (let i = 0; i < 3; i++) { await s3.call("what_changed", { save: true }); s3.later(86_400_000); }
    const att3 = await s3.call("get_rooms_needing_attention", {});
    assert.match(att3, /Conference 4B \(Building 1, 4th Floor, Zoom room rm-001\): Offline\.\n   Problem streak: a problem in each of the last 3 saved checks /);
    assert.match(att3, new RegExp(`Conference 4B \\([^)]*Zoom room ${twin.id}\\): Offline\\.\\n   Problem streak: a problem in each of the last 3 saved checks `));
  }
  assert.match(att, new RegExp(`Conference 4B \\([^)]*Zoom room ${twin.id}\\)`));
  const wc = await s.call("what_changed", {});
  assert.match(wc, new RegExp(`^Conference 4B \\(Zoom room ${twin.id}\\):`, "m"));
  saw(wc, "zoomId");
  assert.match(wc, new RegExp(`^Conference 4B \\(Zoom room ${twin.id}\\):\\n- \\[worse\\] Now a repeat problem: `, "m"));
  const zero = step(await morning(), 0);
  assert.match(zero, /Name each room once, with how long the tools say; match the two tools' rooms by name, and where both give a room's Zoom room id \(what_changed as " \(Zoom room <id>\)" after the name, get_rooms_needing_attention as "Zoom room <id>" in its brackets\), by that id; never match a room what_changed names with an id to a listed room shown without one; if one room shows up as both, use what_changed/);
});

// Sonnet review of 06c8f1a: step 1 quotes the tool's own words for an unread and a partly read room list.
test("Zoom down, then more pages than were read: the attention check's words, as step 1 quotes them", async () => {
  const s = await setup();
  s.zoom.fail = true;
  saw(await s.call("get_rooms_needing_attention", {}), "listFailed");
  s.zoom.fail = false;
  (s.zoom.rooms as any).next_page_token = "more";
  saw(await s.call("get_rooms_needing_attention", {}), "morePages");
  const one = step(await morning(), 1);
  assert.match(one, /If it says "Could not read the room list", or the tool failed, say the account was not checked and give no count\./);
  assert.match(one, /If it says Zoom has "more pages of rooms than were read", the list was only partly read: say the count covers only the rooms read\./);
});

// Kept last: node runs a file's tests in order, so every run above has filled `seen` first.
test("the morning check quotes the phrases these tool runs produce", async (t) => {
  const text = await morning();
  if (seen.size === 0) {
    for (const k of Object.keys(PH) as (keyof typeof PH)[]) assert.ok(text.includes(PH[k]), `the morning check quotes ${JSON.stringify(PH[k])}`);
    t.skip("run with the whole file: no tool run above filled the phrases it saw");
    return;
  }
  for (const k of Object.keys(PH) as (keyof typeof PH)[]) {
    assert.ok(seen.has(k), `a tool run above produced ${JSON.stringify(PH[k])}`);
    assert.ok(text.includes(PH[k]), `the morning check quotes ${JSON.stringify(PH[k])}`);
  }
});
