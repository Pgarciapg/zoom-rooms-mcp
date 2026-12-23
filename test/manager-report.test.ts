// Manager status report prompt (Claude pick, Muse confirmed 12/21): a short, plain-language update on the rooms for a
// boss or facilities, from rooms_by_location and diagnose_rooms. Drafts text only; sends nothing; never calls
// what_changed, so no saved starting point moves. Repeat problems only as the tools already give them (per-room history
// tracking is the parked track-record item). The tests check the prompt's words against the tools' emitted words.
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
  ["diagnose-rooms.ts", "location-summary.ts"]
    .map((f) => readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8"))
    .join("\n")
    .split("\n")
    .filter((l) => !/^\s*(\/\/|\/\*|\*)/.test(l))
    .map((l) => l.replace(/\/\/.*$/, "").replace(/\/\*.*?\*\//g, ""))
    .join("\n");

test("manager_status_report is listed with a title and no arguments, demo disclosed only in demo", async () => {
  assert.ok((PROMPT_NAMES as readonly string[]).includes("manager_status_report"));
  const p = (await (await connect()).listPrompts()).prompts.find((x) => x.name === "manager_status_report");
  assert.ok(p, "listed");
  assert.equal(p!.title, "Manager status report");
  assert.ok(!p!.arguments?.length, "takes no arguments");
  assert.match(p!.description ?? "", /demo data/);
  assert.match(p!.description ?? "", /sends nothing/);
  const real = (await (await connect("zoom")).listPrompts()).prompts.find((x) => x.name === "manager_status_report");
  assert.doesNotMatch(real!.description ?? "", /demo/);
});

test("manager_status_report uses only real read tools, never what_changed, and quotes the tools' emitted words", async () => {
  const text = textOf(await (await connect("zoom")).getPrompt({ name: "manager_status_report" }));
  const tools = namedTools(text);
  for (const t of tools) assert.ok((TOOL_NAMES as readonly string[]).includes(t), `unknown tool ${t}`);
  assert.ok(tools.includes("rooms_by_location") && tools.includes("diagnose_rooms"));
  // what_changed is named once, only to forbid it, so no saved starting point moves.
  assert.equal(tools.filter((t) => t === "what_changed").length, 1);
  assert.match(text, /Do not call what_changed\./);
  const src = toolSource();
  const emitted: [string, string][] = [
    ["Repeat problems:", "`Repeat problems: ${plural(flagged"],
    ["Repeat problems: not", "`Repeat problems: not checked; ${"],
    ["Shared causes, worst first:", '"Shared causes, worst first:"'],
    ["Could not check:", '"Could not check:"'],
    ["not every room was read", '"Room list: not every room was read (Zoom has more pages'],
    ["not diagnosed in this call", '"more problem room")} not diagnosed in this call: ${'],
    ["could not be read", "`Repeat problems: not checked; the saved checks could not be read (${"],
    ["each problem looks local", ": each problem looks local, so work down the list.`"],
    ["in what could be read", "in what could be read, so work down the list.`"],
    ["check first", "; check first: "],
  ];
  for (const [w, out] of emitted) {
    assert.ok(text.includes(w), `prompt: ${w}`);
    assert.ok(src.includes(out), `tool output: ${out}`);
  }
  assert.doesNotMatch(text, /demo/i);
});

test("manager_status_report: plain words, sections in order, honest about what was not read", async () => {
  const text = textOf(await (await connect()).getPrompt({ name: "manager_status_report" }));
  const order = ["Overall:", "By building:", "Shared causes:", "Repeat problems:", "Needs attention first:", "Not checked:"].map((h) => text.indexOf(h));
  assert.ok(order.every((i, k) => i > 0 && (k === 0 || i > order[k - 1]!)), `headings in order: ${order}`);
  assert.match(text, /no device model names, firmware numbers, room ids or error codes/);
  assert.match(text, /never a count of your own/);
  assert.match(text, /Do not build a history of your own/);
  // Sonnet review of c6e4244: one-offs only on the tool's own words; a suggested check is never work under way; empty
  // headings are left out; counts from diagnose_rooms, a disagreement said.
  assert.match(text, /If it says "each problem looks local", say each problem looks like a one-off/);
  assert.match(text, /"in what could be read", say none was found in the rooms that could be read, not that they are one-offs/);
  assert.match(text, /never as work already under way/);
  assert.doesNotMatch(text, /Being fixed first|what is being done/);
  assert.match(text, /Leave out any heading the tools printed nothing for/);
  assert.match(text, /using diagnose_rooms' own count/);
  assert.match(text, /"more pages of rooms than were read"/);
  // Codex review of 75eb888: each tool's partial-list words, an unreadable history never called too short, rooms not
  // diagnosed are named, many gaps grouped.
  assert.match(text, /"not every room was read"/);
  assert.match(text, /"could not be read" means the history could not be read, never that there is too little of it/);
  assert.match(text, /"not diagnosed in this call"/);
  assert.match(text, /group them/);
  assert.match(text, /Do not send, post or email/);
  assert.match(text, /Never say all clear/);
  assert.match(text, /demo mode/);
});

test("README lists the manager report and counts the prompts right", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const section = readme.slice(readme.indexOf("## Ready-made prompts"), readme.indexOf("## Development"));
  const rows = [...section.matchAll(/^\| `([a-z_]+)` \|/gm)].map((m) => m[1]);
  assert.deepEqual(rows.sort(), [...PROMPT_NAMES].sort());
  assert.ok(rows.includes("manager_status_report"));
  assert.doesNotMatch(section, /things being fixed/);
  const words = ["Zero", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve", "Thirteen", "Fourteen"];
  assert.match(section, new RegExp(`\\b${words[PROMPT_NAMES.length]} prompts show up`));
});
