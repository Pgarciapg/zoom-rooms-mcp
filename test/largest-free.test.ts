// rooms_by_location names the largest room free right now in each building or floor (Muse assignment, 12/10). Seats come
// from each free room's Zoom profile (basic.capacity). Unknown seats are said as unknown, and a place with nothing free
// says none free, never a guessed room.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { ZoomRoomsClient } from "../src/client.ts";
import { locationSummary } from "../src/location-summary.ts";

const room = (id: string, name: string, location_id: string, status = "Available", health: string | null = "Healthy") => ({ id, name, status, location_id, ...(health === null ? {} : { health }) });
const TREE = {
  locations: [
    { id: "b1", name: "Building 1", type: "building", parent_location_id: "" },
    { id: "f1", name: "1st Floor", type: "floor", parent_location_id: "b1" },
    { id: "f2", name: "2nd Floor", type: "floor", parent_location_id: "b1" },
    { id: "f3", name: "3rd Floor", type: "floor", parent_location_id: "b1" },
  ],
};
const fake = (rooms: unknown[], seats: Record<string, unknown> = {}, opts: { fail?: Set<string>; more?: boolean } = {}) => {
  const reads: string[] = [];
  const client: ZoomRoomsClient = {
    listRooms: async () => ({ rooms, ...(opts.more ? { next_page_token: "x" } : {}) }),
    getRoom: async (id: string) => {
      reads.push(id);
      if (opts.fail?.has(id)) throw new Error("Zoom said 500");
      return id in seats ? { basic: { name: id, capacity: seats[id] } } : { basic: { name: id } };
    },
    getRoomDevices: async () => {
      throw new Error("rooms_by_location must not read devices");
    },
    listLocations: async () => TREE,
  };
  return { client, reads };
};
const line = (summary: string, place: string) => summary.split("\n").find((l) => l.startsWith(`- ${place}:`)) ?? "";

