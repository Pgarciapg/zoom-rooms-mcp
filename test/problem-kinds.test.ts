import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { kindOf, kindView, roomKinds } from "../src/problem-kinds.ts";
import { roomsNeedingAttention } from "../src/attention.ts";
import { DemoZoomRoomsClient } from "../src/client.ts";
import { createServer } from "../src/server.ts";

const NOW = Date.parse("2026-03-28T17:00:00Z");
const issue = (text: string) => ({ issue: text, severity: "warning", since: null });
const demoAttention = () => roomsNeedingAttention(new DemoZoomRoomsClient(), undefined, NOW);

test("each issue or device line gets one kind; CPU on a controller is a load problem", () => {
  assert.deepEqual(roomKinds({ status: "Offline", issues: [issue("USB camera disconnected")], devices: [] }), ["offline", "camera"]);
  assert.deepEqual(roomKinds({ status: "Available", issues: [issue("Controller high CPU (92%)")], devices: [] }), ["performance"]);
  assert.deepEqual(roomKinds({ status: "Available", issues: [], devices: ["Shure MXA920 (Microphone): Offline"] }), ["audio"]);
  assert.deepEqual(roomKinds({ status: "Available", issues: [issue("Display disconnected")], devices: [] }), ["display"]);
});

test("a problem room with nothing to read is 'other'; 'other' is dropped next to a known kind", () => {
  assert.deepEqual(roomKinds({ status: "Available", issues: [], devices: [] }), ["other"]);
  assert.deepEqual(roomKinds({ status: "Available", issues: [issue("Something odd")], devices: ["Cam (Camera): Offline"] }), ["camera"]);
});

test("everyday words ask for the right kind", () => {
  assert.equal(kindOf("mic"), "audio");
  assert.equal(kindOf("Cameras"), "camera");
  assert.equal(kindOf("screen problems"), "display");
  assert.equal(kindOf("down"), "offline");
  assert.equal(kindOf("toaster"), null);
});

test("no kind: a grouped count of every kind present", async () => {
  const v = kindView(await demoAttention(), "");
  assert.equal(v.kind, null);
  assert.ok(v.counts.length > 0);
  assert.match(v.text, /^Problem rooms by kind right now: .*\. A room with two kinds counts in each\./);
  assert.ok(v.counts.some((c) => c.kind === "offline" && c.rooms >= 1));
});

test("one kind: its rooms worst first, each with location and first check", async () => {
  const a = await demoAttention();
  const v = kindView(a, "camera");
  assert.equal(v.kind, "camera");
  assert.ok(v.rooms.length >= 1);
  assert.equal(v.rooms[0]!.name, "Conference 4B");
  assert.match(v.text, /^\d+ rooms? with a camera problem right now, worst first:\n1\. Conference 4B \(Building 1, 4th Floor\), id rm-001, critical: /);
  // Worst first: the order the attention list already uses.
  const order = a.rooms.map((r) => r.id).filter((id) => v.rooms.some((r) => r.id === id));
  assert.deepEqual(v.rooms.map((r) => r.id), order);
});

test("a kind with no rooms now names the kinds that are present", async () => {
  const v = kindView(await demoAttention(), "network");
  assert.equal(v.rooms.length, 0);
  assert.match(v.text, /^No room has a network problem right now\. Kinds present right now: /);
});

test("a word that is no kind names the kinds present and the known kinds", async () => {
  const v = kindView(await demoAttention(), "toaster");
  assert.equal(v.unknown, "toaster");
  assert.match(v.text, /^"toaster" is not a kind of problem this tool knows\. Kinds present right now: .*\. Known kinds: offline, camera, audio/);
});

test("problem rooms not read in detail are said, never given a guessed kind", () => {
  const a: any = { summary: "", total: 20, needAttention: 16, counts: { critical: 0, warning: 1 }, rooms: [{ id: "a", name: "A", level: "warning", status: "Available", health: "Warning", where: null, inMeeting: false, lastOnline: null, issues: [issue("Camera offline")], devices: [], next: "Reseat.", moveTo: [], moveToNote: null, moveToSize: null, seats: null }], notReadInDetail: ["B", "C"], couldNotCheck: [], allClear: false, devicesClear: false, placeNote: null };
  assert.match(kindView(a, "camera").text, /2 more problem rooms were not read in detail, so their kind is not known\./);
  assert.match(kindView(a, "").text, /2 more problem rooms were not read in detail/);
});

