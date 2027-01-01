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

test("a second location read that fails is said, never 'no such place' (Sonnet review of 45c16bf)", async () => {
  const base = demo();
  let n = 0;
  const flaky: any = { listRooms: () => base.listRooms(), getRoom: (id: string) => base.getRoom(id), getRoomDevices: (id: string) => base.getRoomDevices(id), listLocations: async () => { if (++n > 1) throw new Error("Zoom said 500"); return base.listLocations!(); } };
  const a = await findFreeRoom(flaky, { near: "3rd floor building 1" });
  assert.equal(a.rooms.length, 0);
  assert.ok(a.couldNotCheck.some((c) => /^Places: Zoom's location list could not be read/.test(c)), a.couldNotCheck.join(" | "));
  assert.doesNotMatch(a.summary, /No room or place called/);
});

// Sonnet review of d2d4d95 (1/1): a real place with no rooms read as "No room or place called", as if Zoom had no such
// place; rooms_by_location now says "No rooms in" it, and find_free_room says the same. An unknown name is unchanged.
test("near a real building with no rooms: No rooms in it, never No room or place called", async () => {
  const client: any = {
    listRooms: async () => ({ rooms: [{ id: "a", name: "A", status: "Available", health: "Healthy", location_id: "f1" }] }),
    getRoom: async () => ({}),
    getRoomDevices: async () => ({ devices: [] }),
    listLocations: async () => ({ locations: [
      { id: "b1", name: "Building 1", type: "building", parent_location_id: "" },
      { id: "f1", name: "1st Floor", type: "floor", parent_location_id: "b1" },
      { id: "b2", name: "Building 2", type: "building", parent_location_id: "" },
    ] }),
  };
  const empty = await findFreeRoom(client, { near: "Building 2" });
  assert.match(empty.summary, /^No rooms in Building 2 in Zoom's room list, so no nearby free room can be named\. Ask without a room to see free rooms anywhere\.$/);
  // Codex review of 6cbfa3c: a floor name on an empty and a full building asks which, never picks the full one.
  client.listLocations = async () => ({ locations: [
    { id: "b1", name: "Building 1", type: "building", parent_location_id: "" },
    { id: "f1", name: "1st Floor", type: "floor", parent_location_id: "b1" },
    { id: "b2", name: "Building 2", type: "building", parent_location_id: "" },
    { id: "g1", name: "1st Floor", type: "floor", parent_location_id: "b2" },
  ] });
  const both = await findFreeRoom(client, { near: "1st Floor" });
  assert.match(both.summary, /^"1st Floor" matches more than one place \(/);
  const unknown = await findFreeRoom(client, { near: "Building 9" });
  // Sonnet review of b3f10ca: building and floor words find an empty place too.
  client.listLocations = async () => ({ locations: [
    { id: "b1", name: "Building 1", type: "building", parent_location_id: "" },
    { id: "f1", name: "1st Floor", type: "floor", parent_location_id: "b1" },
    { id: "b2", name: "Building 2", type: "building", parent_location_id: "" },
    { id: "g3", name: "3rd Floor", type: "floor", parent_location_id: "b2" },
  ] });
  const words = await findFreeRoom(client, { near: "3rd Floor Building 2" });
  assert.match(words.summary, /^No rooms in Building 2, 3rd Floor in Zoom's room list/);
  assert.match(unknown.summary, /^No room or place called "Building 9"/);
});

// Codex review of 37845f9 (1/1): an exact empty place is not overridden by word matching; a suggestion never repeats
// the same ambiguous name; an unreadable name falls back to the code; unplaced rooms are said.
test("empty places: exact name wins over words, codes when a name would repeat, a control-character name, unplaced rooms", async () => {
  const tree = (extra: any[]) => async () => ({ locations: [
    { id: "b1", name: "Building 1", type: "building", parent_location_id: "" },
    { id: "f1", name: "1st Floor", type: "floor", parent_location_id: "b1" },
    ...extra,
  ] });
  const mk = (extra: any[], rooms: any[] = [{ id: "a", name: "A", status: "Available", health: "Healthy", location_id: "f1" }]): any => ({
    listRooms: async () => ({ rooms }),
    getRoom: async () => ({}),
    getRoomDevices: async () => ({ devices: [] }),
    listLocations: tree(extra),
  });
  const annex = mk([{ id: "b2", name: "Building 2", type: "building", parent_location_id: "" }, { id: "x2", name: "Building 2 Annex", type: "building", parent_location_id: "" }],
    [{ id: "a", name: "A", status: "Available", health: "Healthy", location_id: "x2" }]);
  assert.match((await findFreeRoom(annex, { near: "Building 2" })).summary, /^No rooms in Building 2 in Zoom's room list/);
  const lone = mk([{ id: "s1", name: "1st Floor", type: "floor", parent_location_id: "" }]);
  const amb = (await findFreeRoom(lone, { near: "1st Floor" })).summary;
  assert.match(amb, /^"1st Floor" matches more than one place \(.*location code s1.*\)\. Say which one by its location code/);
  const ctl = mk([{ id: "g1", name: "\u0001", type: "floor", parent_location_id: "" }]);
  assert.match((await findFreeRoom(ctl, { near: "g1" })).summary, /^No rooms in g1 in Zoom's room list/);
  const loose = mk([{ id: "b2", name: "Building 2", type: "building", parent_location_id: "" }],
    [{ id: "a", name: "A", status: "Available", health: "Healthy", location_id: "f1" }, { id: "z", name: "Loose", status: "Available", health: "Healthy" }]);
  assert.match((await findFreeRoom(loose, { near: "Building 2" })).summary, /^No rooms in Building 2 in Zoom's room list, but 1 room has no Zoom location or one Zoom's location list does not place, so it could be there\./);
  // Sonnet review of 715b146: a code the location list does not know counts too, and a room listed twice counts once.
  const ghost = mk([{ id: "b2", name: "Building 2", type: "building", parent_location_id: "" }],
    [{ id: "a", name: "A", status: "Available", health: "Healthy", location_id: "f1" }, { id: "g", name: "Ghost", status: "Available", health: "Healthy", location_id: "ghost" },
     { id: "z", name: "Loose", status: "Available", health: "Healthy" }, { id: "z", name: "Loose", status: "Available", health: "Healthy" }]);
  // Codex review of d9f6603: a floor whose parent is missing from the location list could be in any building.
  const cut = mk([{ id: "b4", name: "Building 4", type: "building", parent_location_id: "" }, { id: "f9", name: "9th Floor", type: "floor", parent_location_id: "b-missing" }],
    [{ id: "a", name: "A", status: "Available", health: "Healthy", location_id: "f1" }, { id: "c", name: "Cut", status: "Available", health: "Healthy", location_id: "f9" }]);
  assert.match((await findFreeRoom(cut, { near: "Building 4" })).summary, /^No rooms in Building 4 in Zoom's room list, but 1 room has no Zoom location or one Zoom's location list does not place, so it could be there\./);
  // A suggested label that is itself a name of another place: codes, so the follow-up is never ambiguous again.
  const lit = mk([{ id: "b2", name: "Building 2", type: "building", parent_location_id: "" }, { id: "g1", name: "1st Floor", type: "floor", parent_location_id: "b2" }, { id: "L", name: "Building 1, 1st Floor", type: "building", parent_location_id: "" }],
    [{ id: "a", name: "A", status: "Available", health: "Healthy", location_id: "f1" }, { id: "b", name: "B", status: "Available", health: "Healthy", location_id: "g1" }, { id: "c", name: "C", status: "Available", health: "Healthy", location_id: "L" }]);
  assert.match((await findFreeRoom(lit, { near: "1st Floor" })).summary, /^"1st Floor" matches more than one place \(.*location code f1.*location code g1.*\)\. Say which one by its location code/);
  assert.match((await findFreeRoom(ghost, { near: "Building 2" })).summary, /^No rooms in Building 2 in Zoom's room list, but 2 rooms have no Zoom location or one Zoom's location list does not place, so they could be there\./);
});

// Codex review of af2d149: a place with rooms, and a free room whose floor points to a missing building: that room
// could be in the place, so it is said under Could not check, never left out silently.
test("near a place with rooms, a free room Zoom cannot place is said as maybe there", async () => {
  const client: any = {
    listRooms: async () => ({ rooms: [
      { id: "a", name: "A", status: "In Meeting", health: "Healthy", location_id: "e1" },
      { id: "c", name: "Cut", status: "Available", health: "Healthy", location_id: "f9" },
    ] }),
    getRoom: async () => ({}),
    getRoomDevices: async () => ({ devices: [] }),
    listLocations: async () => ({ locations: [
      { id: "east", name: "East Campus", type: "campus", parent_location_id: "" },
      { id: "e1", name: "1st Floor", type: "floor", parent_location_id: "east" },
      { id: "f9", name: "9th Floor", type: "floor", parent_location_id: "b-missing" },
    ] }),
  };
  // Codex review of 9d55d4e: a room in the campus itself (whose own parent is missing) is in it, never "could be";
  // and a busy twin row keeps an unplaced room out, as the free list does.
  client.listRooms = async () => ({ rooms: [
    { id: "a", name: "A", status: "In Meeting", health: "Healthy", location_id: "e1" },
    { id: "c", name: "Cut", status: "Available", health: "Healthy", location_id: "f9" },
    { id: "d", name: "Direct", status: "Available", health: "Healthy", location_id: "east" },
    { id: "t", name: "Twin", status: "Available", health: "Healthy" },
    { id: "t", name: "Twin", status: "In Meeting", health: "Healthy" },
  ] });
  const prev = client.listLocations;
  client.listLocations = async () => ({ locations: [
    { id: "east", name: "East Campus", type: "campus", parent_location_id: "region-missing" },
    { id: "e1", name: "1st Floor", type: "floor", parent_location_id: "east" },
    { id: "f9", name: "9th Floor", type: "floor", parent_location_id: "b-missing" },
  ] });
  const r2 = await findFreeRoom(client, { near: "East Campus" });
  const line2 = r2.couldNotCheck.find((c) => c.startsWith("Places: ")) ?? "";
  assert.match(line2, /\(Cut\)\.$/, line2);
  assert.doesNotMatch(line2, /Direct|Twin/);
  client.listLocations = prev;
  client.listRooms = async () => ({ rooms: [
    { id: "a", name: "A", status: "In Meeting", health: "Healthy", location_id: "e1" },
    { id: "c", name: "Cut", status: "Available", health: "Healthy", location_id: "f9" },
  ] });
  const r = await findFreeRoom(client, { near: "East Campus" });
  assert.ok(r.couldNotCheck.some((c) => /^Places: 1 free room has no Zoom location or one Zoom's location list does not place, so it could be in East Campus \(Cut\)\.$/.test(c)), r.couldNotCheck.join(" | "));
});

// Codex review of 5b11a59: a room listed twice (once placed, once not) or an alias room_id twin that is busy is never
// called "could be there".
test("the unplaced free-room note skips a room with a placed twin row and a busy alias twin", async () => {
  const client: any = {
    listRooms: async () => ({ rooms: [
      { id: "a", name: "A", status: "Available", health: "Healthy", location_id: "e1" },
      { id: "a", name: "A", status: "Available", health: "Healthy" },
      { id: "b", room_id: "alias", name: "B", status: "Available", health: "Healthy" },
      { room_id: "alias", name: "B", status: "In Meeting", health: "Healthy", location_id: "e1" },
      { id: "c", name: "C", status: "Available", health: "Healthy" },
      { id: "c2", room_id: "c", name: "C", status: "Available", health: "Healthy" },
      { id: "c2", room_id: "c3", name: "C", status: "Available", health: "Healthy" },
      { id: "c4", room_id: "c3", name: "C", status: "Available", health: "Healthy" },
    ] }),
    getRoom: async () => ({}),
    getRoomDevices: async () => ({ devices: [] }),
    listLocations: async () => ({ locations: [
      { id: "east", name: "East Campus", type: "campus", parent_location_id: "" },
      { id: "e1", name: "1st Floor", type: "floor", parent_location_id: "east" },
    ] }),
  };
  const r = await findFreeRoom(client, { near: "East Campus" });
  const line = r.couldNotCheck.find((c) => c.startsWith("Places: ")) ?? "";
  assert.match(line, /^Places: 1 free room has .* \(C\)\.$/, line);
});
