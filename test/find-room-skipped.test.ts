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
  assert.match(a.summary, /Zoom's room list was not read in full: 1 row could not be read and was skipped, so the room could be there/);
  const clean = await findRoom(list([room("r1", "Lab")]), "Boardroom", NOW);
  assert.doesNotMatch(clean.summary, /that were read|skipped/);
});

// Codex review of 7d05b00: the warning must reach the tool text the prompts read, for several matches and for a list
// that is both partial (more pages) and has skipped rows.
import { findRoomText } from "../src/find-room.ts";
const paged = (rooms: unknown[]): ZoomRoomsClient => {
  const c = list(rooms);
  return { ...c, listRooms: async () => ({ rooms, next_page_token: "t2" }) as any };
};

test("several matches with a skipped row warn that another room could match too, in the tool text", async () => {
  const a = await findRoom(list([room("r1", "Lab 1"), room("r2", "Lab 2"), { name: "Lab 3" }]), "Lab", NOW);
  assert.equal(a.outcome, "several");
  const text = findRoomText(a);
  assert.match(text, /2 rooms match "Lab"/);
  assert.match(text, /was not read in full/);
  assert.match(text, /1 row could not be read and was skipped, so another room could match too/);
});

test("a partial list with a skipped row says both in the tool text, for one, several and no match", async () => {
  const one = await findRoom(paged([room("r1", "Boardroom"), { name: "Boardroom" }]), "Boardroom", NOW);
  assert.equal(one.outcome, "one");
  assert.match(findRoomText(one), /was not read in full/);
  assert.match(findRoomText(one), /more pages than were read/);
  assert.match(findRoomText(one), /1 row could not be read and was skipped/);
  const several = await findRoom(paged([room("r1", "Lab 1"), room("r2", "Lab 2"), {}]), "Lab", NOW);
  assert.equal(several.outcome, "several");
  assert.match(findRoomText(several), /more pages than were read/);
  assert.match(findRoomText(several), /1 row could not be read and was skipped/);
  const none = await findRoom(paged([room("r1", "Lab"), { name: "Boardroom" }]), "Boardroom", NOW);
  assert.equal(none.outcome, "none");
  const t = findRoomText(none);
  assert.match(t, /among 1 rooms that were read/);
  assert.match(t, /was not read in full/);
  assert.match(t, /more pages than were read/);
  assert.match(t, /1 row could not be read and was skipped, so the room could be there/);
});

test("the duplicate Boardroom warning is in the tool text, not only the summary", async () => {
  const a = await findRoom(list([room("r1", "Boardroom"), { name: "Boardroom", status: "Available" }]), "Boardroom", NOW);
  const text = findRoomText(a);
  assert.match(text, /Found Boardroom by its exact name/);
  assert.match(text, /was not read in full: 1 row could not be read and was skipped, so another room could match too/);
});

test("a partial list alone, with no match, says the room could be on the pages not read", async () => {
  const none = await findRoom(paged([room("r1", "Lab")]), "Boardroom", NOW);
  assert.match(findRoomText(none), /more pages than were read, so the room could be there/);
});

test("no readable row at all, partial or skipped, still says the list was not read in full (Sonnet review of de6257f)", async () => {
  for (const c of [list([{ name: "X" }]), paged([]), paged([{}])]) {
    const t = findRoomText(await findRoom(c, "Boardroom", NOW));
    assert.match(t, /^No room matches "Boardroom"\. Zoom's room list was not read in full/);
    assert.match(t, /so the room could be there\. No room could be read from the part of Zoom's room list that came back\.$/);
  }
  assert.equal(findRoomText(await findRoom(list([]), "Boardroom", NOW)), `No room matches "Boardroom". Zoom listed no rooms.`);
});

test("an id match on a partial list with skipped rows says only the pages not read (Sonnet review of de6257f)", async () => {
  const t = findRoomText(await findRoom(paged([room("r1", "Boardroom"), { name: "Boardroom" }]), "r1", NOW));
  assert.match(t, /Found Boardroom by its id/);
  assert.match(t, /was not read in full, so another room could match too/);
  assert.doesNotMatch(t, /skipped/);
});
