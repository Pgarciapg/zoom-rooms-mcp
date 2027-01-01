// Meeting-day room swap note, end to end on fake data (1/1, from the Codex review of 6f02b6d): the note's steps 2 to 4
// walked in code on the real tools' answers, the way the prompt tells a model to, so a room that passed the seat filter
// and then fails its fresh check, or turned busy, is skipped for the next one, and the none cases land on the right form.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setup } from "./fake-account.ts";

type S = Awaited<ReturnType<typeof setup>>;
const esc = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Steps 2 to 4 of room_swap_note, as written: fitting rooms in find_free_room's order (no "; " note first), at most 3
// read fresh with diagnose_room; the first that passes is used; with none, the clean none forms or could not check.
const walk = async (s: S, near: string, n: number) => {
  const free = await s.call("find_free_room", { near, min_seats: n });
  const fitting = [...free.matchAll(/^- (.+) \(Zoom room (\S+)\): seats (\d+)(; .*)?$/gm)].map((m) => ({ name: m[1]!, id: m[2]!, seats: m[3]!, note: !!m[4] }));
  fitting.sort((a, b) => Number(a.note) - Number(b.note));
  const tried: string[] = [];
  for (const r of fitting.slice(0, 3)) {
    tried.push(r.name);
    const d = await s.call("diagnose_room", { roomId: r.id, attendees: n });
    const first = d.split("\n")[0]!;
    const pass = new RegExp(`^${esc(r.name)}( \\([^)]*\\))?: all clear\\. `).test(first) && !d.includes("Could not check:") && !d.includes("A meeting is running in it right now") && d.includes(`seats ${r.seats}, fits a meeting of ${n}`);
    if (pass) return { free, tried, picked: r.name, form: "room" as const };
  }
  const clean = !free.includes("Not everything could be read") && !free.includes(" with a Zoom id") && !free.includes("no known capacity") && !free.includes("Could not check:") && fitting.length === 0;
  const none = free.split("\n")[0]!.replace(/^.*? itself is [^.]*\. /, "");
  const form = !clean ? ("could not check" as const) : none.startsWith("No other room") ? ("no other room" as const) : none.startsWith("No room is free and healthy") ? ("none healthy" as const) : none.startsWith("No free room") ? ("none seats" as const) : ("could not check" as const);
  return { free, tried, picked: null, form };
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
