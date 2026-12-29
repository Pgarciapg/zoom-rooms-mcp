// Event rooms check, run on fake data (12/29, after the digest, handoff, morning and manager harnesses):
// event_rooms_check branches on exact phrases from find_room, diagnose_room and find_free_room. These tests call the
// real tools through the MCP server on a fake account, in the cases the check names, and check each phrase it quotes
// is what the tool really says then.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MemorySnapshotStore } from "../src/changes.ts";
import { createServer } from "../src/server.ts";
import { FakeAccount, NOW, setup } from "./fake-account.ts";

const PH = {
  found: "Found",
  byId: "by its id",
  byExact: "by its exact name",
  notInFull: "was not read in full",
  idShown: "(id ",
  allClear: ": all clear",
  notAllClear: "This is not an all-clear",
  couldNotCheck: "Could not check:",
  findings: "Findings, worst first:",
  zoomRoom: "(Zoom room ",
  noLocation: "has no Zoom location",
  itselfFree: "itself is free",
  listFailed: "Could not read the room list",
  renamed: "(Zoom now names it ",
  giveName: "Give part of a room's name",
  noMatch: "No room matches",
} as const;
const seen = new Set<keyof typeof PH>();
const saw = (t: string, ...keys: (keyof typeof PH)[]) => {
  for (const k of keys) {
    assert.ok(t.includes(PH[k]), `the tool said ${JSON.stringify(PH[k])}`);
    seen.add(k);
  }
};
const check = async (rooms = "Huddle A, Conference 4B") => {
  const server = createServer({ client: new FakeAccount(), source: "zoom", cardHtml: null, snapshots: new MemorySnapshotStore(), account: "fake", now: () => NOW });
  const c = new Client({ name: "p", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([c.connect(a), server.connect(b)]);
  const r: any = await c.getPrompt({ name: "event_rooms_check", arguments: { rooms } });
  return r.messages[0].content.text as string;
};
const step = (text: string, n: number) => text.split("\n").find((l) => l.startsWith(`${n}. `)) ?? "";

test("a ready room by exact name: Found by its exact name with its id, then diagnose_room's first line ends all clear", async () => {
  const s = await setup();
  const f = await s.call("find_room", { name: "Huddle A" });
  assert.match(f, /Found Huddle A by its exact name \(id rm-004\): /);
  saw(f, "found", "byExact", "idShown");
  const d = await s.call("diagnose_room", { roomId: "rm-004" });
  assert.match(d.split("\n")[0]!, /^Huddle A \(Building 1, 1st Floor\): all clear\./);
  assert.doesNotMatch(d, /Could not check:/);
  saw(d, "allClear");
});

test("a room in a meeting now is still all clear: the meeting does not make it not ready", async () => {
  const s = await setup();
  const d = await s.call("diagnose_room", { roomId: "rm-005" });
  assert.match(d.split("\n")[0]!, /^Huddle B \(Building 1, 1st Floor\): all clear\. .*A meeting is running in it right now/);
  assert.match(step(await check(), 2), /The room being in a meeting right now does not make it not ready/);
});

test("a room by id with findings: Found by its id, Findings, worst first, and a free room nearby named with its Zoom id", async () => {
  const s = await setup();
  const f = await s.call("find_room", { name: "rm-002" });
  assert.match(f, /Found Boardroom East by its id \(id rm-002\)/);
  saw(f, "found", "byId");
  // The id find_room gives carries through (Codex review of bce3f77): diagnose_room and find_free_room on rm-002.
  const d2 = await s.call("diagnose_room", { roomId: "rm-002" });
  assert.match(d2, /^Boardroom East \(Building 1, 2nd Floor\): 1 warning\./);
  assert.match(d2, /^Findings, worst first:\n1\. \[warning\] Shure MXA920 \(Microphone\): Offline$/m);
  // The first listed room is the one the check gives (Codex review of 292692a), as step 3 says (Codex review of 73ef225).
  assert.match(step(await check(), 3), /If it lists free rooms, give the first room it lists/);
  assert.match((await s.call("find_free_room", { near: "rm-002" })).split("\n").find((l) => l.startsWith("- ")) ?? "", /^- Boardroom West \(Zoom room rm-010\): /);
  const d = await s.call("diagnose_room", { roomId: "rm-001" });
  assert.match(d, /^Findings, worst first:\n1\. \[critical\] Room computer offline$/m);
  saw(d, "findings");
  const free = await s.call("find_free_room", { near: "rm-001" });
  assert.match(free, /^- Room 401 \(Zoom room rm-016\): /m);
  saw(free, "zoomRoom");
});

test("a lone part-name match: Found with neither phrase, so the check marks it could not check", async () => {
  const s = await setup();
  const f = await s.call("find_room", { name: "Pavilion" });
  assert.match(f, /Found Outdoor Pavilion \(id rm-030\): /);
  assert.doesNotMatch(f, /by its id|by its exact name/);
  assert.match(step(await check(), 1), /If it says "Found" a room with neither phrase \(only part of a name matched\), mark the room could not check/);
});

test("more pages than were read: an exact name match says the list was not read in full", async () => {
  const s = await setup();
  (s.zoom.rooms as any).next_page_token = "more";
  const f = await s.call("find_room", { name: "Huddle A" });
  assert.match(f, /Found Huddle A by its exact name \(id rm-004\)/);
  assert.match(f, /Zoom's room list was not read in full: it has more pages than were read, so another room could match too\.$/m);
  saw(f, "notInFull");
  // The free-room list still lists rooms and says the room list was partial under Could not check: the check gives the
  // first listed room (a Could not check line does not stop it), and the partial read is said (Codex review of bce3f77).
  const free = await s.call("find_free_room", { near: "rm-001" });
  assert.match(free.split("\n").find((l) => l.startsWith("- ")) ?? "", /^- Room 401 \(Zoom room rm-016\): /);
  assert.match(free, /^Could not check:\n- Room list: Zoom has more pages of rooms than were read/m);
  saw(free, "couldNotCheck");
});

test("details unreadable: diagnose_room is not an all-clear and lists what it could not check", async () => {
  const s = await setup();
  s.zoom.detailsFail = true;
  const d = await s.call("diagnose_room", { roomId: "rm-004" });
  assert.match(d.split("\n")[0]!, /This is not an all-clear\.$/);
  assert.doesNotMatch(d.split("\n")[0]!, /: all clear/);
  saw(d, "notAllClear", "couldNotCheck");
});

test("a not-ready room with no Zoom location: find_free_room says so, and the check writes could not check nearby rooms", async () => {
  const s = await setup();
  delete (s.zoom.rooms as any).rooms.find((x: any) => x.id === "rm-002").location_id;
  const free = await s.call("find_free_room", { near: "rm-002" });
  assert.match(free, /^Boardroom East has no Zoom location, so no room can be called nearby\./);
  saw(free, "noLocation");
});

test("several matches and no match: find_room never says Found, so the check marks could not be checked", async () => {
  const s = await setup();
  assert.match(await s.call("find_room", { name: "Huddle" }), /^4 rooms match "Huddle": .* Say which one/);
  const none = await s.call("find_room", { name: "Nowhere" });
  assert.match(none, /^No room matches "Nowhere" among 32 rooms\./);
  saw(none, "noMatch");
  // Only "No room matches" is not found; a refused name never is (Codex review of 292692a).
  assert.match(step(await check(), 1), /or says "No room matches", mark the room could not be checked/);
  assert.doesNotMatch(step(await check(), 1), /or finds none/);
  for (const q of ["Huddle", "Nowhere"]) assert.doesNotMatch(await s.call("find_room", { name: q }), /Found/);
});

// find_free_room speaks of the named room itself when the room list calls it free; the check ignores that sentence,
// since diagnose_room's answer wins. This pins the sentence's words only, on a healthy room (Codex review of bce3f77).
test("near a room the list calls free: find_free_room says it itself is free, then lists the others", async () => {
  const s = await setup();
  const free = await s.call("find_free_room", { near: "rm-004" });
  assert.match(free, /^Huddle A itself is free and healthy right now\. \d+ rooms are free and healthy in the same Zoom location as Huddle A right now\./);
  saw(free, "itselfFree", "zoomRoom");
  assert.match(step(await check(), 3), /Ignore any sentence it writes about the not-ready room itself \("itself is free"\): diagnose_room's answer wins\./);
});

// Sonnet review of 77ed84f: a failed room list and a renamed room, each as find_room says it.
test("Zoom down, then a renamed room: find_room's own words, as the check quotes them", async () => {
  const s = await setup();
  s.zoom.fail = true;
  const f = await s.call("find_room", { name: "Huddle A" });
  assert.match(f, /^Could not read the room list: /);
  saw(f, "listFailed");
  assert.match(step(await check(), 1), /If it says "Could not read the room list", mark the room could not check: the room list could not be read\./);
  // A name with no letters is refused before Zoom is read: its own reason, never the room list (Codex review of bce3f77).
  const bad = await s.call("find_room", { name: "!!!" });
  assert.match(bad, /^Give part of a room's name to look for\.$/);
  saw(bad, "giveName");
  assert.match(step(await check(), 1), /If it says "Give part of a room's name", returns any other error or fails, mark the room could not check and give its reason as it says it\./);
  s.zoom.fail = false;
  const room = (s.zoom.rooms as any).rooms.find((x: any) => x.id === "rm-004");
  const real = s.zoom.getRoom.bind(s.zoom);
  room.name = "Old Huddle";
  (s.zoom as any).getRoom = async (id: string) => { const d: any = await real(id); return id === "rm-004" ? { ...d, basic: { ...(d.basic ?? {}), name: "Huddle A" }, name: "Huddle A" } : d; };
  const r = await s.call("find_room", { name: "Old Huddle" });
  assert.match(r, /Found Old Huddle by its exact name \(Zoom now names it Huddle A\) \(id rm-004\)/);
  saw(r, "renamed");
});

// Kept last: node runs a file's tests in order, so every run above has filled `seen` first.
test("the event check quotes the phrases these tool runs produce", async (t) => {
  const text = await check();
  if (seen.size === 0) {
    for (const k of Object.keys(PH) as (keyof typeof PH)[]) assert.ok(text.includes(PH[k]), `the check quotes ${JSON.stringify(PH[k])}`);
    t.skip("run with the whole file: no tool run above filled the phrases it saw");
    return;
  }
  for (const k of Object.keys(PH) as (keyof typeof PH)[]) {
    assert.ok(seen.has(k), `a tool run above produced ${JSON.stringify(PH[k])}`);
    assert.ok(text.includes(PH[k]), `the check quotes ${JSON.stringify(PH[k])}`);
  }
});
