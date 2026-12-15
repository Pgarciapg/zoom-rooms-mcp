// find_free_room near by building and floor words in any order (Muse assignment, 12/15), by the attention list's place
// rules; exact location names keep working first; a phrase that matches nothing never falls back to another place.
import { test } from "node:test";
import assert from "node:assert/strict";
import { findFreeRoom } from "../src/free-room.ts";
import { DemoZoomRoomsClient } from "../src/client.ts";

const demo = () => new DemoZoomRoomsClient();

test("any word order finds the same place as its exact name", async () => {
  const exact = await findFreeRoom(demo(), { near: "Building 1, 3rd Floor" });
  const words = await findFreeRoom(demo(), { near: "3rd Floor Building 1" });
  assert.equal(words.place?.name, exact.place?.name);
  assert.deepEqual(words.rooms.map((r) => r.id), exact.rooms.map((r) => r.id));
  assert.ok(words.rooms.length > 0);
  assert.equal((await findFreeRoom(demo(), { near: "floor 3 bldg 1" })).place?.name, exact.place?.name);
});

test("Building 1 is never Building 10, and a floor in two buildings asks which", async () => {
  const none = await findFreeRoom(demo(), { near: "Building 10 3rd floor" });
  assert.equal(none.rooms.length, 0);
  assert.match(none.summary, /^No room or place called "Building 10 3rd floor"/);
  const two = await findFreeRoom(demo(), { near: "1st Floor" });
  assert.match(two.summary, /matches more than one place/);
  assert.equal(two.rooms.length, 0);
});

test("a phrase with no building or floor word keeps exact matching only", async () => {
  const a = await findFreeRoom(demo(), { near: "Pavilion Outdoor" });
  assert.equal(a.rooms.length, 0);
  assert.match(a.summary, /^No room or place called "Pavilion Outdoor"/);
});
