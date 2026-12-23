// find_room with skipped rows (Muse confirmed 12/23): when Zoom's room list had rows find_room could not read (no id,
// or not a room), an exact-name match is no longer certain: the skipped row could be a second room of that name. The
// answer then says the room list "was not read in full", so the notice, hand-back and swap prompts ask before going on.
import { test } from "node:test";
import assert from "node:assert/strict";
import { findRoom } from "../src/find-room.ts";
import type { ZoomRoomsClient } from "../src/client.ts";

const NOW = Date.parse("2026-03-28T17:00:00Z");
const list = (rooms: unknown[]): ZoomRoomsClient => ({
  listRooms: async () => rooms,
  getRoom: async (id) => ({ ...(rooms as any[]).find((r) => r?.id === id), issues: [] }),
  getRoomDevices: async () => ({ devices: [] }),
});
const room = (id: string, name: string) => ({ id, name, status: "Available", health: "Healthy" });

test("an exact name with a skipped same-named row says the list was not read in full", async () => {
  const a = await findRoom(list([room("r1", "Boardroom"), { name: "Boardroom", status: "Available" }]), "Boardroom", NOW);
  assert.equal(a.outcome, "one");
  assert.match(a.summary, /Found Boardroom by its exact name/);
  assert.match(a.summary, /was not read in full/);
  assert.match(a.summary, /1 row could not be read and was skipped, so another room could match too/);
});

test("an id match stays certain with a skipped row; no skipped rows means no warning", async () => {
  const byId = await findRoom(list([room("r1", "Boardroom"), { name: "Boardroom" }]), "r1", NOW);
  assert.match(byId.summary, /Found Boardroom by its id/);
  assert.doesNotMatch(byId.summary, /was not read in full/);
  const clean = await findRoom(list([room("r1", "Boardroom"), room("r2", "Lab")]), "Boardroom", NOW);
  assert.match(clean.summary, /by its exact name/);
  assert.doesNotMatch(clean.summary, /was not read in full/);
});

test("a part-name match with skipped rows says it too, and several skipped rows are counted", async () => {
  const a = await findRoom(list([room("r1", "Lab 2"), {}, { name: "Lab" }]), "Lab", NOW);
  assert.match(a.summary, /was not read in full/);
  assert.match(a.summary, /2 rows could not be read and were skipped/);
});

test("no match with skipped rows says the rooms that were read, never that the room is missing", async () => {
  const a = await findRoom(list([room("r1", "Lab"), { name: "Boardroom" }]), "Boardroom", NOW);
  assert.equal(a.outcome, "none");
  assert.match(a.summary, /No room matches "Boardroom" among 1 rooms that were read\./);
  assert.match(a.summary, /1 row of Zoom's room list could not be read and was skipped, so the room could be there/);
  const clean = await findRoom(list([room("r1", "Lab")]), "Boardroom", NOW);
  assert.doesNotMatch(clean.summary, /that were read|skipped/);
});
