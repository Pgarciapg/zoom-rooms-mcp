import { test } from "node:test";
import assert from "node:assert/strict";
import { diagnoseRooms } from "../src/diagnose-rooms.ts";
import type { ZoomRoomsClient } from "../src/client.ts";

// Zoom's documented device row (GET /rooms/{roomId}/devices) names the device by host (`device_hostname`) and gives
// its model separately (`device_model`). Model patterns must group by the model, not the host name (followup
// diagnose-rooms.ts:137, 12/7).
const NOW = Date.parse("2026-03-28T17:00:00Z");
const account = (devices: Record<string, any[]>): ZoomRoomsClient => ({
  listRooms: async () => ({ rooms: Object.keys(devices).map((id) => ({ id, name: id.toUpperCase(), status: "Available", health: "Warning" })) }),
  getRoom: async (id) => ({ id, name: id.toUpperCase(), issues: [] }),
  getRoomDevices: async (id) => ({ devices: devices[id] ?? [] }),
});
const dev = (host: string, model: string | undefined, firmware: string, status = "Offline", type = "Controller") =>
  ({ device_hostname: host, ...(model === undefined ? {} : { device_model: model }), device_type: type, status, device_firmware: firmware });

test("two failing controllers with different host names but one model are a model group named by the model", async () => {
  const d = await diagnoseRooms(account({ a: [dev("ROOMPC-A-PANEL", "Logitech Tap", "1.4.2")], b: [dev("ROOMPC-B-PANEL", "Logitech Tap", "1.4.2")] }), NOW);
  const p = d.patterns.find((x) => x.kind === "same-model");
  assert.ok(p, JSON.stringify(d.patterns.map((x) => x.title)));
  assert.equal(p.title, "Logitech Tap (Controller) failing in 2 rooms, all on firmware 1.4.2");
  assert.deepEqual(p.rooms, ["A", "B"]);
  // The host names are still shown, so the user knows which unit to look at.
  assert.ok(p.evidence.some((e) => e.includes("ROOMPC-A-PANEL")), p.evidence.join(" | "));
});

test("identical host names on different models are not one model", async () => {
  const d = await diagnoseRooms(account({ a: [dev("ROOMPC-01", "Logitech Tap", "1.4.2")], b: [dev("ROOMPC-01", "Poly TC8", "1.4.2")] }), NOW);
  assert.ok(!d.patterns.some((x) => x.kind === "same-model"), JSON.stringify(d.patterns.map((x) => x.title)));
  // Two models on one firmware: that is the firmware pattern.
  assert.ok(d.patterns.some((x) => x.kind === "same-firmware"), JSON.stringify(d.patterns.map((x) => x.title)));
});

test("model text is compared without case or extra spaces; a generic model word is not a model", async () => {
  const cased = await diagnoseRooms(account({ a: [dev("A1", "Logitech Tap", "1.0")], b: [dev("B1", "logitech  tap", "1.0")] }), NOW);
  assert.ok(cased.patterns.some((x) => x.kind === "same-model"));
  const generic = await diagnoseRooms(account({ a: [dev("A1", "Controller", "1.0")], b: [dev("B1", "Controller", "2.0")] }), NOW);
  assert.ok(!generic.patterns.some((x) => x.kind === "same-model"));
});

test("rows with no model still group by a real model-like name, as before", async () => {
  const d = await diagnoseRooms(account({ a: [dev("Logitech Rally", undefined, "1.8", "Disconnected", "Camera")], b: [dev("Logitech Rally", undefined, "1.8", "Disconnected", "Camera")] }), NOW);
  assert.equal(d.patterns.find((x) => x.kind === "same-model")?.title, "Logitech Rally (Camera) failing in 2 rooms, all on firmware 1.8");
});
