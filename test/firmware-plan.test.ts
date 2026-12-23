// Firmware update plan prompt (Claude pick, Muse confirmed 12/22): diagnose_rooms' firmware groups as a plain plan:
// which rooms, which device, which firmware they run now, as Zoom lists it. No target or recommended version beyond
// what diagnose_rooms itself says; nothing unread is filled in. Reads only; changes and sends nothing.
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
const textOf = (r: { messages: { role: string; content: any }[] }) => r.messages[0]!.content.text as string;
const namedTools = (text: string) => [...text.matchAll(/\b[a-z]+(?:_[a-z]+)+\b/g)].map((m) => m[0]);
const NAME = "firmware_update_plan";

test("firmware_update_plan is listed with no arguments, demo disclosed only in demo", async () => {
  assert.ok((PROMPT_NAMES as readonly string[]).includes(NAME));
  const p = (await (await connect()).listPrompts()).prompts.find((x) => x.name === NAME);
  assert.equal(p!.title, "Firmware update plan");
  assert.deepEqual(p!.arguments ?? [], []);
  assert.match(p!.description ?? "", /demo data/);
  const real = (await (await connect("zoom")).listPrompts()).prompts.find((x) => x.name === NAME);
  assert.doesNotMatch(real!.description ?? "", /demo/);
});

test("firmware_update_plan uses only diagnose_rooms (and names diagnose_room for one room), quoting its words", async () => {
  const text = textOf(await (await connect("zoom")).getPrompt({ name: NAME }));
  assert.deepEqual([...new Set(namedTools(text))].sort(), ["diagnose_room", "diagnose_rooms"]);
  const src = readFileSync(new URL("../src/diagnose-rooms.ts", import.meta.url), "utf8");
  for (const [w, out] of [
    ["Shared causes, worst first:", '"Shared causes, worst first:"'],
    [", all on firmware ", ", all on firmware ${fw}"],
    [" on firmware ", " on firmware ${fs[0]!.firmware} across "],
    ["failing units run firmware", '"failing")} ${bad.length === 1 ? "runs" : "run"} firmware'],
    ["newer or older version", "whether a newer or older version fixes it"],
    ["working units run", '"working")} ${good.length === 1 ? "runs" : "run"} ${or(goodFw)}'],
    ["Could not check:", '"Could not check:"'],
    ["not diagnosed in this call", "not diagnosed in this call"],
    ["Could not be read:", '"Could not be read:"'],
    ["Diagnosed: ", "`Diagnosed: ${"],
  ]) {
    assert.ok(text.includes(w!), `prompt: ${w}`);
    assert.ok(src.includes(out!), `tool output: ${out}`);
  }
  assert.doesNotMatch(text, /demo/i);
});

test("firmware_update_plan: firmware only as listed, no target version, unread is could not check", async () => {
  const text = textOf(await (await connect()).getPrompt({ name: NAME }));
  // Muse conditions (12/22).
  assert.match(text, /Write each firmware exactly as diagnose_rooms gives it/);
  assert.match(text, /Never name a target, newer or recommended firmware version/);
  assert.match(text, /no version is proposed by this plan, and only shape C's working version is named, as what the working units run/);
  // Sonnet review of bffeb6d: per-shape rules.
  assert.match(text, /its "   - " lines give no firmware, so every room in it runs the title's version/);
  assert.match(text, /Do not repeat its Check line's "newer or older version" wording/);
  assert.match(text, /Rooms: the failing rooms only/);
  assert.match(text, /working, for comparison only/);
  assert.match(text, /never as a target or a newer version/);
  assert.match(text, /"Same model failing, firmware not shared"/);
  assert.match(text, /say the firmware differs only when two lines show different versions/);
  assert.match(text, /It is not an update item/);
  assert.match(text, /Never say a device needs updating unless diagnose_rooms groups it/);
  assert.match(text, /never as fine and never filled in/);
  assert.match(text, /no firmware pattern was found in what could be read/);
  assert.match(text, /never say the firmware is fine or up to date/);
  assert.match(text, /Change nothing and send nothing/);
  assert.match(text, /Never say all clear/);
  assert.match(text, /demo mode/);
});

test("README lists the firmware plan and counts the prompts right", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const section = readme.slice(readme.indexOf("## Ready-made prompts"), readme.indexOf("## Development"));
  const rows = [...section.matchAll(/^\| `([a-z_]+)` \|/gm)].map((m) => m[1]);
  assert.deepEqual(rows.sort(), [...PROMPT_NAMES].sort());
  const words = ["Zero", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve", "Thirteen", "Fourteen"];
  assert.match(section, new RegExp(`\\b${words[PROMPT_NAMES.length]} prompts show up`));
});
