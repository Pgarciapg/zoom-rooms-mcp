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

test("lists exactly the ready-made prompts, demo disclosed", async () => {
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
  // next_page_token is the list's own field, named so a partly read list is told (ready harness 12/29), not a tool.
  for (const t of namedTools(text).filter((x) => x !== "next_page_token")) assert.ok((TOOL_NAMES as readonly string[]).includes(t), `unknown tool ${t}`);
  assert.ok(namedTools(text).includes("diagnose_room"));
  assert.ok(namedTools(text).includes("find_free_room"));
  assert.match(text, /"Huddle A"/);
  assert.match(text, /attendees 6\b/);
  assert.match(text, /list_zoom_rooms and find the room whose id or name is "Huddle A", ignoring capitals/);
  assert.match(text, /ask me which room/);
  assert.match(text, /only partly read \(its answer has a "next_page_token" that is not empty\), say so/);
  assert.match(text, /could not read, say the room is not confirmed ready/);
  assert.match(text, /find_free_room with near set to that room's id from step 1 \(not its name, which another room or a place could share\), attendees 6/);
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
  assert.deepEqual(props("diagnose_room").sort(), ["attendees", "kind", "roomId"]);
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
  assert.match(text, /If it says "Could not read the room list", or the tool failed, say the account was not checked and give no count/);
  assert.match(text, /renamed, added or removed rooms/);
  assert.match(text, /list every change what_changed reports, except the repeat and recovered lines already given/);
});

test("room_ready_check: ready needs no open findings, and seats that fit when a size is given", async () => {
  const client = await connect();
  const sized = textOf(await client.getPrompt({ name: "room_ready_check", arguments: { room: "Huddle A", attendees: "6" } }));
  assert.match(sized, /no open issues or devices that are not online/);
  assert.match(sized, /room's own seats are at least 6/);
  assert.match(sized, /known seats of at least 6\./);
  assert.match(sized, /diagnose_room says the room.s seats for this meeting size. If no seats were read, say capacity not compared and that the room is not confirmed ready for 6/);
  const unsized = textOf(await client.getPrompt({ name: "room_ready_check", arguments: { room: "Huddle A" } }));
  assert.match(unsized, /no open issues or devices that are not online/);
  assert.doesNotMatch(unsized, /own seats are at least/);
});

test("prompts cover a partial room list, the first check, and JSON-quoted room names", async () => {
  const client = await connect();
  const morning = textOf(await client.getPrompt({ name: "morning_room_check" }));
  assert.match(morning, /"more pages of rooms than were read", the list was only partly read: say the count covers only the rooms read/);
  assert.match(morning, /first check, there is nothing to compare yet; say so/);
  const ready = textOf(await client.getPrompt({ name: "room_ready_check", arguments: { room: "A\\B" } }));
  assert.match(ready, /room names are JSON-quoted; use the unescaped name/);
  assert.match(ready, /"A\\\\B"/);
});

test("morning_room_check: renames and any other change have a place", async () => {
  const client = await connect();
  const text = textOf(await client.getPrompt({ name: "morning_room_check" }));
  assert.match(text, /then every other change it reports \(renamed, added or removed rooms and the rest\)/);
});

test("room_ready_check step 3: exactly one of three outcomes, each scoped to the nearby search", async () => {
  const client = await connect();
  const sized = textOf(await client.getPrompt({ name: "room_ready_check", arguments: { room: "Huddle A", attendees: "10" } }));
  const lines = sized.split("\n");
  const a = lines.find((l) => l.startsWith("3a. "))!, b = lines.find((l) => l.startsWith("3b. "))!, c = lines.find((l) => l.startsWith("3c. "))!;
  assert.match(lines.find((l) => l.startsWith("3. "))!, /find_free_room with near set to that room's id from step 1 \(not its name, which another room or a place could share\), attendees 10\. Then follow exactly one of these:/);
  // 3a: no search, no verdict either way.
  assert.match(a, /lists no rooms because it could not search \(the room list could not be read, the room was not found or its id matched more than one room or place, or the room has no Zoom location\): say why, name any rooms it lists as could not be checked, and say nothing about whether another room is ready\./);
  assert.doesNotMatch(a, /confirmed ready/);
  // 3b: every candidate gets the full ready test, seats included.
  assert.match(b, /call diagnose_room with that room's id, attendees 10\. A room passes when its diagnosis passes the same ready test as step 2: online, healthy, not in a meeting right now, no open issues or devices that are not online, nothing it could not read, and known seats of at least 10\. A room with no seats read is capacity not compared, never a fit\. Recommend one room only: .* Also name any rooms it lists as could not be checked\./);
  // 3c: a reason per room; "not confirmed" covers unread, no id, unlooked; the strong claim needs every room fully read; scoped to nearby.
  assert.match(c, /too small \(known seats below 10\), a problem, or not confirmed \(no seats read, no room id, anything not read, or rooms it did not look up\)/);
  assert.match(c, /listed as could not be checked/);
  assert.match(c, /say no free room near "Huddle A" was confirmed ready\. You may say no free room near "Huddle A" is ready only if find_free_room read the whole room list, lists nothing it could not check or did not look up, and every room it found was fully read \(its seats included\) and failed \(or it found no free room at all\)\. If part of the room list was not read, say so\. Rooms elsewhere were not searched\./);
  assert.doesNotMatch(sized, /no other (nearby )?room is ready/);

  const unsized = textOf(await client.getPrompt({ name: "room_ready_check", arguments: { room: "Huddle A" } }));
  const c2 = unsized.split("\n").find((l) => l.startsWith("3c. "))!;
  assert.match(c2, /reason: a problem, or not confirmed \(no room id, anything not read, or rooms it did not look up\)/);
  assert.doesNotMatch(unsized, /known seats of at least|too small/);
});

test("room_ready_check 3c: with a meeting size, a room with no seats read blocks 'none is ready'", async () => {
  const client = await connect();
  const sized = textOf(await client.getPrompt({ name: "room_ready_check", arguments: { room: "Huddle A", attendees: "6" } }));
  assert.match(sized.split("\n").find((l) => l.startsWith("3c. "))!, /every room it found was fully read \(its seats included\) and failed/);
  const unsized = textOf(await client.getPrompt({ name: "room_ready_check", arguments: { room: "Huddle A" } }));
  assert.doesNotMatch(unsized, /its seats included/);
});
