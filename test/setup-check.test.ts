// New room setup check prompt (Claude pick, Muse confirmed 12/21): after an install, one room gets a pass or a to-do
// list. A pass is an all-clear, so it is given only when every item was read and fine; anything not read is a to-do
// marked could not be checked, never passed. Reads only (find_room, diagnose_room). The tests check the prompt's words
// against the tools' emitted words (comments left out) and that the demo campus gives both a pass and a to-do.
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
  readFileSync(new URL("../src/diagnose.ts", import.meta.url), "utf8")
    .split("\n")
    .filter((l) => !/^\s*(\/\/|\/\*|\*)/.test(l))
    .map((l) => l.replace(/\/\/.*$/, "").replace(/\/\*.*?\*\//g, ""))
    .join("\n");

test("room_setup_check is listed with one required room argument, demo disclosed only in demo", async () => {
  assert.ok((PROMPT_NAMES as readonly string[]).includes("room_setup_check"));
  const p = (await (await connect()).listPrompts()).prompts.find((x) => x.name === "room_setup_check");
  assert.ok(p, "listed");
  assert.equal(p!.title, "New room setup check");
  assert.deepEqual(p!.arguments?.map((a) => [a.name, a.required ?? false]), [["room", true]]);
  assert.match(p!.description ?? "", /demo data/);
  const real = (await (await connect("zoom")).listPrompts()).prompts.find((x) => x.name === "room_setup_check");
  assert.doesNotMatch(real!.description ?? "", /demo/);
});

test("room_setup_check carries the room, uses only find_room and diagnose_room, and quotes the tools' words", async () => {
  const text = textOf(await (await connect("zoom")).getPrompt({ name: "room_setup_check", arguments: { room: '  Huddle  "A" ' } }));
  const tools = [...new Set(namedTools(text))].sort();
  assert.deepEqual(tools, ["diagnose_room", "find_room"]);
  assert.match(text, /"Huddle \\"A\\""/, "one line, JSON-quoted");
  assert.match(text, /diagnose_room with the room's id \(find_room gives it as "\(id \.\.\.\)" after the name\) and attendees 1/);
  const src = toolSource();
  const emitted: [string, string][] = [
    ["No seats were read for", " No seats were read for ${room.name}"],
    [" seats ", " ${room.name} seats ${ownSize.seats}"],
    ["Firmware mismatch in this room:", '"Firmware mismatch in this room:"'],
    ["Devices:", '"Devices:"'],
    ["Could not check:", '"Could not check:"'],
    ["all clear for health and devices", '"all clear for health and devices, but not for this meeting size"'],
    ["Findings, worst first:", '"Findings, worst first:"'],
    ["\"not reported\"", "`${building}, floor not reported`"],
    ["could not be classed as up", "could not be classed as up"],
  ];
  for (const [w, out] of emitted) {
    assert.ok(text.includes(w), `prompt: ${w}`);
    assert.ok(src.includes(out), `tool output: ${out}`);
  }
  assert.doesNotMatch(text, /demo/i);
});

test("room_setup_check: a pass only when every item was read and fine; unread items are to-dos", async () => {
  const text = textOf(await (await connect()).getPrompt({ name: "room_setup_check", arguments: { room: "Huddle A" } }));
  const order = ["Listed with a place", "Online", "No open problems", "Every device online", "Firmware consistent", "Seats set"].map((h) => text.indexOf(h));
  assert.ok(order.every((i, k) => i > 0 && (k === 0 || i > order[k - 1]!)), `items in order: ${order}`);
  assert.match(text, /PASS only if every item above was read and is fine/);
  assert.match(text, /could not be checked, never as passed/);
  // Sonnet review of 6f384d9: no PASS with unread firmware, an open finding, a half-known place or unread details.
  assert.match(text, /A device with no firmware there, or a placeholder such as Unknown, means firmware could not be checked/);
  assert.match(text, /Consistent only when every device shows a firmware, there is no mismatch section and no such difference/);
  assert.match(text, /each finding in its "Findings, worst first:" list is a to-do/);
  assert.match(text, /A place that says "not reported"/);
  assert.match(text, /If it lists "Room details" under "Could not check:"/);
  assert.match(text, /"could not be classed as up", this could not be checked/);
  assert.match(text, /Ignore any free rooms, "too small" or meeting-size wording/);
  // Codex review of ba4a5d4: a found room is used; a partial list never says missing; details unread never become
  // to-dos; no status is unread, not failed; a same-type firmware difference Zoom cannot pin to a model is unread.
  assert.match(text, /If a line of its answer starts "Found ", use that room, even if it also names other matching rooms/);
  assert.match(text, /could not be found in the part that was read, not that it is missing/);
  // Sonnet review of 16442b8: find_room's none answer puts a partial list under "Could not check:"; a no-status device's
  // finding is unread, not a to-do.
  assert.match(text, /finds none and adds anything under "Could not check:" \(more pages, or rooms that could not be read\)/);
  assert.match(text, /except a finding for a device with "no status", which is could not be checked/);
  assert.match(text, /\(place, online, open problems, seats\) could not be checked; never turn them into to-dos/);
  assert.match(text, /"no status" or an unknown status could not be checked, not a failed device/);
  assert.match(text, /Two devices of the same type on different firmware with no mismatch section/);
  assert.match(text, /Change nothing/);
  assert.match(text, /Never say all clear/);
  assert.match(text, /demo mode/);
});

test("the demo campus gives both a passing seat reading and an unread one", async () => {
  const c = await connect();
  // find_room's one match says the id the prompt passes on (12/21).
  const found: any = await c.callTool({ name: "find_room", arguments: { name: "huddle a" } });
  assert.match(found.content[0].text, /Found Huddle A by its exact name \(id rm-004\): /);
  const seats: any = await c.callTool({ name: "diagnose_room", arguments: { roomId: "rm-004", attendees: 1 } });
  assert.match(seats.content[0].text, /Huddle A seats \d+, fits a meeting of 1/);
  const none: any = await c.callTool({ name: "diagnose_room", arguments: { roomId: "rm-015", attendees: 1 } });
  assert.match(none.content[0].text, /No seats were read for Café Meeting/);
  assert.match(seats.content[0].text, /all clear/);
});

test("the room argument is no longer than find_room accepts", async () => {
  const c = await connect();
  await assert.rejects(c.getPrompt({ name: "room_setup_check", arguments: { room: "x".repeat(101) } }));
  await c.getPrompt({ name: "room_setup_check", arguments: { room: "x".repeat(100) } });
});

test("README lists the setup check and counts the prompts right", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const section = readme.slice(readme.indexOf("## Ready-made prompts"), readme.indexOf("## Development"));
  const rows = [...section.matchAll(/^\| `([a-z_]+)` \|/gm)].map((m) => m[1]);
  assert.deepEqual(rows.sort(), [...PROMPT_NAMES].sort());
  assert.ok(rows.includes("room_setup_check"));
  const words = ["Zero", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve", "Thirteen", "Fourteen"];
  assert.match(section, new RegExp(`\\b${words[PROMPT_NAMES.length]} prompts show up`));
});
