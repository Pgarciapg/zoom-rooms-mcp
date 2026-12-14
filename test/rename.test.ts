// Room renames in what_changed (shipped 11/20; Muse re-assigned 12/11, so pinned here): a room with the same Zoom id and
// a new name is said as renamed with its old name; a changed id keeps the added/removed wording; an unchanged name says
// nothing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { compare, nextSnapshot, type Reading } from "../src/changes.ts";

const NOW = Date.parse("2026-12-11T15:00:00Z");
const r = (id: string, name: string): Reading => ({ rooms: new Map([[id, { name, status: "Available", health: "Healthy" }]]), details: new Map(), fullList: true, couldNotCheck: [], skippedDetail: [] });
const prev = () => nextSnapshot(r("a", "Old Name"), null, "acct", NOW - 3_600_000);

test("same id, new name: renamed, with the old name, under the new one", () => {
  const c = compare(r("a", "New Name"), prev(), NOW);
  assert.deepEqual(c.changes, [{ room: "New Name", roomId: "a", direction: "changed", text: 'Renamed from "Old Name".' }]);
  assert.equal(c.summary, "1 room changed since the last check (1 hour ago).");
  assert.match(c.text, /\nNew Name:\n- \[changed\] Renamed from "Old Name"\./);
});

test("a changed id keeps the added/removed wording, never 'renamed'", () => {
  const c = compare(r("b", "Old Name"), prev(), NOW);
  assert.ok(c.changes.some((x) => x.text.startsWith("New room in the account")));
  assert.ok(c.changes.some((x) => x.text.startsWith("No longer in the account's room list")));
  assert.ok(!c.changes.some((x) => x.text.startsWith("Renamed")));
  assert.equal(c.changes.length, 2, c.changes.map((x) => x.text).join(" | "));
});

test("an unchanged name says nothing", () => {
  const c = compare(r("a", "Old Name"), prev(), NOW);
  assert.deepEqual(c.changes, []);
  assert.equal(c.summary, "Nothing changed since the last check (1 hour ago).");
});
