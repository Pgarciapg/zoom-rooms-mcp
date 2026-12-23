// Fix hand-back summary prompt (Claude pick, Muse confirmed 12/23): the follow-up to the out-of-order notice. One room
// as a short paste-ready notice that it works again, only on a current all-clear read with nothing unread, and the
// "works again" wording only when what_changed (run with save false) shows that room recovering from a problem (Muse
// condition). Reads only; sends and books nothing; moves no saved starting point.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { DemoZoomRoomsClient } from "../src/client.ts";
import { createServer } from "../src/server.ts";
import { PROMPT_NAMES } from "../src/prompts.ts";

const connect = async (source: "demo" | "zoom" = "demo") => {
  const server = createServer({ client: new DemoZoomRoomsClient(), source });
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
const toolSource = () =>
  ["diagnose.ts", "find-room.ts"]
    .map((f) => readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8"))
    .join("\n")
    .split("\n")
    .filter((l) => !/^\s*(\/\/|\/\*|\*)/.test(l))
    .map((l) => l.replace(/\/\/.*$/, "").replace(/\/\*.*?\*\//g, ""))
    .join("\n");
const NAME = "room_handback_summary";

test("room_handback_summary is listed with one required room argument, demo disclosed only in demo", async () => {
  assert.ok((PROMPT_NAMES as readonly string[]).includes(NAME));
  const p = (await (await connect()).listPrompts()).prompts.find((x) => x.name === NAME);
  assert.ok(p, "listed");
  assert.equal(p!.title, "Fix hand-back summary");
  assert.deepEqual(p!.arguments?.map((a) => [a.name, a.required ?? false]), [["room", true]]);
  assert.match(p!.description ?? "", /demo data/);
  const real = (await (await connect("zoom")).listPrompts()).prompts.find((x) => x.name === NAME);
  assert.doesNotMatch(real!.description ?? "", /demo/);
});

test("room_handback_summary quotes the room on one line and caps its length", async () => {
  const c = await connect("zoom");
  const text = textOf(await c.getPrompt({ name: NAME, arguments: { room: '  Room\n"212" ' } }));
  assert.match(text, /Zoom Room "Room \\"212\\""/);
  await assert.rejects(c.getPrompt({ name: NAME, arguments: { room: "   " } }));
  await assert.rejects(c.getPrompt({ name: NAME, arguments: { room: "x".repeat(101) } }));
});

test("room_handback_summary uses only find_room and diagnose_room, quoting their words", async () => {
  const text = textOf(await (await connect("zoom")).getPrompt({ name: NAME, arguments: { room: "Conference 4B" } }));
  assert.deepEqual([...new Set(namedTools(text))].sort(), ["diagnose_room", "find_room"]);
  const src = toolSource();
  const emitted: [string, string][] = [
    ["Found", "const intro = `Found ${pick.name}"],
    ["all clear", ': "all clear"}'],
    ["was not read in full", "was not read in full, so another room could match"],
    ["Findings, worst first:", '"Findings, worst first:"'],
    ["Could not check:", '"Could not check:"'],
    ["Devices:", '"Devices:"'],
    ["Check:", "`   Check: ${f.check}`"],
    ["Health is ", "Health is ${room.health}, the room computer is ${room.status}"],
    ["no problems found in what could be read", "no problems found in what could be read, but not everything could be checked"],
    ["Firmware mismatch in this room:", '"Firmware mismatch in this room:"'],
    ["by its id", '"by its id"'],
    ["by its exact name", '"by its exact name"'],
    ["that were read", '" that were read"'],
    ["Could not read the room list", "Could not read the room list"],
  ];
  for (const [w, out] of emitted) {
    assert.ok(text.includes(w), `prompt: ${w}`);
    assert.ok(src.includes(out), `tool output: ${out}`);
  }
  assert.doesNotMatch(text, /demo/i);
});

test("room_handback_summary: fixed only on a clean all-clear, fine only from what was read, nothing sent", async () => {
  const text = textOf(await (await connect()).getPrompt({ name: NAME, arguments: { room: "Conference 4B" } }));
  // Muse condition (12/23): no fixed claim unless the room reads all clear.
  assert.match(text, /followed by ": all clear" and nothing is listed under "Could not check:"/);
  assert.match(text, /Never write "fixed", "resolved", "all good" or "ready to close" unless/);
  assert.match(text, /This is not an all-clear/);
  assert.match(text, /could not check the room at all, write no summary/);
  // Three parts, each only from diagnose_room's own lines.
  assert.match(text, /Reads fine now:/);
  assert.match(text, /Still a problem:/);
  assert.match(text, /Could not read:/);
  assert.match(text, /only devices its "Devices:" list gives as Online/);
  assert.match(text, /Never call a device or part fine that diagnose_room does not list as online/);
  assert.match(text, /its "Check:" line as the next step to try, never as work done/);
  assert.match(text, /mixed firmware/);
  // Plain words, nothing sent.
  assert.match(text, /no firmware numbers, room ids or error codes/);
  assert.match(text, /Do not send, post or email it/);
  assert.match(text, /Never say all clear/);
  assert.match(text, /demo mode/);
});
