// Is my room ready? brought current (Muse assignment, 12/11): when the named room is free, the prompt has the assistant
// read its reliability from find_free_room (near the room) and say it, or say there is too little history to judge; a
// room with no run keeps today's wording. A prompt only steers the tools, so the tests check the prompt names the
// tools' own words, and that find_free_room says (or does not say) them for the three cases.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { ZoomRoomsClient } from "../src/client.ts";
import { MemorySnapshotStore, nextSnapshot, type Reading, type Snapshot } from "../src/changes.ts";
import { createServer } from "../src/server.ts";

const NOW = Date.parse("2026-12-11T14:00:00Z");
const H = 3_600_000;
const ROOMS = [
  { id: "a", name: "Huddle A", status: "Available", health: "Healthy", location_id: "L4" },
  { id: "b", name: "Huddle B", status: "Available", health: "Healthy", location_id: "L4" },
];
const account: ZoomRoomsClient = {
  listRooms: async () => ({ rooms: ROOMS }),
  getRoom: async (id) => ({ id, basic: { capacity: 6 }, issues: [] }),
  getRoomDevices: async () => ({ devices: [{ name: "Controller", device_type: "Controller", status: "Online" }] }),
};
// Saved checks: in each, whether Huddle A showed a problem.
const history = (...aBad: boolean[]): Snapshot => {
  let snap: Snapshot | null = null;
  aBad.forEach((bad, i) => {
    const reading: Reading = { rooms: new Map(ROOMS.map((r) => [r.id, { name: r.name, status: r.id === "a" && bad ? "Offline" : "Available", health: r.id === "a" && bad ? "Critical" : "Healthy" }])), details: new Map(), fullList: true, couldNotCheck: [], skippedDetail: [] };
    snap = nextSnapshot(reading, snap, "acct", NOW - (aBad.length - i) * H);
  });
  return snap!;
};
const ready = async (saved: Snapshot) => {
  const server = createServer({ client: account, source: "zoom", cardHtml: null, snapshots: new MemorySnapshotStore(saved), account: "acct", now: () => NOW });
  const c = new Client({ name: "t", version: "0" });
  const [x, y] = InMemoryTransport.createLinkedPair();
  await Promise.all([c.connect(x), server.connect(y)]);
  const prompt = ((await c.getPrompt({ name: "room_ready_check", arguments: { room: "Huddle A" } })).messages[0]!.content as { text: string }).text;
  const free = ((await c.callTool({ name: "find_free_room", arguments: { near: "Huddle A" } })) as any).content[0].text as string;
  await c.close();
  return { prompt, free };
};

test("the prompt reads the free room's reliability from find_free_room, by the tool's own words", async () => {
  const { prompt } = await ready(history(false, false, false));
  assert.match(prompt, /If the room is ready, call find_free_room with near "Huddle A" to read its reliability/);
  assert.match(prompt, /"Huddle A itself is free" line has a "reliability:" note, say it plainly/);
  assert.match(prompt, /"Reliability: not checked" line, say there is too little saved history to judge how reliable the room is/);
  assert.match(prompt, /Otherwise say nothing about reliability/);
  // Free rooms it recommends carry their notes too.
  assert.match(prompt, /prefer a room with no "reliability:" note, and say any note a recommended room has/);
});

test("a free room with a problem streak: find_free_room says it on the room's own line", async () => {
  const { free } = await ready(history(true, true, true, false));
  assert.match(free, /^Huddle A itself is free and healthy right now; reliability: the room list showed a problem in 3 saved checks in a row/);
});

test("a free room without a streak: no reliability note, today's wording", async () => {
  const { free } = await ready(history(false, true, false, false));
  assert.match(free, /^Huddle A itself is free and healthy right now\. /);
  assert.doesNotMatch(free, /reliability:/);
  assert.doesNotMatch(free, /Reliability: not checked/);
});

test("too little history: find_free_room says it was not checked", async () => {
  const { free } = await ready(history(true, true));
  assert.doesNotMatch(free, /reliability:/);
  assert.match(free, /Reliability: not checked; only 2 saved checks; 3 are needed/);
});
