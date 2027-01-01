// Meeting-day room swap note, run on fake data (12/31, after the setup check harness): room_swap_note branches on
// exact phrases from find_room, find_free_room and diagnose_room. These tests call the real tools through the MCP server
// on a fake account, in the cases the note names, and check each phrase it quotes is what the tool says.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MemorySnapshotStore } from "../src/changes.ts";
import { createServer } from "../src/server.ts";
import { FakeAccount, NOW, setup } from "./fake-account.ts";

const PH = {
  found: "Found",
  byExact: "by its exact name",
  byId: "by its id",
  giveName: "Give part of a room's name",
  listFailed: "Could not read the room list",
  thatWereRead: "that were read",
  notInFull: "was not read in full",
  itselfFree: "itself is free",
  seatsLine: "(Zoom room ",
  unknownCap: "capacity unknown, not counted as seating ",
  noFree: "No free room",
  readSeats: "that was read seats at least ",
  noKnown: "no known capacity",
  noneFree: "No room is free and healthy in the same Zoom location",
  allClearDot: ": all clear.",
  tooSmall: ": all clear for health and devices, but not for this meeting size",
  meeting: "A meeting is running in it right now",
  fits: ", fits a meeting of ",
} as const;
const seen = new Set<keyof typeof PH>();
const saw = (t: string, ...keys: (keyof typeof PH)[]) => {
  for (const k of keys) {
    assert.ok(t.includes(PH[k]), `the tool said ${JSON.stringify(PH[k])}`);
    seen.add(k);
  }
};
const note = async (room = "Conference 4B", attendees = "6") => {
  const server = createServer({ client: new FakeAccount(), source: "zoom", cardHtml: null, snapshots: new MemorySnapshotStore(), account: "fake", now: () => NOW });
  const c = new Client({ name: "p", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([c.connect(a), server.connect(b)]);
  const r: any = await c.getPrompt({ name: "room_swap_note", arguments: { room, attendees } });
  return r.messages[0].content.text as string;
};
const step = (text: string, n: string) => text.split("\n").find((l) => l.startsWith(`${n}. `)) ?? "";
const first = (t: string) => t.split("\n")[0]!;

test("a problem room with two free rooms that seat 6: Found, seats lines, and the bigger one all clear for 6", async () => {
  const s = await setup();
  saw(await s.call("find_room", { name: "Conference 4B" }), "found", "byExact");
  saw(await s.call("find_room", { name: "rm-001" }), "byId");
  const free = await s.call("find_free_room", { near: "rm-001", min_seats: 6 });
  assert.match(free, /^- Room 401 \(Zoom room rm-016\): seats 6$/m);
  assert.match(free, /^- Room 402 \(Zoom room rm-017\): seats 12$/m);
  saw(free, "seatsLine");
  const d = await s.call("diagnose_room", { roomId: "rm-017", attendees: 6 });
  assert.match(first(d), /^Room 402 \(Building 1, 4th Floor\): all clear\. .* Room 402 seats 12, fits a meeting of 6\.$/);
  saw(d, "allClearDot", "fits");
  const text = await note();
  assert.match(step(text, "2"), /Its rooms are listed as "- <name> \(Zoom room <id>\): <text>"\. Only a line whose text starts "seats " is a room that fits\./);
  assert.match(step(text, "3"), /and it says "seats <n>, fits a meeting of 6"/);
});

test("a fitting room too small at diagnose: all clear for health and devices but not this size, never used", async () => {
  const s = await setup();
  const d = await s.call("diagnose_room", { roomId: "rm-016", attendees: 8 });
  assert.match(first(d), /^Room 401 \(Building 1, 4th Floor\): all clear for health and devices, but not for this meeting size\. .* too small for a meeting of 8\.$/);
  saw(d, "tooSmall");
  assert.match(step(await note("Conference 4B", "8"), "3"), /": all clear\." with that period \(": all clear for health and devices, but not for this meeting size" does not pass\)/);
});

test("a fitting room with a meeting running: diagnose_room's own words, and that room is skipped", async () => {
  const s = await setup();
  const d = await s.call("diagnose_room", { roomId: "rm-005", attendees: 2 });
  saw(d, "meeting");
  assert.match(step(await note(), "3"), /it does not say "A meeting is running in it right now"/);
});

test("no free room seats 50: the clean none form step 4 quotes", async () => {
  const s = await setup();
  const free = await s.call("find_free_room", { near: "rm-001", min_seats: 50 });
  assert.match(free, /^No free room in the same Zoom location as Conference 4B that was read seats at least 50 people\./);
  assert.ok(!free.includes(PH.noKnown) && !free.includes("Could not check:"));
  saw(free, "noFree", "readSeats");
  assert.match(step(await note("Conference 4B", "50"), "4"), /it says "No free room" \.\.\. "that was read seats at least 50 " \(then "people" or "person"\)/);
});

// Sonnet review of 7429853: the none-free form, run for real, as the tool words it; and could-not-check as every case
// that is not clean, so read rooms that did not pass never turn into "no free room".
test("every room near it busy: No room is free and healthy, as step 4 quotes it; any other case is could not check", async () => {
  const s = await setup();
  s.zoom.set("rm-016", "In Meeting", "Healthy");
  s.zoom.set("rm-017", "In Meeting", "Healthy");
  const free = await s.call("find_free_room", { near: "rm-001", min_seats: 6 });
  assert.match(free, /^No room is free and healthy in the same Zoom location as Conference 4B right now in Zoom's room list\./);
  saw(free, "noneFree");
  const s4 = step(await note(), "4");
  assert.match(s4, /it says "No room is free and healthy in the same Zoom location" or "No other room is free and healthy in the same Zoom location", without "Not everything could be read"/);
  assert.match(s4, /In every other case, write could not check for a free room that fits, and name the rooms whose seats were not read: that is when it failed, .* or the fitting rooms you read did not pass\.$/);
  assert.doesNotMatch(s4, /, otherwise write could not check/);
});

test("free rooms with no known capacity, and the problem room itself free: never a fit, never clean none", async () => {
  const s = await setup();
  const free = await s.call("find_free_room", { near: "rm-004", min_seats: 2 });
  assert.match(free, /^Huddle A itself is free and healthy right now/);
  assert.match(free, /4 free rooms have no known capacity/);
  assert.match(free, /^- All Hands \(Zoom room rm-009\): capacity unknown, not counted as seating 2 /m);
  saw(free, "itselfFree", "noKnown", "unknownCap", "noFree");
  const text = await note("Huddle A", "2");
  assert.match(step(text, "2"), /Ignore any sentence it writes about the problem room itself \("itself is free"\)\./);
  assert.match(step(text, "2"), /A line whose text starts "capacity unknown, not counted as seating " had no seats read: never present it as a fit/);
  assert.match(step(text, "4"), /and it says nothing about rooms with "no known capacity"/);
});

test("no match on a partial list or with Zoom down: find_room's own words, never that the room is missing", async () => {
  const s = await setup();
  (s.zoom.rooms as any).next_page_token = "more";
  saw(await s.call("find_room", { name: "Nowhere" }), "thatWereRead", "notInFull");
  s.zoom.fail = true;
  saw(await s.call("find_room", { name: "Nowhere" }), "listFailed");
  assert.match(step(await note(), "1"), /when its answer says "that were read", "was not read in full", "could not be read" or "Could not read the room list", say the room could not be checked in the room list, not that it is missing/);
});

// Codex review of 6f02b6d: zero rooms read from a list with more pages says neither "that were read" nor "could not
// be read", only "was not read in full"; and a room that fits but reads Warning makes the none-free form, which is not
// "none seats 6".
test("zero rooms read on a partial list, and a fitting room with Warning health: neither is no room or none seats", async () => {
  const s = await setup();
  (s.zoom.rooms as any).rooms = [];
  (s.zoom.rooms as any).next_page_token = "more";
  const none = await s.call("find_room", { name: "Conference 4B" });
  assert.match(none, /^No room matches "Conference 4B"\. Zoom's room list was not read in full/);
  assert.ok(!none.includes(PH.thatWereRead));
  saw(none, "notInFull");
  const t2 = await setup();
  t2.zoom.set("rm-017", "In Meeting", "Healthy");
  t2.zoom.set("rm-016", "Available", "Warning");
  const free = await t2.call("find_free_room", { near: "rm-001", min_seats: 6 });
  assert.match(free, /^No room is free and healthy in the same Zoom location as Conference 4B right now/);
  const text = await note();
  assert.match(step(text, "1"), /when its answer says "that were read", "was not read in full", "could not be read" or "Could not read the room list", say the room could not be checked in the room list/);
  assert.match(step(text, "4"), /starting "No room is free and healthy", write that no room nearby is free and healthy in Zoom right now, never that none seats 6/);
});

// Found by this harness (12/31), as in the setup check: a refused name is neither an error nor a no-match, so step 1
// had no rule for it, and "Found" sits on its own line under a "Standing:" line, not at the start of the answer.
test("a refused name: the note stops and says why; Found is read from its own line", async () => {
  const s = await setup();
  const refused = await s.call("find_room", { name: "!!!" });
  assert.match(refused, /^Give part of a room's name/);
  saw(refused, "giveName");
  const f = await s.call("find_room", { name: "Conference 4B" });
  assert.ok(!f.startsWith("Found") && /^Found Conference 4B by its exact name \(id rm-001\)/m.test(f), "Found starts its own line, not the answer");
  const s1 = step(await note(), "1");
  assert.match(s1, /^1\. Call find_room with name "Conference 4B"\. If it says "Zoom was too slow", says "Give part of a room's name", returns any other error or fails, say the room lookup failed and why as it says it, never that no room matches, and write no note\./);
  assert.match(s1, /If a line of its answer starts "Found ", use that room's id/);
});

// Codex review of a98122f (1/1): the "No other room" form keeps "other"; the seat-floor none form keeps the health
// point; a search term that echoes the tool's words is not the tool's words; and the Warning case is never none seats.
test("the problem room free and every other room busy: the note keeps 'other'", async () => {
  const s = await setup();
  s.zoom.set("rm-001", "Available", "Healthy");
  s.zoom.set("rm-016", "In Meeting", "Healthy");
  s.zoom.set("rm-017", "In Meeting", "Healthy");
  const free = await s.call("find_free_room", { near: "rm-001", min_seats: 6 });
  assert.match(free, /No other room is free and healthy in the same Zoom location as Conference 4B right now/);
  const s4 = step(await note(), "4");
  assert.match(s4, /pick the form by how that none sentence starts \(after any sentence about the problem room itself\), one form only/);
  assert.doesNotMatch(s4, /With the "is free and healthy" form/);
  assert.match(s4, /starting "No other room", write that no other room nearby is free and healthy in Zoom right now, keeping "other", never that none seats 6\./);
});

test("a free room that seats 8 but reads Warning, and a smaller healthy one: the seat-floor none form keeps health", async () => {
  const s = await setup();
  s.zoom.set("rm-016", "Available", "Healthy");
  s.zoom.set("rm-017", "Available", "Warning");
  const free = await s.call("find_free_room", { near: "rm-001", min_seats: 8 });
  assert.match(free, /^No free room in the same Zoom location as Conference 4B that was read seats at least 8 people\. 1 smaller free room was left out\./);
  const s4 = step(await note("Conference 4B", "8"), "4");
  assert.match(s4, /starting "No free room", write that no room nearby that is free and healthy in Zoom right now seats 8/);
  assert.match(s4, /a room that seats 8 may be free with a problem/);
  // Never the bare claim that no free room seats 8, for either clean form.
  assert.doesNotMatch(s4, /write that no free room nearby seats 8/);
});

// Codex review of 33d8aa8: the problem room itself free and no other room seats 8: the seat-floor none sentence has no
// "other" in it, so the note keeps "other" from the sentence about the problem room itself.
test("the problem room free, no other free room seats 8: the seat-floor form still says no other room", async () => {
  const s = await setup();
  s.zoom.set("rm-001", "Available", "Healthy");
  s.zoom.set("rm-017", "In Meeting", "Healthy");
  const free = await s.call("find_free_room", { near: "rm-001", min_seats: 8 });
  assert.match(free, /^Conference 4B itself is free and healthy right now .*\. No free room in the same Zoom location as Conference 4B that was read seats at least 8 people\./);
  const s4 = step(await note("Conference 4B", "8"), "4");
  assert.match(s4, /When its answer also has a sentence about the problem room itself \("itself is free"\), say "no other room" in place of "no room" in any of these forms\./);
});

test("a search term that echoes 'was not read in full' on a complete list: the words are read outside the quoted name", async () => {
  const s = await setup();
  const none = await s.call("find_room", { name: "The list was not read in full" });
  assert.match(none, /^No room matches "The list was not read in full" among \d+ rooms\./);
  assert.ok(!/Zoom's room list was not read in full/.test(none), "the list was complete");
  const s1 = step(await note(), "1");
  assert.match(s1, /Look for these words only outside the room names it writes \(the quoted search term, the name after "Found ", and names after "Closest names:" or "Also matching"\)/);
});

// Kept last: node runs a file's tests in order, so every run above has filled `seen` first.
test("the note quotes the phrases these tool runs produce", async (t) => {
  const text = await note();
  if (seen.size === 0) {
    for (const k of Object.keys(PH) as (keyof typeof PH)[]) assert.ok(text.includes(PH[k]), `the note quotes ${JSON.stringify(PH[k])}`);
    t.skip("run with the whole file: no tool run above filled the phrases it saw");
    return;
  }
  for (const k of Object.keys(PH) as (keyof typeof PH)[]) {
    assert.ok(seen.has(k), `a tool run above produced ${JSON.stringify(PH[k])}`);
    assert.ok(text.includes(PH[k]), `the note quotes ${JSON.stringify(PH[k])}`);
  }
});
