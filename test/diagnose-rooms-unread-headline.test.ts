// The diagnose_rooms headline counts unread rooms the same way the outcome line does (Muse assignment, 12/16): a room
// whose details could not be read is never part of "the rooms diagnosed", and the headline names it plainly.
import { test } from "node:test";
import assert from "node:assert/strict";
import { diagnoseRooms } from "../src/diagnose-rooms.ts";
import type { ZoomRoomsClient } from "../src/client.ts";

const NOW = Date.parse("2026-03-28T17:00:00Z");
const ok = [{ name: "Zoom Rooms Controller", device_type: "Controller", status: "Online", firmware: "5.17.0" }];
const fail = async () => { throw new Error("Zoom said 500"); };

test("every room's details fail: the headline says both could not be read, never 'across the rooms'", async () => {
  const rows = [{ id: "a", name: "A", status: "Available", health: "Critical" }, { id: "b", name: "B", status: "Available", health: "Warning" }];
  const client: ZoomRoomsClient = { listRooms: async () => ({ rooms: rows }), getRoom: fail, getRoomDevices: fail };
  const d = await diagnoseRooms(client, NOW);
  const [head, counts] = d.summary.split("\n");
  assert.equal(counts, "Diagnosed: 2 rooms (2 could not be read).");
  assert.doesNotMatch(head!, /across the rooms/);
  assert.match(head!, /among the 0 rooms diagnosed/);
  assert.match(head!, /2 problem rooms could not be included \(2 could not be read\)/);
  assert.doesNotMatch(head!, /looks local/);
});

test("one room unread, one read: the headline and the counts line agree on 1 could not be read", async () => {
  const rows = [{ id: "a", name: "A", status: "Available", health: "Critical" }, { id: "b", name: "B", status: "Available", health: "Warning" }];
  const client: ZoomRoomsClient = {
    listRooms: async () => ({ rooms: rows }),
    getRoom: async (id) => { if (id === "a") throw new Error("Zoom said 500"); return { id, name: "B", issues: [{ issue: "Camera disconnected", severity: "warning" }] }; },
    getRoomDevices: async (id) => { if (id === "a") throw new Error("Zoom said 500"); return { devices: ok }; },
  };
  const d = await diagnoseRooms(client, NOW);
  const [head, counts] = d.summary.split("\n");
  assert.equal(counts, "Diagnosed: 2 rooms (1 warning, 1 could not be read).");
  assert.match(head!, /among the 1 room diagnosed/);
  assert.match(head!, /1 problem room could not be included \(1 could not be read\)/);
});

test("everything read: the headline is unchanged, with no could-not-be-included caveat", async () => {
  const rows = [{ id: "b", name: "B", status: "Available", health: "Warning" }];
  const client: ZoomRoomsClient = { listRooms: async () => ({ rooms: rows }), getRoom: async (id) => ({ id, name: "B", issues: [{ issue: "Camera disconnected", severity: "warning" }] }), getRoomDevices: async () => ({ devices: ok }) };
  const d = await diagnoseRooms(client, NOW);
  assert.doesNotMatch(d.summary, /could not be included/);
  assert.match(d.summary.split("\n")[0]!, /across the rooms/);
});
