// Problem streaks in the "start here" list (Muse assignment, 12/11): get_rooms_needing_attention puts the room whose
// problem has shown in more saved checks in a row first, within its severity (a warning never jumps a critical), and
// labels each room with its streak. A room no saved check shows, or a call with no saved history, keeps today's order and
// makes no streak claim. Ties keep today's order.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { roomsNeedingAttention } from "../src/attention.ts";
import { attentionCard } from "../src/card-model.ts";
import { DemoZoomRoomsClient, type ZoomRoomsClient } from "../src/client.ts";
import { MemorySnapshotStore, nextSnapshot, type Reading } from "../src/changes.ts";
import { createServer } from "../src/server.ts";

const NOW = Date.parse("2026-12-11T15:00:00Z");
const account = (rows: any[]): ZoomRoomsClient => ({
  listRooms: async () => ({ rooms: rows }),
  getRoom: async (id) => ({ id, issues: [] }),
  getRoomDevices: async () => ({ devices: [{ name: "Controller", device_type: "Controller", status: "Online" }] }),
});
const row = (id: string, status: string, health: string) => ({ id, name: id.toUpperCase(), status, health });
const checks = (...problems: string[][]) => ({ checks: problems.map((p, i) => ({ at: new Date(NOW - (problems.length - i) * 3_600_000).toISOString(), problems: p })) });
const order = (a: { rooms: { id: string }[] }) => a.rooms.map((r) => r.id);

// Three warnings, all Available: today they keep list order (w1, w2, w3).
const WARN = [row("w1", "Available", "Warning"), row("w2", "Available", "Warning"), row("w3", "Available", "Warning")];

test("within a severity, the longest problem streak comes first, and each room says its streak", async () => {
  const base = await roomsNeedingAttention(account(WARN), undefined, NOW);
  assert.deepEqual(order(base), ["w1", "w2", "w3"]);
  const a = await roomsNeedingAttention(account(WARN), undefined, NOW, { history: checks(["w3"], ["w2", "w3"], ["w1", "w2", "w3"]) });
  assert.deepEqual(order(a), ["w3", "w2", "w1"]);
  const by = Object.fromEntries(a.rooms.map((r) => [r.id, r]));
  assert.equal(by.w3!.streak, 3);
  assert.equal(by.w2!.streak, 2);
  assert.equal(by.w1!.streak, 1);
  assert.equal(by.w3!.streakSince, checks([], [], [])!.checks[0]!.at);
  assert.match(a.summary, /^1\. \[Warning\] W3: Available\.\n   Problem streak: a problem in each of the last 3 saved checks \(first seen about 3 h ago\)\.$/m);
  assert.match(a.summary, /^   Problem streak: a problem in the last saved check only \(first seen about 1 h ago\)\.$/m);
  assert.match(a.summary, /Problem streaks: from the last 3 saved checks \(what_changed saves one each time it saves\); the newest ran about 1 h ago\./);
});

test("a warning with a long streak never jumps a critical, and offline stays first among criticals", async () => {
  const rows = [row("w1", "Available", "Warning"), row("c1", "Available", "Critical"), row("o1", "Offline", "Critical")];
  const a = await roomsNeedingAttention(account(rows), undefined, NOW, { history: checks(["w1", "c1"], ["w1", "c1"], ["w1", "c1", "o1"]) });
  assert.deepEqual(order(a), ["o1", "c1", "w1"]);
});

test("a room no saved check shows keeps its place and makes no streak claim", async () => {
  const a = await roomsNeedingAttention(account(WARN), undefined, NOW, { history: checks(["w3"], ["w3"]) });
  assert.deepEqual(order(a), ["w3", "w1", "w2"]);
  const by = Object.fromEntries(a.rooms.map((r) => [r.id, r]));
  assert.equal(by.w1!.streak, undefined);
  assert.equal(by.w2!.streak, undefined);
  assert.equal(by.w1!.streakSince, undefined);
  // Only W3 carries a streak line.
  assert.equal(a.summary.match(/Problem streak:/g)?.length, 1);
});

test("rooms with the same streak keep today's order (a tie)", async () => {
  const a = await roomsNeedingAttention(account(WARN), undefined, NOW, { history: checks(["w1", "w2", "w3"], ["w1", "w2", "w3"]) });
  assert.deepEqual(order(a), ["w1", "w2", "w3"]);
  assert.ok(a.rooms.every((r) => r.streak === 2));
});

test("a gap breaks the streak: only checks in a row up to the newest count", async () => {
  const a = await roomsNeedingAttention(account(WARN), undefined, NOW, { history: checks(["w1"], ["w1"], [], ["w1"], ["w2"]) });
  const by = Object.fromEntries(a.rooms.map((r) => [r.id, r]));
  assert.equal(by.w1!.streak, undefined);
  assert.equal(by.w2!.streak, 1);
  assert.deepEqual(order(a), ["w2", "w1", "w3"]);
});

