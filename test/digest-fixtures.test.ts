// Room health digest, run on fake data (Muse confirmed 12/24): the prompt branches on exact phrases from what_changed
// and get_rooms_needing_attention. These tests call the real tools through the MCP server on a fake account, in the
// cases the prompt names, and check each phrase the prompt quotes is what the tool really says in that case. Prompt
// tests that only read the prompt's wording let a mismatch through twice this week (find_room, the digest).
import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { DemoZoomRoomsClient, ZoomApiError } from "../src/client.ts";
import { MOCK_ROOMS } from "../src/demo-data.ts";
import { MemorySnapshotStore } from "../src/changes.ts";
import { createServer } from "../src/server.ts";

const NOW = Date.parse("2026-12-24T15:00:00Z");
class FakeAccount extends DemoZoomRoomsClient {
  rooms = structuredClone(MOCK_ROOMS);
  fail = false;
  // Room list reads left before it fails (a partial outage between the digest's steps).
  listOk = Infinity;
  detailsFail = false;
  noIssues = false;
  // No open issues, and every device not online left out of the list (it vanished rather than came back).
  dropDown = false;
  // Every device online, the camera under a new name with the same Zoom device id.
  renamedCam = false;
  // A second camera added, online (two new cameras: an old unnamed one cannot be matched to either).
  extraCam = false;
  override async getRoom(id: string) {
    if (this.detailsFail) throw new ZoomApiError(503, "Zoom returned 503 Service Unavailable.");
    const d: any = await super.getRoom(id);
    if (this.noIssues) { const { issues, ...rest } = d; return rest; }
    if (this.dropDown || this.renamedCam) return { ...d, issues: [] };
    return d;
  }
  override async getRoomDevices(id: string) {
    if (this.detailsFail) throw new ZoomApiError(503, "Zoom returned 503 Service Unavailable.");
    const d: any = await super.getRoomDevices(id);
    if (this.dropDown) return { ...d, devices: d.devices.filter((x: any) => /^(online|connected)$/i.test(x.status)) };
    if (this.renamedCam) {
      const devices = d.devices.map((x: any) => (x.id === "dev-001" ? { ...x, name: "Rally Camera", status: "Online" } : x));
      if (this.extraCam && id === "rm-001") devices.push({ id: "dev-099", device_type: "Camera", name: "Side Camera", status: "Online", firmware: "1.0" });
      return { ...d, devices };
    }
    return d;
  }
  set(id: string, status: string, health: string) {
    const r = this.rooms.rooms.find((x) => x.id === id)!;
    Object.assign(r, { status, health });
  }
  override async listRooms() {
    if (this.fail || this.listOk-- <= 0) throw new ZoomApiError(503, "Zoom returned 503 Service Unavailable.");
    return this.rooms as any;
  }
}
const setup = async (snapshots = new MemorySnapshotStore()) => {
  const zoom = new FakeAccount();
  let at = NOW;
  const server = createServer({ client: zoom, source: "zoom", cardHtml: null, snapshots, account: "fake", now: () => at });
  const c = new Client({ name: "t", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([c.connect(a), server.connect(b)]);
  const call = async (name: string, args: Record<string, unknown>) => {
    const r: any = await c.callTool({ name, arguments: args });
    return (r.content as any[]).filter((x) => x.type === "text").map((x) => x.text).join("\n");
  };
  const raw = (name: string, args: Record<string, unknown>) => c.callTool({ name, arguments: args });
  return { zoom, call, raw, later: (ms: number) => (at += ms) };
};
const first = (t: string) => t.split("\n")[0]!;
// The phrases the digest prompt quotes and branches on. Each must come out of a real tool run below (saw) and be quoted
// by the prompt (last test): one list links the two ends (Sonnet review of 8fcf2a7).
const PH = {
  firstRun: "no earlier saved check to compare against",
  firstRunAll: "No previous check to compare against.",
  span: "since the last check (",
  blank: "Give a building or floor to look in",
  noMatch: "No room is in a place matching",
  namedDifferently: "either every room there is fine, or the place is named differently",
  listFailed: "Could not read the room list",
  better: "[better]",
  recovered: "Recovered: ",
  backOnline: "Back online (now ",
  healthBetter: "Health better: ",
  repeat: "Now a repeat problem",
  worstFirst: "right now, worst first:",
  oneRoom: "1 problem room",
  notFixed: "; not fixed: its details still show ",
  notConfirmed: "; not confirmed fixed: ",
  // Branches of the Recovered part that a reconnecting device or a closed issue takes (Codex review of 1b09d57).
  issueClosed: "Issue closed: ",
  deviceBack: ": back online (was ",
} as const;
const seen = new Set<keyof typeof PH>();
const saw = (t: string, ...keys: (keyof typeof PH)[]) => {
  for (const k of keys) {
    assert.ok(t.includes(PH[k]), `the tool said ${JSON.stringify(PH[k])}`);
    seen.add(k);
  }
};
const P = "Building 1";

test("first run: the place view says the step 1 phrase, the no-place view says the step 2 phrase", async () => {
  const s = await setup();
  saw(await s.call("what_changed", { save: false, place: P }), "firstRun");
  const all = first(await s.call("what_changed", { save: false }));
  assert.equal(all, PH.firstRunAll);
  saw(all, "firstRunAll");
});

test("a room back online: [better] lines the Recovered part names; the span only from the no-place view", async () => {
  const s = await setup();
  await s.call("what_changed", { save: true });
  s.later(3_600_000);
  s.zoom.set("rm-001", "Available", "Healthy");
  const place = await s.call("what_changed", { save: false, place: P });
  // The camera still down is said on both better lines, so neither reads as fixed alone (Sonnet review of b7cf66c).
  assert.match(place, /^- Conference 4B: \[better\] Back online \(now Available; was Offline\); not fixed: its details still show Logitech Rally \(Camera\): Disconnected; USB camera disconnected\.$/m);
  // Its camera is still disconnected in its details, so better health is said as not fixed (12/24).
  assert.match(place, /^- Conference 4B: \[better\] Health better: Healthy \(was Critical\); not fixed: its details still show Logitech Rally \(Camera\): Disconnected; USB camera disconnected\.$/m);
  saw(place, "better", "backOnline", "healthBetter");
  // The place view's bracket is a room count, never a time: that is why step 2 makes a second call.
  assert.match(first(place), /since the last check \(20 rooms there\):$/);
  const all = first(await s.call("what_changed", { save: false }));
  assert.match(all, /since the last check \(1 hour ago\)\.$/);
  saw(all, "span");
  // Still out: the attention check's own first line and count; the room that came back is not in it.
  const att = await s.call("get_rooms_needing_attention", { place: P });
  assert.match(first(att), /^2 problem rooms in .+ right now, worst first:$/);
  saw(first(att), "worstFirst");
  assert.doesNotMatch(att, /Conference 4B/);
});

test("nothing changed: the no-place first line still gives the span", async () => {
  const s = await setup();
  await s.call("what_changed", { save: true });
  s.later(600_000);
  assert.equal(first(await s.call("what_changed", { save: false })), "Nothing changed since the last check (10 minutes ago).");
});

test("a repeat problem: the place view (save false) names it as Repeat problems reads it", async () => {
  const s = await setup();
  for (let i = 0; i < 2; i++) { await s.call("what_changed", { save: true }); s.later(3_600_000); }
  const place = await s.call("what_changed", { save: false, place: P });
  assert.match(place, /^- Room 212: \[worse\] Now a repeat problem: .*, 3 checks in a row\.$/m);
  saw(place, "repeat");
  // Step 2's first line keeps "since the last check (" a time ")" even when it leads with repeats.
  assert.match(first(await s.call("what_changed", { save: false })), /since the last check \(1 hour ago\)\.$/);
});

test("a long problem cleared: \"Recovered: \" in the place view, and the room is not still out", async () => {
  const s = await setup();
  s.zoom.set("rm-004", "Offline", "Critical");
  for (let i = 0; i < 3; i++) { await s.call("what_changed", { save: true }); s.later(3_600_000); }
  s.zoom.set("rm-004", "Available", "Healthy");
  const place = await s.call("what_changed", { save: false, place: P });
  assert.match(place, /^- Huddle A: \[better\] Recovered: the room list showed a problem in each of the last 3 saved checks/m);
  saw(place, "recovered");
  assert.doesNotMatch(await s.call("get_rooms_needing_attention", { place: P }), /Huddle A/);
});

test("better but not recovered: health better while an issue is still open is never Recovered", async () => {
  const s = await setup();
  for (let i = 0; i < 3; i++) { await s.call("what_changed", { save: true }); s.later(3_600_000); }
  s.zoom.set("rm-003", "Available", "Healthy");
  const place = await s.call("what_changed", { save: false, place: P });
  assert.doesNotMatch(place, /Room 212: \[better\] (Recovered: |Back online \(now )/);
  // Room 212's details still carry an open issue (Controller high CPU) while the list now says Healthy, so what_changed
  // never calls it recovered. Found by this harness (12/24, Muse confirmed the fix): get_rooms_needing_attention goes by
  // the list's health and leaves the room out, so what_changed's own line says what is still open, and the digest puts
  // the room under Still out from that line.
  assert.match(place, /^- Room 212: \[better\] Health better: Healthy \(was Warning\); not fixed: its details still show Controller high CPU \(92%\)\.$/m);
  saw(place, "notFixed");
});

test("better health whose detail read failed says not confirmed fixed (Sonnet review of 1cf1ffd)", async () => {
  const s = await setup();
  for (let i = 0; i < 3; i++) { await s.call("what_changed", { save: true }); s.later(3_600_000); }
  s.zoom.set("rm-003", "Available", "Healthy");
  s.zoom.detailsFail = true;
  const place = await s.call("what_changed", { save: false, place: P });
  assert.match(place, /^- Room 212: \[better\] Health better: Healthy \(was Warning\); not confirmed fixed: its details could not be read this time\.$/m);
  saw(place, "notConfirmed");
});

test("details never read at all: better health is not confirmed fixed, never Recovered (Codex review of ceb3a7f)", async () => {
  const s = await setup();
  s.zoom.detailsFail = true;
  for (let i = 0; i < 3; i++) { await s.call("what_changed", { save: true }); s.later(3_600_000); }
  s.zoom.set("rm-003", "Available", "Healthy");
  const place = await s.call("what_changed", { save: false, place: P });
  assert.match(place, /Room 212: \[better\] Health better: Healthy \(was Warning\); not confirmed fixed: its details could not be read this time\./);
  assert.doesNotMatch(place, /Room 212: \[better\] Recovered: /);
});

test("a room back up with its details unread is never Recovered, even with no health change (Codex review of 71fc33d)", async () => {
  const s = await setup();
  s.zoom.set("rm-004", "Offline", "Healthy");
  for (let i = 0; i < 3; i++) { await s.call("what_changed", { save: true }); s.later(3_600_000); }
  s.zoom.set("rm-004", "Available", "Healthy");
  s.zoom.detailsFail = true;
  const place = await s.call("what_changed", { save: false, place: P });
  // The Back online line itself says it is not confirmed fixed, so the digest never calls the room recovered from it
  // (Codex review of 2bb7748).
  assert.match(place, /^- Huddle A: \[better\] Back online \(now Available; was Offline\); not confirmed fixed: its details could not be read this time\.$/m);
  assert.doesNotMatch(place, /Huddle A: \[better\] Recovered: /);
});

test("back online with a device still down and no health change: the Back online line says not fixed (Codex review of 2bb7748)", async () => {
  const s = await setup();
  await s.call("what_changed", { save: true });
  s.later(3_600_000);
  s.zoom.set("rm-001", "Available", "Critical");
  const place = await s.call("what_changed", { save: false, place: P });
  assert.match(place, /^- Conference 4B: \[better\] Back online \(now Available; was Offline\); not fixed: its details still show Logitech Rally \(Camera\): Disconnected; USB camera disconnected\.$/m);
  assert.doesNotMatch(place, /Conference 4B: \[better\] Recovered: /);
});

test("Zoom leaves out the issue list of a room back up with no saved issues: never Recovered (Codex review of 2bb7748)", async () => {
  const s = await setup();
  s.zoom.set("rm-004", "Offline", "Healthy");
  for (let i = 0; i < 3; i++) { await s.call("what_changed", { save: true }); s.later(3_600_000); }
  s.zoom.set("rm-004", "Available", "Healthy");
  s.zoom.noIssues = true;
  const place = await s.call("what_changed", { save: false, place: P });
  assert.doesNotMatch(place, /Huddle A: \[better\] Recovered: /);
  assert.match(place, /^- Huddle A: \[better\] Back online \(now Available; was Offline\); not confirmed fixed: its issues could not be read this time\.$/m);
});

test("a room with issues not read is never both Recovered and not confirmed fixed (Codex review of 8e9d6fc)", async () => {
  const s = await setup();
  s.zoom.set("rm-004", "Available", "Warning");
  for (let i = 0; i < 3; i++) { await s.call("what_changed", { save: true }); s.later(3_600_000); }
  s.zoom.set("rm-004", "Available", "Healthy");
  s.zoom.noIssues = true;
  const place = await s.call("what_changed", { save: false, place: P });
  assert.match(place, /Huddle A: \[better\] Health better: Healthy \(was Warning\); not confirmed fixed: its issues could not be read this time\./);
  assert.doesNotMatch(place, /Huddle A: \[better\] Recovered: /);
});

test("a place that matches nothing: the step 1 and step 3 phrases, with the places listed", async () => {
  const s = await setup();
  const changed = await s.call("what_changed", { save: false, place: "Building 9" });
  assert.match(changed, /^No room is in a place matching "Building 9" right now\. Places with rooms right now: /);
  saw(changed, "noMatch");
  saw(await s.call("get_rooms_needing_attention", { place: "Building 9" }), "namedDifferently");
});

test("Zoom down: what_changed is an error (step 1 stops), the attention check says \"Could not read the room list\"", async () => {
  const s = await setup();
  s.zoom.fail = true;
  // Both what_changed calls (step 1 with a place, step 2 without) fail as errors, with Zoom's reason.
  for (const args of [{ save: false, place: P }, { save: false }]) {
    const r: any = await s.raw("what_changed", args);
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /503/);
  }
  const att = await s.call("get_rooms_needing_attention", { place: P });
  assert.match(att, /^Could not read the room list: /);
  saw(att, "listFailed");
});

test("a blank place: what_changed asks for a building or floor (step 1 stops there)", async () => {
  const s = await setup();
  const t = await s.call("what_changed", { save: false, place: " " });
  assert.match(t, /^Give a building or floor to look in, like /);
  saw(t, "blank");
});

test("one problem room: the attention check's singular first line", async () => {
  const s = await setup();
  const t = first(await s.call("get_rooms_needing_attention", { place: "Building 1, 4th Floor" }));
  assert.equal(t, "1 problem room in Building 1, 4th Floor right now, worst first:");
  saw(t, "oneRoom", "worstFirst");
});

test("back online with better health and issues unread: neither line reads as fixed (Sonnet review of b7cf66c)", async () => {
  const s = await setup();
  s.zoom.set("rm-004", "Offline", "Critical");
  for (let i = 0; i < 3; i++) { await s.call("what_changed", { save: true }); s.later(3_600_000); }
  s.zoom.set("rm-004", "Available", "Warning");
  s.zoom.noIssues = true;
  const place = await s.call("what_changed", { save: false, place: P });
  // The list still reads Warning, so the Back online line says not fixed (Codex review of 101144c).
  assert.match(place, /^- Huddle A: \[better\] Back online \(now Available; was Offline\); not fixed: its health reads Warning\.$/m);
  // Still Warning, so not fixed wins over not confirmed on both lines (Codex review of 9c5ae37).
  assert.match(place, /^- Huddle A: \[better\] Health better: Warning \(was Critical\); not fixed: its health reads Warning\.$/m);
  assert.doesNotMatch(place, /Huddle A: \[better\] Recovered: /);
});

test("back online with its down camera gone from the device list: not confirmed fixed, never Recovered (Codex review of 101144c)", async () => {
  const s = await setup();
  for (let i = 0; i < 3; i++) { await s.call("what_changed", { save: true }); s.later(3_600_000); }
  s.zoom.set("rm-001", "Available", "Healthy");
  s.zoom.dropDown = true;
  const place = await s.call("what_changed", { save: false, place: P });
  assert.match(place, /^- Conference 4B: \[better\] Back online \(now Available; was Offline\); not confirmed fixed: a device that was down is not listed this time\.$/m);
  assert.doesNotMatch(place, /Conference 4B: \[better\] Recovered: /);
});

test("back online with the list still reading Warning: the Back online line says not fixed (Codex review of 101144c)", async () => {
  const s = await setup();
  s.zoom.set("rm-004", "Offline", "Warning");
  await s.call("what_changed", { save: true });
  s.later(3_600_000);
  s.zoom.set("rm-004", "Available", "Warning");
  const place = await s.call("what_changed", { save: false, place: P });
  assert.match(place, /^- Huddle A: \[better\] Back online \(now Available; was Offline\); not fixed: its health reads Warning\.$/m);
});

test("back online with its down camera renamed and online (same Zoom device id): no not-listed caveat (Sonnet review of 83f534a)", async () => {
  const s = await setup();
  for (let i = 0; i < 3; i++) { await s.call("what_changed", { save: true }); s.later(3_600_000); }
  s.zoom.set("rm-001", "Available", "Healthy");
  s.zoom.renamedCam = true;
  const place = await s.call("what_changed", { save: false, place: P });
  assert.doesNotMatch(place, /a device that was down is not listed/);
  assert.match(place, /^- Conference 4B: \[better\] Back online \(now Available; was Offline\)\.$/m);
  // The renamed camera is matched by id as back, so the room is also Recovered (Codex review of 9c5ae37).
  assert.match(place, /^- Conference 4B: \[better\] Recovered: /m);
});

test("back online with the list reading Critical: the Back online line says not fixed (Sonnet review of 83f534a)", async () => {
  const s = await setup();
  s.zoom.set("rm-004", "Offline", "Critical");
  await s.call("what_changed", { save: true });
  s.later(3_600_000);
  s.zoom.set("rm-004", "Available", "Critical");
  const place = await s.call("what_changed", { save: false, place: P });
  assert.match(place, /^- Huddle A: \[better\] Back online \(now Available; was Offline\); not fixed: its health reads Critical\.$/m);
});

test("back online after Critical with no health given: not confirmed fixed (Codex review of 9c5ae37)", async () => {
  const s = await setup();
  s.zoom.set("rm-004", "Offline", "Critical");
  await s.call("what_changed", { save: true });
  s.later(3_600_000);
  s.zoom.set("rm-004", "Available", "");
  const place = await s.call("what_changed", { save: false, place: P });
  assert.match(place, /^- Huddle A: \[better\] Back online \(now Available; was Offline\); not confirmed fixed: its health was not given this time\.$/m);
});

test("health better but still Warning, details clean: not fixed (Codex review of 9c5ae37)", async () => {
  const s = await setup();
  s.zoom.set("rm-004", "Available", "Critical");
  await s.call("what_changed", { save: true });
  s.later(3_600_000);
  s.zoom.set("rm-004", "Available", "Warning");
  const place = await s.call("what_changed", { save: false, place: P });
  assert.match(place, /^- Huddle A: \[better\] Health better: Warning \(was Critical\); not fixed: its health reads Warning\.$/m);
});

test("back online after Healthy with no health given: not confirmed fixed, never Recovered (Codex review of 9f285d4)", async () => {
  const s = await setup();
  s.zoom.set("rm-004", "Offline", "Healthy");
  for (let i = 0; i < 3; i++) { await s.call("what_changed", { save: true }); s.later(3_600_000); }
  s.zoom.set("rm-004", "Available", "");
  const place = await s.call("what_changed", { save: false, place: P });
  assert.match(place, /^- Huddle A: \[better\] Back online \(now Available; was Offline\); not confirmed fixed: its health was not given this time\.$/m);
  assert.doesNotMatch(place, /Huddle A: \[better\] Recovered: /);
});

test("back online with no health and no issue list: both reasons said (Codex review of 9f285d4)", async () => {
  const s = await setup();
  s.zoom.set("rm-004", "Offline", "Critical");
  await s.call("what_changed", { save: true });
  s.later(3_600_000);
  s.zoom.set("rm-004", "Available", "");
  s.zoom.noIssues = true;
  const place = await s.call("what_changed", { save: false, place: P });
  assert.match(place, /^- Huddle A: \[better\] Back online \(now Available; was Offline\); not confirmed fixed: its health was not given and its issues could not be read this time\.$/m);
});

test("back online with no health, no issue list and its down camera gone: all three reasons said (Codex review of 660855c)", async () => {
  const s = await setup();
  await s.call("what_changed", { save: true });
  s.later(3_600_000);
  s.zoom.set("rm-001", "Available", "");
  s.zoom.noIssues = true;
  s.zoom.dropDown = true;
  const place = await s.call("what_changed", { save: false, place: P });
  assert.match(place, /^- Conference 4B: \[better\] Back online \(now Available; was Offline\); not confirmed fixed: its health was not given, its issues could not be read and a device that was down is not listed this time\.$/m);
});

test("a down camera saved before 11/25 as an unnamed device, now online as the only new camera: not said missing (Codex review of 9c5ae37)", async () => {
  const store = new MemorySnapshotStore();
  const s = await setup(store);
  for (let i = 0; i < 3; i++) { await s.call("what_changed", { save: true }); s.later(3_600_000); }
  // Make the saved check look like one from before 11/25: the camera keyed "Unnamed device (Camera)", no device ids.
  const snap: any = store.load();
  const d = snap.rooms["rm-001"].detail;
  const old = Object.keys(d.down).find((k: string) => k.endsWith(" (Camera)"))!;
  d.down["Unnamed device (Camera)"] = d.down[old];
  delete d.down[old];
  d.seen = d.seen.map((k: string) => (k === old ? "Unnamed device (Camera)" : k)).sort();
  delete d.ids;
  store.save(snap);
  s.zoom.set("rm-001", "Available", "Healthy");
  s.zoom.renamedCam = true;
  const place = await s.call("what_changed", { save: false, place: P });
  assert.match(place, /Rally Camera \(Camera\): back online/);
  assert.doesNotMatch(place, /a device that was down is not listed/);
  assert.match(place, /^- Conference 4B: \[better\] Back online \(now Available; was Offline\)\.$/m);
  // Matched as back, so after three saved problem checks the room is Recovered (Codex review of 44fe02f).
  assert.match(place, /^- Conference 4B: \[better\] Recovered: /m);
  saw(place, "issueClosed", "deviceBack");
});

test("a down camera saved before 11/25 as an unnamed device, with two new cameras now: not matched, never Recovered (Sonnet review of 835c16c)", async () => {
  const store = new MemorySnapshotStore();
  const s = await setup(store);
  for (let i = 0; i < 3; i++) { await s.call("what_changed", { save: true }); s.later(3_600_000); }
  // Make the saved check look like one from before 11/25: the camera keyed "Unnamed device (Camera)", no device ids.
  const snap: any = store.load();
  const d = snap.rooms["rm-001"].detail;
  const old = Object.keys(d.down).find((k: string) => k.endsWith(" (Camera)"))!;
  d.down["Unnamed device (Camera)"] = d.down[old];
  delete d.down[old];
  d.seen = d.seen.map((k: string) => (k === old ? "Unnamed device (Camera)" : k)).sort();
  delete d.ids;
  store.save(snap);
  s.zoom.set("rm-001", "Available", "Healthy");
  s.zoom.renamedCam = true;
  s.zoom.extraCam = true;
  const place = await s.call("what_changed", { save: false, place: P });
  assert.match(place, /^- Conference 4B: \[better\] Back online \(now Available; was Offline\); not confirmed fixed: a device that was down is not listed this time\.$/m);
  assert.doesNotMatch(place, /Conference 4B: \[better\] Recovered: /);
});

test("step 1 compares, then Zoom fails: the span read is an error and the attention check says it could not read (Codex review of 1b09d57)", async () => {
  const s = await setup();
  await s.call("what_changed", { save: true });
  s.later(3_600_000);
  s.zoom.listOk = 1;
  const place = await s.call("what_changed", { save: false, place: P });
  // Step 1 compared: nothing changed in the hour, said as a comparison, not a failure.
  assert.equal(first(place), 'Nothing changed in places matching "Building 1" since the last check (20 rooms there).');
  const span: any = await s.raw("what_changed", { save: false });
  assert.equal(span.isError, true);
  assert.match(span.content[0].text, /503/);
  const att = await s.call("get_rooms_needing_attention", { place: P });
  assert.match(att, /^Could not read the room list: /);
});

test("a camera back and an issue closed while the room still reads Warning: better lines, not fixed, never Recovered (Codex review of 593108d)", async () => {
  const s = await setup();
  for (let i = 0; i < 3; i++) { await s.call("what_changed", { save: true }); s.later(3_600_000); }
  s.zoom.set("rm-001", "Available", "Warning");
  s.zoom.renamedCam = true;
  const place = await s.call("what_changed", { save: false, place: P });
  assert.match(place, /^- Conference 4B: \[better\] Rally Camera \(Camera\): back online \(was Disconnected\)\.$/m);
  assert.match(place, /^- Conference 4B: \[better\] Issue closed: /m);
  assert.match(place, /^- Conference 4B: \[better\] Back online \(now Available; was Offline\); not fixed: its health reads Warning\.$/m);
  assert.doesNotMatch(place, /Conference 4B: \[better\] Recovered: /);
  // The attention check still lists it, so the digest keeps it under Still out.
  assert.match(await s.call("get_rooms_needing_attention", { place: P }), /^1\. Conference 4B .*warning/im);
  saw(place, "issueClosed", "deviceBack");
});

// Kept last: node runs a file's tests in order, so every run above has filled `seen` first.
// Both ends: each tool phrase the tests above read from a real run is still the phrase the digest prompt quotes.
// Run alone (--test-name-pattern) no tool run above has happened, so the link to real runs cannot be checked: it is
// skipped then, said as skipped, never passed (Codex review of 1b09d57).
test("the digest prompt quotes the phrases these tool runs produce", async (t) => {
  const { PROMPT_NAMES } = await import("../src/prompts.ts");
  assert.ok(PROMPT_NAMES.includes("room_health_digest"));
  const server = createServer({ client: new FakeAccount(), source: "zoom", cardHtml: null, snapshots: new MemorySnapshotStore(), account: "fake", now: () => NOW });
  const c = new Client({ name: "p", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([c.connect(a), server.connect(b)]);
  const r: any = await c.getPrompt({ name: "room_health_digest", arguments: { place: P } });
  const text = r.messages[0].content.text as string;
  // Step 2's failure branch: a failed span read is said as could not be told (Codex review of 593108d).
  assert.match(text, /If that call fails or is too slow, .* say the span could not be told\./);
  if (seen.size === 0) {
    for (const k of Object.keys(PH) as (keyof typeof PH)[]) assert.ok(text.includes(PH[k]), `the prompt quotes ${JSON.stringify(PH[k])}`);
    t.skip("run with the whole file: no tool run above filled the phrases it saw");
    return;
  }
  for (const k of Object.keys(PH) as (keyof typeof PH)[]) {
    assert.ok(seen.has(k), `a tool run above produced ${JSON.stringify(PH[k])}`);
    assert.ok(text.includes(PH[k]), `the prompt quotes ${JSON.stringify(PH[k])}`);
  }
});
