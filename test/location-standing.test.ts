// rooms_by_location: each named problem room's standing on its own line (Muse assignment, 12/14): needs attention with
// the kind of problem from its open issues and devices, or that its detail could not be read; counts never change.
// A working device by default: an empty list is no device read (Codex review of 7bd9bb2).
import { test } from "node:test";
import assert from "node:assert/strict";
import { locationSummary, KIND_LOOKUP_TOTAL } from "../src/location-summary.ts";
import { DemoZoomRoomsClient } from "../src/client.ts";

const TREE = { locations: [{ id: "b1", name: "Building 1", type: "building", parent_location_id: "" }, { id: "f1", name: "1st Floor", type: "floor", parent_location_id: "b1" }] };
const room = (id: string, status = "Available", health = "Warning") => ({ id, name: `Room ${id}`, status, health, location_id: "f1" });
const fake = (rooms: any[], detail: Record<string, any>, devices: Record<string, any[]> = {}, fail = new Set<string>()) => ({
  listRooms: async () => ({ rooms }),
  getRoom: async (id: string) => {
    if (fail.has(id)) throw new Error("Zoom said 503");
    return { id, ...(detail[id] ?? { issues: [] }) };
  },
  getRoomDevices: async (id: string) => {
    if (fail.has(`${id}:devices`)) throw new Error("Zoom said 503");
    return { devices: devices[id] ?? [{ id: "ok-1", device_type: "Controller", name: "Controller", status: "Online" }] };
  },
  listLocations: async () => TREE,
});

test("a named problem room gets its kind of problem on its own line; the place line is unchanged", async () => {
  const c = fake([room("a"), room("b", "Offline", "Critical")], { a: { issues: [{ issue: "Microphone offline" }] }, b: { issues: [{ issue: "USB camera disconnected" }] } });
  const a = await locationSummary(c as any);
  assert.match(a.summary, /\n- Building 1, 1st Floor: 2 rooms, 2 need attention: .*Problems: Room b \(offline, critical\), Room a \(warning\)\.[^\n]*\n  - Room b: needs attention: offline, camera\.\n  - Room a: needs attention: audio\./);
  assert.equal(a.places[0]!.problems[0]!.standing, "needs attention: offline, camera");
});

test("an offline room's side-effect device outages add no kind", async () => {
  const c = fake([room("b", "Offline", "Critical")], { b: { issues: [] } }, { b: [{ device_name: "Cam", device_type: "Camera", status: "Offline" }] });
  assert.equal((await locationSummary(c as any)).places[0]!.problems[0]!.standing, "needs attention: offline");
});

test("a room whose detail and devices could not be read says so, never a guessed kind", async () => {
  const c = fake([room("a")], {}, {}, new Set(["a", "a:devices"]));
  assert.match((await locationSummary(c as any)).summary, /\n  - Room a: needs attention; its detail could not be read, so the kind of problem is not known\./);
  // Only the profile unread: the device list still read, its issues said as not read (Codex review of 70ff045).
  const d = fake([room("a")], {}, {}, new Set(["a"]));
  assert.match((await locationSummary(d as any)).summary, /\n  - Room a: needs attention: Warning or Critical health; its open issues could not be read, no device fault found\./);
});

test("past the lookup limit the kind is said as not read", async () => {
  const rooms = Array.from({ length: KIND_LOOKUP_TOTAL + 2 }, (_, i) => ({ ...room(`r${i}`), location_id: `f${i}` }));
  const a = await locationSummary(fake(rooms, {}) as any);
  const standings = a.places.flatMap((p) => p.problems.map((x) => x.standing));
  assert.equal(standings.filter((s) => /past the 30-room limit/.test(s ?? "")).length, 2);
});

test("counts are the same as before; the demo names kinds", async () => {
  const a = await locationSummary(new DemoZoomRoomsClient());
  assert.match(a.summary, /\n  - Conference 4B: needs attention: offline, camera\./);
  assert.ok(a.places.every((p) => p.problems.slice(0, 3).every((x) => !x.id || x.standing)));
});

test("with a place, standings are read only for rooms in it (Sonnet review)", async () => {
  const tree = { locations: [{ id: "b1", name: "Building 1", type: "building", parent_location_id: "" }, ...Array.from({ length: 40 }, (_, i) => ({ id: `o${i}`, name: `Other ${i}`, type: "building", parent_location_id: "" }))] };
  const rooms = [...Array.from({ length: 40 }, (_, i) => ({ id: `x${i}`, name: `X${i}`, status: "Offline", health: "Critical", location_id: `o${i}` })), { id: "z", name: "Z", status: "Offline", health: "Critical", location_id: "b1" }];
  const read: string[] = [];
  const c: any = { listRooms: async () => ({ rooms }), getRoom: async (id: string) => (read.push(id), { id, issues: [] }), getRoomDevices: async () => ({ devices: [{ id: "ok-1", device_type: "Controller", name: "Controller", status: "Online" }] }), listLocations: async () => tree };
  const a = await locationSummary(c, { place: "Building 1" });
  assert.deepEqual(read, ["z"]);
  assert.match(a.summary, /\n  - Z: needs attention: offline\./);
});

test("twin names carry their id; id-less rooms say why; health-only problems read plainly (Sonnet review)", async () => {
  const rows = [
    { id: "a", name: "Dup", status: "Available", health: "Warning", location_id: "f1" },
    { id: "b", name: "Dup", status: "Available", health: "Warning", location_id: "f1" },
    { name: "Nook", status: "Offline", health: "Critical", location_id: "f1" },
  ];
  const c = fake(rows, { a: { issues: [{ issue: "Camera offline" }] }, b: { issues: [] } });
  const s = (await locationSummary(c as any)).summary;
  assert.match(s, /\n  - Dup \(Zoom room a\): needs attention: camera\./);
  assert.match(s, /\n  - Dup \(Zoom room b\): needs attention: Warning or Critical health, but no open issue or device fault was found\./);
  assert.match(s, /\n  - Nook: needs attention; Zoom gives it no room id, so its issues and devices could not be read\./);
});

test("the room's own detail status wins over the list row (Sonnet review)", async () => {
  const c = fake([room("a", "Offline", "Critical")], { a: { status: "Available", issues: [{ issue: "Display disconnected" }] } });
  assert.equal((await locationSummary(c as any)).places[0]!.problems[0]!.standing, "needs attention: display");
});
