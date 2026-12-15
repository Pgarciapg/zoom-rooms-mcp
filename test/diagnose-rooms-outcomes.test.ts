// The diagnose_rooms outcome counts (Muse assignment, 12/15): a second line counts the diagnosed rooms as critical,
// warning or could not be read, in the per-room list's own words. A room that could not be read is never critical,
// warning or fine; rooms past the limit are said as not diagnosed. Headline and per-room sections unchanged.
import { test } from "node:test";
import assert from "node:assert/strict";
import { diagnoseRooms } from "../src/diagnose-rooms.ts";
import { DemoZoomRoomsClient, type ZoomRoomsClient } from "../src/client.ts";

const NOW = Date.parse("2026-03-28T17:00:00Z");
const ok = [{ name: "Zoom Rooms Controller", device_type: "Controller", status: "Online", firmware: "5.17.0" }];

test("the demo: second line counts the diagnosed rooms by outcome; the headline is unchanged", async () => {
  const d = await diagnoseRooms(new DemoZoomRoomsClient(), NOW);
  const lines = d.summary.split("\n");
  assert.match(lines[0]!, /^3 of 32 rooms need attention\./);
  assert.equal(lines[1], "Diagnosed: 3 rooms (1 critical, 2 warning).");
  assert.deepEqual(d.outcomes, { diagnosed: 3, critical: 1, warning: 2, partlyRead: 0, couldNotBeRead: 0, notDiagnosed: 0 });
  assert.equal(d.outcomes!.critical + d.outcomes!.warning + d.outcomes!.partlyRead + d.outcomes!.couldNotBeRead, d.rooms.length);
});

test("a room whose diagnosis could not finish is counted apart, never as critical or warning", async () => {
  const rows = [{ id: "a", name: "A", status: "Available", health: "Critical" }, { id: "b", name: "B", status: "Available", health: "Warning" }];
  const client: ZoomRoomsClient = {
    listRooms: async () => ({ rooms: rows }),
    getRoom: async (id) => { if (id === "a") throw new Error("Zoom said 500"); return { id, name: "B", issues: [{ issue: "Camera disconnected", severity: "warning" }] }; },
    getRoomDevices: async (id) => { if (id === "a") throw new Error("Zoom said 500"); return { devices: ok }; },
  };
  const d = await diagnoseRooms(client, NOW);
  assert.equal(d.summary.split("\n")[1], "Diagnosed: 2 rooms (1 warning, 1 could not be read).");
  assert.equal(d.outcomes!.couldNotBeRead, 1);
  assert.equal(d.outcomes!.critical, 0);
});

test("problem rooms past the diagnosis limit are said as not diagnosed", async () => {
  const rows = Array.from({ length: 30 }, (_, i) => ({ id: `r${i}`, name: `R${i}`, status: "Offline", health: "Critical" }));
  const client: ZoomRoomsClient = { listRooms: async () => ({ rooms: rows }), getRoom: async (id) => ({ id, issues: [] }), getRoomDevices: async () => ({ devices: ok }) };
  const d = await diagnoseRooms(client, NOW);
  const n = d.notDiagnosed.length;
  assert.ok(n > 0);
  assert.match(d.summary.split("\n")[1]!, new RegExp(`^Diagnosed: ${d.rooms.length} rooms \\(.*\\); ${n} more problem rooms? not diagnosed\\.$`));
});

test("an all-clear account has no outcome line and no outcomes", async () => {
  const client: ZoomRoomsClient = { listRooms: async () => ({ rooms: [{ id: "a", name: "A", status: "Available", health: "Healthy" }] }), getRoom: async (id) => ({ id, issues: [] }), getRoomDevices: async () => ({ devices: ok }) };
  const d = await diagnoseRooms(client, NOW);
  assert.doesNotMatch(d.summary, /^Diagnosed:/m);
  assert.equal(d.outcomes, undefined);
});

test("a room with parts unread is counted as partly read, never as a finished critical or warning (Sonnet review of 9b49844)", async () => {
  const rows = [{ id: "a", name: "A", status: "Available", health: "Critical" }, { id: "b", name: "B", status: "Available", health: "Warning" }];
  const client: ZoomRoomsClient = { listRooms: async () => ({ rooms: rows }), getRoom: async (id) => ({ id, issues: [] }), getRoomDevices: async () => { throw new Error("Zoom said 500"); } };
  const d = await diagnoseRooms(client, NOW);
  assert.equal(d.summary.split("\n")[1], "Diagnosed: 2 rooms (2 partly read).");
  assert.equal(d.outcomes!.critical, 0);
});
