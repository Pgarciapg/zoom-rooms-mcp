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
  assert.match(text, /list_zoom_rooms and find the room whose id or name is "Huddle A", ignoring capitals/);
  assert.match(text, /ask me which room/);
  assert.match(text, /only partly read, say so/);
  assert.match(text, /could not read, say the room is not confirmed ready/);
  assert.match(text, /find_free_room with near "Huddle A", attendees 6/);
  assert.match(text, /could not be read/);
  assert.match(text, /Never say all clear/);
  assert.match(text, /demo mode/);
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
  assert.match(text, /"Board Room \\"B\\""/, "the room keeps its real double quotes, JSON-escaped");
  assert.doesNotMatch(text, /Board Room 'B'/);
  assert.doesNotMatch(text, /Board\n/);
});

test("room_ready_check on a real account does not mention demo mode; padded attendees are trimmed", async () => {
  const client = await connect("zoom");
  const text = textOf(await client.getPrompt({ name: "room_ready_check", arguments: { room: "Huddle A", attendees: " 6 " } }));
  assert.doesNotMatch(text, /demo/i);
  assert.match(text, /of 6 people/);
});

test("the arguments the steps name exist on the tools they are passed to", async () => {
  const client = await connect();
  const { tools } = await client.listTools();
  const props = (n: string) => Object.keys((tools.find((t) => t.name === n)!.inputSchema as any).properties ?? {});
  assert.deepEqual(props("diagnose_room").sort(), ["attendees", "roomId"]);
  assert.ok(props("find_free_room").includes("near") && props("find_free_room").includes("attendees"));
  const { prompts } = await client.listPrompts();
  const ready = prompts.find((p) => p.name === "room_ready_check")!;
  for (const a of ready.arguments ?? []) assert.ok(a.description, a.name);
});

for (const bad of ["0", "-2", "2.5", "six", "1001", "1e3", "+5", "05x"]) {
  test(`room_ready_check rejects attendees ${JSON.stringify(bad)}`, async () => {
    const client = await connect();
    await assert.rejects(client.getPrompt({ name: "room_ready_check", arguments: { room: "Huddle A", attendees: bad } }), (e: any) => {
      assert.equal(e.code, -32602, "InvalidParams");
      assert.match(String(e.message), /attendees/);
      return true;
    });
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

test("morning_room_check: an unread room list is not a count, and every change is listed", async () => {
  const client = await connect();
  const text = textOf(await client.getPrompt({ name: "morning_room_check" }));
  assert.match(text, /If it says the room list could not be read, say the account was not checked and give no count/);
  assert.match(text, /renamed, added or removed rooms/);
  assert.match(text, /List every change it reports/);
});

test("room_ready_check: ready needs no open findings, and seats that fit when a size is given", async () => {
  const client = await connect();
  const sized = textOf(await client.getPrompt({ name: "room_ready_check", arguments: { room: "Huddle A", attendees: "6" } }));
  assert.match(sized, /no open issues or devices that are not online/);
  assert.match(sized, /room's own seats are at least 6/);
  assert.match(sized, /diagnose_room says the room.s seats for this meeting size. If no seats were read, say capacity not compared and that the room is not confirmed ready for 6/);
  assert.match(sized, /known seats of at least 6\. Otherwise try the next one/);
  assert.match(sized, /rather than saying no other nearby room is ready/);
  const unsized = textOf(await client.getPrompt({ name: "room_ready_check", arguments: { room: "Huddle A" } }));
  assert.match(unsized, /no open issues or devices that are not online/);
  assert.doesNotMatch(unsized, /own seats are at least/);
});

test("prompts cover a partial room list, the first check, and JSON-quoted room names", async () => {
  const client = await connect();
  const morning = textOf(await client.getPrompt({ name: "morning_room_check" }));
  assert.match(morning, /only partly read, say the count covers only the rooms read/);
  assert.match(morning, /first check, there is nothing to compare yet; say so/);
  const ready = textOf(await client.getPrompt({ name: "room_ready_check", arguments: { room: "A\\B" } }));
  assert.match(ready, /room names are JSON-quoted; use the unescaped name/);
  assert.match(ready, /"A\\\\B"/);
});

test("room_ready_check: alternatives are too small when their seats say so, checked for problems, and unlooked rooms are not 'none fit'", async () => {
  const client = await connect();
  const text = textOf(await client.getPrompt({ name: "room_ready_check", arguments: { room: "Huddle A", attendees: "10" } }));
  assert.match(text, /known seats below 10 is too small/);
  assert.match(text, /For each one, call diagnose_room with that room's id, attendees 10 and recommend it only if that diagnosis passes the same ready test as step 2: online, healthy, not in a meeting right now, no open issues or devices that are not online, nothing it could not read, and known seats of at least 10/);
  assert.match(text, /no seats read is capacity not compared, never a fit/);
  assert.match(text, /part of the room list was not read or some free rooms were not looked up, say so rather than saying no other nearby room is ready/);
  
});

test("morning_room_check: renames and any other change have a place", async () => {
  const client = await connect();
  const text = textOf(await client.getPrompt({ name: "morning_room_check" }));
  assert.match(text, /then every other change it reports \(renamed, added or removed rooms and the rest\)/);
});

test("room_ready_check: an alternative with anything unread is not recommended", async () => {
  const client = await connect();
  const text = textOf(await client.getPrompt({ name: "room_ready_check", arguments: { room: "Huddle A" } }));
  assert.match(text, /same ready test as step 2: online, healthy, not in a meeting right now, no open issues or devices that are not online, nothing it could not read\. Otherwise try the next one/);
  assert.doesNotMatch(text, /known seats of at least/);
});

test("room_ready_check: 'no room is ready' only when every free room was checked; no location and no size are handled", async () => {
  const client = await connect();
  const sized = textOf(await client.getPrompt({ name: "room_ready_check", arguments: { room: "Huddle A", attendees: "10" } }));
  assert.match(sized, /If no room passes, say no other room was confirmed ready and why for each: too small, a problem, or could not be checked \(no seats read, no room id, or anything not read\)\. Also name every room find_free_room lists as could not be checked\./);
  assert.match(sized, /If find_free_room says it could not search near the room \(for example the room has no Zoom location\), say the nearby search could not run and do not say/);
  assert.doesNotMatch(sized, /no room fits only/);
  const unsized = textOf(await client.getPrompt({ name: "room_ready_check", arguments: { room: "Huddle A" } }));
  assert.match(unsized, /could not be checked \(no room id, or anything not read\)/);
  assert.doesNotMatch(unsized, /no seats read, no room id/);
});

test("room_ready_check: the negative answer is about nearby rooms, never made when the search could not run, and names rooms find_free_room could not check", async () => {
  const client = await connect();
  const text = textOf(await client.getPrompt({ name: "room_ready_check", arguments: { room: "Huddle A", attendees: "10" } }));
  assert.match(text, /say the nearby search could not run and do not say whether another room is ready/);
  assert.match(text, /Also name every room find_free_room lists as could not be checked/);
  assert.match(text, /Say no other nearby room is ready only when every free room it found was checked; rooms elsewhere were not searched\./);
  assert.doesNotMatch(text, /Say no other room is ready only/);
});
