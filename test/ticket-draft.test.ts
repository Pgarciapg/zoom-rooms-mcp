// Support ticket draft prompt (Claude pick, Muse confirmed 12/21): one named problem room becomes a ready-to-paste
// ticket for a helpdesk or hardware vendor. It drafts text only; nothing is sent or filed. A prompt only steers tools,
// so the tests check its words against the tools' own emitted words (comments left out), and the demo campus shows
// diagnose_room gives every part the ticket asks for.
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
  ["diagnose.ts", "same-elsewhere.ts"]
    .map((f) => readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8"))
    .join("\n")
    .split("\n")
    .filter((l) => !/^\s*(\/\/|\/\*|\*)/.test(l))
    .map((l) => l.replace(/\/\/.*$/, "").replace(/\/\*.*?\*\//g, ""))
    .join("\n");

test("support_ticket_draft is listed with one required room argument, demo disclosed only in demo", async () => {
  assert.ok((PROMPT_NAMES as readonly string[]).includes("support_ticket_draft"));
  const p = (await (await connect()).listPrompts()).prompts.find((x) => x.name === "support_ticket_draft");
  assert.ok(p, "listed");
  assert.equal(p!.title, "Support ticket draft");
  assert.deepEqual(p!.arguments?.map((a) => [a.name, a.required ?? false]), [["room", true]]);
  assert.match(p!.description ?? "", /demo data/);
  assert.match(p!.description ?? "", /sends or files nothing/);
  const real = (await (await connect("zoom")).listPrompts()).prompts.find((x) => x.name === "support_ticket_draft");
  assert.doesNotMatch(real!.description ?? "", /demo/);
});

test("support_ticket_draft carries the room, names only real tools, and quotes the tools' emitted words", async () => {
  const text = textOf(await (await connect("zoom")).getPrompt({ name: "support_ticket_draft", arguments: { room: '  Conference  "4B" ' } }));
  // next_page_token and total_records are the list's own fields (ticket harness 12/29), not tools.
  const tools = namedTools(text).filter((x) => x !== "next_page_token" && x !== "total_records");
  for (const t of tools) assert.ok((TOOL_NAMES as readonly string[]).includes(t), `unknown tool ${t}`);
  assert.ok(tools.includes("list_zoom_rooms") && tools.includes("diagnose_room"));
  assert.match(text, /"Conference \\"4B\\""/, "one line, JSON-quoted");
  assert.match(text, /ask me which room/);
  const src = toolSource();
  const emitted: [string, string][] = [
    ["Findings, worst first", '"Findings, worst first:"'],
    ["Devices:", '"Devices:"'],
    [", firmware ", "`, firmware ${"],
    ["Same problem elsewhere", "`Same problem elsewhere: ${"],
    ["Could not check:", '"Could not check:"'],
    ["Online, Connected, Available or In use", "const OK_DEVICE = /^(online|connected|available|in ?use)$/i;"],
    ["Firmware mismatch in this room:", '"Firmware mismatch in this room:"'],
    ["\"Check:\" lines", "`   Check: ${"],
  ];
  for (const [w, out] of emitted) {
    assert.ok(text.includes(w), `prompt: ${w}`);
    assert.ok(src.includes(out), `tool output: ${out}`);
  }
  assert.doesNotMatch(text, /demo/i);
});

test("support_ticket_draft: ticket parts in order, no guessed model or firmware, nothing sent", async () => {
  const text = textOf(await (await connect()).getPrompt({ name: "support_ticket_draft", arguments: { room: "Conference 4B" } }));
  const order = ["Subject:", "Room:", "What is wrong:", "Failing devices:", "Other rooms:", "Already checked:", "Not read:"].map((h) => text.indexOf(h));
  assert.ok(order.every((i, k) => i > 0 && (k === 0 || i > order[k - 1]!)), `headings in order: ${order}`);
  assert.match(text, /firmware not listed/);
  assert.match(text, /never guess a model/);
  assert.match(text, /Do not send, file or post/);
  assert.match(text, /no problem to report/, "a healthy room gets no ticket");
  // Sonnet review of 425f60f: nothing found but something unread is never drafted as a fault.
  assert.match(text, /no findings but lists something under "Could not check:", draft no fault/);
  assert.match(text, /status could not be read" that claims no fault/);
  assert.match(text, /a placeholder such as Unknown or N\/A, write firmware not listed/);
  assert.match(text, /"no status" or an unknown status counts as not online/);
  assert.match(text, /"Firmware mismatch in this room:" section/);
  // Codex review of 7e5523f: the working statuses match diagnose_room's, the status source is never overclaimed, the
  // place note is not dropped.
  assert.match(text, /\(Online, Connected, Available or In use, ignoring capitals and spaces, so InUse is working too\)/);
  assert.doesNotMatch(text, /room list and device list at the time/);
  assert.match(text, /note it gives at the end about place names/);
  assert.match(text, /Never say all clear/);
  assert.match(text, /demo mode/);
});

test("the demo campus gives every part the ticket asks for", async () => {
  const c = await connect();
  const r: any = await c.callTool({ name: "diagnose_room", arguments: { roomId: "rm-001" } });
  const out = r.content[0].text as string;
  for (const part of ["Findings, worst first:", "Devices:", ", firmware ", "Same problem elsewhere:"]) assert.ok(out.includes(part), part);
});

test("README lists the ticket prompt and counts the prompts right", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const section = readme.slice(readme.indexOf("## Ready-made prompts"), readme.indexOf("## Development"));
  const rows = [...section.matchAll(/^\| `([a-z_]+)` \|/gm)].map((m) => m[1]);
  assert.deepEqual(rows.sort(), [...PROMPT_NAMES].sort());
  assert.ok(rows.includes("support_ticket_draft"));
  const words = ["Zero", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve", "Thirteen", "Fourteen"];
  assert.match(section, new RegExp(`\\b${words[PROMPT_NAMES.length]} prompts show up`));
});