test("each place names its largest free room with seats; unknown seats and nothing free are said plainly", async () => {
  const { client } = fake(
    [
      room("a", "Huddle A", "f1"),
      room("b", "Boardroom", "f1"),
      room("c", "Busy", "f1", "In Meeting"),
      room("d", "Nook", "f2"),
      room("e", "Den", "f2", "Available", null),
      room("f", "Gone", "f3", "Offline"),
      room("g", "Taken", "f3", "In Meeting"),
    ],
    { a: 4, b: 12, c: 30 },
  );
  const a = await locationSummary(client);
  const f1 = a.places.find((p) => p.code === "f1")!;
  assert.deepEqual(f1.largestFree, { id: "b", name: "Boardroom", seats: 12, noHealth: false });
  assert.equal(f1.freeNow, 2);
  assert.match(line(a.summary, "Building 1, 1st Floor"), /Largest free now: Boardroom \(seats 12\)\.$/);
  // A busy 30-seat room is never the largest free one.
  assert.doesNotMatch(a.summary, /Busy \(seats/);

  const f2 = a.places.find((p) => p.code === "f2")!;
  assert.equal(f2.largestFree, null);
  assert.equal(f2.freeSeatsUnknown, 2);
  assert.match(line(a.summary, "Building 1, 2nd Floor"), /2 free now, seats unknown for all \(Zoom gives no capacity for them\), so no largest is named\.$/);

  const f3 = a.places.find((p) => p.code === "f3")!;
  assert.equal(f3.largestFree, null);
  assert.equal(f3.freeNow, 0);
  assert.match(line(a.summary, "Building 1, 3rd Floor"), /None free now\.$/);
});

test("a free room with unknown seats beside a sized one is said, never hidden", async () => {
  const { client } = fake([room("a", "Huddle", "f1"), room("b", "Mystery", "f1")], { a: 6 });
  const a = await locationSummary(client);
  assert.match(line(a.summary, "Building 1, 1st Floor"), /Largest free now with known seats: Huddle \(seats 6\); seats unknown for 1 other free room\.$/);
});

test("rooms that are Available but Warning or Critical are not free", async () => {
  const { client, reads } = fake([room("a", "Big", "f1", "Available", "Warning"), room("c", "Huge", "f1", "Available", "Critical"), room("b", "Small", "f1")], { a: 20, b: 4, c: 30 });
  const a = await locationSummary(client);
  assert.match(line(a.summary, "Building 1, 1st Floor"), /Largest free now: Small \(seats 4\)\.$/);
  // Seats are read for the free room only; the problem rooms' reads since 12/14 are for their standing, not seats.
  assert.ok(reads.includes("b"));
  assert.ok(!a.places[0]!.largestFree || a.places[0]!.largestFree.id === "b");
});

test("a free room with no health from Zoom says so", async () => {
  const { client } = fake([room("a", "Den", "f1", "Available", null)], { a: 8 });
  const a = await locationSummary(client);
  assert.match(line(a.summary, "Building 1, 1st Floor"), /Largest free now: Den \(seats 8; Zoom gives no health for it\)\.$/);
});

test("a failed seat read is listed under could not check, not as no capacity", async () => {
  const { client } = fake([room("a", "A", "f1"), room("b", "B", "f1")], { a: 6, b: 10 }, { fail: new Set(["b"]) });
  const a = await locationSummary(client);
  assert.match(line(a.summary, "Building 1, 1st Floor"), /Largest free now with known seats: A \(seats 6\); seats unknown for 1 other free room\.$/);
  assert.ok(a.couldNotCheck.some((x) => /^Seats: 1 free room's size could not be read \(B in Building 1, 1st Floor\)/.test(x)), a.couldNotCheck.join(" | "));
});

test("a free room with no Zoom id is never looked up and its seats are unknown", async () => {
  const { client, reads } = fake([{ name: "Loose", status: "Available", health: "Healthy", location_id: "f1" }]);
  const a = await locationSummary(client);
  assert.deepEqual(reads, []);
  assert.match(line(a.summary, "Building 1, 1st Floor"), /1 free now, seats unknown for all \(no Zoom id to look it up\), so no largest is named\.$/);
});

test("a tie names both rooms", async () => {
  const { client } = fake([room("a", "Alpha", "f1"), room("b", "Beta", "f1")], { a: 10, b: 10 });
  const a = await locationSummary(client);
  assert.match(line(a.summary, "Building 1, 1st Floor"), /Largest free now: Alpha or Beta \(seats 10 each\)\.$/);
});

test("two free rooms with one name get their Zoom ids", async () => {
  const { client } = fake([room("a", "Huddle", "f1"), room("b", "Huddle", "f1")], { a: 4, b: 8 });
  const a = await locationSummary(client);
  assert.match(line(a.summary, "Building 1, 1st Floor"), /Largest free now: Huddle \(Zoom room b\) \(seats 8\)\.$/);
});

test("past the per-place lookup limit the largest is of those looked up, said so", async () => {
  const rooms = Array.from({ length: 12 }, (_, i) => room(`r${i + 1}`, `Room ${i + 1}`, "f1"));
  const seats = Object.fromEntries(rooms.map((r, i) => [r.id, i + 1]));
  const { client, reads } = fake(rooms, seats);
  const a = await locationSummary(client);
  assert.equal(reads.length, 10);
  assert.equal(a.places[0]!.freeNotLookedUp, 2);
  assert.match(line(a.summary, "Building 1, 1st Floor"), /Largest free now of the first 10 looked up: Room 10 \(seats 10\); 2 more free rooms not looked up\.$/);
});

test("a partly read list never says none free outright", async () => {
  const { client } = fake([room("a", "A", "f1", "In Meeting")], {}, { more: true });
  const a = await locationSummary(client);
  assert.match(line(a.summary, "Building 1, 1st Floor"), /No free room found in what was read\.$/);
});

test("a place with a room of unknown status says no room is known to be free", async () => {
  const { client } = fake([room("a", "A", "f1", "Weird")]);
  const a = await locationSummary(client);
  assert.match(line(a.summary, "Building 1, 1st Floor"), /No room known to be free now\.$/);
});

test("a room Zoom lists twice, once busy, is not free", async () => {
  const { client, reads } = fake([room("a", "A", "f1"), room("a", "A", "f1", "In Meeting")], { a: 9 });
  const a = await locationSummary(client);
  assert.deepEqual(reads, []);
  assert.match(line(a.summary, "Building 1, 1st Floor"), /None free now\.$/);
});

// Sonnet review of 70413ec (12/10).
test("a place with a loose free room that may be in it never says none free", async () => {
  const { client } = fake([room("a", "A", "f1", "In Meeting"), room("z", "Z", "")]);
  const a = await locationSummary(client, { place: "1st Floor" });
  assert.match(line(a.summary, "Building 1, 1st Floor"), /No free room found in what was read\.$/);
});

test("past the lookup limit, looked-up rooms with unknown seats are still said", async () => {
  const rooms = Array.from({ length: 12 }, (_, i) => room(`r${String(i).padStart(2, "0")}`, `Room ${String(i).padStart(2, "0")}`, "f1"));
  const seats = Object.fromEntries(rooms.slice(1).map((r, i) => [r.id, i + 1]));
  const { client } = fake(rooms, seats);
  const a = await locationSummary(client);
  assert.match(line(a.summary, "Building 1, 1st Floor"), /Largest free now of the first 10 looked up: Room 09 \(seats 9\); seats unknown for 1 other free room; 2 more free rooms not looked up\.$/);
});

test("all looked-up seats unknown with more past the limit never says unknown for all", async () => {
  const rooms = Array.from({ length: 12 }, (_, i) => room(`r${String(i).padStart(2, "0")}`, `Room ${String(i).padStart(2, "0")}`, "f1"));
  const { client } = fake(rooms);
  const a = await locationSummary(client);
  assert.match(line(a.summary, "Building 1, 1st Floor"), /12 free now, seats unknown for the 10 checked \(Zoom gives no capacity for them\); 2 more free rooms not looked up, so no largest is named\.$/);
});

test("a largest free room in a place that may be missing rooms carries a caveat", async () => {
  const { client } = fake([room("a", "A", "f1"), room("z", "Z", "")], { a: 6 });
  const a = await locationSummary(client, { place: "1st Floor" });
  assert.match(line(a.summary, "Building 1, 1st Floor"), /Largest free now: A \(seats 6\) \(some rooms may be missing here, see below\)\.$/);
});

test("the structured largest free room carries the label that tells twins apart", async () => {
  const { client } = fake([room("a", "Lab", "f1"), room("b", "Lab", "f1")], { a: 4, b: 8 });
  const a = await locationSummary(client);
  assert.equal(a.places[0]!.largestFree!.name, "Lab (Zoom room b)");
});

// Codex review of 576054c (12/10).
test("an Available room with an unknown health word is never read as none free", async () => {
  const { client } = fake([room("a", "A", "f1", "Available", "Unknown")]);
  const a = await locationSummary(client);
  assert.match(line(a.summary, "Building 1, 1st Floor"), /No room known to be free now\.$/);
});

test("a largest free room beside a room of unknown status says that room could be larger", async () => {
  const { client } = fake([room("a", "Huddle", "f1"), room("b", "Boardroom", "f1", "Weird")], { a: 4, b: 20 });
  const a = await locationSummary(client);
  assert.match(line(a.summary, "Building 1, 1st Floor"), /Largest free now: Huddle \(seats 4\); 1 room here of unknown status or health could be free and larger\.$/);
});

// Codex review of 934dd1d (12/10).
test("a room of unknown status with Warning or Critical health is never said to maybe be free", async () => {
  const { client } = fake([room("a", "Huddle", "f1"), room("b", "Boardroom", "f1", "Weird", "Critical"), room("c", "Den", "f2", "Weird", "Warning")], { a: 4 });
  const a = await locationSummary(client);
  assert.match(line(a.summary, "Building 1, 1st Floor"), /Largest free now: Huddle \(seats 4\)\.$/);
  assert.match(line(a.summary, "Building 1, 2nd Floor"), /None free now\.$/);
});
