// Same-room firmware mismatch (Muse assignment, 12/11): diagnose_room flags two or more devices of one reported model
// on different firmware in the same room, naming the model, each version and which devices run it. One model on one
// firmware, or a single device, is no flag. Model means Zoom's reported model only, never a host name or a generic word.
import { test } from "node:test";
import assert from "node:assert/strict";
import { diagnoseRoom, diagnosisText } from "../src/diagnose.ts";
import type { ZoomRoomsClient } from "../src/client.ts";

const NOW = Date.parse("2026-12-11T15:00:00Z");
const fake = (devices: unknown[]): ZoomRoomsClient => ({
  listRooms: async () => ({ rooms: [] }),
  getRoom: async () => ({ id: "r1", name: "Boardroom", status: "Available", health: "Healthy", issues: [] }),
  getRoomDevices: async () => ({ devices }),
});
const dev = (name: string, model: string, firmware: string, extra: Record<string, unknown> = {}) => ({ name, device_type: "Camera", device_model: model, device_firmware: firmware, status: "Online", ...extra });

test("two units of one model on different firmware are flagged, with the model, versions and devices", async () => {
  const d = await diagnoseRoom(fake([dev("Front Cam", "Logitech Rally Camera", "1.2.3"), dev("Rear Cam", "Logitech Rally Camera", "1.4.0"), dev("Mic Pod", "Rally Mic Pod", "2.0")]), "r1", NOW);
  assert.deepEqual(d.firmwareMismatch, [{ model: "Logitech Rally Camera", versions: [{ firmware: "1.2.3", devices: ["Front Cam"] }, { firmware: "1.4.0", devices: ["Rear Cam"] }], unknown: [] }]);
  const text = diagnosisText(d);
  assert.match(text, /\nFirmware mismatch in this room:\n- Logitech Rally Camera: 1\.2\.3 \(Front Cam\); 1\.4\.0 \(Rear Cam\)\. Update them to the same firmware from the Zoom admin portal\.\n/);
  assert.match(d.summary, /One model runs mixed firmware in this room \(Logitech Rally Camera\); see below\./);
  // A notice, not a fault: every device is online, so the room is still all clear.
  assert.equal(d.allClear, true);
});

test("one model on one firmware is no flag (case and spacing do not make a new version)", async () => {
  const d = await diagnoseRoom(fake([dev("Front Cam", "Logitech Rally Camera", "V 1.2.3"), dev("Rear Cam", "logitech  rally camera", "v1.2.3")]), "r1", NOW);
  assert.deepEqual(d.firmwareMismatch, []);
  assert.doesNotMatch(diagnosisText(d), /Firmware mismatch/);
  assert.doesNotMatch(d.summary, /mixed firmware/);
});

test("a single device is no flag", async () => {
  const d = await diagnoseRoom(fake([dev("Front Cam", "Logitech Rally Camera", "1.2.3")]), "r1", NOW);
  assert.deepEqual(d.firmwareMismatch, []);
});

test("no model, a placeholder or generic model, or a host name never groups devices", async () => {
  const d = await diagnoseRoom(
    fake([
      dev("Cam A", "", "1.0"),
      dev("Cam B", "", "2.0"),
      dev("Cam C", "Unknown", "1.0"),
      dev("Cam D", "N/A", "2.0"),
      dev("Cam E", "Camera", "1.0"),
      dev("Cam F", "Camera", "2.0"),
    ]),
    "r1",
    NOW,
  );
  assert.deepEqual(d.firmwareMismatch, []);
});

test("unknown firmware is never a version: one known version plus unknowns is no flag; a mismatch names the unknowns", async () => {
  const one = await diagnoseRoom(fake([dev("Front Cam", "Rally Camera", "1.2.3"), dev("Rear Cam", "Rally Camera", "Unknown")]), "r1", NOW);
  assert.deepEqual(one.firmwareMismatch, []);
  const mixed = await diagnoseRoom(fake([dev("A", "Rally Camera", "1.2.3"), dev("B", "Rally Camera", "1.4.0"), dev("C", "Rally Camera", "N/A")]), "r1", NOW);
  assert.deepEqual(mixed.firmwareMismatch[0]!.unknown, ["C"]);
  assert.match(diagnosisText(mixed), /- Rally Camera: 1\.2\.3 \(A\); 1\.4\.0 \(B\); C gives no firmware\. Update them/);
});

// Sonnet review of 61924b5 (12/11).
test("review: v1.8 and 1.8 are one version; versions sort by number with or without a v", async () => {
  const same = await diagnoseRoom(fake([dev("A", "Rally Camera", "v1.8"), dev("B", "Rally Camera", "1.8")]), "r1", NOW);
  assert.deepEqual(same.firmwareMismatch, []);
  const d = await diagnoseRoom(fake([dev("A", "Rally Camera", "v1.10"), dev("B", "Rally Camera", "1.9")]), "r1", NOW);
  assert.deepEqual(d.firmwareMismatch[0]!.versions.map((v) => v.firmware), ["1.9", "v1.10"]);
});

test("review: control characters in a model or name never reach the text", async () => {
  const d = await diagnoseRoom(fake([dev("Cam\nA", "Rally\n\u001b[31m", "1.0"), dev("B", "Rally\n\u001b[31m", "2.0")]), "r1", NOW);
  assert.equal(d.firmwareMismatch[0]!.model, "Rally [31m");
  assert.doesNotMatch(d.summary, /\n|\u001b/);
  assert.match(diagnosisText(d), /- Rally \[31m: 1\.0 \(Cam A\); 2\.0 \(B\)\./);
});

// Codex review of 75a72fb (12/11).
test("review: a plural category word is no model", async () => {
  const d = await diagnoseRoom(fake([dev("M1", "Microphones", "1.0"), dev("M2", "Microphones", "2.0")]), "r1", NOW);
  assert.deepEqual(d.firmwareMismatch, []);
});

test("review: zero-width characters never split a model or a version", async () => {
  const split = await diagnoseRoom(fake([dev("A", "Rally", "1.0"), dev("B", "Rally\u200b", "2.0")]), "r1", NOW);
  assert.equal(split.firmwareMismatch.length, 1);
  const same = await diagnoseRoom(fake([dev("A", "Rally", "1.0"), dev("B", "Rally", "1.0\u200b")]), "r1", NOW);
  assert.deepEqual(same.firmwareMismatch, []);
});

test("review: one device listed twice is one device; two units with one name carry their device id", async () => {
  const dup = await diagnoseRoom(fake([dev("Cam", "Rally", "1.0", { id: "d1" }), dev("Cam", "Rally", "2.0", { id: "d1" })]), "r1", NOW);
  assert.deepEqual(dup.firmwareMismatch, []);
  const twins = await diagnoseRoom(fake([dev("Camera", "Rally", "1.0", { id: "d1" }), dev("Camera", "Rally", "2.0", { id: "d2" })]), "r1", NOW);
  assert.match(diagnosisText(twins), /- Rally: 1\.0 \(Camera \(device d1\)\); 2\.0 \(Camera \(device d2\)\)\./);
});
