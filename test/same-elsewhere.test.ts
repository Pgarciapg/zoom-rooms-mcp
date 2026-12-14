import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { diagnosisKinds, sameElsewhere, ELSEWHERE_LIMIT } from "../src/same-elsewhere.ts";
import { diagnoseRoom } from "../src/diagnose.ts";
import { roomsNeedingAttention } from "../src/attention.ts";
import { DemoZoomRoomsClient } from "../src/client.ts";
import { createServer } from "../src/server.ts";

const NOW = Date.parse("2026-03-28T17:00:00Z");
const demo = () => new DemoZoomRoomsClient();
const issue = (text: string) => ({ issue: text, severity: "warning", since: null });
const other = (id: string, name: string, issues: string[], extra: any = {}) => ({ id, name, level: "warning", status: "Available", health: "Warning", where: `Floor ${id}`, inMeeting: false, lastOnline: null, issues: issues.map(issue), devices: [], next: "", moveTo: [], moveToNote: null, moveToSize: null, seats: null, ...extra });
const att = (rooms: any[], extra: any = {}): any => ({ summary: "", total: rooms.length + 1, needAttention: rooms.length, counts: { critical: 0, warning: rooms.length }, rooms, notReadInDetail: [], couldNotCheck: [], allClear: false, devicesClear: false, placeNote: null, ...extra });
const diag = (findings: { subject: string; detail: string }[], status = "Available"): any => ({ room: { id: "me", name: "Me", status }, findings: findings.map((f) => ({ level: "warning", since: null, check: "", ...f })) });

test("the diagnosed room's kinds come from its findings", async () => {
  const d = await diagnoseRoom(demo(), "rm-001", NOW);
  assert.deepEqual(diagnosisKinds(d), ["offline", "camera"]);
  assert.deepEqual(diagnosisKinds({ ...d, findings: [] }), []);
});

test("same kind in other rooms: how many, with names and places", () => {
  const s = sameElsewhere(diag([{ subject: "Rally (Camera): Disconnected", detail: "Open issue: camera disconnected" }]), att([other("a", "A", ["USB camera disconnected"]), other("b", "B", ["Camera offline"]), other("c", "C", ["Microphone offline"])]))!;
  assert.equal(s.kinds[0]!.kind, "camera");
  assert.deepEqual(s.kinds[0]!.rooms.map((r) => r.name), ["A", "B"]);
  assert.equal(s.text, "Same problem elsewhere: 2 other rooms have a camera problem right now (A (Floor a), B (Floor b)), so this may not be just this room.");
});

test("no other room with that kind: said plainly, a one-off reads as a one-off", () => {
  const s = sameElsewhere(diag([{ subject: "Display disconnected", detail: "Open issue" }]), att([other("a", "A", ["Camera offline"])]))!;
  assert.equal(s.text, "Same problem elsewhere: No other room Zoom lists with a problem has a display problem right now, so this looks like just this room.");
});

test("one other room reads in the singular; the room itself never counts", () => {
  const s = sameElsewhere(diag([{ subject: "Mic (Microphone): Offline", detail: "" }]), att([other("me", "Me", ["Microphone offline"]), other("a", "A", ["Speaker offline"])]))!;
  assert.match(s.text, /^Same problem elsewhere: 1 other room has an audio problem right now \(A \(Floor a\)\)/);
});

test("several kinds each get their own part; many rooms are capped and counted", () => {
  const many = Array.from({ length: ELSEWHERE_LIMIT + 2 }, (_, i) => other(`r${i}`, `R${i}`, ["Camera offline"]));
  const s = sameElsewhere(diag([{ subject: "Room computer offline", detail: "" }, { subject: "Cam (Camera): Disconnected", detail: "Open issue: camera disconnected" }], "Offline"), att(many))!;
  assert.deepEqual(s.kinds.map((k) => k.kind), ["offline", "camera"]);
  assert.match(s.text, /No other room Zoom lists with a problem has a room computer offline right now, so this looks like just this room; 7 other rooms have a camera problem right now \(.*, and 2 more\)/);
});

test("unread problem rooms and gaps are said; a failed room list is said, never 'just this room'", () => {
  const s = sameElsewhere(diag([{ subject: "Display disconnected", detail: "" }]), att([], { notReadInDetail: ["X", "Y"], couldNotCheck: ["Room X: 503"] }))!;
  assert.match(s.text, /2 more problem rooms were not read in detail, so more rooms could share it\. Not everything about other rooms could be read/);
  const failed = sameElsewhere(diag([{ subject: "Display disconnected", detail: "" }]), att([], { total: 0, summary: "Could not read the room list: Zoom said 401" }))!;
  assert.equal(failed.text, "Same problem elsewhere: The room list could not be read, so other rooms were not compared.");
});

test("a room with only an unclassified problem gets no line", () => {
  assert.equal(sameElsewhere(diag([{ subject: "Something odd", detail: "" }]), att([other("a", "A", ["Something odd"])])), null);
});

test("through the server: a problem room gets the line; a healthy room does not", async () => {
  const server = createServer({ client: demo(), source: "demo", now: () => NOW } as any);
  const client = new Client({ name: "t", version: "0" });
  const [x, y] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(x), server.connect(y)]);
  const bad = (await client.callTool({ name: "diagnose_room", arguments: { roomId: "rm-001" } })) as any;
  assert.match(bad.content[0].text, /\n\nSame problem elsewhere: /);
  assert.ok(bad.structuredContent.sameElsewhere.kinds.length >= 1);
  const ok = (await client.callTool({ name: "diagnose_room", arguments: { roomId: "rm-006" } })) as any;
  assert.doesNotMatch(ok.content[0].text, /Same problem elsewhere/);
  assert.equal(ok.structuredContent.sameElsewhere, null);
  // The demo account's other problem rooms are counted the same way get_rooms_needing_attention sees them.
  const a = await roomsNeedingAttention(demo(), undefined, NOW);
  assert.ok(a.rooms.length > 1);
});

