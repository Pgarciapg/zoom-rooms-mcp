// End-of-shift handoff prompt (Claude pick, Muse OK, 12/21): a note for the next person on shift. It steers
// get_rooms_needing_attention and what_changed with save false, so the saved starting point is not moved and the next
// morning check still covers the whole day. A prompt only steers tools, so the tests check its words against the
// tools' own words, and that what_changed with save false really leaves the starting point where it was.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { DemoZoomRoomsClient, type ZoomRoomsClient } from "../src/client.ts";
import { MemorySnapshotStore } from "../src/changes.ts";
import { createServer, TOOL_NAMES } from "../src/server.ts";
import { PROMPT_NAMES } from "../src/prompts.ts";

const connect = async (source: "demo" | "zoom" = "demo", client: ZoomRoomsClient = new DemoZoomRoomsClient(), extra: Record<string, unknown> = {}) => {
  const server = createServer({ client, source, ...extra } as any);
  const c = new Client({ name: "t", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([c.connect(a), server.connect(b)]);
  return c;
};
const textOf = (r: { messages: { role: string; content: any }[] }) => {
  assert.equal(r.messages.length, 1);
  assert.equal(r.messages[0]!.role, "user");
  return r.messages[0]!.content.text as string;
};
const namedTools = (text: string) => [...text.matchAll(/\b[a-z]+(?:_[a-z]+)+\b/g)].map((m) => m[0]);

test("shift_handoff is listed with a title and no arguments, demo disclosed only in demo", async () => {
  assert.ok((PROMPT_NAMES as readonly string[]).includes("shift_handoff"));
  const demo = (await (await connect()).listPrompts()).prompts.find((p) => p.name === "shift_handoff");
  assert.ok(demo, "listed");
  assert.equal(demo!.title, "End-of-shift handoff");
  assert.ok(!demo!.arguments?.length, "takes no arguments");
  assert.match(demo!.description ?? "", /demo data/);
  const real = (await (await connect("zoom")).listPrompts()).prompts.find((p) => p.name === "shift_handoff");
  assert.doesNotMatch(real!.description ?? "", /demo/);
});

test("shift_handoff names only real tools and compares without moving the starting point", async () => {
  const text = textOf(await (await connect()).getPrompt({ name: "shift_handoff" }));
  const tools = namedTools(text);
  assert.ok(tools.includes("get_rooms_needing_attention"));
  assert.ok(tools.includes("what_changed"));
  for (const t of tools) assert.ok((TOOL_NAMES as readonly string[]).includes(t), `unknown tool ${t}`);
  assert.match(text, /what_changed with save set to false/);
  assert.match(text, /does not move the saved starting point/);
  assert.doesNotMatch(text, /saves today's check as the new starting point/);
  assert.match(text, /demo mode/);
});

test("shift_handoff: still open first, then changes, then what was not read, then one first step", async () => {
  const text = textOf(await (await connect("zoom")).getPrompt({ name: "shift_handoff" }));
  // The tools' own words, so the model can find them in the tool output.
  // Each quoted phrase must be in the prompt and in the tools' own source text, so a reworded tool fails this test.
  // Comment lines are dropped, so a phrase kept only in a comment never counts as tool output (Codex review of 3855ec5).
  const src = ["attention.ts", "changes.ts"]
    .map((f) => readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8"))
    .join("\n")
    .split("\n")
    .filter((l) => !/^\s*(\/\/|\/\*|\*)/.test(l))
    .map((l) => l.replace(/\/\/.*$/, ""))
    .join("\n");
  // The tool side is matched as it is emitted (the start of an output string), never a code comment.
  const emitted: [string, string][] = [
    ["Now a repeat problem", "`Now a repeat problem:"],
    ["Problem streak", "`   Problem streak:"],
    ["Recovered", "`Recovered: the room list"],
    ["Back online", "`Back online (now"],
    ["not read in detail", "} not read in detail: ${"],
    ["Could not read the room list", "`Could not read the room list: ${"],
    ["more pages of rooms than were read", "\"Room list: Zoom has more pages of rooms than were read.\""],
  ];
  for (const [w, out] of emitted) {
    assert.ok(text.includes(w), `prompt: ${w}`);
    assert.ok(src.includes(out), `tool output: ${out}`);
  }
  // Codex review of c999aaa: no promise to cover the whole shift, no open-and-fixed room, back online is not fixed.
  assert.doesNotMatch(text, /covers this whole shift/);
  assert.match(text, /compares two moments/);
  assert.match(text, /mark it "recovered at the second read" \(what_changed's later reading wins\)/);
  assert.match(text, /the not-fixed rule below does not apply to it/);
  assert.match(text, /say which came back \(the room computer, or the named device\) and that the room is not fixed/);
  assert.match(text, /said as what get_rooms_needing_attention read at the start of this handoff/);
  // Sonnet review of f0fe67f: "Back online" follows one rule only (not called back up and fine in step 1).
  assert.doesNotMatch(text, /"Back online" or "Recovered", keep the room here/);
  assert.match(text, /"Back online", keep the room here and follow the "Back online" rule/);
  assert.match(text, /a device line saying "back online" means only that device is/);
  assert.match(text, /unless a check in between saves one/);
  const open = text.indexOf("Still open");
  const changed = text.indexOf("Changed since");
  const notRead = text.indexOf("Not checked");
  const first = text.indexOf("First thing for the next shift");
  assert.ok(open > 0 && open < changed && changed < notRead && notRead < first, "sections in order");
  // Counts and honesty, as in the morning check.
  assert.match(text, /own count of rooms that need attention, never a count of your own/);
  assert.match(text, /or the tool failed, say the open rooms were not checked/);
  assert.match(text, /no starting point was saved/);
  assert.match(text, /first check, there is nothing to compare yet/);
  assert.match(text, /Never say all clear/);
  assert.doesNotMatch(text, /demo/i);
});

test("what_changed with save false leaves the starting point for the next check", async () => {
  const rooms: any[] = [{ id: "b", name: "Boardroom", status: "Available", health: "Healthy" }];
  const client: ZoomRoomsClient = {
    listRooms: async () => ({ rooms, next_page_token: "" }),
    getRoom: async (id) => ({ ...rooms.find((r) => r.id === id), issues: [] }),
    getRoomDevices: async () => ({ devices: [{ name: "Controller", device_type: "Controller", status: "Online" }] }),
  } as ZoomRoomsClient;
  let t = Date.parse("2026-12-21T14:00:00Z");
  const c = await connect("zoom", client, { cardHtml: null, snapshots: new MemorySnapshotStore(), account: "a", now: () => t });
  const call = async (args: Record<string, unknown>) => ((await c.callTool({ name: "what_changed", arguments: args })) as any).content[0].text as string;
  await call({}); // morning: the starting point
  t += 8 * 3_600_000;
  rooms[0].status = "Offline";
  assert.match(await call({ save: false }), /Went offline/); // the handoff
  t += 14 * 3_600_000;
  assert.match(await call({}), /Went offline/, "next morning still sees the change the handoff reported");
});

test("README lists every ready-made prompt and counts them right", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  assert.doesNotMatch(readme, /covers the whole day/);
  const section = readme.slice(readme.indexOf("## Ready-made prompts"), readme.indexOf("## Development"));
  const rows = [...section.matchAll(/^\| `([a-z_]+)` \|/gm)].map((m) => m[1]);
  assert.deepEqual(rows.sort(), [...PROMPT_NAMES].sort());
  const words = ["Zero", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve", "Thirteen", "Fourteen"];
  assert.match(section, new RegExp(`\\b${words[PROMPT_NAMES.length]} prompts show up`));
});

// Sonnet review of b7cf66c: a Back online line with a caveat is never said as recovered in the handoff or morning check.
test("handoff and morning check: a Back online line that goes on not fixed or not confirmed fixed is not a recovery", async () => {
  const server = createServer({ client: new DemoZoomRoomsClient(), source: "zoom", cardHtml: null, snapshots: new MemorySnapshotStore(), account: "fake" } as any);
  const c = new Client({ name: "t", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([c.connect(a), server.connect(b)]);
  const { prompts } = await c.listPrompts();
  const get = async (name: string) => {
    const p = prompts.find((x) => x.name === name)!;
    const args = Object.fromEntries((p.arguments ?? []).filter((x) => x.required).map((x) => [x.name, "Building 1"]));
    const r: any = await c.getPrompt({ name, arguments: args });
    return r.messages.map((m: any) => m.content.text).join("\n") as string;
  };
  // Codex review of 101144c: caveated lines are their own group after what recovered, never inside it.
  const handoff = await get("shift_handoff");
  const recovered = handoff.match(/then what recovered \((.*?)\), then what came back but is not fixed or not confirmed fixed \(/)?.[1];
  assert.ok(recovered, "the handoff has a recovered group then a not-fixed group");
  assert.match(recovered!, /"Back online" on a line with nothing after its closing bracket but the full stop/);
  assert.doesNotMatch(recovered!, /not confirmed fixed/);
  assert.match(handoff, /then what came back but is not fixed or not confirmed fixed \(every "Back online \(now " or "Health better: " line that goes on "; not fixed: " or "; not confirmed fixed: ": never among what recovered;/);
  const morning = await get("morning_room_check");
  assert.match(morning, /then what recovered, then what came back but is not fixed or not confirmed fixed \(every "Back online \(now " or "Health better: " line that goes on "; not fixed: " or "; not confirmed fixed: ": never among what recovered;/);
});