test("no saved history: today's order and wording, no streak claim", async () => {
  const base = await roomsNeedingAttention(account(WARN), undefined, NOW);
  for (const history of [undefined, { checks: [] }]) {
    const a = await roomsNeedingAttention(account(WARN), undefined, NOW, { history });
    assert.deepEqual(order(a), ["w1", "w2", "w3"]);
    assert.ok(a.rooms.every((r) => r.streak === undefined));
    assert.doesNotMatch(a.summary, /Problem streak/);
  }
  const none = await roomsNeedingAttention(account(WARN), undefined, NOW, { history: { checks: [] } });
  assert.equal(none.summary, base.summary);
});

test("saved checks that could not be read are said, and the order stays as today", async () => {
  const a = await roomsNeedingAttention(account(WARN), undefined, NOW, { history: { error: "bad file" } });
  assert.deepEqual(order(a), ["w1", "w2", "w3"]);
  assert.match(a.summary, /Problem streaks: not shown; the saved checks could not be read \(bad file\)\./);
  // Never in "Could not check": a saved file is not part of the account, so it never blocks an all-clear.
  assert.doesNotMatch(a.couldNotCheck.join("\n"), /saved checks/);
});

test("a same-kind streak names what the room list showed; a varied one says so; an older save claims no kind", async () => {
  const at = (h: number) => new Date(NOW - h * 3_600_000).toISOString();
  const history: { checks: { at: string; problems: string[]; kinds?: Record<string, string> }[] } = {
    checks: [
      { at: at(3), problems: ["w1", "w2", "w3"], kinds: { w1: "warning", w2: "offline" } },
      { at: at(2), problems: ["w1", "w2", "w3"], kinds: { w1: "warning", w2: "warning", w3: "warning" } },
      { at: at(1), problems: ["w1", "w2", "w3"], kinds: { w1: "warning", w2: "warning", w3: "warning" } },
    ],
  };
  const a = await roomsNeedingAttention(account(WARN), undefined, NOW, { history });
  const by = Object.fromEntries(a.rooms.map((r) => [r.id, r]));
  assert.equal(by.w1!.streakKind, "warning");
  assert.equal(by.w2!.streakKind, "varied");
  assert.equal(by.w3!.streakKind, undefined);
  assert.match(a.summary, /^1\. \[Warning\] W1: Available\.\n   Problem streak: a problem in each of the last 3 saved checks \(first seen about 3 h ago\), the room list showed Warning health each time\.$/m);
  assert.match(a.summary, /^2\. \[Warning\] W2: Available\.\n   Problem streak: .*, the room list's problem varied\.$/m);
  assert.match(a.summary, /^3\. \[Warning\] W3: Available\.\n   Problem streak: a problem in each of the last 3 saved checks \(first seen about 3 h ago\)\.$/m);
});

test("a saved check from the future gives no age, and a stale newest save is said", async () => {
  const history = { checks: [{ at: new Date(NOW - 3 * 86_400_000).toISOString(), problems: ["w2"] }] };
  const a = await roomsNeedingAttention(account(WARN), undefined, NOW, { history });
  assert.match(a.summary, /the newest ran about 3 days ago\./);
  const future = { checks: [{ at: new Date(NOW + 3_600_000).toISOString(), problems: ["w2"] }] };
  const f = await roomsNeedingAttention(account(WARN), undefined, NOW, { history: future });
  assert.match(f.summary, /^   Problem streak: a problem in the last saved check only\.$/m);
  assert.doesNotMatch(f.summary, /the newest ran/);
});

test("the card carries each room's streak", async () => {
  const a = await roomsNeedingAttention(account(WARN), undefined, NOW, { history: checks(["w2"], ["w2"]) });
  const card = JSON.stringify(attentionCard(a, "live" as never));
  assert.match(card, /"streak":2/);
});

test("get_rooms_needing_attention reads what_changed's saved checks (demo)", async () => {
  const demo = new DemoZoomRoomsClient();
  const list: any = await demo.listRooms();
  const problem = list.rooms.find((r: any) => /offline/i.test(r.status) || /warning|critical/i.test(r.health));
  assert.ok(problem, "the demo has a problem room");
  let snap = null as ReturnType<typeof nextSnapshot> | null;
  for (let i = 0; i < 3; i++) {
    const reading: Reading = { rooms: new Map([[problem.id, { name: problem.name, status: problem.status, health: problem.health }]]), details: new Map(), fullList: true, couldNotCheck: [], skippedDetail: [] };
    snap = nextSnapshot(reading, snap, "demo", NOW - (3 - i) * 3_600_000);
  }
  const store = new MemorySnapshotStore(snap!);
  const server = createServer({ client: demo, source: "demo", cardHtml: null, snapshots: store, account: "demo", now: () => NOW });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const c = new Client({ name: "t", version: "0" });
  await c.connect(b);
  const res: any = await c.callTool({ name: "get_rooms_needing_attention", arguments: {} });
  const room = res.structuredContent.rooms.find((r: any) => r.id === problem.id);
  assert.equal(room.streak, 3);
  assert.match(res.content[0].text, /Problem streak: a problem in each of the last 3 saved checks/);
  await c.close();
});

test("review (Sonnet, e5be8e9): a list id with spaces matches its saved, trimmed id", async () => {
  const rows = [{ id: " w1 ", name: "W1", status: "Available", health: "Warning" }, row("w2", "Available", "Warning")];
  const a = await roomsNeedingAttention(account(rows), undefined, NOW, { history: checks(["w1"], ["w1"]) });
  assert.equal(a.rooms[0]!.name, "W1");
  assert.equal(a.rooms[0]!.streak, 2);
});

// Codex review of ea2b124 (12/11).
test("review: with more problem rooms than the detail limit, the longest streak is read in detail", async () => {
  const rows = Array.from({ length: 16 }, (_, i) => row(`w${i + 1}`, "Available", "Warning"));
  const a = await roomsNeedingAttention(account(rows), 15, NOW, { history: checks(["w16"], ["w16"], ["w16"], ["w16"], ["w16"]) });
  assert.equal(a.rooms[0]!.id, "w16");
  assert.equal(a.rooms[0]!.streak, 5);
  assert.ok(!a.notReadInDetail.includes("W16"));
  assert.deepEqual(a.notReadInDetail, ["W15"]);
});

test("review: a gap breaks the streak even for a room in the newest check", async () => {
  const a = await roomsNeedingAttention(account(WARN), undefined, NOW, { history: checks(["w1"], ["w1"], [], ["w1"]) });
  assert.equal(a.rooms.find((r) => r.id === "w1")!.streak, 1);
});

test("review: a streak through every kept check says the problem may be older", async () => {
  const five = await roomsNeedingAttention(account(WARN), undefined, NOW, { history: checks(["w1"], ["w1"], ["w1"], ["w1"], ["w1"]) });
  assert.match(five.summary, /Problem streak: a problem in each of the last 5 saved checks \(first seen about 5 h ago or earlier; only the last 5 saved checks are kept\)\./);
  const three = await roomsNeedingAttention(account(WARN), undefined, NOW, { history: checks(["w1"], ["w1"], ["w1"]) });
  assert.match(three.summary, /Problem streak: a problem in each of the last 3 saved checks \(first seen about 3 h ago\)\./);
});

test("review: the footer never claims what_changed saves on every run", async () => {
  const a = await roomsNeedingAttention(account(WARN), undefined, NOW, { history: checks(["w1"]) });
  assert.match(a.summary, /Problem streaks: from the last saved check \(what_changed saves one each time it saves\)/);
});

test("review: the card shows each room's streak in words", async () => {
  const { readFileSync } = await import("node:fs");
  const view = readFileSync(new URL("../view/app.ts", import.meta.url), "utf8");
  assert.match(view, /room\.streakText/);
  const a = await roomsNeedingAttention(account(WARN), undefined, NOW, { history: checks(["w2"], ["w2"]) });
  const card = attentionCard(a, "live" as never);
  assert.equal(card.rooms[0]!.streakText, "a problem in each of the last 2 saved checks (first seen about 2 h ago)");
  // The card's text is the text answer's, word for word.
  assert.ok(a.summary.includes(`Problem streak: ${card.rooms[0]!.streakText}.`));
  const { CARD_HTML } = await import("../src/generated/card.ts");
  assert.match(CARD_HTML, /Problem streak/);
});

test("review: an unreadable saved-check file never echoes its contents", async () => {
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { FileSnapshotStore } = await import("../src/changes.ts");
  const dir = mkdtempSync(join(tmpdir(), "zr-"));
  const p = join(dir, "state.json");
  try {
    writeFileSync(p, "SECRETVALUE123");
    assert.throws(() => new FileSnapshotStore(p).load(), (e: Error) => !/SECRETVALUE/.test(e.message) && /not valid JSON/.test(e.message));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("review (Codex, 061fbe9): ordering 15,000 problem rooms by streak stays fast", async () => {
  const rows = Array.from({ length: 15_000 }, (_, i) => row(`w${i}`, "Available", "Warning"));
  const ids = rows.map((r) => r.id);
  const history = checks(ids.filter((_, i) => i % 3 === 0), ids.filter((_, i) => i % 2 === 0), ids);
  const t = Date.now();
  const a = await roomsNeedingAttention(account(rows), 15, NOW, { history });
  // The 15 read in detail are the 3-check streaks (every 6th room), in list order: the sort really ran.
  assert.deepEqual(a.rooms.map((r) => r.id), Array.from({ length: 15 }, (_, i) => `w${i * 6}`));
  assert.ok(a.rooms.every((r) => r.streak === 3));
  // Loose bound: the old per-room scans took several seconds here; a paused machine still has ample room.
  assert.ok(Date.now() - t < 10_000, `took ${Date.now() - t} ms`);
});
