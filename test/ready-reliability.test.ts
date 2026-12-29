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
  // By the room's id from step 1, never its name (Codex review of 7376acf).
  assert.match(prompt, /If the room is ready, call find_free_room with near set to that room's id from step 1 \(not its name, which another room could share\) to read its reliability/);
  // Never the user's own spelling: the tool's line uses the room's list name (Sonnet review of 4a19967).
  assert.match(prompt, /Its first line names the room as find_free_room writes it, followed by "itself is free" \(the room you found in step 1, whatever spelling I used\)\. If that line has a "reliability:" note, say it plainly/);
  assert.doesNotMatch(prompt, /"Huddle A itself is free"/);
  assert.match(prompt, /saved checks could not be read, say reliability could not be checked because the saved history could not be read/);
  assert.match(prompt, /only some saved checks exist \("3 are needed"\), say there is too little saved history to judge/);
  assert.match(prompt, /Otherwise say nothing about reliability/);
  // One recommendation rule, never two (Codex review of 7376acf).
  assert.match(prompt, /Recommend one room only: the first passing room with no "reliability:" note in find_free_room's list, or, if every passing room has one, the first passing room with its note said\./);
  assert.equal(prompt.match(/Recommend /g)?.length, 1);
  assert.match(prompt, /say the recommended room's reliability was not checked/);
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

// Sonnet review of 4a19967 (12/11).
test("review: asked by id or another spelling, the tool's line still names the room as listed", async () => {
  const server = createServer({ client: account, source: "zoom", cardHtml: null, snapshots: new MemorySnapshotStore(history(true, true, true)), account: "acct", now: () => NOW });
  const c = new Client({ name: "t", version: "0" });
  const [x, y] = InMemoryTransport.createLinkedPair();
  await Promise.all([c.connect(x), server.connect(y)]);
  for (const near of ["a", "huddle a"]) {
    const free = ((await c.callTool({ name: "find_free_room", arguments: { near } })) as any).content[0].text as string;
    assert.match(free, /^Huddle A itself is free and healthy right now; reliability: /, near);
  }
  await c.close();
});

test("review: unreadable history reads differently from short history", async () => {
  const { findFreeRoom } = await import("../src/free-room.ts");
  const bad = await findFreeRoom(account, { near: "Huddle A", history: { error: "bad file" }, now: NOW });
  assert.match(bad.summary, /Reliability: not checked; the saved checks could not be read \(bad file\)\./);
  const short = await findFreeRoom(account, { near: "Huddle A", history: { checks: [] }, now: NOW });
  assert.match(short.summary, /Reliability: not checked; only 0 saved checks; 3 are needed/);
});

// Codex review of 32175bc (12/11): no line for the room, or a room the reliability line says was not checked.
test("review: a missing room line, or an unchecked recommended room, is said as reliability not checked", async () => {
  const { prompt } = await ready(history(false, false, false));
  assert.match(prompt, /If it gives no "itself is free" line for the room \(an error, more than one match, or the room is no longer free\), say its reliability was not checked, and if it is no longer free, say it is not ready after all\./);
  assert.match(prompt, /say the same if its "Reliability:" line says that room was not checked/);
});
