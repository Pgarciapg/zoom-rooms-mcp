import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ago, diagnoseRoom, diagnosisText } from "../src/diagnose.ts";
import { DemoZoomRoomsClient, ZoomApiError, type ZoomRoomsClient } from "../src/client.ts";
import { createServer } from "../src/server.ts";

const NOW = Date.parse("2026-03-28T17:00:00Z");
const demo = () => new DemoZoomRoomsClient();
const fake = (detail: unknown, devices: unknown[], overrides: Partial<ZoomRoomsClient> = {}): ZoomRoomsClient => ({
  listRooms: async () => ({ rooms: [] }),
  getRoom: async () => detail,
  getRoomDevices: async () => ({ devices }),
  ...overrides,
});
const room = (extra: Record<string, unknown> = {}) => ({ id: "r1", name: "R1", status: "Available", health: "Healthy", issues: [], ...extra });

test("demo offline room: computer first, then the camera issue and the disconnected camera as one finding", async () => {
  const d = await diagnoseRoom(demo(), "rm-001", NOW);
  assert.equal(d.room?.name, "Conference 4B");
  assert.equal(d.room?.where, "Building 1, 4th Floor");
  assert.deepEqual(d.findings.map((f) => [f.level, f.subject]), [
    ["critical", "Room computer offline"],
    ["critical", "Logitech Rally (Camera): Disconnected"],
  ]);
  assert.match(d.findings[0]!.detail, /last online 2026-03-28T09:20:00Z, about 8 h ago/);
  assert.match(d.findings[1]!.detail, /^Open issue: USB camera disconnected \(since 2026-03-28T09:22:00Z\)\. The room computer is offline too/);
  assert.match(d.findings[1]!.check, /Reseat the camera's USB/);
  assert.equal(d.allClear, false);
  assert.match(d.summary, /^Conference 4B \(Building 1, 4th Floor\): 2 critical\. Start with Room computer offline: Check the room computer's power/);
  assert.equal(d.devices.length, 4);
});

test("demo warning rooms: the mic issue joins the offline Shure; the CPU issue stands alone", async () => {
  const mic = await diagnoseRoom(demo(), "rm-002", NOW);
  assert.deepEqual(mic.findings.map((f) => [f.level, f.subject]), [["warning", "Shure MXA920 (Microphone): Offline"]]);
  assert.match(mic.findings[0]!.detail, /^Open issue: Microphone offline/);
  assert.match(mic.findings[0]!.check, /PoE/);
  const cpu = await diagnoseRoom(demo(), "room-212", NOW);
  assert.equal(cpu.room?.id, "rm-003");
  assert.deepEqual(cpu.findings.map((f) => f.subject), ["Controller high CPU (92%)"]);
  assert.match(cpu.findings[0]!.check, /Restart the controller/);
});

test("demo healthy room is a real all-clear, and a meeting in progress is called out", async () => {
  const d = await diagnoseRoom(demo(), "rm-005", NOW);
  assert.equal(d.allClear, true);
  assert.equal(d.room?.inMeeting, true);
  assert.equal(d.summary, "Huddle B (Building 1, 1st Floor): all clear. Health is Healthy, the room computer is In Meeting, and all 2 devices are online. A meeting is running in it right now: fix after it ends.");
});

test("unknown room: a clear could-not-check, never a made-up room", async () => {
  const d = await diagnoseRoom(demo(), "nope-999", NOW);
  assert.equal(d.room, null);
  assert.equal(d.allClear, false);
  assert.match(d.summary, /^Could not check room nope-999: Room not found: nope-999\..*This is not an all-clear\.$/);
});

test("devices unreadable: no findings is still not an all-clear", async () => {
  const d = await diagnoseRoom(fake(room(), [], { getRoomDevices: async () => { throw new ZoomApiError(429, "Zoom API 429: rate limited"); } }), "r1", NOW);
  assert.deepEqual(d.findings, []);
  assert.deepEqual(d.couldNotCheck, ["Devices: Zoom API 429: rate limited"]);
  assert.equal(d.allClear, false);
  assert.match(d.summary, /^R1: no problems found in what could be read, but not everything could be checked \(1\)\. This is not an all-clear\.$/);
});

test("an empty device list is not an all-clear", async () => {
  const d = await diagnoseRoom(fake(room(), []), "r1", NOW);
  assert.equal(d.allClear, false);
  assert.deepEqual(d.couldNotCheck, ["Devices: Zoom listed no devices for this room, so none could be checked."]);
});

test("unknown or missing health blocks the all-clear", async () => {
  const d = await diagnoseRoom(fake(room({ health: "Degraded" }), []), "r1", NOW);
  assert.equal(d.allClear, false);
  assert.match(d.couldNotCheck[0]!, /Health: "Degraded"/);
});

test("health Warning with nothing to explain it becomes one finding, not an all-clear", async () => {
  const d = await diagnoseRoom(fake(room({ health: "Warning" }), [{ name: "Cam", device_type: "Camera", status: "Online" }]), "r1", NOW);
  assert.deepEqual(d.findings.map((f) => [f.level, f.subject]), [["warning", "Health is Warning with no open issue"]]);
  assert.equal(d.allClear, false);
});

test("a failing device with no issue, and an issue with no failing device, stay separate", async () => {
  const d = await diagnoseRoom(
    fake(room({ health: "Warning", issues: [{ issue: "Firmware update available", severity: "warning", since: "2026-03-20T00:00:00Z" }] }), [
      { name: "Panel", device_type: "Display", status: "No signal" },
      { name: "Cam", device_type: "Camera", status: "Online" },
    ]),
    "r1",
    NOW,
  );
  assert.deepEqual(d.findings.map((f) => f.subject).sort(), ["Firmware update available", "Panel (Display): No signal"]);
  const panel = d.findings.find((f) => f.subject.startsWith("Panel"))!;
  assert.match(panel.detail, /No open issue names it/);
  assert.match(panel.check, /HDMI/);
});

test("one issue joins at most one device: two offline mics with one mic issue give two findings", async () => {
  const d = await diagnoseRoom(
    fake(room({ health: "Warning", issues: [{ issue: "Microphone offline", severity: "warning" }] }), [
      { name: "Mic 1", device_type: "Microphone", status: "Offline" },
      { name: "Mic 2", device_type: "Microphone", status: "Offline" },
    ]),
    "r1",
    NOW,
  );
  assert.equal(d.findings.length, 2);
  assert.equal(d.findings.filter((f) => f.detail.startsWith("Open issue")).length, 1);
});

test("critical sorts before warning, oldest first within a level", async () => {
  const d = await diagnoseRoom(
    fake(room({ health: "Critical", issues: [
      { issue: "Late warning", severity: "warning", since: "2026-03-28T10:00:00Z" },
      { issue: "Early warning", severity: "warning", since: "2026-03-27T10:00:00Z" },
      { issue: "Big problem", severity: "critical", since: "2026-03-28T12:00:00Z" },
    ] }), []),
    "r1",
    NOW,
  );
  assert.deepEqual(d.findings.map((f) => f.subject), ["Big problem", "Early warning", "Late warning"]);
});

test("status and health come from the room list when the detail lacks them", async () => {
  const d = await diagnoseRoom(
    fake({ id: "r9", name: "Nine", issues: [] }, [], { listRooms: async () => ({ rooms: [{ id: "r9", name: "Nine", status: "Offline", health: "Critical" }] }) }),
    "r9",
    NOW,
  );
  assert.equal(d.room?.status, "Offline");
  assert.equal(d.findings[0]?.subject, "Room computer offline");
  const missing = await diagnoseRoom(fake({ id: "r9", name: "Nine", issues: [] }, [], { listRooms: async () => { throw new Error("Zoom API 500"); } }), "r9", NOW);
  assert.equal(missing.allClear, false);
  assert.ok(missing.couldNotCheck.some((c) => c.startsWith("Status and health (room list): Zoom API 500")));
});

test("ago: hours, days, and nothing for bad or future times", () => {
  assert.equal(ago("2026-03-28T16:30:00Z", NOW), "under an hour");
  assert.equal(ago("2026-03-28T09:20:00Z", NOW), "about 8 h");
  assert.equal(ago("2026-03-20T17:00:00Z", NOW), "about 8 days");
  assert.equal(ago("not a date", NOW), null);
  assert.equal(ago("2026-04-01T00:00:00Z", NOW), null);
  assert.equal(ago(null, NOW), null);
});

test("over MCP: read-only tool, plain text with findings and devices, structured diagnosis", async () => {
  const server = createServer({ client: demo(), source: "demo" });
  const client = new Client({ name: "t", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(a), server.connect(b)]);
  const tool = (await client.listTools()).tools.find((t) => t.name === "diagnose_room");
  assert.equal(tool?.annotations?.readOnlyHint, true);
  assert.match(tool?.description ?? "", /demo data/);
  const r = (await client.callTool({ name: "diagnose_room", arguments: { roomId: "rm-001" } })) as any;
  assert.ok(!r.isError);
  assert.match(r.content[0].text, /^Conference 4B .*\n\nFindings, worst first:\n1\. \[critical\] Room computer offline/s);
  assert.match(r.content[0].text, /\nDevices:\n- Logitech Rally \(Camera\): Disconnected, firmware 1\.8\.230/);
  assert.equal(r.structuredContent.source, "demo");
  assert.equal(r.structuredContent.view, "room-diagnosis");
  assert.equal(r.structuredContent.findings.length, 2);
});

test("diagnosisText lists could-not-check last", async () => {
  const d = await diagnoseRoom(fake(room(), [], { getRoomDevices: async () => { throw new Error("boom"); } }), "r1", NOW);
  assert.match(diagnosisText(d), /\n\nCould not check:\n- Devices: boom$/);
});

// Regressions from the adversarial review (2026-11-20): each case below once gave a false all-clear, a crash or a wrong join.
const cam = { name: "Cam", device_type: "Camera", status: "Online" };

test("review: an unknown, padded or missing room status is never an all-clear", async () => {
  for (const status of ["UnderConstruction", ""]) {
    const d = await diagnoseRoom(fake(room({ status }), [cam], { listRooms: async () => ({ rooms: [{ id: "r1", status, health: "Healthy" }] }) }), "r1", NOW);
    assert.equal(d.allClear, false, status);
    assert.ok(d.couldNotCheck.some((c) => c.startsWith("Status:")), status);
  }
  const padded = await diagnoseRoom(fake(room({ status: "Offline " }), [cam]), "r1", NOW);
  assert.equal(padded.findings[0]?.subject, "Room computer offline");
});

test("review: issues or devices in an unexpected shape are flagged, not dropped", async () => {
  for (const issues of [{ issue: "Camera disconnected", severity: "high" }, "Camera disconnected"]) {
    const d = await diagnoseRoom(fake(room({ issues }), [cam]), "r1", NOW);
    assert.equal(d.allClear, false);
    assert.ok(d.couldNotCheck.some((c) => c.startsWith("Open issues: Zoom answered in an unexpected shape")));
  }
  const dev = await diagnoseRoom(fake(room(), [], { getRoomDevices: async () => ({ devices: { name: "Cam" } }) }), "r1", NOW);
  assert.deepEqual(dev.couldNotCheck, ["Devices: Zoom answered in an unexpected shape, so none could be checked."]);
});

test("review: null rows in issues or devices do not crash and are counted", async () => {
  const d = await diagnoseRoom(fake(room({ issues: [null] }), [null, cam]), "r1", NOW);
  assert.equal(d.allClear, false);
  assert.ok(d.couldNotCheck.includes("Open issues: 1 entry could not be read."));
  assert.ok(d.couldNotCheck.includes("Devices: 1 entry in the device list could not be read."));
});

test("review: an issue naming a device by name joins that device, whatever the list order", async () => {
  const d = await diagnoseRoom(
    fake(room({ health: "Warning", issues: [{ issue: "Cam B disconnected", severity: "warning" }] }), [
      { name: "Cam A", device_type: "Camera", status: "Offline" },
      { name: "Cam B", device_type: "Camera", status: "Offline" },
    ]),
    "r1",
    NOW,
  );
  assert.match(d.findings.find((f) => f.subject.startsWith("Cam B"))!.detail, /^Open issue: Cam B disconnected/);
  assert.match(d.findings.find((f) => f.subject.startsWith("Cam A"))!.detail, /^No open issue names it/);
});

test("review: a firmware or echo note does not explain an outage; short names do not match by accident", async () => {
  const fw = await diagnoseRoom(fake(room({ health: "Warning", issues: [{ issue: "Camera firmware outdated", severity: "low" }] }), [{ name: "Cam", device_type: "Camera", status: "Offline" }]), "r1", NOW);
  assert.equal(fw.findings.length, 2);
  const echo = await diagnoseRoom(fake(room({ health: "Warning", issues: [{ issue: "Audio echo detected", severity: "warning" }] }), [{ name: "Spk", device_type: "Speaker", status: "Offline" }]), "r1", NOW);
  assert.equal(echo.findings.length, 2);
  const net = await diagnoseRoom(fake(room({ health: "Warning", issues: [{ issue: "Network latency high", severity: "warning" }] }), [{ name: "Net", device_type: "Controller", status: "Offline" }]), "r1", NOW);
  assert.equal(net.findings.length, 2);
});

test("review: other issue keys, resolved issues and major severity", async () => {
  const d = await diagnoseRoom(
    fake(room({ health: "Warning", issues: [{ alert: "Mic offline", severity: "major" }, { issue: "Old problem", severity: "critical", status: "resolved" }] }), [cam]),
    "r1",
    NOW,
  );
  assert.deepEqual(d.findings.map((f) => [f.level, f.subject]), [["critical", "Mic offline"]]);
});

test("review: a room detail with no issues list is not an all-clear", async () => {
  const d = await diagnoseRoom(fake({ id: "r1", name: "R1", status: "Available", health: "Healthy" }, [cam]), "r1", NOW);
  assert.equal(d.allClear, false);
  assert.deepEqual(d.couldNotCheck, ["Open issues: the room detail has no issues list, so open issues could not be read."]);
  const one = await diagnoseRoom(fake(room(), [cam]), "r1", NOW);
  assert.equal(one.summary, "R1: all clear. Health is Healthy, the room computer is Available, and its 1 device is online.");
});

// Medium from the 11/24 review: Zoom's documented device row uses device_hostname and device_firmware, and its room
// profile keeps the name under basic.
test("a documented device row keeps its name and firmware, and a profile's basic.name names the room", async () => {
  const d = await diagnoseRoom(fake({ id: "r1", basic: { name: "Board Room" }, status: "Available", health: "Healthy", issues: [] }, [{ device_hostname: "Panel", device_type: "Controller", status: "Offline", device_firmware: "1.2" }]), "r1", NOW);
  assert.equal(d.room?.name, "Board Room");
  assert.deepEqual(d.devices.map((x) => [x.name, x.firmware]), [["Panel", "1.2"]]);
  assert.match(d.findings.map((f) => f.subject).join("|"), /Panel \(Controller\)/);
});

// Codex review of b4974a8 (MEDIUMs, 11/25).
test("review: a firmware-update alert that names a disconnected device is not given as the outage's cause", async () => {
  const d = await diagnoseRoom(
    fake(room({ health: "Critical", issues: [{ issue: "Logitech Rally firmware update available", severity: "critical" }] }), [{ name: "Logitech Rally", device_type: "Camera", status: "Disconnected" }]),
    "r1",
    NOW,
  );
  const dev = d.findings.find((f) => f.subject.startsWith("Logitech Rally (Camera)"));
  assert.ok(dev, JSON.stringify(d.findings));
  assert.doesNotMatch(dev!.detail, /firmware update/);
  assert.ok(d.findings.some((f) => f.subject === "Logitech Rally firmware update available"), JSON.stringify(d.findings.map((f) => f.subject)));
});

test("review: a Critical room whose only finding is a device warning still says Critical", async () => {
  const d = await diagnoseRoom(fake(room({ health: "Critical" }), [{ name: "Ceiling Mic", device_type: "Microphone", status: "Offline" }]), "r1", NOW);
  assert.ok(d.findings.some((f) => f.level === "critical" && f.subject === "Health is Critical"), JSON.stringify(d.findings));
  assert.match(d.summary, /1 critical, 1 warning/);
});

test("review: a disconnected device and an issue that says it failed are still one finding", async () => {
  const d = await diagnoseRoom(fake(room({ health: "Critical", issues: [{ issue: "Logitech Rally disconnected", severity: "critical" }] }), [{ name: "Logitech Rally", device_type: "Camera", status: "Disconnected" }]), "r1", NOW);
  assert.equal(d.findings.length, 1, JSON.stringify(d.findings));
  assert.equal(d.findings[0]!.level, "critical");
});

test("review: an alert that names a device in other failure words still explains its outage", async () => {
  for (const text of ["Logitech Rally not working", "No video from Logitech Rally", "Logitech Rally unplugged"]) {
    const d = await diagnoseRoom(fake(room({ health: "Critical", issues: [{ issue: text, severity: "critical" }] }), [{ name: "Logitech Rally", device_type: "Camera", status: "Disconnected" }]), "r1", NOW);
    assert.equal(d.findings.length, 1, `${text}: ${JSON.stringify(d.findings.map((f) => f.subject))}`);
    assert.match(d.findings[0]!.detail, new RegExp(text));
  }
});

// Codex review of cdd6d8e (MEDIUM, diagnose.ts:200): `issues: null` must not give an all-clear.
test("review: a healthy room whose issues come back null is not an all-clear", async () => {

  const client = {
    listRooms: async () => ({ rooms: [{ id: "a", name: "A", status: "Available", health: "Healthy" }] }),
    getRoom: async () => ({ id: "a", name: "A", status: "Available", health: "Healthy", issues: null }),
    getRoomDevices: async () => ({ devices: [{ name: "Controller", device_type: "Controller", status: "Online" }] }),
  } as any;
  const d = await diagnoseRoom(client, "a");
  assert.ok(d.couldNotCheck.some((c: string) => /^Open issues: Zoom gave an empty value/.test(c)), JSON.stringify(d.couldNotCheck));
  assert.notEqual(d.allClear, true);
});

// Followup src/diagnose.ts:244: "unavailable" is a failure, not an update notice, so one outage is one finding.
for (const text of ["Logitech Rally unavailable", "Logitech Rally is not available", "Logitech Rally became unavailable"]) {
  test(`review: "${text}" joins the disconnected camera as one finding`, async () => {
    const d = await diagnoseRoom(fake(room({ health: "Critical", issues: [{ issue: text, severity: "critical" }] }), [{ name: "Logitech Rally", device_type: "Camera", status: "Disconnected" }]), "r1", NOW);
    assert.equal(d.findings.length, 1, JSON.stringify(d.findings));
    assert.match(d.findings[0]!.detail, new RegExp(`Open issue: ${text}`));
  });
}

test("review: an update notice saying a new version is available still stays its own finding", async () => {
  const d = await diagnoseRoom(fake(room({ health: "Critical", issues: [{ issue: "Logitech Rally new version available", severity: "warning" }] }), [{ name: "Logitech Rally", device_type: "Camera", status: "Disconnected" }]), "r1", NOW);
  assert.ok(d.findings.some((f) => f.subject === "Logitech Rally new version available"), JSON.stringify(d.findings.map((f) => f.subject)));
});

// Sonnet review of cc7a6b8: an update notice that says "not available" stays its own finding.
for (const text of ["Logitech Rally firmware not available for this model", "Logitech Rally firmware update unavailable"]) {
  test(`review: "${text}" stays its own finding, not the camera's outage`, async () => {
    const d = await diagnoseRoom(fake(room({ health: "Critical", issues: [{ issue: text, severity: "warning" }] }), [{ name: "Logitech Rally", device_type: "Camera", status: "Disconnected" }]), "r1", NOW);
    const dev = d.findings.find((f) => f.subject.startsWith("Logitech Rally (Camera)"));
    assert.ok(dev, JSON.stringify(d.findings));
    assert.doesNotMatch(dev!.detail, /not available|unavailable/, dev!.detail);
    assert.ok(d.findings.some((f) => f.subject === text), JSON.stringify(d.findings.map((f) => f.subject)));
  });
}

// Codex review of 711a855: what is unavailable decides it, not other words in the alert.
test('review: "Logitech Rally unavailable after firmware update" joins the camera outage', async () => {
  const text = "Logitech Rally unavailable after firmware update";
  const d = await diagnoseRoom(fake(room({ health: "Critical", issues: [{ issue: text, severity: "critical" }] }), [{ name: "Logitech Rally", device_type: "Camera", status: "Disconnected" }]), "r1", NOW);
  assert.equal(d.findings.length, 1, JSON.stringify(d.findings));
  assert.match(d.findings[0]!.detail, /Open issue: Logitech Rally unavailable after firmware update/);
});

test('review: "Camera usage report unavailable" is not given as the camera outage', async () => {
  const text = "Camera usage report unavailable";
  const d = await diagnoseRoom(fake(room({ health: "Warning", issues: [{ issue: text, severity: "critical" }] }), [{ name: "Logitech Rally", device_type: "Camera", status: "Disconnected" }]), "r1", NOW);
  const dev = d.findings.find((f) => f.subject.startsWith("Logitech Rally (Camera)"));
  assert.ok(dev, JSON.stringify(d.findings));
  assert.doesNotMatch(dev!.detail, /usage report/, dev!.detail);
  assert.notEqual(dev!.level, "critical");
});

test('review: a device named with "Log" in it (Logitech) is still a device when unavailable', async () => {
  const d = await diagnoseRoom(fake(room({ health: "Critical", issues: [{ issue: "Logitech Tap unavailable", severity: "critical" }] }), [{ name: "Logitech Tap", device_type: "Controller", status: "Offline" }]), "r1", NOW);
  assert.equal(d.findings.length, 1, JSON.stringify(d.findings));
});

// Sonnet review of 49cee21.
test("review: FAILURE reads bare statuses, every 'unavailable', and stops at punctuation", async () => {
  const { FAILURE } = await import("../src/diagnose.ts");
  for (const yes of ["Unavailable", "Not available", "Report unavailable; Rally unavailable", "Firmware update: camera unavailable", "Rally is unavailable"]) assert.ok(FAILURE.test(yes), yes);
  for (const no of ["Available", "Camera usage report unavailable", "Logitech Rally firmware not available for this model", "Update available"]) assert.ok(!FAILURE.test(no), no);
});

// Follow-up MEDIUM (src/diagnose.ts:231, 1/1): an issue that names another device of the same kind in the room, even
// one that is online, is never joined to this failing device by kind; it stays its own finding.
test("an issue naming the online Front Camera is not pinned on the offline Rear Camera", async () => {
  const { diagnoseRoom } = await import("../src/diagnose.ts");
  const c: any = {
    listRooms: async () => ({ rooms: [{ id: "r", name: "R", status: "Available", health: "Warning", location_id: "L" }] }),
    getRoom: async (id: string) => ({ id, status: "Available", health: "Warning", issues: [{ issue: "Front Camera disconnected", severity: "warning" }] }),
    getRoomDevices: async () => ({ devices: [{ id: "d1", device_type: "Camera", name: "Front Camera", status: "Online" }, { id: "d2", device_type: "Camera", name: "Rear Camera", status: "Offline" }] }),
  };
  const d: any = await diagnoseRoom(c, "r");
  const rear = d.findings.find((f: any) => f.subject === "Rear Camera (Camera): Offline");
  assert.ok(rear);
  assert.doesNotMatch(rear.detail, /Front Camera disconnected/);
  assert.ok(d.findings.some((f: any) => /Front Camera disconnected/.test(f.subject + " " + f.detail) && f !== rear));
});

// Sonnet review of e6263e5: an online device named only for its kind ("Camera") does not keep a kind-only issue from
// joining the failing camera.
test("a kind-only issue still joins the failing camera when an online device is named just Camera", async () => {
  const { diagnoseRoom } = await import("../src/diagnose.ts");
  const c: any = {
    listRooms: async () => ({ rooms: [{ id: "r", name: "R", status: "Available", health: "Warning", location_id: "L" }] }),
    getRoom: async (id: string) => ({ id, status: "Available", health: "Warning", issues: [{ issue: "Camera disconnected", severity: "warning" }] }),
    getRoomDevices: async () => ({ devices: [{ id: "d1", device_type: "Camera", name: "Camera", status: "Online" }, { id: "d2", device_type: "Camera", name: "Logitech Rally", status: "Offline" }] }),
  };
  const d: any = await diagnoseRoom(c, "r");
  const rally = d.findings.find((f: any) => f.subject === "Logitech Rally (Camera): Offline");
  assert.match(rally.detail, /Open issue: Camera disconnected\./);
  assert.equal(d.findings.length, 1);
});

// Codex review of 5b11a59: "Front Camera disconnected" names the online Front Camera, not an offline device named just
// "Camera"; and "Audio" is a kind word, so "Audio disconnected" joins the failing speaker.
test("a longer device name the issue names wins over a failing device named only Camera; Audio is a kind word", async () => {
  const { diagnoseRoom } = await import("../src/diagnose.ts");
  const mk = (issue: string, devices: any[]): any => ({
    listRooms: async () => ({ rooms: [{ id: "r", name: "R", status: "Available", health: "Warning", location_id: "L" }] }),
    getRoom: async (id: string) => ({ id, status: "Available", health: "Warning", issues: [{ issue, severity: "warning" }] }),
    getRoomDevices: async () => ({ devices }),
  });
  const a: any = await diagnoseRoom(mk("Front Camera disconnected", [{ id: "d1", device_type: "Camera", name: "Front Camera", status: "Online" }, { id: "d2", device_type: "Camera", name: "Camera", status: "Offline" }]), "r");
  const cam = a.findings.find((f: any) => f.subject === "Camera (Camera): Offline");
  assert.doesNotMatch(cam.detail, /Front Camera disconnected/);
  const b: any = await diagnoseRoom(mk("Audio disconnected", [{ id: "d1", device_type: "Speaker", name: "Audio", status: "Online" }, { id: "d2", device_type: "Speaker", name: "Jabra Speak", status: "Offline" }]), "r");
  const spk = b.findings.find((f: any) => f.subject === "Jabra Speak (Speaker): Offline");
  assert.match(spk.detail, /Open issue: Audio disconnected\./);
});

test("a shorter name mentioned on its own still claims the issue, even next to a longer name that holds it", async () => {
  const { diagnoseRoom } = await import("../src/diagnose.ts");
  const client: any = {
    listRooms: async () => ({ rooms: [{ id: "r", name: "R", status: "Available", health: "Warning", location_id: "L" }] }),
    getRoom: async (id: string) => ({ id, status: "Available", health: "Warning", issues: [{ issue: "Rally disconnected while Front Rally is online", severity: "warning" }] }),
    getRoomDevices: async () => ({ devices: [{ id: "d1", device_type: "Camera", name: "Rally", status: "Offline" }, { id: "d2", device_type: "Camera", name: "Front Rally", status: "Online" }] }),
  };
  const a: any = await diagnoseRoom(client, "r");
  const cam = a.findings.find((f: any) => f.subject === "Rally (Camera): Offline");
  assert.match(cam.detail, /Open issue: Rally disconnected while Front Rally is online\./);
});
