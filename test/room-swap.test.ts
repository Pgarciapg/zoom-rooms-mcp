// Meeting-day room swap note (Claude pick, Muse confirmed 12/23): for one problem room and a meeting size, a short
// paste-ready note naming one free room nearby that fits, read fresh. A room is named as fitting only when its seats
// were read and meet the meeting size (Muse condition); seats not read is could not check. Reads only; books nothing.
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
const NAME = "room_swap_note";

test("room_swap_note is listed with required room and attendees, demo disclosed only in demo", async () => {
  assert.ok((PROMPT_NAMES as readonly string[]).includes(NAME));
  const p = (await (await connect()).listPrompts()).prompts.find((x) => x.name === NAME);
  assert.ok(p, "listed");
  assert.equal(p!.title, "Meeting-day room swap");
  assert.deepEqual(p!.arguments?.map((a) => [a.name, a.required ?? false]), [["room", true], ["attendees", true]]);
  assert.match(p!.description ?? "", /demo data/);
  const real = (await (await connect("zoom")).listPrompts()).prompts.find((x) => x.name === NAME);
  assert.doesNotMatch(real!.description ?? "", /demo/);
});

test("room_swap_note quotes the room on one line, caps its length and takes a whole meeting size", async () => {
  const c = await connect("zoom");
  const text = textOf(await c.getPrompt({ name: NAME, arguments: { room: '  Room\n"212" ', attendees: " 8 " } }));
  assert.match(text, /Zoom Room "Room \\"212\\""/);
  assert.match(text, /min_seats set to 8/);
  await assert.rejects(c.getPrompt({ name: NAME, arguments: { room: "   ", attendees: "8" } }));
  await assert.rejects(c.getPrompt({ name: NAME, arguments: { room: "x".repeat(101), attendees: "8" } }));
  for (const bad of ["", "0", "2.5", "eight", "-3", "9999"]) await assert.rejects(c.getPrompt({ name: NAME, arguments: { room: "Lab", attendees: bad } }), bad);
});

test("room_swap_note uses only find_room, find_free_room and diagnose_room, quoting their words", async () => {
  const text = textOf(await (await connect("zoom")).getPrompt({ name: NAME, arguments: { room: "Conference 4B", attendees: "8" } }));
  // min_seats is find_free_room's own argument, not a tool.
  assert.deepEqual([...new Set(namedTools(text))].sort(), ["diagnose_room", "find_free_room", "find_room", "min_seats"]);
  const src = toolSource();
  const emitted: [string, string][] = [
    ["Found", "const intro = `Found ${pick.name}"],
    ["all clear", ': "all clear"}'],
    ["was not read in full", "was not read in full, so another room could match"],
    ["Could not check:", '"Could not check:"'],
    ["by its id", '"by its id"'],
    ["by its exact name", '"by its exact name"'],
    ["that were read", '" that were read"'],
    ["Could not read the room list", "Could not read the room list"],
    ["(Zoom room ", "(Zoom room ${"],
    ["capacity unknown, not counted as seating ", "capacity unknown, not counted as seating ${"],
    ["that was read seats at least ", "that was read seats ${seatsWords}"],
    ["is free and healthy", "is free and healthy${where} right now"],
    ["Not everything could be read", "Not everything could be read, so this may be incomplete."],
    ["with a Zoom id", '" with a Zoom id"'],
    ["all clear for health and devices, but not for this meeting size", "all clear for health and devices, but not for this meeting size"],
    ["no known capacity", "no known capacity, so"],
    ["has no Zoom location", "has no Zoom location, so no"],
    ["matches more than one place", "matches more than one place ("],
    ["fits a meeting of", '"fits" : "too small for"} a meeting of'],
    ["A meeting is running in it right now", "A meeting is running in it right now"],
  ];
  for (const [w, out] of emitted) {
    assert.ok(text.includes(w), `prompt: ${w}`);
    assert.ok(src.includes(out), `tool output: ${out}`);
  }
  assert.doesNotMatch(text, /demo/i);
});

test("room_swap_note: fits only on read seats, a fresh all-clear read, nothing booked", async () => {
  const text = textOf(await (await connect()).getPrompt({ name: NAME, arguments: { room: "Conference 4B", attendees: "8" } }));
  // Muse condition (12/23): a room fits only when its seats were read and meet the size.
  assert.match(text, /Only a line whose text starts "seats " is a room that fits/);
  assert.match(text, /never present it as a fit/);
  // Fresh read of the pick, with the meeting size.
  assert.match(text, /call diagnose_room with that room's id and attendees 8/);
  assert.match(text, /seats <n>, fits a meeting of 8/);
  assert.match(text, /try the next fitting room, at most 3 in all/);
  // None only on a clean answer.
  assert.match(text, /If no room passes, see whether find_free_room's answer is clean:/);
  // Codex review of a98122f: the seat-floor none form keeps the health point, never a bare "no free room seats 8".
  assert.match(text, /write that no room nearby that is free and healthy in Zoom right now seats 8/);
  assert.doesNotMatch(text, /write that no free room nearby seats 8/);
  // Sonnet review of e7d4181: the tool's own none-fits and none-free words; the all-clear line with its period.
  assert.match(text, /"that was read seats at least 8 " \(then "people" or "person"\)/);
  assert.match(text, /"No room is free and healthy in the same Zoom location" or "No other room is free and healthy in the same Zoom location", without "Not everything could be read" and without " with a Zoom id"/);
  assert.match(text, /followed by ": all clear\." with that period/);
  assert.match(text, /tell me how many fitting rooms were not read fresh/);
  assert.match(text, /In every other case, write could not check for a free room that fits/);
  // Note shape and honesty.
  assert.match(text, /calendar not checked, so confirm it is free before moving/);
  // Codex review of 705aca4: the note never says why the first room is out (it is not checked); same names told apart.
  assert.match(text, /give no reason for the move unless I gave one: this note does not check the first room/);
  assert.doesNotMatch(text, /has a problem(?!-history)/, "Codex review of 1723c65: the prompt never asserts the first room's problem");
  assert.match(text, /tell me \(not in the note\) that two rooms share that name and place/);
  assert.match(text, /share the picked room's name, add its place/);
  assert.match(text, /no device model names, firmware numbers, room ids or error codes/);
  assert.match(text, /Do not send, post or email it, and book nothing/);
  assert.match(text, /say the room lookup failed and why as it says it, never that no room matches/);
  assert.match(text, /Never say all clear/);
  assert.match(text, /demo mode/);
});
