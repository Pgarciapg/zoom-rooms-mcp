// Recovery callout (Muse assignment, 12/10): what_changed names a room as recovered when the saved checks showed it with
// a problem in each of the last 3 or more and the room list now shows it up with no problem, with the streak it ended.
// A one-check problem keeps the plain lines; a room still showing a problem gets no recovery line.
import { test } from "node:test";
import assert from "node:assert/strict";
import { compare, nextSnapshot, type Reading, type Snapshot } from "../src/changes.ts";

const NOW = Date.parse("2026-12-10T15:00:00Z");
const H = 3_600_000;
const reading = (status: string, health: string): Reading => ({ rooms: new Map([["a", { name: "Boardroom", status, health }]]), details: new Map(), fullList: true, couldNotCheck: [], skippedDetail: [] });
const saved = (...steps: [string, string][]): Snapshot => {
  let snap: Snapshot | null = null;
  steps.forEach(([s, h], i) => (snap = nextSnapshot(reading(s, h), snap, "acct", NOW - (steps.length - i) * H)));
  return snap!;
};
const lines = (prev: Snapshot, s: string, h: string) => compare(reading(s, h), prev, NOW).changes.map((c) => c.text);

test("a room offline in 3 saved checks that is back now is called recovered, with the streak", () => {
  const out = lines(saved(["Offline", "Critical"], ["Offline", "Critical"], ["Offline", "Critical"]), "Available", "Healthy");
  assert.ok(out.some((t) => t.startsWith("Back online")), out.join(" | "));
  assert.ok(out.includes("Recovered: the room list showed a problem in each of the last 3 saved checks (from 3 hours ago to 1 hour ago); it now shows none."), out.join(" | "));
});

test("a one-check problem that clears keeps the plain wording", () => {
  const out = lines(saved(["Available", "Healthy"], ["Available", "Healthy"], ["Offline", "Critical"]), "Available", "Healthy");
  assert.ok(out.some((t) => t.startsWith("Back online")));
  assert.ok(!out.some((t) => t.startsWith("Recovered")), out.join(" | "));
});

test("a room still showing a problem gets no recovery line", () => {
  const prev = saved(["Offline", "Critical"], ["Offline", "Critical"], ["Offline", "Critical"]);
  assert.ok(!lines(prev, "Available", "Warning").some((t) => t.startsWith("Recovered")));
  assert.ok(!lines(prev, "Offline", "Critical").some((t) => t.startsWith("Recovered")));
});

test("no status from Zoom, or a Warning saved with no health now, is never a recovery", () => {
  const prev = saved(["Available", "Warning"], ["Available", "Warning"], ["Available", "Warning"]);
  assert.ok(!lines(prev, "unknown", "Healthy").some((t) => t.startsWith("Recovered")));
  assert.ok(!lines(prev, "Available", "unknown").some((t) => t.startsWith("Recovered")));
  assert.ok(lines(prev, "Available", "Healthy").some((t) => t.startsWith("Recovered: the room list showed a problem in each of the last 3")));
});

test("a streak broken in the middle is not a recovery from a long problem", () => {
  const prev = saved(["Offline", "Critical"], ["Offline", "Critical"], ["Available", "Healthy"], ["Offline", "Critical"], ["Offline", "Critical"]);
  assert.ok(!lines(prev, "Available", "Healthy").some((t) => t.startsWith("Recovered")));
});

// Sonnet review of 3a1498e (12/10).
test("no recovery while this check reads a device down or an open issue", () => {
  const prev = saved(["Offline", "Critical"], ["Offline", "Critical"], ["Offline", "Critical"]);
  for (const detail of [{ issues: [], down: { "Camera (Camera)": "Offline" } as Record<string, string> }, { issues: ["camera not detected"], down: {} as Record<string, string> }]) {
    const r = reading("Available", "Healthy");
    r.details.set("a", detail);
    const out = compare(r, prev, NOW).changes.map((c) => c.text);
    assert.ok(!out.some((t) => t.startsWith("Recovered")), out.join(" | "));
  }
  const clean = reading("Available", "Healthy");
  clean.details.set("a", { issues: [], down: {} });
  assert.ok(compare(clean, prev, NOW).changes.some((c) => c.text.startsWith("Recovered")));
});

test("saved times later than now are said once, plainly", () => {
  const prev = saved(["Offline", "Critical"], ["Offline", "Critical"], ["Offline", "Critical"]);
  const out = compare(reading("Available", "Healthy"), prev, NOW - 10 * H).changes.map((c) => c.text);
  const line = out.find((t) => t.startsWith("Recovered"))!;
  assert.equal(line, "Recovered: the room list showed a problem in each of the last 3 saved checks; their saved times are later than now, so this computer's clock may have changed; it now shows none.");
});

// Codex review of 2437ea0 (12/10).
test("health not given now is never a recovery, even after offline-only checks", () => {
  const prev = saved(["Offline", "Healthy"], ["Offline", "Healthy"], ["Offline", "Healthy"]);
  assert.ok(!lines(prev, "Available", "unknown").some((t) => t.startsWith("Recovered")));
});

const withDetail = (steps: [string, string][], detail: { issues: string[]; down: Record<string, string> }): Snapshot => {
  let snap: Snapshot | null = null;
  steps.forEach(([st, h], i) => {
    const r = reading(st, h);
    r.details.set("a", detail);
    snap = nextSnapshot(r, snap, "acct", NOW - (steps.length - i) * H);
  });
  return snap!;
};
const OFF: [string, string][] = [["Offline", "Critical"], ["Offline", "Critical"], ["Offline", "Critical"]];

test("saved faults not read again this time block the recovery", () => {
  const camera = withDetail(OFF, { issues: [], down: { "Camera (Camera)": "Disconnected" } });
  assert.ok(!lines(camera, "Available", "Healthy").some((t) => t.startsWith("Recovered")));
  const issue = withDetail(OFF, { issues: ["camera not detected"], down: {} });
  const r = reading("Available", "Healthy");
  r.details.set("a", { issues: [], down: {}, issuesRead: false });
  assert.ok(!compare(r, issue, NOW).changes.some((c) => c.text.startsWith("Recovered")));
  const cleared = reading("Available", "Healthy");
  cleared.details.set("a", { issues: [], down: {}, issuesRead: true });
  assert.ok(compare(cleared, issue, NOW).changes.some((c) => c.text.startsWith("Recovered")));
});

// Codex review of 31c90c2 (12/10).
test("a down device missing from this check's device list blocks the recovery", () => {
  const camera = withDetail(OFF, { issues: [], down: { "Camera (Camera)": "Disconnected" } });
  const gone = reading("Available", "Healthy");
  gone.details.set("a", { issues: [], down: {}, seen: [] });
  assert.ok(!compare(gone, camera, NOW).changes.some((c) => c.text.startsWith("Recovered")));
  const back = reading("Available", "Healthy");
  back.details.set("a", { issues: [], down: {}, seen: ["Camera (Camera)"] });
  assert.ok(compare(back, camera, NOW).changes.some((c) => c.text.startsWith("Recovered")));
});
