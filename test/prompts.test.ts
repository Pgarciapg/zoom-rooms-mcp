import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { DemoZoomRoomsClient } from "../src/client.ts";
import { createServer, TOOL_NAMES } from "../src/server.ts";
import { PROMPT_NAMES } from "../src/prompts.ts";

const connect = async (source: "demo" | "zoom" = "demo") => {
  const server = createServer({ client: new DemoZoomRoomsClient(), source });
  const client = new Client({ name: "zoom-rooms-test", version: "0.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(a), server.connect(b)]);
  return client;
};
const textOf = (r: { messages: { role: string; content: any }[] }) => {
  assert.equal(r.messages.length, 1);
  assert.equal(r.messages[0]!.role, "user");
  assert.equal(r.messages[0]!.content.type, "text");
  return r.messages[0]!.content.text as string;
};
// Every snake_case word that looks like a tool name must be a real tool.
const namedTools = (text: string) => [...text.matchAll(/\b[a-z]+(?:_[a-z]+)+\b/g)].map((m) => m[0]);

test("lists exactly the two ready-made prompts, demo disclosed", async () => {
  const client = await connect();
  const { prompts } = await client.listPrompts();
  assert.deepEqual(prompts.map((p) => p.name).sort(), [...PROMPT_NAMES].sort());
  for (const p of prompts) {
    assert.ok(p.title, p.name);
    assert.match(p.description ?? "", /demo data/, p.name);
  }
  const ready = prompts.find((p) => p.name === "room_ready_check")!;
  assert.deepEqual(ready.arguments?.map((a) => [a.name, a.required ?? false]), [["room", true], ["attendees", false]]);
});

test("a real account's prompt descriptions do not claim demo data", async () => {
  const client = await connect("zoom");
  const { prompts } = await client.listPrompts();
  for (const p of prompts) assert.doesNotMatch(p.description ?? "", /demo/, p.name);
});

test("morning_room_check names only real tools and never asks for an all clear it cannot back", async () => {
  const client = await connect();
  const text = textOf(await client.getPrompt({ name: "morning_room_check" }));
  const tools = namedTools(text);
  assert.ok(tools.includes("get_rooms_needing_attention"));
  assert.ok(tools.includes("what_changed"));
  for (const t of tools) assert.ok((TOOL_NAMES as readonly string[]).includes(t), `unknown tool ${t}`);
  assert.match(text, /could not be read/);
  assert.match(text, /demo/i, "demo mode is stated in the prompt itself");
});

test("room_ready_check carries the room and meeting size into the steps", async () => {
  const client = await connect();
  const text = textOf(await client.getPrompt({ name: "room_ready_check", arguments: { room: "Huddle A", attendees: "6" } }));
  for (const t of namedTools(text)) assert.ok((TOOL_NAMES as readonly string[]).includes(t), `unknown tool ${t}`);
  assert.ok(namedTools(text).includes("diagnose_room"));
  assert.ok(namedTools(text).includes("find_free_room"));
  assert.match(text, /"Huddle A"/);
  assert.match(text, /attendees 6\b/);
  assert.match(text, /calendar/, "says the room calendar was not checked");
});

test("room_ready_check without a meeting size says capacity is not compared", async () => {
  const client = await connect();
  const text = textOf(await client.getPrompt({ name: "room_ready_check", arguments: { room: "rm-001" } }));
  assert.doesNotMatch(text, /attendees \d/);
  assert.match(text, /capacity not compared|no meeting size/i);
});

test("room_ready_check keeps the room on one line and quoted", async () => {
  const client = await connect();
  const text = textOf(await client.getPrompt({ name: "room_ready_check", arguments: { room: '  Board\n\nRoom "B"\t ' } }));
  assert.match(text, /"Board Room 'B'"/);
  assert.doesNotMatch(text, /Board\n/);
});

for (const bad of ["0", "-2", "2.5", "six", "1001", "1e3", "+5", "05x"]) {
  test(`room_ready_check rejects attendees ${JSON.stringify(bad)}`, async () => {
    const client = await connect();
    await assert.rejects(client.getPrompt({ name: "room_ready_check", arguments: { room: "Huddle A", attendees: bad } }));
  });
}

test("room_ready_check rejects an empty or over-long room", async () => {
  const client = await connect();
  await assert.rejects(client.getPrompt({ name: "room_ready_check", arguments: { room: "   " } }));
  await assert.rejects(client.getPrompt({ name: "room_ready_check", arguments: { room: "x".repeat(201) } }));
});

test("an empty attendees value means no meeting size, not an error", async () => {
  const client = await connect();
  const text = textOf(await client.getPrompt({ name: "room_ready_check", arguments: { room: "Huddle A", attendees: "" } }));
  assert.doesNotMatch(text, /attendees \d/);
});
