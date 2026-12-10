// Repeat problems (Muse assignment, 12/10): diagnose_rooms marks a room that had a problem in each of the last 3 checks
// what_changed saved, with the count. A problem only in the latest check is not marked; fewer than 3 saved checks is
// said to be too short, never guessed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { DemoZoomRoomsClient, type ZoomRoomsClient } from "../src/client.ts";
import { diagnoseRooms } from "../src/diagnose-rooms.ts";
import { HISTORY_KEEP, isSnapshot, MemorySnapshotStore, nextSnapshot, type Reading } from "../src/changes.ts";
import { createServer } from "../src/server.ts";

const NOW = Date.parse("2026-12-10T15:00:00Z");
const ok = [{ name: "Zoom Rooms Controller", device_type: "Controller", status: "Online" }];
const account = (rows: any[]): ZoomRoomsClient => ({
  listRooms: async () => ({ rooms: rows }),
  getRoom: async (id) => ({ id, name: id.toUpperCase(), issues: [] }),
  getRoomDevices: async () => ({ devices: ok }),
});
const row = (id: string, status: string, health: string) => ({ id, name: id.toUpperCase(), status, health });
const checks = (...problems: string[][]) => ({ checks: problems.map((p, i) => ({ at: new Date(NOW - (problems.length - i) * 3_600_000).toISOString(), problems: p })) });
const ROWS = [row("a", "Offline", "Critical"), row("b", "Available", "Warning"), row("c", "Available", "Healthy")];

test("a room with a problem in each of the last 3 saved checks is a repeat problem, with the streak", async () => {
  const d = await diagnoseRooms(account(ROWS), NOW, undefined, { history: checks(["a"], ["a", "b"], ["a"], ["a", "b"]) });
  const a = d.rooms.find((r) => r.id === "a")!;
  assert.equal(a.repeat, 4);
  assert.match(d.summary, /^- A, location not reported \(id a\): .*; repeat problem: a problem in each of the last 4 saved checks \(from about 4 h ago to about 1 h ago\)$/m);
  assert.match(d.summary, /Repeat problems: 1 room had a problem in each of the last 3 or more saved checks \(marked below\)\./);
  assert.deepEqual(d.history, { checks: 4, note: null });
});

test("a problem only in the latest saved check is not a repeat problem", async () => {
  const d = await diagnoseRooms(account(ROWS), NOW, undefined, { history: checks([], [], ["b"]) });
  assert.equal(d.rooms.find((r) => r.id === "b")!.repeat, undefined);
  assert.doesNotMatch(d.summary, /repeat problem:/);
  assert.match(d.summary, /Repeat problems: none of these rooms had a problem in each of the last 3 saved checks\./);
});

test("a gap in the streak breaks it", async () => {
  const d = await diagnoseRooms(account(ROWS), NOW, undefined, { history: checks(["b"], ["b"], [], ["b"], ["b"]) });
  assert.equal(d.rooms.find((r) => r.id === "b")!.repeat, undefined);
});

test("fewer than 3 saved checks: the history is said to be too short", async () => {
  const d = await diagnoseRooms(account(ROWS), NOW, undefined, { history: checks(["a"], ["a"]) });
  assert.ok(d.rooms.every((r) => r.repeat === undefined));
  assert.match(d.summary, /Repeat problems: not checked; only 2 saved checks; 3 are needed \(each what_changed run that saves adds one\)\./);
  const none = await diagnoseRooms(account(ROWS), NOW, undefined, { history: { checks: [] } });
  assert.match(none.summary, /only 0 saved checks; 3 are needed/);
});

test("saved checks that could not be read are said, never guessed", async () => {
  const d = await diagnoseRooms(account(ROWS), NOW, undefined, { history: { error: "bad file" } });
  assert.match(d.summary, /Repeat problems: not checked; the saved checks could not be read \(bad file\)\./);
});

test("without history asked, diagnose_rooms says nothing about repeats", async () => {
  const d = await diagnoseRooms(account(ROWS), NOW);
  assert.doesNotMatch(d.summary, /Repeat problems/);
  assert.equal(d.history, undefined);
});