test("through the server: kind filters, 'all' counts, no kind keeps the full list", async () => {
  const server = createServer({ client: new DemoZoomRoomsClient(), source: "demo", now: () => NOW } as any);
  const client = new Client({ name: "t", version: "0" });
  const [x, y] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(x), server.connect(y)]);
  const cam = (await client.callTool({ name: "get_rooms_needing_attention", arguments: { kind: "camera" } })) as any;
  assert.match(cam.content[0].text, /with a camera problem right now, worst first/);
  assert.equal(cam.structuredContent.kindView.kind, "camera");
  const all = (await client.callTool({ name: "get_rooms_needing_attention", arguments: { kind: "all" } })) as any;
  assert.match(all.content[0].text, /^Problem rooms by kind right now/);
  const full = (await client.callTool({ name: "get_rooms_needing_attention", arguments: {} })) as any;
  assert.equal(full.structuredContent.kindView, undefined);
  assert.doesNotMatch(full.content[0].text, /^Problem rooms by kind/);
});

test("an offline room's side-effect device outages add no kinds; its open issues still do (Sonnet review)", () => {
  const devices = ["Cam (Camera): Offline", "Mic (Microphone): Offline", "LG (Display): Offline"];
  assert.deepEqual(roomKinds({ status: "Offline", issues: [], devices }), ["offline"]);
  assert.deepEqual(roomKinds({ status: "Offline", issues: [issue("USB camera disconnected")], devices }), ["offline", "camera"]);
});

test("a line can be two kinds; video and slow alone are no kind (Sonnet review)", () => {
  assert.deepEqual(roomKinds({ status: "Available", issues: [issue("Camera firmware out of date")], devices: [] }), ["camera", "firmware"]);
  assert.deepEqual(roomKinds({ status: "Available", issues: [issue("Network camera offline")], devices: [] }), ["camera", "network"]);
  assert.deepEqual(roomKinds({ status: "Available", issues: [issue("Video conferencing app crashed")], devices: [] }), ["other"]);
  assert.deepEqual(roomKinds({ status: "Available", issues: [issue("Camera is not detected on the Slow USB hub")], devices: [] }), ["camera"]);
  assert.deepEqual(roomKinds({ status: "Available", issues: [issue("Controller high CPU (92%)")], devices: [] }), ["performance"]);
  assert.equal(kindOf("disconnected"), null);
});

test("a failed room list answers with its error, never 'no room has' (Sonnet review)", async () => {
  const failing: any = { listRooms: async () => { throw new Error("Zoom said 401"); }, getRoom: async () => ({}), getRoomDevices: async () => ({}) };
  const v = kindView(await roomsNeedingAttention(failing, undefined, NOW), "camera");
  assert.match(v.text, /^Could not read the room list: Zoom said 401/);
});

test("a kind call's card and data show the kind's rooms and headline (Sonnet review)", async () => {
  const server = createServer({ client: new DemoZoomRoomsClient(), source: "demo", now: () => NOW } as any);
  const client = new Client({ name: "t", version: "0" });
  const [x, y] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(x), server.connect(y)]);
  const r = (await client.callTool({ name: "get_rooms_needing_attention", arguments: { kind: "camera" } })) as any;
  const ids = r.structuredContent.kindView.rooms;
  assert.deepEqual(r.structuredContent.rooms.map((x: any) => x.id), ids);
  assert.equal(r.structuredContent.needAttention, ids.length);
  assert.equal(r.structuredContent.allClear, false);
  assert.ok(r._meta?.card, "the card is sent");
  assert.match(r._meta.card.headline, /with a camera problem right now/);
  assert.equal(r._meta.card.rooms.length, ids.length);
  const all = (await client.callTool({ name: "get_rooms_needing_attention", arguments: { kind: "all" } })) as any;
  assert.equal(all.structuredContent.rooms.length, 0);
  assert.equal(all.structuredContent.allClear, false);
});

const base = (extra: any) => ({ id: "a", name: "A", level: "warning", status: "Available", health: "Warning", where: null, inMeeting: false, lastOnline: null, issues: [], devices: [], next: "Open the room in the Zoom admin portal.", moveTo: [], moveToNote: null, moveToSize: null, seats: null, ...extra });
const att = (rooms: any[], notReadInDetail: string[] = []): any => ({ summary: "", total: rooms.length, needAttention: rooms.length, counts: { critical: 0, warning: rooms.length }, rooms, notReadInDetail, couldNotCheck: [], allClear: false, devicesClear: false, placeNote: null });

test("an alert that the room computer is offline counts as offline (Codex review)", () => {
  assert.deepEqual(roomKinds({ status: "Available", issues: [issue("Room computer offline")], devices: [] }), ["offline"]);
});

test("a product name is no evidence: an offline Amazon Echo controller is a controller problem (Codex review)", () => {
  assert.deepEqual(roomKinds({ status: "Available", issues: [], devices: ["Amazon Echo (Controller): Offline"] }), ["controller"]);
});

