// New room setup check, run on fake data (12/31, after the hand-back harness): room_setup_check branches on exact
// phrases from find_room and diagnose_room (called with attendees 1). These tests call the real tools through the MCP
// server on a fake account, in the cases the check names, and check each phrase it quotes is what the tool says.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MemorySnapshotStore } from "../src/changes.ts";
import { createServer } from "../src/server.ts";
import { FakeAccount, NOW, setup } from "./fake-account.ts";

const PH = {
  found: "Found",
  byExact: "by its exact name",
  notInFull: "was not read in full",
  couldNotCheck: "Could not check:",
  listFailed: "Could not read the room list",
  giveName: "Give part of a room's name",
  tooSlow: "Zoom was too slow",
  cannotRoom: "Could not check room ",
  roomDetails: "Room details",
  allClear: "all clear",
  findings: "Findings, worst first:",
  devices: "Devices:",
  firmwareAt: ", firmware ",
  firmware: "Firmware mismatch in this room:",
  noSeats: "No seats were read for",
  notUp: "could not be classed as up",
  noStatus: "no status",
} as const;
const seen = new Set<keyof typeof PH>();
const saw = (t: string, ...keys: (keyof typeof PH)[]) => {
  for (const k of keys) {
    assert.ok(t.includes(PH[k]), `the tool said ${JSON.stringify(PH[k])}`);
    seen.add(k);
  }
};
const check = async (room = "Huddle A") => {
  const server = createServer({ client: new FakeAccount(), source: "zoom", cardHtml: null, snapshots: new MemorySnapshotStore(), account: "fake", now: () => NOW });
  const c = new Client({ name: "p", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([c.connect(a), server.connect(b)]);
  const r: any = await c.getPrompt({ name: "room_setup_check", arguments: { room } });
  return r.messages[0].content.text as string;
};
const step = (text: string, n: string) => text.split("\n").find((l) => l.startsWith(`${n}. `)) ?? "";
const item = (text: string, name: string) => text.split("\n").find((l) => l.startsWith(`- ${name}: `)) ?? "";
const first = (t: string) => t.split("\n")[0]!;

test("a new room that reads fine: Found, all clear, its seats, every device online with a firmware", async () => {
  const s = await setup();
  saw(await s.call("find_room", { name: "Huddle A" }), "found");
  const d = await s.call("diagnose_room", { roomId: "rm-004", attendees: 1 });
  assert.match(first(d), /^Huddle A \(Building 1, 1st Floor\): all clear\. .* Huddle A seats 4, fits a meeting of 1\.$/);
  assert.match(d, /\n\nDevices:\n- Zoom Rooms Controller \(Controller\): Online, firmware 5\.17\.0\n- Display \(Display\): Online, firmware 1\.0$/);
  assert.ok(!d.includes(PH.couldNotCheck));
  saw(d, "allClear", "devices", "firmwareAt");
  const text = await check();
  assert.match(item(text, "Seats set"), /^- Seats set: it says the room seats a number\./);
  assert.match(step(text, "4"), /PASS only if every item above was read and is fine, and nothing is listed under "Could not check:"/);
});

test("a room with an open problem and no seats: its finding and No seats were read for are to-dos", async () => {
  const s = await setup();
  const d = await s.call("diagnose_room", { roomId: "rm-003", attendees: 1 });
  assert.match(first(d), / No seats were read for Room 212; capacity not compared for a meeting of 1\.$/);
  assert.match(d, /\n\nFindings, worst first:\n1\. \[warning\] Controller high CPU \(92%\)\n/);
  saw(d, "findings", "noSeats");
  const text = await check();
  assert.match(item(text, "No open problems"), /Otherwise each finding in its "Findings, worst first:" list is a to-do/);
  assert.match(item(text, "Seats set"), /If it says "No seats were read for" the room, to-do: set the room's capacity in Zoom\./);
});

test("room details not read: Could not check lists Room details, and the seats line is not a to-do", async () => {
  const s = await setup();
  s.zoom.detailsFail = true;
  const d = await s.call("diagnose_room", { roomId: "rm-004", attendees: 1 });
  // The tool still prints "No seats were read for", so only the Room details rule keeps it from being a to-do.
  assert.match(d, /No seats were read for Huddle A/);
  assert.match(d, /\n\nCould not check:\n- Room details: Zoom returned 503 Service Unavailable\.\n/);
  saw(d, "couldNotCheck", "roomDetails", "noSeats");
  assert.match(step(await check(), "3"), /If it lists "Room details" under "Could not check:", every item below that comes from the room's details \(place, online, open problems, seats\) could not be checked; never turn them into to-dos\./);
});

test("a room status Zoom gives that is not up or offline: could not be classed as up", async () => {
  // diagnose_room reads the status from the room's own details, so the odd status goes there.
  class Odd extends FakeAccount {
    override async getRoom(id: string) {
      const d: any = await super.getRoom(id);
      return id === "rm-004" ? { ...d, status: "Rebooting" } : d;
    }
  }
  const server = createServer({ client: new Odd(), source: "zoom", cardHtml: null, snapshots: new MemorySnapshotStore(), account: "fake", now: () => NOW });
  const c = new Client({ name: "t", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([c.connect(a), server.connect(b)]);
  const d = ((await c.callTool({ name: "diagnose_room", arguments: { roomId: "rm-004", attendees: 1 } })) as any).content[0].text as string;
  assert.match(d, /^- Status: "Rebooting", so the room computer could not be classed as up\.$/m);
  saw(d, "notUp");
  assert.match(item(await check(), "Online"), /If it says the status "could not be classed as up", this could not be checked\./);
});

test("a device with no status, and mixed firmware on one model: diagnose_room's words the items quote", async () => {
  class Mixed extends FakeAccount {
    override async getRoomDevices(id: string) {
      const d: any = await super.getRoomDevices(id);
      if (id !== "rm-004") return d;
      return { ...d, devices: [...d.devices, { id: "dev-m1", device_type: "Microphone", name: "Mic Left", model: "Shure MXA920", status: "", firmware: "4.6.12" }, { id: "dev-m2", device_type: "Microphone", name: "Mic Right", model: "Shure MXA920", status: "Online", firmware: "4.7.0" }] };
    }
  }
  const server = createServer({ client: new Mixed(), source: "zoom", cardHtml: null, snapshots: new MemorySnapshotStore(), account: "fake", now: () => NOW });
  const c = new Client({ name: "t", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([c.connect(a), server.connect(b)]);
  const d = ((await c.callTool({ name: "diagnose_room", arguments: { roomId: "rm-004", attendees: 1 } })) as any).content[0].text as string;
  assert.match(d, /\n\nFirmware mismatch in this room:\n- Shure MXA920: 4\.6\.12 \(Mic Left\); 4\.7\.0 \(Mic Right\)\./);
  assert.match(d, /^- Mic Left \(Microphone\): no status, firmware 4\.6\.12$/m);
  saw(d, "firmware", "noStatus", "firmwareAt");
  const text = await check();
  assert.match(item(text, "Firmware consistent"), /A "Firmware mismatch in this room:" section is a to-do: update those units to the same firmware\./);
  assert.match(item(text, "Every device online"), /A device with "no status" or an unknown status could not be checked, not a failed device\./);
});

test("no match on a partial list: find_room adds Could not check, so the room is not called missing", async () => {
  const s = await setup();
  (s.zoom.rooms as any).next_page_token = "more";
  const none = await s.call("find_room", { name: "Nowhere" });
  assert.match(none, /\n\nCould not check: Room list: Zoom has more pages of rooms than were read/);
  saw(none, "couldNotCheck");
  assert.match(step(await check(), "1"), /If it finds none and adds anything under "Could not check:" \(more pages, or rooms that could not be read\), say the room could not be found in the part that was read, not that it is missing, and stop\./);
});

// Sonnet review of 8b9ef06: a part-name match on a list not read in full can be the wrong room (the exact one may be
// on an unread page), and "Found" sits on its own line under a "Standing:" line, not at the start of the answer.
test("a part-name match on a partial list: Found on its own line, not read in full, so the check asks first", async () => {
  const s = await setup();
  (s.zoom.rooms as any).next_page_token = "more";
  const f = await s.call("find_room", { name: "Boardroom E" });
  assert.match(f, /^Found Boardroom East \(id rm-002\): /m);
  assert.ok(!f.startsWith("Found"), "a Standing line comes first");
  assert.match(f, /was not read in full/);
  saw(f, "found", "notInFull");
  const exact = await s.call("find_room", { name: "Huddle A" });
  assert.match(exact, /^Found Huddle A by its exact name \(id rm-004\)/m);
  saw(exact, "byExact");
  const s1 = step(await check(), "1");
  assert.match(s1, /If a line of its answer starts "Found ", use that room, even if it also names other matching rooms\./);
  assert.match(s1, /If it found the room "by its id", or "by its exact name" and does not say the room list "was not read in full", go on\. Otherwise \(only part of a name matched, or that partial list\) tell me the room it found and ask me to confirm before checking it\./);
});

// Found by this harness (12/31): a refused name and a slow Zoom add nothing under "Could not check:", so step 1 sent
// them to "say the room is not listed in Zoom". A list that failed outright was said as "the part that was read".
test("a refused name, a slow Zoom or a failed room list: the check stops and says why, never not listed", async () => {
  const s = await setup();
  const refused = await s.call("find_room", { name: "!!!" });
  assert.ok(!refused.includes(PH.couldNotCheck), "nothing under Could not check, so the not-listed rule would catch it");
  saw(refused, "giveName");
  s.zoom.fail = true;
  const down = await s.call("find_room", { name: "Huddle A" });
  assert.match(down, /^Could not read the room list: Zoom returned 503/);
  saw(down, "listFailed");
  const s1 = step(await check(), "1");
  assert.match(s1, /^1\. Call find_room with name "Huddle A"\. If it says "Zoom was too slow", says "Give part of a room's name", says "Could not read the room list", returns any other error or fails, say why as it says it and stop: the room was not checked, so never say it is not listed or missing\. If a line of its answer starts "Found "/);
});

test("a Zoom slower than the answer budget: both tools say Zoom was too slow, and the check stops", async () => {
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
  const f = await say("find_room", { name: "Huddle A" });
  assert.ok(!f.includes(PH.couldNotCheck), "a slow Zoom adds nothing under Could not check");
  saw(f, "tooSlow");
  saw(await say("diagnose_room", { roomId: "rm-004", attendees: 1 }), "tooSlow");
  assert.match(step(await check(), "2"), /If it says "Could not check room " \(it could not check the room at all\), says "Zoom was too slow", returns any other error or fails, give no result and say why: the room was not checked, never passed\./);
});

test("a room diagnose_room cannot check at all: its own words, and no result", async () => {
  const s = await setup();
  const gone = await s.call("diagnose_room", { roomId: "rm-999", attendees: 1 });
  assert.match(gone, /^Could not check room rm-999: /);
  saw(gone, "cannotRoom");
});

// Kept last: node runs a file's tests in order, so every run above has filled `seen` first.
test("the check quotes the phrases these tool runs produce", async (t) => {
  const text = await check();
  if (seen.size === 0) {
    for (const k of Object.keys(PH) as (keyof typeof PH)[]) assert.ok(text.includes(PH[k]), `the check quotes ${JSON.stringify(PH[k])}`);
    t.skip("run with the whole file: no tool run above filled the phrases it saw");
    return;
  }
  for (const k of Object.keys(PH) as (keyof typeof PH)[]) {
    assert.ok(seen.has(k), `a tool run above produced ${JSON.stringify(PH[k])}`);
    assert.ok(text.includes(PH[k]), `the check quotes ${JSON.stringify(PH[k])}`);
  }
});
