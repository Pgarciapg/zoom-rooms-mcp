// Out-of-order notice prompt (Claude pick, Muse confirmed 12/22): for one problem room, a short paste-ready notice for
// the people who booked it: what is wrong in plain words, a free room nearby to use instead, and when it last worked
// only when diagnose_room gives a time for it. Reads only; sends and books nothing.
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
  ["diagnose.ts", "find-room.ts", "free-room.ts"]
    .map((f) => readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8"))
    .join("\n")
    .split("\n")
    .filter((l) => !/^\s*(\/\/|\/\*|\*)/.test(l))
    .map((l) => l.replace(/\/\/.*$/, "").replace(/\/\*.*?\*\//g, ""))
    .join("\n");
const NAME = "room_out_of_order_notice";

test("room_out_of_order_notice is listed with one required room argument, demo disclosed only in demo", async () => {
  assert.ok((PROMPT_NAMES as readonly string[]).includes(NAME));
  const p = (await (await connect()).listPrompts()).prompts.find((x) => x.name === NAME);
  assert.ok(p, "listed");
  assert.equal(p!.title, "Out-of-order notice");
  assert.deepEqual(p!.arguments?.map((a) => [a.name, a.required ?? false]), [["room", true]]);
  assert.match(p!.description ?? "", /demo data/);
  const real = (await (await connect("zoom")).listPrompts()).prompts.find((x) => x.name === NAME);
  assert.doesNotMatch(real!.description ?? "", /demo/);
});

test("room_out_of_order_notice quotes the room on one line and caps its length", async () => {
  const c = await connect("zoom");
  const text = textOf(await c.getPrompt({ name: NAME, arguments: { room: '  Room\n"212" ' } }));
  assert.match(text, /Zoom Room "Room \\"212\\""/);
  await assert.rejects(c.getPrompt({ name: NAME, arguments: { room: "   " } }));
  await assert.rejects(c.getPrompt({ name: NAME, arguments: { room: "x".repeat(101) } }));
});

test("room_out_of_order_notice uses only find_room, diagnose_room and find_free_room, quoting their words", async () => {
  const text = textOf(await (await connect("zoom")).getPrompt({ name: NAME, arguments: { room: "Conference 4B" } }));
  assert.deepEqual([...new Set(namedTools(text))].sort(), ["diagnose_room", "find_free_room", "find_room"]);
  const src = toolSource();
  const emitted: [string, string][] = [
    ["Found", "const intro = `Found ${pick.name}"],
    ["all clear", ': "all clear"}'],
    ["was not read in full", "was not read in full, so another room could match"],
    ["Findings, worst first:", '"Findings, worst first:"'],
    ["Could not check:", '"Could not check:"'],
    ["(Zoom room ", "(Zoom room ${"],
    ["(last online ", "(last online ${"],
    ["since ", "since ${"],
  ];
  for (const [w, out] of emitted) {
    assert.ok(text.includes(w), `prompt: ${w}`);
    assert.ok(src.includes(out), `tool output: ${out}`);
  }
  assert.doesNotMatch(text, /demo/i);
});

test("room_out_of_order_notice: last worked only from a time the tool gives, plain words, nothing sent or booked", async () => {
  const text = textOf(await (await connect()).getPrompt({ name: NAME, arguments: { room: "Conference 4B" } }));
  // Muse condition (12/22): the last-worked line is stated only when the data supports it, never implied.
  assert.match(text, /Last worked: only from a time diagnose_room gives/);
  assert.match(text, /when the room last worked could not be checked/);
  assert.match(text, /Never work out a time from saved checks, problem streaks or reliability notes/);
  // No notice for a room that is fine, or that could not be read at all.
  assert.match(text, /no notice is needed/);
  assert.match(text, /could not check the room at all, write no notice/);
  assert.match(text, /never say the room is fine/);
  // Free room: only a clean answer gives "no free room nearby".
  assert.match(text, /Write no free room nearby only if it lists no rooms and says nothing could not be read/);
  assert.match(text, /could not check for a free room nearby/);
  assert.match(text, /passing on any problem-history note/);
  // Partial list: the found room may be the wrong one.
  assert.match(text, /"was not read in full" \(another room could match\)/);
  // Plain words for people who booked the room.
  assert.match(text, /no device model names, firmware numbers, room ids or error codes/);
  assert.match(text, /Do not send, post or email it, and book nothing/);
  assert.match(text, /calendar/);
  assert.match(text, /Never say all clear/);
  assert.match(text, /demo mode/);
});

test("README lists the out-of-order notice and counts the prompts right", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const section = readme.slice(readme.indexOf("## Ready-made prompts"), readme.indexOf("## Development"));
  const rows = [...section.matchAll(/^\| `([a-z_]+)` \|/gm)].map((m) => m[1]);
  assert.deepEqual(rows.sort(), [...PROMPT_NAMES].sort());
  assert.ok(rows.includes(NAME));
  const words = ["Zero", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine"];
  assert.match(section, new RegExp(`\\b${words[PROMPT_NAMES.length]} prompts show up`));
});
