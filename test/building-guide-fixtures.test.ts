// Building room guide, run on fake data (1/1, after the swap note harness): building_room_guide branches on exact
// phrases from rooms_by_location's every_room view. These tests call the real tool through the MCP server on fake
// accounts, in the cases the guide names, and check each phrase it quotes is what the tool says.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ZoomApiError, type ZoomRoomsClient } from "../src/client.ts";
import { MemorySnapshotStore } from "../src/changes.ts";
import { createServer } from "../src/server.ts";
import { FakeAccount, NOW, setup } from "./fake-account.ts";

const PH = {
  roomLine: "  - ",
  seats: "seats ",
  seatsUnknown: "seats unknown",
  seatsFailed: "seats could not be read",
  notLooked: "seats not looked up",
  needs: "needs attention",
  inMeeting: "in a meeting",
  noHealth: "no health from Zoom",
  statusUnknown: "status unknown",
  sameName: "(Zoom room ",
  noId: "(no Zoom id, #",
  twoPlaces: "Zoom lists it in",
  couldNot: "Could not check:",
  missing: "some rooms here may be missing",
  ambiguous: "matches more than one place",
  listFailed: "Could not read the room list",
  treeFailed: "Zoom's location list could not be read",
  noPlace: "No place called",
  noneCounted: "No room is counted in",
  partRead: "the part of Zoom's room list that could be read",
  anywhere: "could be anywhere",
  noRooms: "No rooms in",
} as const;
const seen = new Set<keyof typeof PH>();
const saw = (t: string, ...keys: (keyof typeof PH)[]) => {
  for (const k of keys) {
    assert.ok(t.includes(PH[k]), `the tool said ${JSON.stringify(PH[k])}`);
    seen.add(k);
  }
};