test("a long question still finds its kind word (Codex review)", () => {
  assert.equal(kindView(att([base({ issues: [issue("Camera offline")] })]), "show me the rooms that currently have a camera").kind, "camera");
});

test("the first check is for the kind asked; meetings and ids are said (Codex review)", () => {
  const room = base({ inMeeting: true, status: "In Meeting", issues: [issue("USB camera disconnected"), issue("Microphone offline")] });
  const v = kindView(att([room, base({ id: "b", issues: [issue("Microphone offline")] })]), "audio");
  assert.match(v.text, /1\. A, id a, warning, in a meeting right now \(fix after it ends\): Check the microphone's network or PoE port/);
  assert.match(v.text, /2\. A, id b, warning: /);
});

test("with unread problem rooms, 'no room' says it means the rooms read in detail (Codex review)", () => {
  assert.match(kindView(att([base({ issues: [issue("Display disconnected")] })], ["Z"]), "camera").text, /^No room that could be read in detail has a camera problem right now\./);
});

test("a controller that is down after a CPU overload is both kinds (Codex review)", () => {
  assert.deepEqual(roomKinds({ status: "Available", issues: [issue("Controller disconnected after CPU overload")], devices: [] }), ["controller", "performance"]);
});

test("a kind with no device rule gets its own check, never another kind's (Sonnet review)", () => {
  const v = kindView(att([base({ issues: [issue("Network packet loss"), issue("Camera disconnected")] })]), "network");
  assert.match(v.text, /: Check the room's network cable or Wi-Fi and its switch port/);
  assert.doesNotMatch(v.text, /Reseat the camera/);
});

test("an offline room asked by another kind says the computer comes first (Sonnet review)", () => {
  const v = kindView(att([base({ status: "Offline", level: "critical", issues: [issue("Camera disconnected")] })]), "camera");
  assert.match(v.text, /: The room computer is offline, so bring it back first \(power and network\)\. Then: Reseat the camera's USB/);
});

test("a room offline only by its alert is told so when asked as offline (Sonnet review)", () => {
  const v = kindView(att([base({ issues: [issue("Room computer offline")] })]), "offline");
  assert.match(v.text, /: An open alert says the room computer is offline/);
});

test("'back online' and the Zoom Rooms app are no room-computer outage; 'an audio' reads right (Sonnet review)", () => {
  assert.deepEqual(roomKinds({ status: "Available", issues: [issue("Zoom room PC back online, not offline anymore")], devices: [] }), ["other"]);
  assert.deepEqual(roomKinds({ status: "Available", issues: [issue("Zoom Rooms app offline on controller")], devices: [] }), ["controller"]);
  assert.match(kindView(att([base({ issues: [issue("Display disconnected")] })]), "audio").text, /^No room has an audio \(microphone or speaker\) problem/);
});

test("the kind's first check is each shown room's next, so card and text agree (Codex review)", () => {
  const room = base({ issues: [issue("USB camera disconnected"), issue("Microphone offline")], next: "Reseat the camera's USB." });
  const v = kindView(att([room]), "audio");
  assert.match(v.rooms[0]!.next, /^Check the microphone's network or PoE port/);
  assert.ok(v.text.includes(v.rooms[0]!.next));
});

test("with unread parts, 'no room' says it means the rooms that could be read (Codex review)", () => {
  const a = att([base({ issues: [issue("Display disconnected")] })]);
  a.couldNotCheck = ["Room A devices: Zoom said 503"];
  assert.match(kindView(a, "camera").text, /^No room that could be read in detail has a camera problem/);
});

test("a firmware ask gets the firmware check even when the line names a camera (Codex review)", () => {
  const v = kindView(att([base({ issues: [issue("Camera firmware outdated")], devices: ["Rally (Camera): Disconnected"] })]), "firmware");
  assert.equal(v.rooms[0]!.next, "Update the device firmware from the Zoom admin portal.");
});

test("through the server, the card carries the kind's own check (Codex review)", async () => {
  const server = createServer({ client: new DemoZoomRoomsClient(), source: "demo", now: () => NOW } as any);
  const client = new Client({ name: "t", version: "0" });
  const [x, y] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(x), server.connect(y)]);
  const r = (await client.callTool({ name: "get_rooms_needing_attention", arguments: { kind: "audio" } })) as any;
  assert.ok(r._meta.card.rooms.length >= 1);
  for (const room of r._meta.card.rooms) assert.ok(r.content[0].text.includes(room.next), room.next);
  assert.deepEqual(r._meta.card.rooms.map((x: any) => x.id), r.structuredContent.kindView.rooms);
});
