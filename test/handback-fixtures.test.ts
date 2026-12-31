// Fix hand-back summary, run on fake data (12/31, after the back-in-service harness): room_handback_summary branches on
// exact phrases from find_room and diagnose_room. These tests call the real tools through the MCP server on a fake
// account, in the cases the summary names, and check each phrase it quotes is what the tool says.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MemorySnapshotStore } from "../src/changes.ts";
import { createServer } from "../src/server.ts";
import { FakeAccount, NOW, setup } from "./fake-account.ts";

const PH = {
  thatWereRead: "that were read",
  listFailed: "Could not read the room list",
  found: "Found",
  byExact: "by its exact name",
  byId: "by its id",
  allClear: ": all clear",
  partRead: "no problems found in what could be read",
  findings: "Findings, worst first:",
  couldNotCheck: "Could not check:",
  devices: "Devices:",
  computerOffline: "Room computer offline",
  check: "Check:",
  noStatus: "no status",
  meeting: "A meeting is running in it right now",
  firmware: "Firmware mismatch in this room:",
  healthIs: "Health is ",
  tooSlow: "Zoom was too slow",
} as const;
const seen = new Set<keyof typeof PH>();
const saw = (t: string, ...keys: (keyof typeof PH)[]) => {
  for (const k of keys) {
    assert.ok(t.includes(PH[k]), `the tool said ${JSON.stringify(PH[k])}`);
    seen.add(k);
  }
};
const summary = async (room = "Huddle A") => {
  const server = createServer({ client: new FakeAccount(), source: "zoom", cardHtml: null, snapshots: new MemorySnapshotStore(), account: "fake", now: () => NOW });
  const c = new Client({ name: "p", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([c.connect(a), server.connect(b)]);
  const r: any = await c.getPrompt({ name: "room_handback_summary", arguments: { room } });
  return r.messages[0].content.text as string;
};
const step = (text: string, n: string) => text.split("\n").find((l) => l.startsWith(`${n}. `)) ?? "";
const part = (text: string, name: string) => text.split("\n").find((l) => l.startsWith(`${name}: `)) ?? "";
const first = (t: string) => t.split("\n")[0]!;

test("a room that reads all clear: Found, the all-clear first line the result line quotes, and its devices online", async () => {
  const s = await setup();
  saw(await s.call("find_room", { name: "Huddle A" }), "found", "byExact");
  saw(await s.call("find_room", { name: "rm-004" }), "byId");
  const d = await s.call("diagnose_room", { roomId: "rm-004" });
  assert.match(first(d), /^Huddle A \(Building 1, 1st Floor\): all clear\. Health is Healthy, the room computer is Available, and all 2 devices are online\.$/);
  assert.match(d, /\n\nDevices:\n- Zoom Rooms Controller \(Controller\): Online, firmware 5\.17\.0\n- Display \(Display\): Online, firmware 1\.0$/);
  assert.ok(!d.includes(PH.couldNotCheck));
  saw(d, "allClear", "devices", "healthIs");
  const text = await summary();
  assert.match(text, /^- If its first line is the room's name \(with its place in brackets, when Zoom gives one\) followed by ": all clear" and nothing is listed under "Could not check:"/m);
  assert.match(part(text, "Reads fine now"), /"<name> \(<type>\)", and, only in the all-clear case, the health and the room computer as its first line gives them \("Health is \.\.\., the room computer is \.\.\."\)/);
});

test("all clear with a meeting running: diagnose_room's own meeting words, and the summary still hands it back as fixed", async () => {
  const s = await setup();
  const d = await s.call("diagnose_room", { roomId: "rm-005" });
  assert.match(first(d), /^Huddle B \(Building 1, 1st Floor\): all clear\. .*the room computer is In Meeting.* A meeting is running in it right now: fix after it ends\.$/);
  saw(d, "allClear", "meeting");
  // The summary quotes the words diagnose_room uses, so a model matches them rather than guessing a paraphrase.
  assert.match(await summary(), /^If its first line says "A meeting is running in it right now", add one line that the room is in use, so test it after the meeting; in the all-clear case it is still handed back as fixed\./m);
});

test("the room computer offline: it is the first finding, with a Check line, so nothing reads fine", async () => {
  const s = await setup();
  const d = await s.call("diagnose_room", { roomId: "rm-001" });
  assert.match(d, /\n\nFindings, worst first:\n1\. \[critical\] Room computer offline\n/);
  assert.match(d, /\n   Check: Check the room computer's power and network, then restart the Zoom Rooms app\.\n/);
  // Other devices still list as Online, which is why the summary must drop the whole part.
  assert.match(d, /^- Rally Speaker \(Speaker\): Online, firmware 1\.8\.230$/m);
  saw(d, "findings", "computerOffline", "check", "devices");
  const text = await summary();
  assert.match(part(text, "Reads fine now"), /If the first finding is "Room computer offline", leave this whole part out/);
  assert.match(part(text, "Still a problem"), /with its "Check:" line as the next step to try, never as work done\./);
});

// Found by this harness (12/31): diagnose_room's finding "Controller high CPU (92%)" names a kind of device by its type
// word while the controller still lists as Online. The rule's examples named only the camera, the microphones and the
// screen, so a model could call the busy controller fine.
test("a finding that names the controller by type: every device of that type is left out of fine", async () => {
  const s = await setup();
  const cpu = await s.call("diagnose_room", { roomId: "rm-003" });
  assert.match(cpu, /^1\. \[warning\] Controller high CPU \(92%\)$/m);
  assert.match(cpu, /^- Zoom Rooms Controller \(Controller\): Online, firmware 5\.17\.0$/m);
  saw(cpu, "findings");
  const fine = part(await summary(), "Reads fine now");
  assert.match(fine, /when a finding names a kind of device in general, leave out every device of that kind, even if it also names a device/);
  assert.match(fine, /a kind is named by the type word in a device's brackets or a plain word for it, any capitals, singular or plural: "Controller", /);
  assert.match(fine, /and "Controller high CPU" leaves out every \(Controller\)\./);
  // Sonnet review of de66d41: findings also say audio, mic, video or HDMI, and Zoom types can be longer, like
  // "Scheduling Display" or "Touch Panel"; when it is unclear, the safe side is to call the device not fine.
  // Codex review of 4014e3e: a microphone finding must not hide a working speaker; only "audio" or "sound" covers both.
  assert.match(fine, /"mic" or "microphone" for \(Microphone\); "speaker" for \(Speaker\); "audio" or "sound" for both \(Microphone\) and \(Speaker\)\./);
  assert.doesNotMatch(fine, /"microphone" for \(Microphone\) and \(Speaker\)/);
  assert.match(fine, /"video", "webcam" or "camera" for \(Camera\)/);
  assert.match(fine, /"screen", "TV", "projector", "HDMI" or "no signal" for \(Display\)/);
  assert.match(fine, /"touch panel", "tablet" or "scheduler" for \(Controller\)/);
  assert.match(fine, /A type counts when the kind word is anywhere in its brackets, so "Display" also covers \(Scheduling Display\)/);
  assert.match(fine, /If you cannot tell whether a finding covers a device, leave that device out\./);
});

// Codex review of 4014e3e: with two controllers both Online, the one CPU finding still covers both, and the room's
// Devices list shows both, so every (Controller) has to go.
test("two controllers, both Online, under one Controller high CPU finding: diagnose_room lists both, and the rule says every", async () => {
  class Two extends FakeAccount {
    override async getRoomDevices(id: string) {
      const d: any = await super.getRoomDevices(id);
      if (id !== "rm-003") return d;
      return { ...d, devices: [...d.devices, { id: "dev-c2", device_type: "Controller", name: "Scheduler Panel", status: "Online", firmware: "5.17.0" }] };
    }
  }
  const server = createServer({ client: new Two(), source: "zoom", cardHtml: null, snapshots: new MemorySnapshotStore(), account: "fake", now: () => NOW });
  const c = new Client({ name: "t", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([c.connect(a), server.connect(b)]);
  const d = ((await c.callTool({ name: "diagnose_room", arguments: { roomId: "rm-003" } })) as any).content[0].text as string;
  assert.match(d, /^1\. \[warning\] Controller high CPU \(92%\)$/m);
  assert.match(d, /^- Zoom Rooms Controller \(Controller\): Online, firmware 5\.17\.0$/m);
  assert.match(d, /^- Scheduler Panel \(Controller\): Online, firmware 5\.17\.0$/m);
  // The finding names neither device, so only the kind rule keeps them out; it covers every device of the type.
  assert.ok(!/^1\. .*(Zoom Rooms Controller|Scheduler Panel)/m.test(d));
  assert.match(part(await summary(), "Reads fine now"), /leave out every device of that kind, even if it also names a device; .*"Controller high CPU" leaves out every \(Controller\)\./);
});

test("a device with no status: diagnose_room says no status, and the summary keeps it under Still a problem", async () => {
  const s = await setup();
  s.zoom.deviceStatus = { "dev-002": "" };
  const d = await s.call("diagnose_room", { roomId: "rm-001" });
  assert.match(d, /^- Rally Speaker \(Speaker\): no status, firmware 1\.8\.230$/m);
  saw(d, "noStatus");
  assert.match(part(await summary(), "Still a problem"), /A device with "no status" stays here, said as: Zoom gave no status for it, so it is not confirmed working\./);
});

test("mixed firmware on one model: diagnose_room's heading, and the summary's line that does not change the result", async () => {
  class Mixed extends FakeAccount {
    override async getRoomDevices(id: string) {
      const d: any = await super.getRoomDevices(id);
      if (id !== "rm-004") return d;
      return { ...d, devices: [...d.devices, { id: "dev-m1", device_type: "Microphone", name: "Mic Left", model: "Shure MXA920", status: "Online", firmware: "4.6.12" }, { id: "dev-m2", device_type: "Microphone", name: "Mic Right", model: "Shure MXA920", status: "Online", firmware: "4.7.0" }] };
    }
  }
  const server = createServer({ client: new Mixed(), source: "zoom", cardHtml: null, snapshots: new MemorySnapshotStore(), account: "fake", now: () => NOW });
  const c = new Client({ name: "t", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([c.connect(a), server.connect(b)]);
  const d = ((await c.callTool({ name: "diagnose_room", arguments: { roomId: "rm-004" } })) as any).content[0].text as string;
  assert.match(d, /\n\nFirmware mismatch in this room:\n- Shure MXA920: 4\.6\.12 \(Mic Left\); 4\.7\.0 \(Mic Right\)\./);
  saw(d, "firmware");
  assert.match(await summary(), /^If it shows "Firmware mismatch in this room:", add one line that the room has mixed firmware on some devices, to line up later; it does not change the result line\./m);
});

test("a room read only in part: no problems found in what could be read, Could not check, and never fixed", async () => {
  const s = await setup();
  s.zoom.detailsFail = true;
  const d = await s.call("diagnose_room", { roomId: "rm-004" });
  assert.match(first(d), /^Huddle A \(Building 1, 1st Floor\): no problems found in what could be read, but not everything could be checked \(2\)\. This is not an all-clear\.$/);
  assert.match(d, /\n\nCould not check:\n- Room details: Zoom returned 503 Service Unavailable\.\n- Devices: Zoom returned 503 Service Unavailable\.$/);
  assert.ok(!d.includes(PH.allClear));
  saw(d, "partRead", "couldNotCheck");
  const text = await summary();
  assert.match(text, /^- If it says "no problems found in what could be read": no problem was found, but not everything could be read\. This is not an all-clear: the room is not confirmed fixed\.$/m);
  assert.match(part(text, "Could not read"), /everything under "Could not check:", in plain words, as not checked, never as fine\./);
});

test("no match on a partial list or with Zoom down: find_room's own words, never that the room is missing", async () => {
  const s = await setup();
  (s.zoom.rooms as any).next_page_token = "more";
  saw(await s.call("find_room", { name: "Nowhere" }), "thatWereRead");
  s.zoom.fail = true;
  saw(await s.call("find_room", { name: "Nowhere" }), "listFailed");
  assert.match(step(await summary(), "1"), /when its answer says "that were read", "could not be read" or "Could not read the room list", say the room could not be checked in the room list, not that it is missing; otherwise say no room matches\. Write no summary either way\./);
});

test("a Zoom slower than the answer budget: both tools say Zoom was too slow, and the summary writes nothing", async () => {
  const nap = () => new Promise((r) => setTimeout(r, 300));
  class Slow extends FakeAccount {
    override async listRooms() { await nap(); return super.listRooms(); }
    override async getRoom(id: string) { await nap(); return super.getRoom(id); }
    override async getRoomDevices(id: string) { await nap(); return super.getRoomDevices(id); }
  }
  const server = createServer({ client: new Slow(), source: "zoom", cardHtml: null, snapshots: new MemorySnapshotStore(), account: "fake", now: () => NOW, answerBudgetMs: 50 });
  const c = new Client({ name: "t", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([c.connect(a), server.connect(b)]);
  const say = async (name: string, args: Record<string, unknown>) => ((await c.callTool({ name, arguments: args })) as any).content[0].text as string;
  saw(await say("find_room", { name: "Huddle A" }), "tooSlow");
  saw(await say("diagnose_room", { roomId: "rm-004" }), "tooSlow");
  const text = await summary();
  assert.match(text, /^If find_room returns an error or says Zoom was too slow, say the room lookup failed, never that no room matches, and write no summary\.$/m);
  assert.match(step(text, "2"), /returns an error, or says Zoom was too slow, write no summary and say why: the room was not checked, never that it is fine\./);
});

// Kept last: node runs a file's tests in order, so every run above has filled `seen` first.
test("the summary quotes the phrases these tool runs produce", async (t) => {
  const text = await summary();
  if (seen.size === 0) {
    for (const k of Object.keys(PH) as (keyof typeof PH)[]) assert.ok(text.includes(PH[k]), `the summary quotes ${JSON.stringify(PH[k])}`);
    t.skip("run with the whole file: no tool run above filled the phrases it saw");
    return;
  }
  for (const k of Object.keys(PH) as (keyof typeof PH)[]) {
    assert.ok(seen.has(k), `a tool run above produced ${JSON.stringify(PH[k])}`);
    assert.ok(text.includes(PH[k]), `the summary quotes ${JSON.stringify(PH[k])}`);
  }
});
