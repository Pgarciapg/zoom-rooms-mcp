// Per-kind counts on the plain attention list (Muse assignment, 12/15): with no kind and no place, one line counts the
// problem rooms read in detail by kind, zero kinds left out like kind "all". Rooms past the read limit are never
// counted, and are said. Kind "all", single kinds and the place views are unchanged.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { DemoZoomRoomsClient, type ZoomRoomsClient } from "../src/client.ts";
import { createServer } from "../src/server.ts";
import { kindView } from "../src/problem-kinds.ts";
import { roomsNeedingAttention } from "../src/attention.ts";

const NOW = Date.parse("2026-03-28T17:00:00Z");
const connect = async (zoom: ZoomRoomsClient) => {
  const server = createServer({ client: zoom, source: "demo", now: () => NOW } as any);
  const client = new Client({ name: "t", version: "0" });
  const [x, y] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(x), server.connect(y)]);
  return client;
};
const call = async (c: Client, args: Record<string, unknown>) => (await c.callTool({ name: "get_rooms_needing_attention", arguments: args })) as any;

test("the plain list carries one by-kind line matching kind 'all', before the closing pointer", async () => {
  const c = await connect(new DemoZoomRoomsClient());
  const full = await call(c, {});
  const text = full.content[0].text as string;
  const a = await roomsNeedingAttention(new DemoZoomRoomsClient(), undefined, NOW);
  const counts = kindView(a, "").counts;
  assert.ok(counts.length > 0);
  const lines = text.split("\n");
  const found = lines.filter((l) => l.startsWith("By kind"));
  assert.equal(found.length, 1);
  const line = found[0]!;
  assert.ok(line.startsWith(`By kind (rooms read in detail): ${counts.map((k) => `${k.words} ${k.rooms}`).join("; ")}.`), line);
  assert.ok(lines.indexOf(line) < lines.indexOf("For one room's full answer, call diagnose_room with its id."));
  // The headline (the card's first line) is unchanged.
  assert.equal(lines[0], a.summary.split("\n")[0]);
  assert.deepEqual(full.structuredContent.kindCounts, counts.map((k) => ({ kind: k.kind, rooms: k.rooms })));
  // Other views unchanged: no by-kind line added.
  for (const args of [{ kind: "all" }, { kind: "camera" }, { place: "Building 1" }]) assert.doesNotMatch((await call(c, args)).content[0].text, /^By kind \(rooms read in detail\)/m);
  assert.equal((await call(c, { kind: "all" })).structuredContent.kindCounts, undefined);
});

test("rooms past the read limit are never counted as a kind, and are said", async () => {
  const rows = Array.from({ length: 18 }, (_, i) => ({ id: `r${i}`, name: `R ${i}`, status: "Available", health: "warning" }));
  const zoom: ZoomRoomsClient = {
    listRooms: async () => ({ rooms: rows }),
    getRoom: async (id) => ({ id, issues: [{ issue: "Camera offline", severity: "warning" }] }),
    getRoomDevices: async () => ({ devices: [{ name: "Controller", device_type: "Controller", status: "Online" }] }),
  };
  const text = (await call(await connect(zoom), {})).content[0].text as string;
  assert.match(text, /^By kind \(rooms read in detail\): camera 15\. 3 problem rooms are not counted: their kind is not known \(not read in detail, or their details could not be read\)\.$/m);
});

test("an all-clear or unread list gets no by-kind line", async () => {
  const zoom: ZoomRoomsClient = { listRooms: async () => { throw new Error("Zoom said 401"); }, getRoom: async () => ({}), getRoomDevices: async () => ({}) };
  const got = await call(await connect(zoom), {});
  assert.doesNotMatch(got.content[0].text, /By kind/);
  assert.equal(got.structuredContent.kindCounts, undefined);
});

test("a room whose details could not be read is not counted as 'other' (Sonnet review of 081029a)", async () => {
  const rows = [{ id: "a", name: "A", status: "Available", health: "warning" }, { id: "b", name: "B", status: "Available", health: "warning" }];
  const zoom: ZoomRoomsClient = {
    listRooms: async () => ({ rooms: rows }),
    getRoom: async (id) => { if (id === "a") throw new Error("Zoom said 500"); return { id, issues: [{ issue: "Camera offline", severity: "warning" }] }; },
    getRoomDevices: async (id) => { if (id === "a") throw new Error("Zoom said 500"); return { devices: [{ name: "Controller", device_type: "Controller", status: "Online" }] }; },
  };
  const got = await call(await connect(zoom), {});
  assert.match(got.content[0].text, /^By kind \(rooms read in detail\): camera 1\. 1 problem room is not counted: its kind is not known/m);
  assert.deepEqual(got.structuredContent.kindCounts, [{ kind: "camera", rooms: 1 }]);
});
