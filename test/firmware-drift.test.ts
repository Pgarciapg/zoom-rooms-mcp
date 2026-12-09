import { test } from "node:test";
import assert from "node:assert/strict";
import { diagnoseRooms } from "../src/diagnose-rooms.ts";
import type { ZoomRoomsClient } from "../src/client.ts";

// Firmware drift (Muse assignment, 12/7; built 12/8): units of one model Zoom reports, where the failing units run one
// firmware and the working units another. Same model means Zoom's device_model only, never a host name.
const NOW = Date.parse("2026-03-28T17:00:00Z");
const account = (devices: Record<string, any[]>, status: Record<string, string> = {}): ZoomRoomsClient => ({
  listRooms: async () => ({ rooms: Object.keys(devices).map((id) => ({ id, name: id.toUpperCase(), status: status[id] ?? "Available", health: "Warning" })) }),
  getRoom: async (id) => ({ id, name: id.toUpperCase(), issues: [] }),
  getRoomDevices: async (id) => ({ devices: devices[id] ?? [] }),
});
const dev = (host: string, model: string | undefined, firmware: string | undefined, status: string, type = "Camera") => ({
  device_hostname: host,
  ...(model === undefined ? {} : { device_model: model }),
  ...(firmware === undefined ? {} : { device_firmware: firmware }),
  device_type: type,
  status,
});
const mic = (status: string) => dev("mic", "MXA920", "1.0", status, "Microphone"); // keeps a room a problem room
const run = async (devices: Record<string, any[]>, status: Record<string, string> = {}) => diagnoseRooms(account(devices, status), NOW);
const drift = (d: Awaited<ReturnType<typeof run>>) => d.patterns.filter((p) => p.kind === "firmware-drift");
const show = (d: Awaited<ReturnType<typeof run>>) => JSON.stringify(d.patterns.map((p) => p.title));

test("failing units on one firmware and working units of the same model on another become a firmware-drift finding", async () => {
  const d = await run({
    a: [dev("cam-a", "Rally Bar", "1.8.230", "Offline")],
    b: [dev("cam-b", "Rally Bar", "1.8.230", "Offline")],
    c: [dev("cam-c", "Rally Bar", "1.9.0", "Online"), mic("Offline")],
  });
  const [p] = drift(d);
  assert.ok(p, show(d));
  assert.equal(p.title, "Rally Bar (Camera): the 2 failing units run firmware 1.8.230; the 1 working unit runs 1.9.0");
  assert.deepEqual(p.roomIds.sort(), ["a", "b", "c"]);
  assert.ok(p.evidence.some((e) => e.startsWith("C: cam-c, Online, firmware 1.9.0")), p.evidence.join(" | "));
  assert.match(p.check, /1\.9\.0/);
  assert.match(d.summary, /firmware 1\.8\.230/);
});

test("one failing unit and one working unit in another room are enough", async () => {
  const d = await run({ a: [dev("cam-a", "Rally Bar", "1.8", "Offline")], b: [dev("cam-b", "Rally Bar", "1.9", "Online"), mic("Offline")] });
  assert.equal(drift(d).length, 1, show(d));
});

test("no finding when the failing and working units share a firmware", async () => {
  const d = await run({
    a: [dev("cam-a", "Rally Bar", "1.8", "Offline")],
    b: [dev("cam-b", "Rally Bar", "1.9", "Offline")],
    c: [dev("cam-c", "Rally Bar", "1.8", "Online"), mic("Offline")],
  });
  assert.equal(drift(d).length, 0, show(d));
});

test("no finding when every unit is working, or every unit is failing", async () => {
  const up = await run({ a: [dev("cam-a", "Rally Bar", "1.8", "Online"), mic("Offline")], b: [dev("cam-b", "Rally Bar", "1.9", "Online"), mic("Offline")] });
  assert.equal(drift(up).length, 0, show(up));
  const down = await run({ a: [dev("cam-a", "Rally Bar", "1.8", "Offline")], b: [dev("cam-b", "Rally Bar", "1.9", "Offline")] });
  assert.equal(drift(down).length, 0, show(down));
});

