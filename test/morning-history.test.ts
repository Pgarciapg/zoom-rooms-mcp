// Morning room check, brought current (Muse assignment, 12/11): the prompt leads with repeat problems and recovered
// rooms from the saved check history, ahead of its existing sections; a morning with neither keeps the old wording. A
// prompt only steers the tools, so these tests check two things: the prompt names the exact words the tools use, and
// the tools say (or do not say) those words on a morning with a repeat problem, a recovery, or neither.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { ZoomRoomsClient } from "../src/client.ts";
import { MemorySnapshotStore, nextSnapshot, type Reading, type Snapshot } from "../src/changes.ts";
import { createServer } from "../src/server.ts";

const NOW = Date.parse("2026-12-11T14:00:00Z");
const H = 3_600_000;
type State = [string, string];
const OK: State = ["Available", "Healthy"];
const OFF: State = ["Offline", "Critical"];

const account = (now: State): ZoomRoomsClient => ({
  listRooms: async () => ({ rooms: [{ id: "a", name: "Boardroom", status: now[0], health: now[1] }, { id: "z", name: "Zen", status: "Available", health: "Healthy" }] }),
  getRoom: async (id) => ({ id, issues: [] }),
  getRoomDevices: async () => ({ devices: [{ name: "Controller", device_type: "Controller", status: "Online" }] }),
});
const history = (...steps: State[]): Snapshot => {
  let snap: Snapshot | null = null;
  steps.forEach(([s, h], i) => {
    const reading: Reading = { rooms: new Map([["a", { name: "Boardroom", status: s, health: h }], ["z", { name: "Zen", status: "Available", health: "Healthy" }]]), details: new Map(), fullList: true, couldNotCheck: [], skippedDetail: [] };
    snap = nextSnapshot(reading, snap, "acct", NOW - (steps.length - i) * H);
  });
  return snap!;
};
// The morning's two tool calls, in the prompt's order.
const morning = async (now: State, saved: Snapshot) => {
  const server = createServer({ client: account(now), source: "zoom", cardHtml: null, snapshots: new MemorySnapshotStore(saved), account: "acct", now: () => NOW });
  const c = new Client({ name: "t", version: "0" });
  const [x, y] = InMemoryTransport.createLinkedPair();
  await Promise.all([c.connect(x), server.connect(y)]);
  const prompt = (await c.getPrompt({ name: "morning_room_check" })).messages[0]!.content as { text: string };
  const attention = ((await c.callTool({ name: "get_rooms_needing_attention", arguments: {} })) as any).content[0].text as string;
  const changed = ((await c.callTool({ name: "what_changed", arguments: {} })) as any).content[0].text as string;
  await c.close();
  return { prompt: prompt.text, both: `${attention}\n${changed}` };
};
// The exact words the prompt tells the assistant to look for.
const REPEAT = "Now a repeat problem";
const RECOVERED = "Recovered:";
const STREAK = /Problem streak: a problem in each of the last ([3-9]|\d{2,}) saved checks/;

test("the prompt leads with repeat problems and recoveries, by the tools' own words, before the existing sections", async () => {
  const { prompt } = await morning(OK, history(OK, OK, OK));
  const lead = prompt.indexOf("Start the answer with repeat problems and recovered rooms");
  assert.ok(lead > 0, prompt);
  assert.ok(lead < prompt.indexOf("Lead the rest with how many rooms need attention"), "history first, then the attention count");
  for (const words of [`"${REPEAT}"`, `"Recovered"`, `"Problem streak"`]) assert.ok(prompt.includes(words), words);
  assert.match(prompt, /If neither tool reports any, leave this part out and say nothing about it/);
  // Both tools are called before the answer is written, attention first (it reads the saved checks before
  // what_changed saves today's).
  assert.match(prompt, /First call get_rooms_needing_attention, then call what_changed \(this saves today's check/);
});

test("a morning with a repeat problem: the tools say it in the words the prompt names", async () => {
  const { both } = await morning(OFF, history(OK, OFF, OFF));
  assert.ok(both.includes(REPEAT), both);
  assert.ok(!both.includes(RECOVERED));
  // A room already past 3: its streak label carries it.
  const long = await morning(OFF, history(OFF, OFF, OFF));
  assert.match(long.both, STREAK);
});

test("a morning with a recovery: the tools say it in the words the prompt names", async () => {
  const { both } = await morning(OK, history(OFF, OFF, OFF));
  assert.ok(both.includes(RECOVERED), both);
  assert.ok(!both.includes(REPEAT));
});

test("a morning with neither: none of those words, so the prompt's lead part is left out", async () => {
  const { both } = await morning(OK, history(OK, OK, OK));
  assert.ok(!both.includes(REPEAT) && !both.includes(RECOVERED) && !STREAK.test(both), both);
});

// Sonnet review of 1569b21 (12/11).
test("review: unreadable history is said, never read as no repeats; a room is not described twice", async () => {
  const { prompt } = await morning(OK, history(OK, OK, OK));
  assert.match(prompt, /if get_rooms_needing_attention says its problem streaks could not be read, or what_changed failed or lists rooms it could not compare, say the repeat and recovery history was not fully checked/);
  assert.match(prompt, /Use its own count of rooms that need attention, never a count of your own; a room already named in step 0 is not described again: give only its next step, and none for a room what_changed calls "Recovered" \(it read the room later\)\./);
  // Codex review of 4ae49e4: a room in both groups, and rooms past the detail limit.
  assert.match(prompt, /if one room shows up as both, use what_changed, which read it later/);
  assert.match(prompt, /not read in detail, name them and say they were not read in detail rather than giving a next step/);
  // The words the prompt keys on for unreadable history are the attention tool's own.
  const { roomsNeedingAttention } = await import("../src/attention.ts");
  const a = await roomsNeedingAttention(account(OFF), undefined, NOW, { history: { error: "bad file" } });
  assert.match(a.summary, /Problem streaks: not shown; the saved checks could not be read/);
});
