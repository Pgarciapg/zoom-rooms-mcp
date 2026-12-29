// Support ticket draft, run on fake data (12/29, after the manager, event and ready harnesses): support_ticket_draft
// branches on exact phrases from list_zoom_rooms and diagnose_room. These tests call the real tools through the MCP
// server on a fake account, in the cases the draft names, and check each phrase it quotes is what the tool says then.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MemorySnapshotStore } from "../src/changes.ts";
import { createServer } from "../src/server.ts";
import { FakeAccount, NOW, setup } from "./fake-account.ts";

const PH = {
  nextPage: "next_page_token",
  listError: "Zoom returned 503",
  cannotRoom: "Could not check room ",
  findings: "Findings, worst first:",
  devices: "Devices:",
  firmware: ", firmware ",
  elsewhere: "Same problem elsewhere",
  couldNotCheck: "Could not check:",
  check: "Check:",
} as const;
const seen = new Set<keyof typeof PH>();
const saw = (t: string, ...keys: (keyof typeof PH)[]) => {
  for (const k of keys) {
    assert.ok(t.includes(PH[k]), `the tool said ${JSON.stringify(PH[k])}`);
    seen.add(k);
  }
};
const draft = async (room = "Conference 4B") => {
  const server = createServer({ client: new FakeAccount(), source: "zoom", cardHtml: null, snapshots: new MemorySnapshotStore(), account: "fake", now: () => NOW });
  const c = new Client({ name: "p", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([c.connect(a), server.connect(b)]);
  const r: any = await c.getPrompt({ name: "support_ticket_draft", arguments: { room } });
  return r.messages[0].content.text as string;
};
const step = (text: string, n: string) => text.split("\n").find((l) => l.startsWith(`${n}. `)) ?? "";

test("a problem room: findings, devices with firmware, checks to try and the same-problem-elsewhere line", async () => {
  const s = await setup();
  const d = await s.call("diagnose_room", { roomId: "rm-001" });
  assert.match(d, /^Findings, worst first:\n1\. \[critical\] Room computer offline$/m);
  assert.match(d, /^- Logitech Rally \(Camera\): Disconnected, firmware 1\.8\.230$/m);
  assert.match(d, /^   Check: Check the room computer's power and network/m);
  assert.match(d, /^Same problem elsewhere: No other room Zoom lists with a problem has a room computer offline right now/m);
  saw(d, "findings", "devices", "firmware", "check", "elsewhere");
});

test("the room list partly read, then Zoom down: list_zoom_rooms' own signs, and step 1 handles each", async () => {
  const s = await setup();
  (s.zoom.rooms as any).next_page_token = "more";
  saw(await s.call("list_zoom_rooms", {}), "nextPage");
  // No token but a larger count than the rooms sent is partial too (Codex review of 3b644fa).
  delete (s.zoom.rooms as any).next_page_token;
  const rooms = (s.zoom.rooms as any).rooms.length;
  (s.zoom.rooms as any).total_records = rooms + 1;
  assert.match(await s.call("list_zoom_rooms", {}), new RegExp(`"total_records": ${rooms + 1}`));
  s.zoom.fail = true;
  const l = await s.call("list_zoom_rooms", {});
  assert.match(l, /^Zoom returned 503 Service Unavailable\.$/);
  saw(l, "listError");
  const one = step(await draft(), "1");
  assert.match(one, /The list is only partly read when its answer has a "next_page_token" that is not empty, or a "total_records" larger than the rooms it lists\./);
  assert.match(one, /If it fails or returns an error \(such as "Zoom returned 503"\), say the room list could not be read and draft nothing\./);
  // One branch per case, so asking and diagnosing never both apply (Codex review of 7bd9bb2).
  assert.match(one, /If the list was read in full and no room or more than one room matches, ask me which room I mean and draft nothing\. If it was only partly read, say so and never say the room does not exist; then: if .* matches a room's id, use that room; if .* looks like a room id \(such as rm-042\) and is not in the part read, use it as the id for step 2 anyway, since the room may be on the unread part; otherwise \(a name\), another room on the unread part could share it, so ask me for its id and draft nothing\./);
  assert.match(one, /If the room it lists has no "id", or an empty one, say the room cannot be checked without its Zoom id and draft nothing\./);
});

test("a room Zoom cannot find: diagnose_room says Could not check room, and step 2 drafts nothing", async () => {
  const s = await setup();
  const d = await s.call("diagnose_room", { roomId: "rm-999" });
  assert.match(d, /^Could not check room rm-999: .* This is not an all-clear\./);
  saw(d, "cannotRoom", "couldNotCheck");
  assert.match(step(await draft(), "2"), /If it says "Could not check room " \(it could not check the room at all\), says "Zoom was too slow", returns any other error or fails, draft nothing and say why\./);
});

// A Warning room whose details did not come back: its issues were never read, so the finding must not say it has none,
// or the ticket would tell the vendor there is no open issue (12/29 ticket harness).
test("details unreadable on a Warning room: the finding says its open issues could not be read, never that it has none", async () => {
  const s = await setup();
  s.zoom.detailsFail = true;
  const d = await s.call("diagnose_room", { roomId: "rm-002" });
  assert.doesNotMatch(d, /the room has no open issue/);
  assert.match(d, /^1\. \[warning\] Health is Warning; its open issues could not be read$/m);
  assert.match(d, /Zoom reports Warning health, but the room's open issues could not be read and no device that could be read is offline\./);
  // A room read in full with no issue keeps "with no open issue" (test/diagnose.test.ts:82).
});

// Codex review of 471c53c: the same false claim in two more places, a failing device's finding and the location view.
test("issues list missing: a failing camera's finding and the location view say the issues could not be read", async () => {
  const s = await setup();
  s.zoom.noIssues = true;
  const d = await s.call("diagnose_room", { roomId: "rm-001" });
  assert.doesNotMatch(d, /No open issue names it/);
  assert.match(d, /^   Its open issues could not be read; the device list shows it is not online\./m);
  const rbl = await s.call("rooms_by_location", {});
  assert.doesNotMatch(rbl, /but no open issue or device fault was found/);
  assert.match(rbl, /^  - Room 212: needs attention: Warning or Critical health; its open issues could not be read, no device fault found\.$/m);
  assert.match(rbl, /^  - Conference 4B: needs attention: [^\n]*; its open issues could not be read\.$/m);
  // Read in full, the plain words stay.
  s.zoom.noIssues = false;
  assert.match(await s.call("diagnose_room", { roomId: "rm-001" }), /Open issue: USB camera disconnected/);
  assert.doesNotMatch(await s.call("rooms_by_location", {}), /its open issues could not be read/);
  // A camera alert with no device list read says the devices were not read too (Codex review of 7bd9bb2).
  const real0 = s.zoom.getRoomDevices.bind(s.zoom);
  (s.zoom as any).getRoomDevices = async (id: string) => (id === "rm-001" ? { devices: [] } : real0(id));
  assert.match(await s.call("rooms_by_location", {}), /^  - Conference 4B: needs attention: [^\n]*camera[^\n]*; its devices could not be read\.$/m);
  // The device read failing keeps the camera issue the profile gave, never "kind not known" (Codex review of 992ca85).
  (s.zoom as any).getRoomDevices = async (id: string) => { if (id === "rm-001") throw new Error("Zoom returned 503 Service Unavailable."); return real0(id); };
  const kept = await s.call("rooms_by_location", {});
  assert.doesNotMatch(kept, /^  - Conference 4B: needs attention; its detail could not be read/m);
  assert.match(kept, /^  - Conference 4B: needs attention: [^\n]*camera[^\n]*; its devices could not be read\.$/m);
  (s.zoom as any).getRoomDevices = real0;
  // The profile read failing keeps what the device list gave (Codex review of 70ff045).
  const realRoom = s.zoom.getRoom.bind(s.zoom);
  (s.zoom as any).getRoom = async (id: string) => { if (id === "rm-001") throw new Error("Zoom returned 503 Service Unavailable."); return realRoom(id); };
  const kept2 = await s.call("rooms_by_location", {});
  assert.doesNotMatch(kept2, /^  - Conference 4B: needs attention; its detail could not be read/m);
  // The room computer is offline, so a camera down beside it with no issue of its own is a side effect (roomKinds).
  assert.match(kept2, /^  - Conference 4B: needs attention: offline; its open issues could not be read\.$/m);
  // An Available room, so the kind can only come from its device list: the offline microphone (Codex review of 56bfc8b).
  (s.zoom as any).getRoom = async (id: string) => { if (id === "rm-002") throw new Error("Zoom returned 503 Service Unavailable."); return realRoom(id); };
  assert.match(await s.call("rooms_by_location", {}), /^  - Boardroom East: needs attention: audio; its open issues could not be read\.$/m);
  // A device list of only unusable rows is none read, never "no device fault found".
  const realDev = s.zoom.getRoomDevices.bind(s.zoom);
  (s.zoom as any).getRoomDevices = async (id: string) => (id === "rm-002" ? { devices: [null] } : realDev(id));
  assert.match(await s.call("rooms_by_location", {}), /^  - Boardroom East: needs attention: Warning or Critical health; its open issues could not be read, its devices could not be read\.$/m);
  (s.zoom as any).getRoomDevices = realDev;
  (s.zoom as any).getRoom = realRoom;
  // No device list read is never "no device fault" (Codex review of 3b644fa).
  const real = s.zoom.getRoomDevices.bind(s.zoom);
  (s.zoom as any).getRoomDevices = async (id: string) => (id === "rm-003" ? { devices: [] } : real(id));
  s.zoom.noIssues = true;
  assert.match(await s.call("rooms_by_location", {}), /^  - Room 212: needs attention: Warning or Critical health; its open issues could not be read, its devices could not be read\.$/m);
});

// Kept last: node runs a file's tests in order, so every run above has filled `seen` first.
test("the ticket draft quotes the phrases these tool runs produce", async (t) => {
  const text = await draft();
  if (seen.size === 0) {
    for (const k of Object.keys(PH) as (keyof typeof PH)[]) assert.ok(text.includes(PH[k]), `the draft quotes ${JSON.stringify(PH[k])}`);
    t.skip("run with the whole file: no tool run above filled the phrases it saw");
    return;
  }
  for (const k of Object.keys(PH) as (keyof typeof PH)[]) {
    assert.ok(seen.has(k), `a tool run above produced ${JSON.stringify(PH[k])}`);
    assert.ok(text.includes(PH[k]), `the draft quotes ${JSON.stringify(PH[k])}`);
  }
});