test("an offline room's side-effect device findings add no kinds; issue-backed ones still do (Sonnet review)", () => {
  const d = diag([{ subject: "Room computer offline", detail: "last online 1 h ago" }, { subject: "Rally (Camera): Offline", detail: "Device status Offline. The room computer is offline too." }], "Offline");
  assert.deepEqual(diagnosisKinds(d), ["offline"]);
  const withIssue = diag([{ subject: "Rally (Camera): Disconnected", detail: "Open issue: USB camera disconnected" }], "Offline");
  assert.deepEqual(diagnosisKinds(withIssue), ["offline", "camera"]);
});

test("with other rooms not all read, 'just this room' is never claimed (Sonnet review)", () => {
  const s = sameElsewhere(diag([{ subject: "Display disconnected", detail: "" }]), att([], { couldNotCheck: ["Room B: Zoom was slow"] }))!;
  assert.match(s.text, /^Same problem elsewhere: No other problem room that could be read has a display problem right now\. Not everything/);
  assert.doesNotMatch(s.text, /just this room/);
});

test("the room itself is never one of the unread problem rooms (Sonnet review)", () => {
  const s = sameElsewhere(diag([{ subject: "Display disconnected", detail: "" }]), att([], { notReadInDetail: ["Me", "Other"] }))!;
  assert.match(s.text, /1 more problem room was not read in detail/);
});

test("a healthy room never waits for a slow read of the other rooms (Sonnet review)", async () => {
  const rows = [{ id: "a", name: "A", status: "Available", health: "Healthy" }, ...Array.from({ length: 6 }, (_, i) => ({ id: `p${i}`, name: `P${i}`, status: "Offline", health: "Critical" }))];
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const client: any = {
    listRooms: async () => ({ rooms: rows }),
    getRoom: async (id: string) => (id === "a" ? { ...rows[0], issues: [] } : (await wait(3_000), { id, issues: [] })),
    getRoomDevices: async (id: string) => (id === "a" ? { devices: [] } : (await wait(3_000), { devices: [] })),
  };
  const server = createServer({ client, source: "zoom", cardHtml: null, account: "acct", answerBudgetMs: 2_000 } as any);
  const c = new Client({ name: "t", version: "0" });
  const [x, y] = InMemoryTransport.createLinkedPair();
  await Promise.all([c.connect(x), server.connect(y)]);
  const t0 = Date.now();
  const r = (await c.callTool({ name: "diagnose_room", arguments: { roomId: "a" } })) as any;
  assert.ok(Date.now() - t0 < 500, `took ${Date.now() - t0} ms`);
  assert.equal(r.structuredContent.sameElsewhere, null);
});

test("a healthy room's diagnosis reads no other room (Codex review)", async () => {
  const rows = [{ id: "a", name: "A", status: "Available", health: "Healthy" }, { id: "b", name: "B", status: "Offline", health: "Critical" }];
  const read: string[] = [];
  const client: any = {
    listRooms: async () => ({ rooms: rows }),
    getRoom: async (id: string) => (read.push(id), { ...rows.find((r) => r.id === id), issues: [] }),
    getRoomDevices: async (id: string) => (read.push(id), { devices: [] }),
  };
  const server = createServer({ client, source: "zoom", cardHtml: null, account: "acct" } as any);
  const c = new Client({ name: "t", version: "0" });
  const [x, y] = InMemoryTransport.createLinkedPair();
  await Promise.all([c.connect(x), server.connect(y)]);
  await c.callTool({ name: "diagnose_room", arguments: { roomId: "a" } });
  assert.deepEqual([...new Set(read)], ["a"]);
});

test("a bad issue row in another room never drops the comparison (Codex review)", async () => {
  const rows = [{ id: "me", name: "Me", status: "Available", health: "Warning" }, { id: "b", name: "B", status: "Available", health: "Warning" }];
  const client: any = {
    listRooms: async () => ({ rooms: rows }),
    getRoom: async (id: string) => (id === "me" ? { ...rows[0], issues: [{ issue: "Display disconnected", severity: "warning" }] } : { ...rows[1], issues: [null, { issue: "Display offline", severity: "warning" }] }),
    getRoomDevices: async () => ({ devices: [] }),
  };
  const a = await roomsNeedingAttention(client, undefined, NOW);
  assert.equal(a.rooms.length, 2);
  const server = createServer({ client, source: "zoom", cardHtml: null, account: "acct" } as any);
  const c = new Client({ name: "t", version: "0" });
  const [x, y] = InMemoryTransport.createLinkedPair();
  await Promise.all([c.connect(x), server.connect(y)]);
  const r = (await c.callTool({ name: "diagnose_room", arguments: { roomId: "me" } })) as any;
  assert.match(r.content[0].text, /Same problem elsewhere: 1 other room has a display problem right now \(B\)/);
});

test("a skipped issue row is said and blocks an all-clear (Codex review)", async () => {
  const client: any = {
    listRooms: async () => ({ rooms: [{ id: "a", name: "A", status: "Available" }] }),
    getRoom: async () => ({ id: "a", status: "Available", issues: [null] }),
    getRoomDevices: async () => ({ devices: [{ device_name: "Cam", device_type: "Camera", status: "Online" }] }),
  };
  const a = await roomsNeedingAttention(client, undefined, NOW);
  assert.equal(a.allClear, false);
  assert.ok(a.couldNotCheck.includes("A open issues: 1 issue row could not be read and was skipped."), a.couldNotCheck.join(" | "));
});
