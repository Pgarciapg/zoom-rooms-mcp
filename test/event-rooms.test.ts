// Event rooms check prompt (Claude pick, Muse confirmed 12/21): several named rooms for an all-hands or training day,
// each marked ready, not ready (with the reason and a free room nearby) or could not be checked, in one table. Ready
// only when fully read and fine; anything unread is could not be checked, never ready. Reads only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { DemoZoomRoomsClient } from "../src/client.ts";
import { createServer, TOOL_NAMES } from "../src/server.ts";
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

test("event_rooms_check is listed with one required rooms argument, demo disclosed only in demo", async () => {
  assert.ok((PROMPT_NAMES as readonly string[]).includes("event_rooms_check"));
  const p = (await (await connect()).listPrompts()).prompts.find((x) => x.name === "event_rooms_check");
  assert.ok(p, "listed");
  assert.equal(p!.title, "Event rooms check");
  assert.deepEqual(p!.arguments?.map((a) => [a.name, a.required ?? false]), [["rooms", true]]);
  assert.match(p!.description ?? "", /demo data/);
  const real = (await (await connect("zoom")).listPrompts()).prompts.find((x) => x.name === "event_rooms_check");
  assert.doesNotMatch(real!.description ?? "", /demo/);
});

test("event_rooms_check lists each named room once, quoted, and caps the list", async () => {
  const c = await connect("zoom");
  const text = textOf(await c.getPrompt({ name: "event_rooms_check", arguments: { rooms: ' Huddle A ,Conference 4B,, huddle a, Room "212" ' } }));
  assert.match(text, /these 3 rooms is ready: "Huddle A", "Conference 4B", "Room \\"212\\""/, "blanks and repeats (any case) dropped");
  await assert.rejects(c.getPrompt({ name: "event_rooms_check", arguments: { rooms: Array.from({ length: 11 }, (_, i) => `Room ${i}`).join(",") } }));
  await assert.rejects(c.getPrompt({ name: "event_rooms_check", arguments: { rooms: " , ," } }));
  await assert.rejects(c.getPrompt({ name: "event_rooms_check", arguments: { rooms: "x".repeat(101) } }));
  await assert.rejects(c.getPrompt({ name: "event_rooms_check", arguments: { rooms: ",".repeat(2000) } }), "raw text capped");
});

test("event_rooms_check uses only find_room, diagnose_room and find_free_room, quoting their words", async () => {
  const text = textOf(await (await connect("zoom")).getPrompt({ name: "event_rooms_check", arguments: { rooms: "Huddle A, Conference 4B" } }));
  assert.deepEqual([...new Set(namedTools(text))].sort(), ["diagnose_room", "find_free_room", "find_room"]);
  const src = toolSource();
  const emitted: [string, string][] = [
    ["Found", "const intro = `Found ${pick.name}"],
    ["all clear", ': "all clear"}'],
    ["was not read in full", "was not read in full, so another room could match"],
    ["Findings, worst first:", '"Findings, worst first:"'],
    ["Could not check:", '"Could not check:"'],
    ["(Zoom room ", "(Zoom room ${"],
  ];
  for (const [w, out] of emitted) {
    assert.ok(text.includes(w), `prompt: ${w}`);
    assert.ok(src.includes(out), `tool output: ${out}`);
  }
  assert.doesNotMatch(text, /demo/i);
});

test("event_rooms_check: ready only when fully read and fine, one table, nothing booked", async () => {
  const text = textOf(await (await connect()).getPrompt({ name: "event_rooms_check", arguments: { rooms: "Huddle A, Conference 4B" } }));
  assert.match(text, /Ready only if its first line is the room's name \(with its place in brackets, when Zoom gives one\) followed by ": all clear" \(not "This is not an all-clear"\) and nothing is listed under "Could not check:"/);
  assert.doesNotMatch(text, /"<room>: all clear"/);
  // Sonnet review of b75ee1f: a found room on a partial list may be the wrong one; "none free nearby" only on a clean
  // answer; a flagged free room keeps its note; one room named twice is checked once.
  assert.match(text, /"was not read in full" \(another room could match\)/);
  assert.match(text, /Write none free nearby only if it lists no rooms and says nothing could not be read/);
  assert.match(text, /write could not check nearby rooms and why/);
  assert.match(text, /passing on any problem-history note/);
  assert.match(text, /If two names lead to the same id, check the room once/);
  assert.match(text, /never as ready/);
  assert.match(text, /\| Room \| Result \| Why \| Free room nearby \|/);
  assert.match(text, /in a meeting right now does not make it not ready/);
  assert.match(text, /Book nothing/);
  assert.match(text, /calendar/);
  assert.match(text, /Never say all clear/);
  assert.match(text, /demo mode/);
});

test("README lists the event check and counts the prompts right", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const section = readme.slice(readme.indexOf("## Ready-made prompts"), readme.indexOf("## Development"));
  const rows = [...section.matchAll(/^\| `([a-z_]+)` \|/gm)].map((m) => m[1]);
  assert.deepEqual(rows.sort(), [...PROMPT_NAMES].sort());
  assert.ok(rows.includes("event_rooms_check"));
  const words = ["Zero", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve", "Thirteen", "Fourteen"];
  assert.match(section, new RegExp(`\\b${words[PROMPT_NAMES.length]} prompts show up`));
});

// Muse assignment 12/22 (Sonnet review of 03bac07): a part-name "Found" (find_room picks a lone substring match) must
// not be checked as the room asked for; it is could not check, naming the room it matched, so I can confirm or retry.
test("event_rooms_check: a part-name match is never checked as the room asked for", async () => {
  const text = textOf(await (await connect()).getPrompt({ name: "event_rooms_check", arguments: { rooms: "Lab, Conference 4B" } }));
  assert.match(text, /If it says "Found" a room "by its id", use that room's id/);
  assert.match(text, /"by its exact name", use its id too, unless it also says the room list "was not read in full"/);
  assert.match(text, /another room may share the name, give its id/);
  assert.match(text, /with neither phrase \(only part of a name matched\)/);
  assert.match(text, /\(Zoom now names it \.\.\.\)" note means the room was renamed: it is the same room/);
  assert.doesNotMatch(text, /ignoring capitals and extra spaces, use/, "no loose name comparison of the model's own");
  assert.match(text, /mark the room could not check: matched <the room it found>, confirm or give its exact name or id/);
  assert.match(text, /Do not diagnose a room you marked could not check/);
});

test("event_rooms_check: a seats line does not hide a listed free room; no location or several places is could not check", async () => {
  const text = textOf(await (await connect()).getPrompt({ name: "event_rooms_check", arguments: { rooms: "Huddle A" } }));
  assert.match(text, /a "Could not check:" line about seats does not stop you using a listed room/);
  assert.match(text, /says the room "has no Zoom location", says it "matches more than one place"/);
  assert.match(text, /Ignore any sentence it writes about the not-ready room itself \("itself is free"\)/);
});