test("each saved check records its problem rooms, keeping the last few", async () => {
  const reading = (ids: [string, string, string][]): Reading => ({
    rooms: new Map(ids.map(([id, status, health]) => [id, { name: id, status, health }])),
    details: new Map(),
    fullList: true,
    couldNotCheck: [],
    skippedDetail: [],
  });
  let snap = nextSnapshot(reading([["a", "Offline", "Healthy"], ["b", "Available", "Warning"], ["c", "Available", "Healthy"], ["d", "unknown", "unknown"]]), null, "acct", NOW);
  assert.deepEqual(snap.history, [{ at: new Date(NOW).toISOString(), full: true, problems: ["a", "b"], kinds: { a: "offline", b: "warning" } }]);
  assert.ok(isSnapshot(snap));
  for (let i = 1; i <= HISTORY_KEEP + 2; i++) snap = nextSnapshot(reading([["a", "Offline", "Healthy"]]), snap, "acct", NOW + i * 60_000);
  assert.equal(snap.history!.length, HISTORY_KEEP);
  assert.ok(!isSnapshot({ ...snap, history: [{ at: "nope", problems: [] }] }));
});

test("end to end on the demo: after 3 what_changed runs, diagnose_rooms marks the rooms that stayed broken", async () => {
  let t = NOW;
  const store = new MemorySnapshotStore();
  const server = createServer({ client: new DemoZoomRoomsClient(), source: "demo", cardHtml: null, snapshots: store, account: "demo", now: () => t });
  const c = new Client({ name: "t", version: "0" });
  const [x, y] = InMemoryTransport.createLinkedPair();
  await Promise.all([c.connect(x), server.connect(y)]);
  const diag = async () => ((await c.callTool({ name: "diagnose_rooms", arguments: {} })) as any).content[0].text as string;
  assert.match(await diag(), /Repeat problems: not checked; only 0 saved checks/);
  for (let i = 0; i < 3; i++) {
    t += 3_600_000;
    await c.callTool({ name: "what_changed", arguments: {} });
  }
  const text = await diag();
  assert.match(text, /Repeat problems: \d+ rooms? had a problem in each of the last 3 or more saved checks/);
  // Ages from the server's clock (3 h, 2 h and 1 h before its "now"), never the wall clock (Codex review of 753fcc0).
  t += 3_600_000;
  assert.match(await diag(), /repeat problem: a problem in each of the last 3 saved checks \(from about 3 h ago to about 1 h ago\)/);
});

// Sonnet review of ade8a05 (12/10).
test("the streak is looked up by the room list's id, even when the profile gives another id", async () => {
  const client: ZoomRoomsClient = { ...account([row("a", "Offline", "Critical")]), getRoom: async () => ({ id: "other", name: "A", issues: [] }) };
  const d = await diagnoseRooms(client, NOW, undefined, { history: checks(["a"], ["a"], ["a"]) });
  assert.equal(d.rooms[0]!.repeat, 3);
});

test("a partly read check without the room ends the streak; it is never bridged", async () => {
  const h = checks(["a"], ["a"], [], ["a"], ["a"]);
  h.checks[2] = { ...h.checks[2]!, full: false } as any;
  const d = await diagnoseRooms(account(ROWS), NOW, undefined, { history: h });
  assert.equal(d.rooms.find((r) => r.id === "a")!.repeat, undefined);
});

test("a status Zoom left out is never a strike", async () => {
  const reading = (status: string): Reading => ({ rooms: new Map([["a", { name: "a", status, health: "unknown" }]]), details: new Map(), fullList: true, couldNotCheck: [], skippedDetail: [] });
  let snap = nextSnapshot(reading("Offline"), null, "acct", NOW);
  snap = nextSnapshot(reading("unknown"), snap, "acct", NOW + 60_000);
  assert.deepEqual(snap.history!.map((c) => c.problems), [["a"], []]);
});

test("a partly read check that lists the room with its problem keeps the streak", async () => {
  const h = checks(["a"], ["a"], ["a"]);
  h.checks[1] = { ...h.checks[1]!, full: false } as any;
  const d = await diagnoseRooms(account(ROWS), NOW, undefined, { history: h });
  assert.equal(d.rooms.find((r) => r.id === "a")!.repeat, 3);
});

