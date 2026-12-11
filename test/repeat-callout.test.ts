// Repeat-problem callout (Muse assignment, 12/11): what_changed names a room as now a repeat problem when this check
// makes its problem streak reach 3 checks in a row for the first time (the 2 newest saved checks and this one). A room
// already at 3 or more before gets no callout; a streak that breaks keeps the recovery wording.
import { test } from "node:test";
import assert from "node:assert/strict";
import { compare, nextSnapshot, type Reading, type Snapshot } from "../src/changes.ts";

const NOW = Date.parse("2026-12-11T15:00:00Z");
const H = 3_600_000;
const reading = (status: string, health: string, full = true): Reading => ({ rooms: new Map([["a", { name: "Boardroom", status, health }]]), details: new Map(), fullList: full, couldNotCheck: [], skippedDetail: [] });
const saved = (...steps: [string, string][]): Snapshot => {
  let snap: Snapshot | null = null;
  steps.forEach(([s, h], i) => (snap = nextSnapshot(reading(s, h), snap, "acct", NOW - (steps.length - i) * H)));
  return snap!;
};
const out = (prev: Snapshot, s: string, h: string) => compare(reading(s, h), prev, NOW).changes;
const OK: [string, string] = ["Available", "Healthy"];
const OFF: [string, string] = ["Offline", "Critical"];
const WARN: [string, string] = ["Available", "Warning"];

test("a streak reaching 3 checks with this one is called a repeat problem, worse", () => {
  const c = out(saved(OK, OFF, OFF), "Offline", "Critical");
  const hit = c.find((x) => x.text.startsWith("Now a repeat problem"));
  assert.ok(hit, c.map((x) => x.text).join(" | "));
  assert.equal(hit!.direction, "worse");
  assert.equal(hit!.text, "Now a repeat problem: the room list shows a problem in this check and showed one in each of the last 2 saved checks (from 2 hours ago to 1 hour ago), 3 checks in a row.");
});

test("a mixed-kind streak counts too (offline, then Warning)", () => {
  assert.ok(out(saved(OFF, WARN), "Available", "Warning").some((x) => x.text.startsWith("Now a repeat problem")));
});

test("a room already at 3 or more before gets no repeat callout", () => {
  for (const prev of [saved(OFF, OFF, OFF), saved(OK, OFF, OFF, OFF), saved(OFF, OFF, OFF, OFF, OFF)]) {
    assert.ok(!out(prev, "Offline", "Critical").some((x) => x.text.startsWith("Now a repeat problem")));
  }
});

test("a broken streak gets no repeat callout; the recovery wording stays", () => {
  const c = out(saved(OFF, OFF, OFF), "Available", "Healthy");
  assert.ok(!c.some((x) => x.text.startsWith("Now a repeat problem")));
  assert.ok(c.some((x) => x.text.startsWith("Recovered:")));
  // A gap: problem, clean, problem, now problem is 2 in a row, not 3.
  assert.ok(!out(saved(OFF, OK, OFF), "Offline", "Critical").some((x) => x.text.startsWith("Now a repeat problem")));
});

test("2 in a row is not yet a repeat problem", () => {
  assert.ok(!out(saved(OK, OK, OFF), "Offline", "Critical").some((x) => x.text.startsWith("Now a repeat problem")));
});

test("no status or health from Zoom this time is never a strike", () => {
  assert.ok(!out(saved(OK, OFF, OFF), "unknown", "unknown").some((x) => x.text.startsWith("Now a repeat problem")));
});

test("saved times later than now are said plainly", () => {
  let snap: Snapshot | null = null;
  [OFF, OFF].forEach(([s, h], i) => (snap = nextSnapshot(reading(s, h), snap, "acct", NOW + (i + 1) * H)));
  const hit = out(snap!, "Offline", "Critical").find((x) => x.text.startsWith("Now a repeat problem"));
  assert.match(hit!.text, /their saved times are later than now, so this computer's clock may have changed, 3 checks in a row\.$/);
});

test("the headline counts a repeat problem apart, never as a room that changed", () => {
  const r = compare(reading("Offline", "Critical"), saved(OK, OFF, OFF), NOW);
  assert.equal(r.summary, "1 room is now a repeat problem (a problem in 3 checks in a row); no other changes in what could be compared since the last check (1 hour ago).");
});

test("review (Sonnet, 8138564): the repeat line is marked in the structured changes; other lines are not", () => {
  const r = compare(reading("Offline", "Critical"), saved(OK, OFF, OFF), NOW);
  assert.deepEqual(r.changes.map((c) => c.kind ?? null), ["repeat"]);
  const plain = compare(reading("Offline", "Critical"), saved(OK, OK, OK), NOW);
  assert.ok(plain.changes.every((c) => c.kind === undefined));
});

// Codex review of a779dee (12/11).
test("review: a room confirmed new after 2 partial lists that showed it with a problem is now a repeat problem", () => {
  const two = (full: boolean, aOn: boolean): Reading => ({
    rooms: new Map([["z", { name: "Zed", status: "Available", health: "Healthy" }], ...(aOn ? [["a", { name: "Boardroom", status: "Offline", health: "Critical" }] as const] : [])]),
    details: new Map(),
    fullList: full,
    couldNotCheck: [],
    skippedDetail: [],
  });
  let snap: Snapshot | null = nextSnapshot(two(true, false), null, "acct", NOW - 3 * H);
  snap = nextSnapshot(two(false, true), snap, "acct", NOW - 2 * H);
  snap = nextSnapshot(two(false, true), snap, "acct", NOW - H);
  const c = compare(two(true, true), snap, NOW).changes.map((x) => x.text);
  assert.ok(c.some((t) => t.startsWith("New room in the account")), c.join(" | "));
  assert.ok(c.some((t) => t.startsWith("Now a repeat problem")), c.join(" | "));
});

test("review: only the saved times that are later than now are called so", () => {
  let snap: Snapshot | null = null;
  [[OFF, NOW - H], [OFF, NOW + H]].forEach(([[s, h], at]: any) => (snap = nextSnapshot(reading(s, h), snap, "acct", at)));
  const hit = out(snap!, "Offline", "Critical").find((x) => x.text.startsWith("Now a repeat problem"));
  assert.match(hit!.text, /; one of their saved times is later than now, so this computer's clock may have changed, 3 checks in a row\.$/);
});
