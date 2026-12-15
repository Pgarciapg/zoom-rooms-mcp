// diagnose_room kind (Muse assignment, 12/15): leads with that kind's findings and checks; other problems counted in one
// line, never hidden; no problem of that kind said plainly; the full answer follows; no kind unchanged.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { DemoZoomRoomsClient, type ZoomRoomsClient } from "../src/client.ts";
import { createServer } from "../src/server.ts";
import { diagnoseRoom } from "../src/diagnose.ts";
import { kindFocus } from "../src/diagnose-kind.ts";

const NOW = Date.parse("2026-03-28T17:00:00Z");
const connect = async () => {
  const server = createServer({ client: new DemoZoomRoomsClient(), source: "demo", now: () => NOW } as any);
  const client = new Client({ name: "t", version: "0" });
  const [x, y] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(x), server.connect(y)]);
  return client;
};
const call = async (c: Client, args: Record<string, unknown>) => (await c.callTool({ name: "diagnose_room", arguments: args })) as any;

test("a kind leads with its findings and checks, others counted in one line, full answer after", async () => {
  const c = await connect();
  const plain = await call(c, { roomId: "rm-001" });
  const cam = await call(c, { roomId: "rm-001", kind: "camera" });
  const t = cam.content[0].text as string;
  assert.match(t, /^Focus on camera: 1 finding for this room right now, worst first:\n- \[(critical|warning)\] [^\n]*Camera[^\n]* Check: /);
  assert.match(t, /\nOther problems in this room: 1 \(room computer offline 1\)\.\n/);
  // The full answer follows unchanged.
  assert.ok(t.endsWith(plain.content[0].text), "full answer follows");
  assert.deepEqual(cam.structuredContent.kindFocus, { asked: "camera", kind: "camera", matching: 1, others: 1 });
  assert.equal(plain.structuredContent.kindFocus, undefined);
});

test("no problem of that kind but another kind: said plainly", async () => {
  const c = await connect();
  const t = (await call(c, { roomId: "rm-001", kind: "mic" })).content[0].text as string;
  assert.match(t, /^Focus on audio \(microphone or speaker\): no problem of this kind read for this room right now, but it has 2 other problems: room computer offline 1; camera 1\./);
  assert.match((await call(c, { roomId: "rm-001", kind: "banana" })).content[0].text, /^"banana" is not a kind of problem\./);
});

test("clean only off a complete read", async () => {
  const row = { id: "a", name: "A", status: "Available", health: "Healthy" };
  const clean: ZoomRoomsClient = { listRooms: async () => ({ rooms: [row] }), getRoom: async () => ({ ...row, issues: [] }), getRoomDevices: async () => ({ devices: [{ name: "Controller", device_type: "Controller", status: "Online" }] }) };
  const d = await diagnoseRoom(clean, "a", NOW);
  assert.match(kindFocus(d, "camera").text, /^Focus on camera: no problem of this kind read, and no other problem either/);
  const gap = await diagnoseRoom({ ...clean, getRoomDevices: async () => { throw new Error("Zoom said 500"); } }, "a", NOW);
  assert.match(kindFocus(gap, "camera").text, /^Focus on camera: no problem of this kind found, but not everything about this room could be read/);
});

test("a device joined to an alert of another kind still counts as its own type (Sonnet review of 67ddc85)", async () => {
  const row = { id: "a", name: "A", status: "Available", health: "Warning" };
  const z: ZoomRoomsClient = { listRooms: async () => ({ rooms: [row] }), getRoom: async () => ({ ...row, issues: [{ issue: "Rally firmware update failed, device not working", severity: "warning" }] }), getRoomDevices: async () => ({ devices: [{ name: "Rally", device_type: "Camera", status: "Disconnected" }] }) };
  const d = await diagnoseRoom(z, "a", NOW);
  const f = kindFocus(d, "camera");
  assert.equal(f.matching, 1, f.text);
  assert.match(f.text, /^Focus on camera: 1 finding/);
});