// Codex review of 05ee3f1 (12/10).
test("saving a partly read list keeps the strike of a problem room it did read", async () => {
  const reading: Reading = { rooms: new Map([["b", { name: "b", status: "Available", health: "Warning" }]]), details: new Map(), fullList: false, couldNotCheck: [], skippedDetail: [] };
  const snap = nextSnapshot(reading, null, "acct", NOW);
  assert.deepEqual(snap.history, [{ at: new Date(NOW).toISOString(), full: false, problems: ["b"], kinds: { b: "warning" } }]);
});

// Problem age in triage (Muse assignment, 12/10): within one severity group the longer-running problem goes first, with
// how long it has been showing; a room with no history keeps its place and gets no age claim.
const SAME = [row("x", "Available", "Warning"), row("y", "Available", "Warning"), row("z", "Available", "Warning")];
const warnAccount = (): ZoomRoomsClient => ({
  listRooms: async () => ({ rooms: SAME }),
  getRoom: async (id) => ({ id, name: id.toUpperCase(), issues: [{ issue: "Controller high CPU (92%)", severity: "warning" }] }),
  getRoomDevices: async () => ({ devices: ok }),
});

test("two same-severity rooms: the longer streak goes first, each says how long", async () => {
  const d = await diagnoseRooms(warnAccount(), NOW, undefined, { history: checks([], ["y"], ["x", "y"]) });
  assert.deepEqual(d.rooms.map((r) => [r.id, r.streak ?? 0]), [["y", 2], ["x", 1], ["z", 0]]);
  assert.match(d.summary, /^- Y, .*; a problem in the last 2 saved checks \(first seen about 2 h ago\)$/m);
  assert.match(d.summary, /^- X, .*; a problem in the last saved check \(first seen about 1 h ago\)$/m);
});

test("a room with no history keeps its place and gets no age claim", async () => {
  const d = await diagnoseRooms(warnAccount(), NOW, undefined, { history: checks(["z"]) });
  assert.deepEqual(d.rooms.map((r) => r.id), ["z", "x", "y"]);
  for (const id of ["x", "y"]) {
    assert.equal(d.rooms.find((r) => r.id === id)!.streak, undefined);
    assert.match(d.summary, new RegExp(`^- ${id.toUpperCase()}, (?:(?!a problem in the last|repeat problem).)*$`, "m"));
  }
});

test("a streak broken by a check without the problem counts only the checks since", async () => {
  const d = await diagnoseRooms(warnAccount(), NOW, undefined, { history: checks(["x"], ["x"], [], ["x"]) });
  const x = d.rooms.find((r) => r.id === "x")!;
  assert.equal(x.streak, 1);
  assert.equal(x.repeat, undefined);
  assert.equal(d.rooms[0]!.id, "x");
});

test("age never reorders across severity groups", async () => {
  const rows = [row("w", "Available", "Warning"), row("o", "Offline", "Critical")];
  const d = await diagnoseRooms(account(rows), NOW, undefined, { history: checks(["w"], ["w"], ["w"]) });
  assert.deepEqual(d.rooms.map((r) => r.id), ["o", "w"]);
});

// Sonnet review of 58af3b4 (12/10).
test("the history line says when the newest saved check ran, so an old save is never read as live", async () => {
  const old = { checks: [{ at: new Date(NOW - 5 * 86_400_000).toISOString(), problems: ["a"] }] };
  const d = await diagnoseRooms(account(ROWS), NOW, undefined, { history: old });
  assert.match(d.summary, /Repeat problems: not checked; only 1 saved check; .* The newest saved check ran about 5 days ago\./);
  assert.match(d.summary, /^- A, .*; a problem in the last saved check \(first seen about 5 days ago\)$/m);
});

// Codex review of d4da94a (12/10).
test("a long-running warning never outranks a critical fault in the same group", async () => {
  const rows = [row("w", "Available", "Warning"), row("c", "Available", "Critical")];
  const client: ZoomRoomsClient = {
    listRooms: async () => ({ rooms: rows }),
    getRoom: async (id) => ({ id, name: id.toUpperCase(), issues: [{ issue: "Controller high CPU (92%)", severity: id === "c" ? "critical" : "warning" }] }),
    getRoomDevices: async () => ({ devices: ok }),
  };
  const d = await diagnoseRooms(client, NOW, undefined, { history: checks(["w"], ["w"], ["w"]) });
  assert.deepEqual(d.rooms.map((r) => [r.id, r.triage, r.level]), [["c", "faulted", "critical"], ["w", "faulted", "warning"]]);
});

