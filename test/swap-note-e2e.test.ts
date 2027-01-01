// Meeting-day room swap note, end to end on fake data (1/1, from the Codex review of 6f02b6d): the note's steps 2 to 4
// walked in code on the real tools' answers, the way the prompt tells a model to, so a room that passed the seat filter
// and then fails its fresh check, or turned busy, is skipped for the next one, and the none cases land on the right form.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MemorySnapshotStore } from "../src/changes.ts";
import { createServer } from "../src/server.ts";
import { FakeAccount, NOW, setup } from "./fake-account.ts";

type S = Awaited<ReturnType<typeof setup>>;
const esc = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Steps 2 to 4 of room_swap_note, as written: fitting rooms in find_free_room's order (no "; " note first), at most 3
// read fresh with diagnose_room; the first that passes is used; with none, the clean none forms or could not check.
const walk = async (s: S, near: string, n: number, between?: () => void) => {
  const free = await s.call("find_free_room", { near, min_seats: n });
  between?.();
  const fitting = [...free.matchAll(/^- (.+) \(Zoom room (\S+)\): seats (\d+)(; .*)?$/gm)].map((m) => ({ name: m[1]!, id: m[2]!, seats: m[3]!, note: !!m[4] }));
  fitting.sort((a, b) => Number(a.note) - Number(b.note));
  const tried: string[] = [];
  for (const r of fitting.slice(0, 3)) {
    tried.push(r.name);
    const d = await s.call("diagnose_room", { roomId: r.id, attendees: n });
    const first = d.split("\n")[0]!;
    const pass = new RegExp(`^${esc(r.name)}( \\([^)]*\\))?: all clear\\. `).test(first) && !d.includes("Could not check:") && !d.includes("A meeting is running in it right now") && new RegExp(`seats \\d+, fits a meeting of ${n}\\.`).test(d);
    if (pass) return { free, tried, picked: r.name, form: "room" as const, testFirst: r.note, notRead: 0 };
  }
  // Stopped at 3: how many fitting rooms were not read fresh.
  const notRead = Math.max(0, fitting.length - 3);
  const clean = !free.includes("Not everything could be read") && !free.includes(" with a Zoom id") && !free.includes("no known capacity") && !free.includes("Could not check:") && fitting.length === 0;
  const none = free.split("\n")[0]!.replace(/^.*? itself is [^.]*\. /, "");
  // Step 4's clean forms, each by its own words; anything else is could not check.
  const seatFloor = new RegExp(`^No free room .*that was read seats at least ${n} (people|person)\\.`);
  const form = !clean ? ("could not check" as const)
    : /^No other room is free and healthy in the same Zoom location/.test(none) ? ("no other room" as const)
    : /^No room is free and healthy in the same Zoom location/.test(none) ? ("none healthy" as const)
    : seatFloor.test(none) ? ("none seats" as const)
    : ("could not check" as const);
  return { free, tried, picked: null, form, testFirst: false, notRead };
};

test("the smallest fitting room fails its fresh check (a device went offline): skipped, the next one is used", async () => {
  const s = await setup();
  s.zoom.deviceStatus = { "rm-016-disp": "Offline" };
  const w = await walk(s, "rm-001", 6);
  assert.match(w.free, /^- Room 401 \(Zoom room rm-016\): seats 6$/m, "Room 401 passed the seat filter");
  assert.deepEqual(w.tried, ["Room 401", "Room 402"]);
  assert.equal(w.picked, "Room 402");
});

test("a fitting room turned busy since the list was read: diagnose_room says a meeting is running, so the next is used", async () => {
  const s = await setup();
  s.zoom.roomPatch["rm-016"] = { status: "In Meeting" };
  const w = await walk(s, "rm-001", 6);
  assert.deepEqual(w.tried, ["Room 401", "Room 402"]);
  assert.equal(w.picked, "Room 402");
});

test("every fitting room fails fresh: could not check, never no free room", async () => {
  const s = await setup();
  s.zoom.deviceStatus = { "rm-016-disp": "Offline" };
  s.zoom.roomPatch["rm-017"] = { status: "In Meeting" };
  const w = await walk(s, "rm-001", 6);
  assert.deepEqual(w.tried, ["Room 401", "Room 402"]);
  assert.equal(w.picked, null);
  assert.equal(w.form, "could not check");
});

test("the problem room free and every other room busy: the No other room form", async () => {
  const s = await setup();
  s.zoom.set("rm-001", "Available", "Healthy");
  s.zoom.set("rm-016", "In Meeting", "Healthy");
  s.zoom.set("rm-017", "In Meeting", "Healthy");
  const w = await walk(s, "rm-001", 6);
  assert.deepEqual(w.tried, []);
  assert.equal(w.form, "no other room");
});

test("no room free and healthy near a problem room that is itself out: the none healthy form", async () => {
  const s = await setup();
  s.zoom.set("rm-016", "In Meeting", "Healthy");
  s.zoom.set("rm-017", "In Meeting", "Healthy");
  const w = await walk(s, "rm-001", 6);
  assert.equal(w.form, "none healthy");
});

