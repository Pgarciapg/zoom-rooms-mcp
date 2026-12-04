// The problem room's own seats beside the suggestion (2026-11-24). Without a meeting size, "move it to Huddle (seats 4)"
// did not say the meeting is in a 12-seat room. Now a smaller suggestion says so. Two rooms compared, never a fit claim.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { ZoomRoomsClient } from "../src/client.ts";
import { diagnoseRoom } from "../src/diagnose.ts";
import { roomsNeedingAttention } from "../src/attention.ts";

const NOW = Date.parse("2026-11-24T15:00:00Z");
const broken = { id: "r1", name: "Board Room", status: "In Meeting", health: "Critical", location_id: "L4" };
const free = (id: string, name: string) => ({ id, name, status: "Available", health: "Healthy", location_id: "L4" });

/** r1 is broken and in a meeting, with `own` seats (or none); `seats` gives free rooms' seats. */
const fake = (rooms: unknown[], own: number | null, seats: Record<string, number> = {}): ZoomRoomsClient => ({
  listRooms: async () => ({ rooms }),
  getRoom: async (id: string) =>
    id === "r1"
      ? { ...broken, issues: [{ issue: "Camera disconnected", severity: "critical" }], ...(own == null ? {} : { basic: { capacity: own } }) }
      : seats[id] == null ? { id } : { id, basic: { capacity: seats[id] } },
  getRoomDevices: async () => ({ devices: [{ name: "Rally Camera", device_type: "Camera", status: "Disconnected" }] }),
});
const diagnose = (c: ZoomRoomsClient, attendees?: number) => diagnoseRoom(c, "r1", NOW, undefined, undefined, { moveTo: true, attendees });

