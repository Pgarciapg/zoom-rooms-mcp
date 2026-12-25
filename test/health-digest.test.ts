// Room health digest prompt (Claude pick, Muse confirmed 12/23): for one place, what recovered, what is still out and
// repeat problems since the last saved check. Repeat problems only as what_changed itself reports them between the two
// compared checks (Muse condition: no new history); the window named as the tool gives it; not compared said as such.
// Reads only; moves no saved starting point.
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
  ["changes.ts", "changes-place.ts", "attention.ts", "streak.ts", "place-filter.ts"]
    .map((f) => readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8"))
    .join("\n")
    .split("\n")
    .filter((l) => !/^\s*(\/\/|\/\*|\*)/.test(l))
    .map((l) => l.replace(/\/\/.*$/, "").replace(/\/\*.*?\*\//g, ""))
    .join("\n");
const NAME = "room_health_digest";

test("room_health_digest is listed with one required place argument, demo disclosed only in demo", async () => {
  assert.ok((PROMPT_NAMES as readonly string[]).includes(NAME));
  const p = (await (await connect()).listPrompts()).prompts.find((x) => x.name === NAME);
  assert.ok(p, "listed");
  assert.equal(p!.title, "Room health digest");
  assert.deepEqual(p!.arguments?.map((a) => [a.name, a.required ?? false]), [["place", true]]);
  assert.match(p!.description ?? "", /demo data/);
  const real = (await (await connect("zoom")).listPrompts()).prompts.find((x) => x.name === NAME);
  assert.doesNotMatch(real!.description ?? "", /demo/);
});

test("room_health_digest quotes the place on one line and caps its length", async () => {
  const c = await connect("zoom");
  const text = textOf(await c.getPrompt({ name: NAME, arguments: { place: '  Building\n"1" ' } }));
  assert.match(text, /place "Building \\"1\\""/);
  await assert.rejects(c.getPrompt({ name: NAME, arguments: { place: "   " } }));
  await assert.rejects(c.getPrompt({ name: NAME, arguments: { place: "x".repeat(121) } }));
});

test("room_health_digest uses only what_changed and get_rooms_needing_attention, quoting their words", async () => {
  const text = textOf(await (await connect("zoom")).getPrompt({ name: NAME, arguments: { place: "Building 1" } }));
  assert.deepEqual([...new Set(namedTools(text))].sort(), ["get_rooms_needing_attention", "what_changed"]);
  const src = toolSource();
  const emitted: [string, string][] = [
    ["Give a building or floor to look in", "Give a building or floor to look in"],
    ["No room is in a place matching", "No room is in a place matching"],
    ["no earlier saved check to compare against", "no earlier saved check to compare against"],
    ["since the last check (", "since the last check (${"],
    ["Not compared here:", "Not compared here: ${"],
    ["could not be placed", "could not be placed (a removed room"],
    ["Now a repeat problem", "`Now a repeat problem: the room list"],
    ["Recovered: ", "`Recovered: the room list"],
    ["[better]", "[${c.direction}] ${c.text}"],
    ["Back online (now ", "Back online (now ${"],
    ["Issue closed: ", "`Issue closed: ${"],
    ["Problem streak", "Problem streak: ${"],
    ["problem rooms in <place> right now, worst first:", "problem rooms\`} in ${label} right now, worst first:"],
    ["either every room there is fine, or the place is named differently", "either every room there is fine, or the place is named differently"],
    ["could be here too", "could be here too."],
    ["not read in detail", "not read in detail, so"],
    ["could be there too", "could be there too."],
    ["Not everything could be read this time", "Not everything could be read this time ("],
    ["No previous check to compare against.", '"No previous check to compare against."'],
  ];
  for (const [w, out] of emitted) {
    assert.ok(text.includes(w), `prompt: ${w}`);
    assert.ok(src.includes(out), `tool output: ${out}`);
  }
  assert.doesNotMatch(text, /demo/i);
});

test("room_health_digest: repeats only from what_changed, the window as given, nothing saved or sent", async () => {
  const text = textOf(await (await connect()).getPrompt({ name: NAME, arguments: { place: "Building 1" } }));
  // Never moves the saved starting point.
  assert.match(text, /what_changed with save set to false and place "Building 1"/);
  assert.match(text, /call what_changed again with save set to false and no place/);
  assert.doesNotMatch(text, /this saves/);
  // Window: named as the tool gives it; never called a week.
  assert.match(text, /Copy the time exactly as it gives it/);
  assert.match(text, /never call it a week/);
  // Muse condition (12/23): repeat problems only as what_changed reports them; no streaks, no new history.
  assert.match(text, /only every room what_changed calls "Now a repeat problem"/);
  assert.match(text, /Do not use get_rooms_needing_attention's "Problem streak" lines/);
  assert.match(text, /none reported between the two checks/);
  // Sonnet review of 2fc2e13: the place view's own words for Still out and its gaps; better-but-still-out never recovered.
  assert.match(text, /"<n> problem rooms in <place> right now, worst first:"/);
  assert.match(text, /say it could not tell whether any room there needs attention, never that none do/);
  assert.match(text, /"could be here too", were "not read in detail", or "Not everything could be read", as not checked/);
  assert.match(text, /a room in both is better but still needs attention, never recovered/);
  assert.match(text, /this is not a list of every room with a long-running problem/);
  assert.match(text, /This is a second reading made just after the first, so say the span is about that long/);
  assert.match(text, /if its bracket holds no time/);
  assert.match(text, /"no place" in Zoom's room list and "could be there too"/);
  // Codex review of 5051533.
  assert.match(text, /even if step 1 found no room there/);
  assert.match(text, /the rooms needing attention could not be read now, never that none do/);
  assert.match(text, /keep its "in a meeting right now \(fix after it ends\)" note/);
  assert.match(text, /Say a room recovered only from "Recovered: " or "Back online \(now "/);
  assert.match(text, /never that the room recovered/);
  assert.match(text, /the 5 worst with their next steps, then how many more; never drop anything under Not compared/);
  // Not compared read as not compared.
  assert.match(text, /as not compared, never as fine or fixed/);
  assert.match(text, /no earlier saved check to compare against/);
  // Plain words, nothing sent.
  assert.match(text, /no device model names, firmware numbers, room ids or error codes/);
  assert.match(text, /Do not send, post or email it/);
  assert.match(text, /Never say all clear/);
  assert.match(text, /demo mode/);
});

// Codex review of 1e7c742 (Muse confirmed 12/24): a no-match place in step 1 must give one instruction, never both
// "write no digest" and "go on to the attention check".
test("a place what_changed does not match goes on to the attention check; no step says to stop on it", async () => {
  const c = await connect();
  const text = textOf(await c.getPrompt({ name: "room_health_digest", arguments: { place: "Building 1" } }));
  const step1 = text.split("\n").find((l) => l.startsWith("1. "))!;
  const noMatch = step1.split(/(?<=\.) (?=If )/).find((s) => s.includes(`"No room is in a place matching"`))!;
  assert.ok(noMatch, "step 1 handles the no-match line");
  assert.doesNotMatch(noMatch, /write no digest/);
  assert.match(noMatch, /skip step 2 and go on to step 3/);
  // The digest after a no-match: what the attention check found there, or that no digest could be written.
  const after = text.split("\n").find((l) => l.startsWith("If step 1 matched no room:"))!;
  assert.ok(after, "one rule for the digest after a no-match");
  // Sonnet reviews of e06c2d3 and ac3b0e8, Codex review of 480f5ab: it fits the part rules (Repeat problems and Not
  // compared always said, never "only Still out" or "no other part"); Still out is the only part that varies, and a
  // named-differently, failed or unreadable step 3 is said as not known or not read, never as none.
  assert.match(after, /say under Repeat problems that they were not checked, and say under Not compared that the room list placed no room there/);
  assert.doesNotMatch(after, /only Still out|no room was found|no other part/);
  assert.match(after, /if it lists problem rooms there, write Still out from it as below/);
  assert.match(after, /"either every room there is fine, or the place is named differently", say under Still out that nothing could be told for "Building 1", never that no room is there or that none needs attention/);
  assert.match(after, /If it failed, returned an error, said Zoom was too slow, or says "Could not read the room list", say under Still out that the rooms needing attention could not be read now, never that none do/);
  assert.match(after, /In every case repeat any step 3 line saying rooms "could be here too", were "not read in detail", or "Not everything could be read", as not checked/);
  // Codex review of 31d1397: step 3's own failure sentence covers a room list that could not be read, for a matched
  // place too, and no step 2 or 3 line tells the reader to stop.
  assert.match(text.split("\n").find((l) => l.startsWith("3. "))!, /If it fails, returns an error, says Zoom was too slow or says "Could not read the room list"/);
  for (const l of text.split("\n").filter((x) => /^[23]\. /.test(x))) assert.doesNotMatch(l, /\bstop\b|write no digest/i);
  // Step 3's own failure sentence agrees with this rule.
  assert.match(text.split("\n").find((l) => l.startsWith("3. "))!, /say under Still out that the rooms needing attention could not be read now, never that none do/);
  for (const l of text.split("\n").filter((x) => /^[23]\. /.test(x))) assert.doesNotMatch(l, /write no digest|No room is in a place matching/);
  // The blank-place reply still stops: there is nothing to look in.
  const blank = step1.split(/(?<=\.) (?=If )/).find((s) => s.includes(`"Give a building or floor to look in"`))!;
  assert.match(blank, /write no digest/);
});

// Found by the digest fixture harness (12/24, Muse confirmed): a room Zoom lists Healthy with an issue still open is
// left out by the attention check, so what_changed's "not fixed" line puts it under Still out.
test("a health-better line that says not fixed puts the room under Still out", async () => {
  const c = await connect();
  const text = textOf(await c.getPrompt({ name: "room_health_digest", arguments: { place: "Building 1" } }));
  assert.match(text, /A "Health better: " or "Back online \(now " line that goes on "; not fixed: " \(such as "; not fixed: its details still show " or "; not fixed: its health reads "\) is never better: put that room under Still out/);
  assert.match(text, /with what that line still shows, as what_changed read it, even when get_rooms_needing_attention does not list it/);
  // Codex review of 8e9d6fc: only a room that check leaves out is said to be outside its count.
  assert.match(text, /If get_rooms_needing_attention lists it, keep it there once; if it failed, add it and say the attention check could not be read; if it gave no count for that place, add it and give no count; otherwise add it and say it is not in that check's count/);
});

// Codex review of 2bb7748: a "Back online (now " line with a caveat is never said as recovered.
test("a back-online line that says not fixed or not confirmed fixed is never recovered", async () => {
  const c = await connect();
  const text = textOf(await c.getPrompt({ name: "room_health_digest", arguments: { place: "Building 1" } }));
  assert.match(text, /Say a room recovered only from "Recovered: " or "Back online \(now " \(and "Back online" means only that the room computer is up again\), never from a line that goes on "; not fixed: " or "; not confirmed fixed: "/);
  assert.match(text, /a "Back online \(now " line that does as the room computer up again but not confirmed fixed/);
});