test("host names never make two units the same model", async () => {
  const d = await run({ a: [dev("Logitech Rally", undefined, "1.8", "Offline")], b: [dev("Logitech Rally", undefined, "1.9", "Online"), mic("Offline")] });
  assert.equal(drift(d).length, 0, show(d));
  const ph = await run({ a: [dev("cam-a", "Unknown", "1.8", "Offline")], b: [dev("cam-b", "Unknown", "1.9", "Online"), mic("Offline")] });
  assert.equal(drift(ph).length, 0, show(ph));
  const generic = await run({ a: [dev("cam-a", "Camera", "1.8", "Offline")], b: [dev("cam-b", "Camera", "1.9", "Online"), mic("Offline")] });
  assert.equal(drift(generic).length, 0, show(generic));
});

test("units with no real firmware are left out, and a unit that is only updating is neither failing nor working", async () => {
  const d = await run({
    a: [dev("cam-a", "Rally Bar", "1.8", "Offline")],
    b: [dev("cam-b", "Rally Bar", undefined, "Online"), dev("cam-b2", "Rally Bar", "N/A", "Online"), dev("cam-b3", "Rally Bar", "1.9", "Updating"), mic("Offline")],
  });
  assert.equal(drift(d).length, 0, show(d));
});

test("one room alone is not a pattern", async () => {
  const d = await run({ a: [dev("cam-1", "Rally Bar", "1.8", "Offline"), dev("cam-2", "Rally Bar", "1.9", "Online")] });
  assert.equal(drift(d).length, 0, show(d));
});

test("units in a room whose computer is offline are left out (their status is a side effect)", async () => {
  // Room b is a problem room (its mic is down), so only room a's offline computer keeps this from being drift.
  const d = await run({ a: [dev("cam-a", "Rally Bar", "1.8", "Offline")], b: [dev("cam-b", "Rally Bar", "1.9", "Online"), mic("Offline")] }, { a: "Offline" });
  assert.equal(drift(d).length, 0, show(d));
  const up = await run({ a: [dev("cam-a", "Rally Bar", "1.8", "Offline")], b: [dev("cam-b", "Rally Bar", "1.9", "Online"), mic("Offline")] });
  assert.equal(drift(up).length, 1, show(up));
});

test("different device types of one model are separate groups", async () => {
  const d = await run({ a: [dev("x-a", "Rally Bar", "1.8", "Offline", "Camera")], b: [dev("x-b", "Rally Bar", "1.9", "Online", "Speaker"), mic("Offline")] });
  assert.equal(drift(d).length, 0, show(d));
});

test("several working firmwares are all named, and the model is matched across case and spacing", async () => {
  const d = await run({
    a: [dev("cam-a", "Rally  Bar", "1.8", "Offline")],
    b: [dev("cam-b", "rally bar", "1.9", "Online"), mic("Offline")],
    c: [dev("cam-c", "Rally Bar", "2.0", "Online"), mic("Offline")],
  });
  const [p] = drift(d);
  assert.ok(p, show(d));
  assert.match(p.title, /the 2 working units run 1\.9 or 2\.0$/);
});

test("different models on different firmware are not drift", async () => {
  const d = await run({ a: [dev("cam-a", "Rally Bar", "1.8", "Offline")], b: [dev("cam-b", "Studio X50", "4.1", "Online"), mic("Offline")] });
  assert.equal(drift(d).length, 0, show(d));
});

test("review: a unit of the model with unknown firmware means no drift is claimed", async () => {
  const failingUnknown = await run({ a: [dev("cam-a", "Rally Bar", "1.8", "Offline")], b: [dev("cam-b", "Rally Bar", undefined, "Offline")], c: [dev("cam-c", "Rally Bar", "1.9", "Online"), mic("Offline")] });
  assert.equal(drift(failingUnknown).length, 0, show(failingUnknown));
  const workingUnknown = await run({ a: [dev("cam-a", "Rally Bar", "1.8", "Offline")], b: [dev("cam-b", "Rally Bar", "1.9", "Online"), dev("cam-b2", "Rally Bar", "N/A", "Online"), mic("Offline")] });
  assert.equal(drift(workingUnknown).length, 0, show(workingUnknown));
});

test("review: firmware versions that differ only in case or spacing are the same version", async () => {
  const d = await run({ a: [dev("cam-a", "Rally Bar", "V1.8", "Offline")], b: [dev("cam-b", "Rally Bar", "v1.8", "Online"), mic("Offline")] });
  assert.equal(drift(d).length, 0, show(d));
});

