// Repeat problems per place in rooms_by_location (Muse assignment, 12/10): how many problem rooms in each place had a
// problem in each of the last 3 saved checks; all one-offs said plainly; too little history claims no count.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { ZoomRoomsClient } from "../src/client.ts";
import { locationSummary } from "../src/location-summary.ts";

const NOW = Date.parse("2026-12-10T15:00:00Z");
const room = (id: string, name: string, location_id: string, status = "Available", health = "Healthy") => ({ id, name, status, health, location_id });
const TREE = { locations: [{ id: "b1", name: "Building 1", type: "building", parent_location_id: "" }, { id: "f1", name: "1st Floor", type: "floor", parent_location_id: "b1" }, { id: "f2", name: "2nd Floor", type: "floor", parent_location_id: "b1" }] };
const client = (rooms: unknown[]): ZoomRoomsClient => ({ listRooms: async () => ({ rooms }), getRoom: async () => ({}), getRoomDevices: async () => ({ devices: [] }), listLocations: async () => TREE });
const checks = (...p: string[][]) => ({ checks: p.map((problems, i) => ({ at: new Date(NOW - (p.length - i) * 3_600_000).toISOString(), problems })) });
const line = (summary: string, place: string) => summary.split("\n").find((l) => l.startsWith(`- ${place}:`)) ?? "";
const ROOMS = [room("a", "Board", "f1", "Offline", "Critical"), room("b", "Huddle", "f1", "Available", "Warning"), room("c", "Nook", "f2", "Offline", "Critical")];

test("a place with a repeat problem says how many; a place with only one-offs says so", async () => {
  const a = await locationSummary(client(ROOMS), { history: checks(["a", "c"], ["a"], ["a", "b", "c"]) });
  assert.equal(a.places.find((p) => p.code === "f1")!.repeatProblems, 1);
  assert.match(line(a.summary, "Building 1, 1st Floor"), /Repeat problems: 1 of 2 problem rooms \(a problem in each of the last 3 or more saved checks\)\./);
  assert.equal(a.places.find((p) => p.code === "f2")!.repeatProblems, 0);
  assert.match(line(a.summary, "Building 1, 2nd Floor"), /Its problem room is not a repeat problem \(not in each of the last 3 saved checks\)\./);
});

test("too little history claims no repeat count", async () => {
  const a = await locationSummary(client(ROOMS), { history: checks(["a"], ["a"]) });
  assert.ok(a.places.every((p) => p.repeatProblems === undefined));
  assert.doesNotMatch(a.summary, /Repeat problems: \d|not a repeat problem/);
  assert.match(a.summary, /Repeat problems: not counted; only 2 saved checks, 3 are needed/);
});

test("unreadable history claims no count and says why", async () => {
  const a = await locationSummary(client(ROOMS), { history: { error: "bad file" } });
  assert.match(a.summary, /Repeat problems: not counted; the saved checks could not be read \(bad file\)\./);
  assert.doesNotMatch(a.summary, /not a repeat problem/);
});

test("a problem room with no Zoom id is never called a one-off", async () => {
  const a = await locationSummary(client([{ name: "Loose", status: "Offline", health: "Critical", location_id: "f2" }]), { history: checks([], [], []) });
  const l = line(a.summary, "Building 1, 2nd Floor");
  assert.match(l, /^- Building 1, 2nd Floor: 1 room, 1 needs attention: 1 offline\. Problems: Loose/);
  assert.doesNotMatch(l, /repeat problem|Repeat/);
  assert.equal(a.places.find((p) => p.code === "f2")!.repeatProblems, undefined);
});

// Sonnet review of 438bce8 (12/10).
test("the counted history says when its newest saved check ran", async () => {
  const old = { checks: [3, 2, 1].map((d) => ({ at: new Date(Date.now() - d * 86_400_000).toISOString(), problems: ["a"] })) };
  const a = await locationSummary(client(ROOMS), { history: old });
  assert.match(a.summary, /Repeat problems are counted from the last 3 saved checks; the newest ran about 24 h ago\./);
});