test("diagnose_room: a smaller suggestion says it has fewer seats than the problem room", async () => {
  const d = await diagnose(fake([broken, free("r2", "Huddle")], 12, { r2: 4 }));
  assert.equal(d.room?.seats, 12);
  assert.match(d.summary, /move it to Huddle \(seats 4, fewer than Board Room's 12; capacity not compared: no meeting size given\)/);
});

test("diagnose_room: an equal suggestion says so, never that it fits", async () => {
  const d = await diagnose(fake([broken, free("r2", "Room 405")], 12, { r2: 12 }));
  assert.match(d.summary, /move it to Room 405 \(seats 12, the same as Board Room; capacity not compared/);
});

test("diagnose_room: with a meeting size the fit decides, and the own-room hint is not added", async () => {
  const d = await diagnose(fake([broken, free("r2", "Huddle")], 12, { r2: 4 }), 3);
  assert.match(d.summary, /move it to Huddle \(seats 4, fits 3 people\)/);
  assert.doesNotMatch(d.summary, /Board Room's|the same as/);
});

test("diagnose_room: no own seats in Zoom reads as before", async () => {
  const d = await diagnose(fake([broken, free("r2", "Huddle")], null, { r2: 4 }));
  assert.equal(d.room?.seats, null);
  assert.match(d.summary, /move it to Huddle \(seats 4; capacity not compared: no meeting size given\)/);
});

test("attention list: smaller and bigger suggestions, and unknown own seats", async () => {
  const smaller = await roomsNeedingAttention(fake([broken, free("r2", "Huddle")], 12, { r2: 4 }), undefined, NOW);
  assert.equal(smaller.rooms[0]?.seats, 12);
  assert.match(smaller.summary, /move it to Huddle \(seats 4, fewer than Board Room's 12, capacity not compared\)/);
  const bigger = await roomsNeedingAttention(fake([broken, free("r2", "Room 405")], 8, { r2: 14 }), undefined, NOW);
  assert.match(bigger.summary, /move it to Room 405 \(seats 14, more than Board Room's 8, capacity not compared\)/);
  const unknown = await roomsNeedingAttention(fake([broken, free("r2", "Huddle")], null, { r2: 4 }), undefined, NOW);
  assert.match(unknown.summary, /move it to Huddle \(seats 4, capacity not compared\)/);
});

// From the Sonnet review (2026-11-24).
test("review: the Room sizes list names the problem room's seats once, never 'here'", async () => {
  const { diagnosisText } = await import("../src/diagnose.ts");
  const d = await diagnose(fake([broken, free("r2", "Huddle A"), free("r3", "Huddle B")], 12, { r2: 4, r3: 6 }));
  const line = diagnosisText(d).split("\n").find((l) => l.startsWith("Room sizes"))!;
  assert.equal(line, "Room sizes: Huddle A: seats 4; capacity not compared: no meeting size given; Huddle B: seats 6; capacity not compared: no meeting size given. Board Room seats 12.");
});

test("review: unreadable seats on either side add no comparison", async () => {
  const failingFree: ZoomRoomsClient = { ...fake([broken, free("r2", "Huddle")], 12), getRoom: async (id: string) => { if (id === "r2") throw new Error("Zoom API 500"); return fake([], 12).getRoom(id); } };
  const d = await diagnose(failingFree);
  assert.match(d.summary, /or move it to Huddle, free now in the same Zoom location\./);
  assert.doesNotMatch(d.summary, /Board Room's|the same as/);
  const failingOwn: ZoomRoomsClient = { ...fake([broken, free("r2", "Huddle")], null, { r2: 4 }), getRoom: async (id: string) => { if (id === "r1") throw new Error("Zoom API 500"); return { id, basic: { capacity: 4 } }; } };
  const a = await roomsNeedingAttention(failingOwn, undefined, NOW);
  assert.equal(a.rooms[0]?.seats, null);
  assert.match(a.summary, /move it to Huddle \(seats 4, capacity not compared\)/);
});

// With a meeting size, the room's own seats are in the text too (Sonnet review of 7ad843d): a healthy 4-seat room asked
// about a meeting of 10 used to say only "all clear", so a reader of the text could not tell it was too small.
import { diagnosisText } from "../src/diagnose.ts";
const healthy = { id: "r9", name: "Huddle", status: "Available", health: "Healthy", location_id: "L4" };
const healthyFake = (own: number | null, readable = true): ZoomRoomsClient => ({
  listRooms: async () => ({ rooms: [healthy] }),
  getRoom: async () => {
    if (!readable) throw new Error("boom");
    return { ...healthy, issues: [], ...(own == null ? {} : { basic: { capacity: own } }) };
  },
  getRoomDevices: async () => ({ devices: [{ name: "Cam", device_type: "Camera", status: "Online" }] }),
});
const diag = (c: ZoomRoomsClient, attendees?: number) => diagnoseRoom(c, "r9", NOW, undefined, undefined, { moveTo: true, attendees });

test("diagnose_room text: a healthy room too small for the meeting says so", async () => {
  const d = await diag(healthyFake(4), 10);
  assert.deepEqual(d.ownSize, { attendees: 10, seats: 4, fit: "too_small" });
  assert.match(diagnosisText(d), /Huddle seats 4, too small for a meeting of 10\./);
});

test("diagnose_room text: a room that fits says it fits", async () => {
  const d = await diag(healthyFake(12), 10);
  assert.equal(d.ownSize?.fit, "fits");
  assert.match(diagnosisText(d), /Huddle seats 12, fits a meeting of 10\./);
});

test("diagnose_room text: no seats in Zoom is capacity not compared, never a fit", async () => {
  const d = await diag(healthyFake(null), 10);
  assert.equal(d.ownSize?.fit, "not_compared");
  assert.match(diagnosisText(d), /No seats were read for Huddle; capacity not compared for a meeting of 10\./);
});

test("diagnose_room text: without a meeting size there is no own-size line", async () => {
  const d = await diag(healthyFake(4));
  assert.equal(d.ownSize, null);
  assert.doesNotMatch(diagnosisText(d), /a meeting of/);
});

test("diagnose_room summary: a healthy room too small for the meeting says so in the summary itself", async () => {
  const d = await diag(healthyFake(4), 10);
  assert.match(d.summary, /all clear.*Huddle seats 4, too small for a meeting of 10\./s);
  const fits = await diag(healthyFake(12), 10);
  assert.match(fits.summary, /Huddle seats 12, fits a meeting of 10\./);
  const none = await diag(healthyFake(null), 10);
  assert.match(none.summary, /No seats were read for Huddle; capacity not compared for a meeting of 10\./);
  assert.equal((diagnosisText(d).match(/too small for/g) ?? []).length, 1, "said once, not twice");
});

test("diagnose_room summary: a healthy room not confirmed for the meeting size is not plain 'all clear'", async () => {
  for (const own of [4, null]) {
    const d = await diag(healthyFake(own), 10);
    assert.doesNotMatch(d.summary, /: all clear\./);
    assert.match(d.summary, /: all clear for health and devices, but not for this meeting size\./);
  }
  const fits = await diag(healthyFake(12), 10);
  assert.match(fits.summary, /: all clear\./);
});