test("review: versions differing only by inner spacing are the same, and a spaced placeholder is not a version", async () => {
  const spaced = await run({ a: [dev("cam-a", "Rally Bar", "V  1.8", "Offline")], b: [dev("cam-b", "Rally Bar", "v1.8", "Online"), mic("Offline")] });
  assert.equal(drift(spaced).length, 0, show(spaced));
  const na = await run({ a: [dev("cam-a", "Rally Bar", "1.8", "Offline")], b: [dev("cam-b", "Rally Bar", "N / A", "Online"), dev("cam-b2", "Rally Bar", "1.9", "Online"), mic("Offline")] });
  assert.equal(drift(na).length, 0, show(na));
});

test("review: a unit's level comes from its own finding, not a same-named device's", async () => {
  const d = await run({
    a: [dev("cam", "Rally Bar", "1.8", "Offline"), { device_hostname: "cam", device_type: "Camera", status: "Disconnected" }],
    b: [dev("cam-b", "Rally Bar", "1.9", "Online"), mic("Offline")],
  });
  const [p] = drift(d);
  assert.ok(p, show(d));
  const own = (await run({ a: [dev("cam", "Rally Bar", "1.8", "Offline")], b: [dev("cam-b", "Rally Bar", "1.9", "Online"), mic("Offline")] }));
  assert.equal(p.level, drift(own)[0]!.level);
});

test("review (Sonnet, 2b62a7a): versions that differ by a space between digits are different versions", async () => {
  const d = await run({ a: [dev("cam-a", "Rally Bar", "1.81", "Offline")], b: [dev("cam-b", "Rally Bar", "1.8 1", "Online"), mic("Offline")] });
  assert.equal(drift(d).length, 1, show(d));
});

test("review (Codex, 30c9615): one version written two ways still groups in the same-model and same-firmware patterns", async () => {
  const same = await run({ a: [dev("cam-a", "Rally Bar", "V 1.8", "Offline")], b: [dev("cam-b", "Rally Bar", "v1.8", "Offline")] });
  assert.ok(same.patterns.some((p) => p.kind === "same-model" && /all on firmware V 1\.8/.test(p.title)), show(same));
  const cross = await run({ a: [dev("cam-a", "Rally Bar", "V 1.8", "Offline")], b: [dev("cam-b", "Studio X50", "v1.8", "Offline")] });
  assert.ok(cross.patterns.some((p) => p.kind === "same-firmware"), show(cross));
});

// Unknown firmware (Muse assignment, 12/9): a drift check held back because some units' firmware is unknown is said,
// never claimed as a finding; with every unit's firmware known, nothing extra is said.
test("drift held back by unknown firmware is said in couldNotCheck, not as a finding", async () => {
  const d = await run({ a: [dev("cam-a", "Rally Bar", "N/A", "Offline")], b: [dev("cam-b", "Rally Bar", "1.9", "Online"), mic("Offline")] });
  assert.equal(drift(d).length, 0, show(d));
  assert.ok(d.couldNotCheck.some((c) => /^Rally Bar \(Camera\): Zoom gives no firmware for 1 of its 2 units/.test(c)), d.couldNotCheck.join("|"));
  assert.match(d.summary, /Zoom gives no firmware for 1 of its 2 units/);
  const known = await run({ a: [dev("cam-a", "Rally Bar", "1.8", "Offline")], b: [dev("cam-b", "Rally Bar", "1.9", "Online"), mic("Offline")] });
  assert.equal(drift(known).length, 1, show(known));
  assert.ok(!known.couldNotCheck.some((c) => /gives no firmware/.test(c)), known.couldNotCheck.join("|"));
  // All units working (or all failing): no drift question, so nothing is said.
  const allUp = await run({ a: [dev("cam-a", "Rally Bar", "N/A", "Online"), mic("Offline")], b: [dev("cam-b", "Rally Bar", "1.9", "Online"), mic("Offline")] });
  assert.ok(!allUp.couldNotCheck.some((c) => /gives no firmware/.test(c)), allUp.couldNotCheck.join("|"));
});

test("review: no unknown-firmware note when a failing and a working unit already share a version", async () => {
  const d = await run({ a: [dev("cam-a", "Rally Bar", "1.8", "Offline")], b: [dev("cam-b", "Rally Bar", "1.8", "Online"), mic("Offline")], c: [dev("cam-c", "Rally Bar", "N/A", "Online"), mic("Offline")] });
  assert.ok(!d.couldNotCheck.some((c) => /gives no firmware/.test(c)), d.couldNotCheck.join("|"));
});