test("too big a meeting for any free room: the seat-floor none form", async () => {
  const s = await setup();
  const w = await walk(s, "rm-001", 50);
  assert.equal(w.form, "none seats");
});

// Sonnet review of 7429853 (swap harness rare answers) and of 37845f9: a problem-history note, more than 3 fitting rooms,
// and a partly read list, walked end to end.
test("a fitting room with a reliability note is tried after the clean ones, and the note says to test it first", async () => {
  const s = await setup();
  s.zoom.set("rm-016", "Available", "Warning");
  for (let i = 0; i < 3; i++) { await s.call("what_changed", {}); s.later(3_600_000); }
  s.zoom.set("rm-016", "Available", "Healthy");
  let w = await walk(s, "rm-001", 6);
  assert.match(w.free, /^- Room 401 \(Zoom room rm-016\): seats 6; reliability: /m);
  assert.deepEqual(w.tried, ["Room 402"], "the clean room first");
  assert.equal(w.testFirst, false);
  s.zoom.roomPatch["rm-017"] = { status: "In Meeting" };
  w = await walk(s, "rm-001", 6);
  assert.deepEqual(w.tried, ["Room 402", "Room 401"]);
  assert.equal(w.picked, "Room 401");
  assert.equal(w.testFirst, true, "the room used has a problem-history note: test it first");
});

test("four fitting rooms, the first three fail fresh: stop at 3 and say 1 was not read fresh, never no free room", async () => {
  const s = await setup();
  s.zoom.addRoom("rm-090", "Room 404", 8);
  s.zoom.addRoom("rm-091", "Room 405", 10);
  for (const id of ["rm-016", "rm-090", "rm-091"]) s.zoom.roomPatch[id] = { status: "In Meeting" };
  const w = await walk(s, "rm-001", 6);
  assert.match(w.free, /^4 free rooms seat at least 6 people/);
  assert.deepEqual(w.tried, ["Room 401", "Room 404", "Room 405"]);
  assert.equal(w.picked, null);
  assert.equal(w.notRead, 1);
  assert.equal(w.form, "could not check");
});

test("a partly read room list with no fitting room left: could not check, never a none form", async () => {
  const s = await setup();
  (s.zoom.rooms as any).next_page_token = "more";
  s.zoom.set("rm-016", "In Meeting", "Healthy");
  s.zoom.set("rm-017", "In Meeting", "Healthy");
  const w = await walk(s, "rm-001", 6);
  assert.match(w.free, /Not everything could be read/);
  assert.match(w.free, /^Could not check:$/m);
  assert.equal(w.form, "could not check");
});

// The walker above follows these rules; if the prompt drops one, this fails (Sonnet review of 37845f9).
test("the rules the walker follows are the prompt's own words", async () => {
  const server = createServer({ client: new FakeAccount(), source: "zoom", cardHtml: null, snapshots: new MemorySnapshotStore(), account: "fake", now: () => NOW });
  const c = new Client({ name: "w", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([c.connect(a), server.connect(b)]);
  const r: any = await c.getPrompt({ name: "room_swap_note", arguments: { room: "Conference 4B", attendees: "6" } });
  const t = r.messages[0].content.text as string;
  for (const rule of [
    'Only a line whose text starts "seats " is a room that fits.',
    'the ones with no problem-history note (a "; " note after the seats) first',
    'followed by ": all clear." with that period',
    'it lists nothing under "Could not check:", it does not say "A meeting is running in it right now", and it says "seats <n>, fits a meeting of 6"',
    "Otherwise try the next fitting room, at most 3 in all; if you stop at 3, tell me how many fitting rooms were not read fresh.",
    "If the room you use has a problem-history note, say in the note to test it first.",
    'it says "No free room" ... "that was read seats at least 6 " (then "people" or "person")',
    'without "Not everything could be read" and without " with a Zoom id"; and it says nothing about rooms with "no known capacity", and lists nothing under "Could not check:"',
    "In every other case, write could not check for a free room that fits",
  ]) assert.ok(t.includes(rule), `the prompt says: ${rule}`);
});

// Codex review of 37845f9: the fresh read's seats count, not the list's (a room now read as seating 8 still fits 6).
test("fresh seats decide: a room listed as seating 8 and read fresh as 6 is rejected for 8; read fresh as 10 it passes", async () => {
  const s = await setup();
  s.zoom.addRoom("rm-090", "Room 404", 8);
  // Codex reviews of d9f6603 and af2d149: listed as seating 8, read fresh as 6, between the two calls.
  let w = await walk(s, "rm-001", 8, () => { s.zoom.extra["rm-090"]!.detail.basic.capacity = 6; });
  assert.match(w.free, /^- Room 404 \(Zoom room rm-090\): seats 8$/m);
  assert.deepEqual(w.tried, ["Room 404", "Room 402"]);
  assert.equal(w.picked, "Room 402");
  s.zoom.extra["rm-090"]!.detail.basic.capacity = 8;
  w = await walk(s, "rm-001", 8, () => { s.zoom.extra["rm-090"]!.detail.basic.capacity = 10; });
  assert.equal(w.picked, "Room 404");
});
