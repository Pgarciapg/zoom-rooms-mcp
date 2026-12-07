import { test } from "node:test";
import assert from "node:assert/strict";
import { diagnoseRooms } from "../src/diagnose-rooms.ts";
import type { ZoomRoomsClient } from "../src/client.ts";

// Codex review of 1d5c655 (12/7): edge cases where a model or firmware group claimed something untrue.
const NOW = Date.parse("2026-03-28T17:00:00Z");
const account = (devices: Record<string, any[]>): ZoomRoomsClient => ({
  listRooms: async () => ({ rooms: Object.keys(devices).map((id) => ({ id, name: id.toUpperCase(), status: "Available", health: "Warning" })) }),
  getRoom: async (id) => ({ id, name: id.toUpperCase(), issues: [] }),
  getRoomDevices: async (id) => ({ devices: devices[id] ?? [] }),
});
const dev = (host: string, model: string | undefined, firmware: string, extra: Record<string, unknown> = {}) =>
  ({ device_hostname: host, ...(model === undefined ? {} : { device_model: model }), device_type: "Controller", status: "Offline", device_firmware: firmware, ...extra });
const kinds = async (devices: Record<string, any[]>) => (await diagnoseRooms(account(devices), NOW)).patterns;
const show = (ps: any[]) => JSON.stringify(ps.map((p) => p.title));

test("a placeholder in `model` does not hide a real `device_model`", async () => {
  const ps = await kinds({ a: [dev("H1", "T7", "1.0", { model: "Unknown" })], b: [dev("H2", "T7", "1.0")] });
  assert.ok(ps.some((p) => p.kind === "same-model" && p.title.startsWith("T7 ")), show(ps));
});

test("a generic model with extra spaces is still generic", async () => {
  const ps = await kinds({ a: [dev("H1", "Touch  Panel", "1.0")], b: [dev("H2", "touch panel", "2.0")] });
  assert.ok(!ps.some((p) => p.kind === "same-model"), show(ps));
});

test("a placeholder host name is never used as the model", async () => {
  const ps = await kinds({ a: [dev("Unknown", "Unknown", "1.0")], b: [dev("Unknown", "Unknown", "2.0")] });
  assert.ok(!ps.some((p) => p.kind === "same-model"), show(ps));
});

test("a device with no known model does not count as a second model for the firmware pattern", async () => {
  const ps = await kinds({ a: [dev("panel-a", "T7", "1.0")], b: [dev("panel-b", "Unknown", "1.0")] });
  assert.ok(!ps.some((p) => p.kind === "same-firmware"), show(ps));
});

test("two findings with the same text in one room are counted separately when deciding what a group covers", async () => {
  const ps = await kinds({ a: [dev("panel", "T7", "1.0"), dev("panel", "T8", "2.0")], b: [dev("panel", "T7", "1.0")] });
  assert.ok(ps.some((p) => p.kind === "same-problem"), show(ps));
});

test("a kept same-problem group lists every failing device of that kind in each room", async () => {
  const rally = { name: "Logitech Rally", device_type: "Camera", status: "Offline", firmware: "1.0" };
  const ps = await kinds({ a: [rally], b: [rally, { name: "Camera 2", device_type: "Camera", status: "Offline" }] });
  const sp = ps.find((p) => p.kind === "same-problem");
  assert.ok(sp, show(ps));
  assert.ok(sp.evidence.some((e: string) => e.includes("Camera 2")), sp.evidence.join(" | "));
});

test("review: a generic device_model never hides a real `model`; spaced placeholders are placeholders", async () => {
  const both = await kinds({ a: [dev("H1", "Camera", "1.0", { model: "Rally Bar", device_type: "Camera" })], b: [dev("H2", "Camera", "2.0", { model: "Rally Bar", device_type: "Camera" })] });
  assert.ok(both.some((p) => p.kind === "same-model" && p.title.startsWith("Rally Bar ")), show(both));
  for (const ph of ["N / A", "Not available", "TBD"]) {
    const ps = await kinds({ a: [dev("H1", ph, "1.0")], b: [dev("H2", ph, "2.0")] });
    assert.ok(!ps.some((p) => p.kind === "same-model"), `${ph}: ${show(ps)}`);
  }
});

// Codex review of df25e7e (12/7): Zoom's documented rows name a device only by its host, which is never a model.
test("two host names with no model are not two models: no cross-model firmware claim", async () => {
  const ps = await kinds({ a: [dev("ROOM-A-PANEL", undefined, "1.0")], b: [dev("ROOM-B-PANEL", undefined, "1.0")] });
  assert.ok(!ps.some((p) => p.kind === "same-firmware" || p.kind === "same-model"), show(ps));
});

test("an explicit Unknown plus a generic `model` never turns the host name into a model", async () => {
  const ps = await kinds({ a: [dev("ROOM-A-PANEL", "Unknown", "1.0", { model: "Controller" })], b: [dev("ROOM-B-PANEL", "T7", "1.0")] });
  assert.ok(!ps.some((p) => p.kind === "same-firmware"), show(ps));
});

test("a symbols-only device_model is a placeholder and does not hide `model`", async () => {
  const ps = await kinds({ a: [dev("H1", "-- / --", "1.0", { model: "T7" })], b: [dev("H2", "T7", "1.0")] });
  assert.ok(ps.some((p) => p.kind === "same-model" && p.title.startsWith("T7 ")), show(ps));
});

test("an older row's product `name` still groups when its model is Unknown", async () => {
  const rally = { name: "Logitech Rally", model: "Unknown", device_type: "Camera", status: "Offline", firmware: "1.0" };
  const ps = await kinds({ a: [rally], b: [rally] });
  assert.ok(ps.some((p) => p.kind === "same-model" && p.title.startsWith("Logitech Rally ")), show(ps));
});

test("the same-problem advice does not claim the hardware differs", async () => {
  const ps = await kinds({ a: [dev("H1", "T7", "1.0", { status: "Disconnected" })], b: [dev("H2", "T8", "2.0", { status: "Disconnected" })] });
  const sp = ps.find((p) => p.kind === "same-problem");
  assert.ok(sp, show(ps));
  assert.doesNotMatch(sp.check, /Different hardware/);
});

test("review: a non-Latin model is a model, not a placeholder", async () => {
  const ps = await kinds({ a: [dev("H1", "罗技摄像头", "1.0")], b: [dev("H2", "罗技摄像头", "1.0")] });
  assert.ok(ps.some((p) => p.kind === "same-model" && p.title.startsWith("罗技摄像头 ")), show(ps));
});

test("two known models in one room plus an unknown elsewhere is no cross-room firmware claim", async () => {
  const ps = await kinds({ a: [dev("H1", "T7", "1.0"), dev("H2", "T8", "1.0")], b: [dev("H3", "Unknown", "1.0")] });
  assert.ok(!ps.some((p) => p.kind === "same-firmware"), show(ps));
});
