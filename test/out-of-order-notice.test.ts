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
    ["by its id", '"by its id"'],
    ["by its exact name", '"by its exact name"'],
    ["(Zoom gives no health)", '" (Zoom gives no health)"'],
    ["has no Zoom location", "has no Zoom location, so no"],
    ["matches more than one place", "matches more than one place ("],
    ["itself is free", "itself is ${"],
    ["that were read", '" that were read"'],
    ["Could not read the room list", "Could not read the room list"],
    ["Health is ", "Health is ${"],
    ["can be checked until it is back", "can be checked until it is back"],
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
  assert.match(text, /Since when: only from a time diagnose_room gives in the finding used under What is wrong/);
  assert.match(text, /Zoom last saw the room computer online at <time>/);
  assert.match(text, /Zoom shows this problem open since <time>/);
  assert.match(text, /Never write "last worked at", "working until" or "fine until"/);
  assert.match(text, /never work out a time from saved checks, problem streaks or reliability notes/);
  assert.match(text, /Copy the time exactly as diagnose_room gives it/);
  assert.match(text, /when the room last worked could not be checked/);
  assert.doesNotMatch(text, /Last worked:/, "no part is labelled as when it last worked");
  // No notice for a room that is fine, or that could not be read at all.
  assert.match(text, /no notice is needed/);
  assert.match(text, /could not check the room at all\), says "Zoom was too slow", returns any other error or fails, write no notice/);
  assert.match(text, /never say the room is fine/);
  // Free room: only a clean answer gives "no free room nearby".
  // Sonnet review of 03bac07: free room choice and its failure words.
  assert.match(text, /use the first one with no problem-history note and no "\(Zoom gives no health\)"/);
  assert.match(text, /without the times in the note/);
  assert.match(text, /A "Could not check:" line about seats does not stop you using a listed room/);
  assert.match(text, /says the room "has no Zoom location", says it "matches more than one place"/);
  assert.match(text, /write could not check for a free room/);
  assert.match(text, /Ignore any sentence it writes about the problem room itself \("itself is free"\)/);
  assert.match(text, /calendar not checked, so confirm it is free before moving/);
  // Wrong-room guard: only an id, exact name or same name goes on without asking.
  assert.match(text, /if it says it found the room "by its id", go on\. If it says "by its exact name", go on, unless it also says the room list "was not read in full"/);
  assert.doesNotMatch(text, /ignoring capitals and extra spaces, go on/, "no loose name comparison of the model's own");
  assert.match(text, /ask me to confirm before writing a notice/);
  assert.match(text, /"that were read", "could not be read" or "Could not read the room list"/);
  // Offline hides the rest; a bare health finding gives no cause.
  assert.match(text, /nothing else in the room can be checked until it is back/);
  assert.match(text, /Skip a "Health is \.\.\." finding/);
  assert.match(text, /use the room name diagnose_room gives/);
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
  const words = ["Zero", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve", "Thirteen", "Fourteen"];
  assert.match(section, new RegExp(`\\b${words[PROMPT_NAMES.length]} prompts show up`));
});