// Kind of problem across a streak (Muse assignment, 12/10).
const kinded = (...c: [string[], Record<string, string> | undefined][]) => ({ checks: c.map(([p, k], i) => ({ at: new Date(NOW - (c.length - i) * 3_600_000).toISOString(), problems: p, ...(k ? { kinds: k } : {}) })) });

test("a streak of one kind names it", async () => {
  const d = await diagnoseRooms(account(ROWS), NOW, undefined, { history: kinded([["a"], { a: "offline" }], [["a"], { a: "offline" }], [["a"], { a: "offline" }]) });
  assert.equal(d.rooms.find((r) => r.id === "a")!.streakKind, "offline");
  assert.match(d.summary, /^- A, .*; repeat problem: a problem in each of the last 3 saved checks \(from about 3 h ago to about 1 h ago\), the room list showed offline each time$/m);
  const one = await diagnoseRooms(account(ROWS), NOW, undefined, { history: kinded([["b"], { b: "warning" }]) });
  assert.match(one.summary, /^- B, .*; a problem in the last saved check \(first seen about 1 h ago\), the room list showed Warning health$/m);
});

test("a streak whose kind changed says the problem varied", async () => {
  const d = await diagnoseRooms(account(ROWS), NOW, undefined, { history: kinded([["a"], { a: "warning" }], [["a"], { a: "offline" }]) });
  assert.equal(d.rooms.find((r) => r.id === "a")!.streakKind, "varied");
  assert.match(d.summary, /^- A, .*; a problem in the last 2 saved checks \(first seen about 2 h ago\), the room list's problem varied$/m);
});

test("an older save with no kind still counts toward the streak but no kind is claimed", async () => {
  const d = await diagnoseRooms(account(ROWS), NOW, undefined, { history: kinded([["a"], undefined], [["a"], { a: "offline" }], [["a"], { a: "offline" }]) });
  const a = d.rooms.find((r) => r.id === "a")!;
  assert.equal(a.repeat, 3);
  assert.equal(a.streakKind, undefined);
  assert.match(d.summary, /^- A, .*saved checks \(from about 3 h ago to about 1 h ago\)$/m);
});

// Sonnet review of 432bcba (12/10).
test("an unknown kind word keeps the saved file and claims no kind", async () => {
  const reading: Reading = { rooms: new Map([["a", { name: "a", status: "Offline", health: "Critical" }]]), details: new Map(), fullList: true, couldNotCheck: [], skippedDetail: [] };
  const snap = nextSnapshot(reading, null, "acct", NOW);
  const odd = { ...snap, history: [{ ...snap.history![0]!, kinds: { a: "degraded" } }] };
  assert.ok(isSnapshot(odd));
  const d = await diagnoseRooms(account(ROWS), NOW, undefined, { history: kinded([["a"], { a: "degraded" }]) });
  assert.equal(d.rooms.find((r) => r.id === "a")!.streakKind, undefined);
});

test("a room id like __proto__ keeps its kind as its own entry", async () => {
  const reading: Reading = { rooms: new Map([["__proto__", { name: "p", status: "Offline", health: "Healthy" }]]), details: new Map(), fullList: true, couldNotCheck: [], skippedDetail: [] };
  const snap = nextSnapshot(reading, null, "acct", NOW);
  assert.ok(Object.hasOwn(snap.history![0]!.kinds!, "__proto__"));
  assert.equal(snap.history![0]!.kinds!["__proto__"], "offline");
  const back = JSON.parse(JSON.stringify(snap));
  assert.ok(isSnapshot(back));
});

// Codex review of 93f6757 (12/10).
test("a kind word that is an object property name claims no kind", async () => {
  for (const word of ["constructor", "toString", "__proto__"]) {
    const d = await diagnoseRooms(account(ROWS), NOW, undefined, { history: kinded([["a"], { a: word }]) });
    assert.equal(d.rooms.find((r) => r.id === "a")!.streakKind, undefined, word);
    assert.doesNotMatch(d.summary, /native code|room list showed/);
  }
});
