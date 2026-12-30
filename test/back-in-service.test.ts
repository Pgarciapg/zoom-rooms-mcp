// Back-in-service notice prompt (Claude pick, Muse confirmed 12/23): the follow-up to the out-of-order notice. One room
// as a short paste-ready notice that it works again, only on a current all-clear read with nothing unread, and the
// "works again" wording only when what_changed (run with save false) shows that room recovering from a problem (Muse
// condition). Reads only; sends and books nothing; moves no saved starting point.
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
  ["diagnose.ts", "find-room.ts", "changes.ts"]
    .map((f) => readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8"))
    .join("\n")
    .split("\n")
    .filter((l) => !/^\s*(\/\/|\/\*|\*)/.test(l))
    .map((l) => l.replace(/\/\/.*$/, "").replace(/\/\*.*?\*\//g, ""))
    .join("\n");
const NAME = "room_back_in_service_notice";

test("room_back_in_service_notice is listed with one required room argument, demo disclosed only in demo", async () => {
  assert.ok((PROMPT_NAMES as readonly string[]).includes(NAME));
  const p = (await (await connect()).listPrompts()).prompts.find((x) => x.name === NAME);
  assert.ok(p, "listed");
  assert.equal(p!.title, "Back-in-service notice");
  assert.deepEqual(p!.arguments?.map((a) => [a.name, a.required ?? false]), [["room", true]]);
  assert.match(p!.description ?? "", /demo data/);
  const real = (await (await connect("zoom")).listPrompts()).prompts.find((x) => x.name === NAME);
  assert.doesNotMatch(real!.description ?? "", /demo/);
});

test("room_back_in_service_notice quotes the room on one line and caps its length", async () => {
  const c = await connect("zoom");
  const text = textOf(await c.getPrompt({ name: NAME, arguments: { room: '  Room\n"212" ' } }));
  assert.match(text, /Zoom Room "Room \\"212\\""/);
  await assert.rejects(c.getPrompt({ name: NAME, arguments: { room: "   " } }));
  await assert.rejects(c.getPrompt({ name: NAME, arguments: { room: "x".repeat(101) } }));
});

test("room_back_in_service_notice uses only find_room, diagnose_room and what_changed, quoting their words", async () => {
  const text = textOf(await (await connect("zoom")).getPrompt({ name: NAME, arguments: { room: "Conference 4B" } }));
  // room_out_of_order_notice is the prompt it points to for a room still in trouble, not a tool it calls.
  assert.deepEqual([...new Set(namedTools(text))].sort(), ["diagnose_room", "find_room", "room_out_of_order_notice", "what_changed"]);
  const src = toolSource();
  const emitted: [string, string][] = [
    ["Found", "const intro = `Found ${pick.name}"],
    ["all clear", ': "all clear"}'],
    ["was not read in full", "was not read in full, so another room could match"],
    ["Findings, worst first:", '"Findings, worst first:"'],
    ["Could not check:", '"Could not check:"'],
    ["by its id", '"by its id"'],
    ["by its exact name", '"by its exact name"'],
    ["that were read", '" that were read"'],
    ["Could not read the room list", "Could not read the room list"],
    ["[better]", "- [${c.direction}] ${c.text}"],
    ["Back online (now ", "Back online (now ${"],
    ["Recovered: ", "`Recovered: the room list"],
    ["Issue closed: ", "`Issue closed: ${"],
    [": back online (was ", ": back online (was ${"],
    ["No previous check to compare against.", '"No previous check to compare against."'],
    ["Not compared:", '"Not compared:"'],
    ["(Zoom room ", "(Zoom room ${"],
    ["Health better: ", "`Health ${hn > hw ? \"worse\" : \"better\"}: ${"],
    ["[worse]", 'hn > hw ? "worse" : "better"'],
    ["Not read in this first check:", '"Not read in this first check:"'],
    ["not compared as a firmware change", "so it was not compared as a firmware change"],
    ["Open issues for ", "`Open issues for ${"],
    ["compared with an older reading", "compared with an older reading, ${"],
    ["not counted as back online", "; not counted as back online."],
    ["Health now reads", "`Health now reads"],
  ];
  for (const [w, out] of emitted) {
    assert.ok(text.includes(w), `prompt: ${w}`);
    assert.ok(src.includes(out), `tool output: ${out}`);
  }
  assert.doesNotMatch(text, /demo/i);
});

test("room_back_in_service_notice: works again only after a recorded problem, all-clear only on a clean read", async () => {
  const text = textOf(await (await connect()).getPrompt({ name: NAME, arguments: { room: "Conference 4B" } }));
  // Never moves the saved starting point.
  assert.match(text, /call what_changed with save set to false/);
  assert.doesNotMatch(text, /what_changed \(this saves/);
  // Current read: all clear with nothing unread, or no notice.
  assert.match(text, /followed by ": all clear" and nothing is listed under "Could not check:"/);
  assert.match(text, /still has a problem: write no back-in-service notice/);
  assert.match(text, /room_out_of_order_notice/);
  assert.match(text, /\(it could not check the room at all\), says "Zoom was too slow", returns any other error or fails, write no notice/);
  assert.match(text, /could not be fully read.*write no notice/);
  assert.match(text, /never say the room is fine/);
  // Muse condition (12/23): "works again" only when the data shows the room had a problem before.
  assert.match(text, /Only lines under that room's own heading count; lines under any other room's heading never do/);
  assert.match(text, /Use the "works again" wording only in case A/);
  assert.match(text, /Never write "back in service", "fixed", "working again", "works again" or "repaired" in case B or C/);
  assert.match(text, /what_changed shows no recovery for this room, so there is no problem on record for it to come back from/);
  // Sonnet re-review of d549a8b: an earlier health that could not be told is could not check, never B.
  assert.match(text, /a "\[changed\]" line starting "Health now reads" \(the earlier health could not be told\)/);
  assert.match(text, /Whether it had a problem before could not be checked/);
  assert.match(text, /check these in order and follow the first that fits/);
  // Sonnet review of db62b8d: health getting better is a recovery; [changed] lines never are.
  assert.match(text, /starts "Recovered: " or "Issue closed: ", or starts "Back online \(now " or "Health better: Healthy" \(any capitals\)/);
  assert.match(text, /No "\[changed\]" line counts for case A/);
  // Codex review of 7a1096c: better to Warning is a disagreement, not a recovery; a device or status "not counted as
  // back online" had a problem, so it is could not check, never "no problem".
  assert.match(text, /a "Health better: " line whose new health is anything but Healthy \(any capitals\), or any "Health better: " or "Back online \(now " line that goes on/);
  assert.match(text, /\(what_changed read the room still faulty\): the two reads disagree/);
  assert.match(text, /a line saying "not counted as back online" \(it had a problem, but what_changed does not confirm it is back\)/);
  // A [worse] line on the room means the reads disagree: no notice.
  assert.match(text, /has a "\[worse\]" line, or .*: the two reads disagree\. Write no notice/);
  // Not compared in every form that can cover the room, named or only counted; firmware-only lines do not block.
  assert.match(text, /"Not compared:" or "Not read in this first check:" names the room in any form/);
  assert.match(text, /unless that line is only about firmware \("not compared as a firmware change"\)/);
  assert.match(text, /"Open issues for <n> rooms", "<n> rooms were compared with an older reading", or a list ending "and <n> more"/);
  assert.match(text, /said Zoom was too slow, or said it could not compare/);
  // First run is "could not be checked", never "no problem on record".
  assert.match(text, /"No previous check to compare against\." \(there is no earlier saved check, so tell me that\)/);
  // Heading matched without diagnose_room's place; unclear heading is C.
  assert.match(text, /It never adds the place in brackets/);
  assert.match(text, /If you cannot tell which heading, if any, is this room .* treat it as case C/);
  assert.match(text, /a room that went down and came back between saved checks is not seen/);
  // Time: none worked out; only "as of this check".
  assert.match(text, /Never give a time it was fixed, how long it was down, or a date/);
  assert.match(text, /as of this check/);
  // Plain words, nothing sent.
  assert.match(text, /no device model names, firmware numbers, room ids or error codes/);
  assert.match(text, /Do not send, post or email it, and book nothing/);
  assert.match(text, /calendar/);
  assert.match(text, /Never say all clear/);
  assert.match(text, /demo mode/);
});

// Sonnet review of 1cf1ffd: what_changed's "Health better: Healthy (...); not fixed: its details still show ..." or
// "; not confirmed fixed: " line is never a recovery: it is case W, and case A says so.
test("a health-better line with anything after its bracket is never case A; not fixed is case W", async () => {
  const c = await connect();
  const text = textOf(await c.getPrompt({ name: "room_back_in_service_notice", arguments: { room: "Conference 4B" } }));
  const w = text.split("\n").find((l) => l.startsWith("W. "))!;
  const a = text.split("\n").find((l) => l.startsWith("A. "))!;
  assert.match(w, /or any "Health better: " or "Back online \(now " line that goes on "; not fixed: "/);
  assert.match(a, /"Health better: Healthy" \(any capitals\) with nothing after its closing bracket but the full stop/);
});

// Codex review of 8e9d6fc: a detail read that failed is could not check (case C), not a disagreement (case W).
test("not confirmed fixed is case C, not fixed is case W", async () => {
  const c = await connect();
  const text = textOf(await c.getPrompt({ name: "room_back_in_service_notice", arguments: { room: "Conference 4B" } }));
  const w = text.split("\n").find((l) => l.startsWith("W. "))!;
  const cc = text.split("\n").find((l) => l.startsWith("C. "))!;
  assert.match(w, /any "Health better: " or "Back online \(now " line that goes on "; not fixed: "/);
  assert.doesNotMatch(w, /not confirmed fixed/);
  assert.match(cc, /or a "Health better: " or "Back online \(now " line under the room's heading goes on "; not confirmed fixed: "/);
});

// Codex review of 2bb7748: what_changed's "Back online (now ...)" line can now go on "; not fixed: " or "; not
// confirmed fixed: ", so case A takes it only with nothing after its bracket, like "Health better: Healthy".
test("a back-online line with anything after its bracket is never case A", async () => {
  const c = await connect();
  const text = textOf(await c.getPrompt({ name: "room_back_in_service_notice", arguments: { room: "Conference 4B" } }));
  const a = text.split("\n").find((l) => l.startsWith("A. "))!;
  assert.match(a, /starts "Back online \(now " or "Health better: Healthy" \(any capitals\) with nothing after its closing bracket but the full stop/);
});