const room = (id: string, name: string, location_id: string, status = "Available", health: string | null = "Healthy") => ({ ...(id ? { id } : {}), name, status, location_id, ...(health === null ? {} : { health }) });
const TREE = [
  { id: "b1", name: "Building 1", type: "building", parent_location_id: "" },
  { id: "f1", name: "1st Floor", type: "floor", parent_location_id: "b1" },
  { id: "f2", name: "2nd Floor", type: "floor", parent_location_id: "b1" },
  { id: "b2", name: "Building 2", type: "building", parent_location_id: "" },
  { id: "g1", name: "1st Floor", type: "floor", parent_location_id: "b2" },
  { id: "q1", name: 'Director\'s "East" Floor', type: "floor", parent_location_id: "b1" },
  { id: "q2", name: 'Director\'s "East" Floor', type: "floor", parent_location_id: "b2" },
  { id: "m1", name: "Matches More Than One Place (Annex)", type: "floor", parent_location_id: "b1" },
  { id: "u1", name: "", type: "floor", parent_location_id: "b2" },
  { id: "u2", name: "", type: "floor", parent_location_id: "" },
];
type Opts = { seats?: Record<string, number | "fail">; more?: boolean; treeFail?: boolean; listFail?: boolean; treeMore?: boolean };
const fake = (rooms: unknown[], o: Opts = {}): ZoomRoomsClient => ({
  listRooms: async () => {
    if (o.listFail) throw new ZoomApiError(503, "Zoom returned 503 Service Unavailable.");
    return { rooms, ...(o.more ? { next_page_token: "x" } : {}) } as any;
  },
  getRoom: async (id: string) => {
    const s = o.seats?.[id];
    if (s === "fail") throw new Error("boom");
    return (s ? { basic: { capacity: s } } : {}) as any;
  },
  getRoomDevices: async () => {
    throw new Error("rooms_by_location must not read devices");
  },
  listLocations: async () => {
    if (o.treeFail) throw new ZoomApiError(503, "Zoom returned 503 Service Unavailable.");
    return { locations: TREE, ...(o.treeMore ? { next_page_token: "y" } : {}) } as any;
  },
});
const connect = async (client: ZoomRoomsClient) => {
  const server = createServer({ client, source: "zoom", cardHtml: null, snapshots: new MemorySnapshotStore(), account: "fake", now: () => NOW });
  const c = new Client({ name: "g", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([c.connect(a), server.connect(b)]);
  return c;
};
const run = async (rooms: unknown[], place: string, o: Opts = {}) => {
  const c = await connect(fake(rooms, o));
  const r: any = await c.callTool({ name: "rooms_by_location", arguments: { place, every_room: true } });
  return (r.content as any[]).filter((x) => x.type === "text").map((x) => x.text).join("\n");
};
const guide = async (place = "Building 1") => {
  const c = await connect(new FakeAccount());
  const r: any = await c.getPrompt({ name: "building_room_guide", arguments: { place } });
  return r.messages[0].content.text as string;
};
const step1 = (t: string) => t.split("\n").find((l) => l.startsWith("1. ")) ?? "";

test("the demo building: room lines under each floor, seats, in a meeting, and a problem room's kind in brackets", async () => {
  const s = await setup();
  const t = await s.call("rooms_by_location", { place: "Building 1", every_room: true });
  assert.match(t, /^- Building 1, 4th Floor: 4 rooms/m);
  assert.match(t, /^  - Room 401: available, healthy, seats 6\.$/m);
  assert.match(t, /^  - Room 403: in a meeting, healthy, seats unknown \(Zoom gives no capacity\)\.$/m);
  assert.match(t, /^  - Conference 4B: offline, critical, needs attention \(offline, camera\), seats unknown/m);
  assert.match(t, /^  - Boardroom East: available, warning, needs attention \(audio\),/m);
  saw(t, "roomLine", "seats", "seatsUnknown", "needs", "inMeeting");
  const g = await guide();
  assert.match(g, /each room line it gives under that floor \(the lines starting with "  - " right under the floor\)/);
  assert.match(g, /Seats: the number after "seats" in its line\. If its line says "seats unknown", "seats could not be read" or "seats not looked up", write seats as not known/);
  assert.match(g, /only for a room the tool calls available or in a meeting with healthy health and no "needs attention", say working now/);
});

test("seats that could not be read, a room with no Zoom id, no health and an odd status: never fine, never a guessed size", async () => {
  const rooms = [
    room("a", "Alpha", "f1"),
    room("b", "Bravo", "f1", "Available", null),
    room("c", "Charlie", "f1", "Rebooting"),
    room("", "Delta", "f1"),
  ];
  const t = await run(rooms, "Building 1", { seats: { a: "fail", b: 8, c: 4 } });
  assert.match(t, /^  - Alpha: available, healthy, seats could not be read\.$/m);
  assert.match(t, /^  - Bravo: available, no health from Zoom, seats 8\.$/m);
  assert.match(t, /^  - Charlie: status unknown, healthy, seats 4\.$/m);
  assert.match(t, /^  - Delta: available, healthy, seats not looked up \(no Zoom id\)\.$/m);
  assert.match(t, /^Could not check:$/m);
  saw(t, "seatsFailed", "notLooked", "noHealth", "statusUnknown", "couldNot");
  const g = await guide();
  assert.match(g, /If it says "no health from Zoom", "status unknown" or another health word, say not checked; never call a room working when its health is not given\./);
  assert.match(g, /if its answer lists anything under "Could not check:"/);
});

test("two rooms of one name, one with no id, and a room Zoom lists in two places", async () => {
  const rooms = [
    room("a", "Huddle", "f1"),
    room("b", "Huddle", "f1"),
    room("", "Lobby", "f2"),
    room("", "Lobby", "f2"),
    room("m", "Studio", "f1"),
    room("m", "Studio", "f2"),
  ];
  const t = await run(rooms, "Building 1");
  assert.match(t, /^  - Huddle \(Zoom room a\): /m);
  assert.match(t, /^  - Huddle \(Zoom room b\): /m);
  assert.match(t, /^  - Lobby \(no Zoom id, #1\): /m);
  assert.match(t, /^  - Lobby \(no Zoom id, #2\): /m);
  assert.match(t, /^- Studio \(Zoom room m\): Zoom lists it in 2 places/m);
  saw(t, "sameName", "noId", "twoPlaces", "missing");
  const g = await guide();
  assert.match(g, /the tool adds "\(Zoom room \.\.\.\)" or "\(no Zoom id, #\.\.\.\)" after the name; keep that note/);
  assert.match(g, /if a line under "Could not check:" says "Zoom lists it in" more than one place, name that room in the guide as not checked/);
  assert.match(g, /or says "some rooms here may be missing", add one short line at the end/);
});

test("a place name on two buildings, the room list down: the guide stops on the tool's own words", async () => {
  const amb = await run([room("a", "A", "f1"), room("b", "B", "g1")], "1st Floor");
  assert.match(amb, /^"1st Floor" matches more than one place \(/);
  saw(amb, "ambiguous");
  const down = await run([], "Building 1", { listFail: true });
  assert.match(down, /^Could not read the room list/);
  saw(down, "listFailed");
  assert.match(step1(await guide("1st Floor")), /If its answer starts with a quoted name followed by " matches more than one place \(", ask me which one and write no guide\./);
});

// Found by this harness (1/1): a failed location list, a place with no rooms, and a partial list with no rooms here are
// each worded by the tool in ways step 1 did not quote ("no room is counted there" was vague, and a failed location
// list was not named at all), so a guide could be written from nothing or "no rooms" said from a partial read.
test("the location list down, no such place, no rooms, a partial list: the tool's own stop words, quoted by step 1", async () => {
  const tree = await run([room("a", "A", "f1")], "Building 1", { treeFail: true });
  assert.match(tree, /^Zoom's location list could not be read, so "Building 1" can't be found\./);
  saw(tree, "treeFailed");
  const none = await run([room("a", "A", "f1")], "Nowhere");
  assert.match(none, /^No place called "Nowhere" has rooms in Zoom's room list\./);
  saw(none, "noPlace");
  const part = await run([room("a", "A", "f1")], "Building 2", { more: true });
  assert.match(part, /^No rooms in Building 2 in the part of Zoom's room list that could be read\./);
  saw(part, "partRead");
  const s1 = step1(await guide());
  assert.match(s1, /If it says "Could not read the room list" or "Zoom's location list could not be read", say the rooms could not be read and why, as it says it, and write no guide\./);
  assert.match(s1, /If it starts "No place called", "No rooms in" or "No room is counted in", write no guide: say no rooms were found there, as it says it, unless it also says/);
  assert.doesNotMatch(s1, /no room is counted there/);
});

test("a place whose only room is counted in another place: No room is counted in, with the room under Could not check", async () => {
  const t = await run([room("m", "Studio", "f1"), room("m", "Studio", "g1")], "Building 2");
  assert.match(t, /^No room is counted in Building 2: Zoom also lists a room here, counted in another place \(see below\)\./);
  assert.match(t, /^- Studio \(Zoom room m\): Zoom lists it in 2 places/m);
  saw(t, "noneCounted", "twoPlaces");
  assert.match(step1(await guide()), /and name any room it lists under "Could not check:" as not checked/);
});

// Sonnet review of 18bcb6a: a no-rooms answer is not "none" when the location list was only partly read or some rooms
// have no Zoom location: the tool says so under "Could not check:" or with "could be anywhere", and the guide says it.
test("no rooms found, but the location list was partly read or rooms could be anywhere: never said as none", async () => {
  const tree = await run([room("a", "A", "f1")], "Building 7", { treeMore: true });
  assert.match(tree, /^No place called "Building 7" has rooms in Zoom's room list\./);
  assert.match(tree, /^Could not check:$/m);
  assert.match(tree, /^- Places: .*so a place by that name may be missed or incomplete\.$/m);
  const loose = await run([room("a", "A", "f1"), room("z", "Loose", "")], "Building 2");
  assert.match(loose, /could be anywhere \(see below\)/);
  saw(loose, "anywhere");
  const s1 = step1(await guide());
  // Any other answer with no floor lines (a connection that cannot read locations, say) is a stop, never a guide.
  assert.match(s1, /If it gives any other answer with no floor lines \(lines like "- <floor>: <n> rooms"\), say what it says and write no guide\./);
  assert.match(await guide(), /this wins over its floor line, so never say it is working now\./);
  assert.match(s1, /unless it also says "the part of Zoom's room list that could be read", says rooms "could be anywhere", or lists anything under "Could not check:": then say rooms there could not be checked, as it says why, never that there are none\./);
});

// Codex review of 8d1d859: a place name with quotes is printed raw, not JSON-escaped, so the ambiguity check quotes the
// tool's words alone; and a place whose rooms are all counted elsewhere may name more than one room.
test("a place name with quotes on two buildings, and two rooms counted elsewhere: the tool's raw words", async () => {
  const amb = await run([room("a", "A", "q1"), room("b", "B", "q2")], 'Director\'s "East" Floor');
  assert.match(amb, /^"Director's "East" Floor" matches more than one place \(/);
  assert.doesNotMatch(amb, /\\"/, "the tool prints no JSON escapes");
  const s1 = step1(await guide('Director\'s "East" Floor'));
  assert.match(s1, /If its answer starts with a quoted name followed by " matches more than one place \(", ask me which one and write no guide\./);
  assert.doesNotMatch(s1, /\\" "matches more than one place"/);
  const two = await run([room("m", "Studio", "f1"), room("m", "Studio", "g1"), room("n", "Boardroom", "f1"), room("n", "Boardroom", "g1")], "Building 2");
  assert.match(two, /^No room is counted in Building 2: Zoom also lists 2 rooms here, counted in another place \(see below\)\./);
  assert.match(two, /^- Studio \(Zoom room m\): Zoom lists it in 2 places/m);
  assert.match(two, /^- Boardroom \(Zoom room n\): Zoom lists it in 2 places/m);
  assert.match(s1, /With "No room is counted in", say each room it names there is counted in another place/);
});

// Muse confirmed 1/1 (found by this harness): a real building with no rooms read as "No place called", as if Zoom had no
// such place. It now says "No rooms in" the place, and a name Zoom does not know still says "No place called".
test("a real building with no rooms: No rooms in it, never No place called", async () => {
  const empty = await run([room("a", "A", "f1")], "Building 2");
  assert.match(empty, /^No rooms in Building 2 in Zoom's room list\. Ask without a place to see every place\.$/);
  saw(empty, "noRooms");
  const part = await run([room("a", "A", "f1")], "Building 2", { more: true });
  assert.match(part, /^No rooms in Building 2 in the part of Zoom's room list that could be read\./);
  const none = await run([room("a", "A", "f1")], "Nowhere");
  assert.match(none, /^No place called "Nowhere" has rooms in Zoom's room list\./);
});

// Codex review of 6cbfa3c: an empty place with no name is named by its code; a name on two places asks which even when
// one is empty; a floor whose name holds the ambiguity words is not an ambiguity.
test("an unnamed empty floor, a floor name on an empty and a full place, and a floor named like the ambiguity words", async () => {
  const unnamed = await run([room("a", "A", "f1")], "u1");
  assert.match(unnamed, /^No rooms in \S/);
  assert.doesNotMatch(unnamed, /No rooms in  in/, "never a blank place name");
  // With no name and no named parent, the location code names it (Codex review of 37845f9).
  assert.match(await run([room("a", "A", "f1")], "u2"), /^No rooms in u2 in Zoom's room list\./);
  const both = await run([room("a", "A", "f1")], "1st Floor");
  assert.match(both, /^"1st Floor" matches more than one place \(/);
  assert.match(both, /location code f1/);
  assert.match(both, /location code g1/);
  const odd = await run([room("a", "A", "m1")], "Matches More Than One Place (Annex)");
  assert.doesNotMatch(odd, /^"[^"]*" matches more than one place \(/);
  assert.match(odd.split("\n")[0]!, /^1 room in 1 place in /);
});

// Kept last: node runs a file's tests in order, so every run above has filled `seen` first.
test("the guide quotes the phrases these tool runs produce", async (t) => {
  const text = await guide();
  if (seen.size === 0) {
    for (const k of Object.keys(PH) as (keyof typeof PH)[]) assert.ok(text.includes(PH[k]), `the guide quotes ${JSON.stringify(PH[k])}`);
    t.skip("run with the whole file: no tool run above filled the phrases it saw");
    return;
  }
  for (const k of Object.keys(PH) as (keyof typeof PH)[]) {
    assert.ok(seen.has(k), `a tool run above produced ${JSON.stringify(PH[k])}`);
    assert.ok(text.includes(PH[k]), `the guide quotes ${JSON.stringify(PH[k])}`);
  }
});
