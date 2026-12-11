import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { DemoZoomRoomsClient, type ZoomRoomsClient } from "../src/client.ts";
import { accountFingerprint, compare, FileSnapshotStore, MemorySnapshotStore, nextSnapshot, readAccount, type SnapshotStore } from "../src/changes.ts";
import { createServer } from "../src/server.ts";

type Result = { content: { type: string; text: string }[]; structuredContent?: any; isError?: boolean };
const NOW = Date.parse("2026-11-20T17:00:00Z");
const DAY = 86_400_000;

const connect = async (client: ZoomRoomsClient = new DemoZoomRoomsClient(), opts: { snapshots?: SnapshotStore; source?: "demo" | "zoom"; account?: string; now?: () => number } = {}) => {
  const server = createServer({ client, source: opts.source ?? "demo", cardHtml: null, snapshots: opts.snapshots, account: opts.account, now: opts.now ?? (() => NOW) });
  const c = new Client({ name: "t", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([c.connect(a), server.connect(b)]);
  return c;
};
const call = async (c: Client, args: Record<string, unknown> = {}) => (await c.callTool({ name: "what_changed", arguments: args })) as Result;

/** A small fake account whose rooms, issues and devices a test can change between checks. */
const fakeAccount = () => {
  const state = {
    rooms: [
      { id: "r1", name: "Room One", status: "Available", health: "Healthy" },
      { id: "r2", name: "Room Two", status: "Available", health: "Warning" },
    ] as any[],
    issues: { r2: [{ issue: "Microphone offline" }] } as Record<string, any[]>,
    devices: { r2: [{ name: "Ceiling Mic", device_type: "Microphone", status: "Offline" }] } as Record<string, any[]>,
    nextToken: "",
    failDetail: new Set<string>(),
  };
  const client: ZoomRoomsClient = {
    listRooms: async () => ({ rooms: state.rooms, next_page_token: state.nextToken }),
    getRoom: async (id) => {
      if (state.failDetail.has(id)) throw new Error("timeout");
      return { ...state.rooms.find((r) => r.id === id), issues: state.issues[id] ?? [] };
    },
    getRoomDevices: async (id) => {
      if (state.failDetail.has(id)) throw new Error("timeout");
      return { devices: state.devices[id] ?? [{ name: "Controller", device_type: "Controller", status: "Online" }] };
    },
  };
  return { state, client };
};

test("demo: compares with the campus a day earlier, worst first, then says nothing changed", async () => {
  const c = await connect();
  const r = await call(c);
  assert.ok(!r.isError, r.content[0]!.text);
  const text = r.content[0]!.text;
  assert.equal(r.structuredContent.summary, "3 rooms changed, 2 for the worse since the last check (1 day ago).");
  assert.match(text, /Conference 4B:\n- \[worse\] Went offline \(was Available\)\./);
  assert.match(text, /New issue: USB camera disconnected \(the room was healthy at the last check\)/);
  assert.match(text, /Room 401:\n- \[better\] Health better: Healthy \(was Warning\)\.\n- \[better\] Issue closed: Display disconnected\.\n- \[better\] Display \(Display\): back online \(was Offline\)\./);
  assert.ok(text.indexOf("Conference 4B") < text.indexOf("Room 401"), "worse rooms come first");
  assert.doesNotMatch(text, /Boardroom East/, "an unchanged problem room is not a change");
  assert.match(text, /demo memory only \(nothing is written to disk\)/);
  // The demo's problem rooms reach 3 checks in a row with a problem over the next calls (12/11): each is said once as a
  // repeat problem, nothing else changes, and then nothing changed at all.
  const again = await call(c);
  assert.equal(again.structuredContent.summary, "1 room is now a repeat problem (a problem in 3 checks in a row); nothing else changed since the last check (less than a minute ago).");
  const third = await call(c);
  assert.equal(third.structuredContent.summary, "2 rooms are now a repeat problem (a problem in 3 checks in a row); nothing else changed since the last check (less than a minute ago).");
  const fourth = await call(c);
  assert.equal(fourth.structuredContent.summary, "Nothing changed since the last check (less than a minute ago).");
});

test("first run says there is nothing to compare and saves a starting point; save false keeps it", async () => {
  const { client } = fakeAccount();
  const store = new MemorySnapshotStore();
  const c = await connect(client, { snapshots: store, source: "zoom", account: "acct" });
  const dry = await call(c, { save: false });
  assert.equal(dry.structuredContent.summary, "No previous check to compare against.");
  assert.equal(store.load(), null);
  await call(c);
  assert.deepEqual(Object.keys(store.load()!.rooms).sort(), ["r1", "r2"]);
});

test("issues, devices, status and health changes in both directions", async () => {
  const { state, client } = fakeAccount();
  const store = new MemorySnapshotStore();
  let t = NOW;
  const c = await connect(client, { snapshots: store, source: "zoom", account: "acct", now: () => t });
  await call(c);
  state.rooms = [{ id: "r1", name: "Room One", status: "Offline", health: "Critical" }, { id: "r2", name: "Room Two", status: "Available", health: "Healthy" }];
  state.issues = { r1: [{ issue: "Camera disconnected" }], r2: [] };
  state.devices = { r1: [{ name: "Rally", device_type: "Camera", status: "Disconnected" }], r2: [{ name: "Ceiling Mic", device_type: "Microphone", status: "Online" }] };
  t = NOW + 2 * 3_600_000;
  const r = await call(c);
  const text = r.content[0]!.text;
  assert.equal(r.structuredContent.summary, "2 rooms changed, 1 for the worse since the last check (2 hours ago).");
  assert.match(text, /Room One:\n- \[worse\] Went offline/);
  assert.match(text, /\[better\] Issue closed: Microphone offline\./);
  assert.match(text, /\[better\] Ceiling Mic \(Microphone\): back online \(was Offline\)\./);
});

test("a room whose detail could not be read is not compared, and its last reading is kept", async () => {
  const { state, client } = fakeAccount();
  const store = new MemorySnapshotStore();
  const c = await connect(client, { snapshots: store, source: "zoom", account: "acct" });
  await call(c);
  const kept = store.load()!.rooms.r2!.detail;
  state.failDetail.add("r2");
  state.issues.r2 = [];
  const r = await call(c);
  assert.doesNotMatch(r.content[0]!.text, /Issue closed|back online/);
  assert.match(r.content[0]!.text, /Room Two: issues and devices could not be read \(timeout\)/);
  assert.match(r.structuredContent.summary, /^No changes in what could be compared/);
  // Kept as it was, plus the marker that this check needed it and could not read it (11/30).
  const { triedAt, ...keptNow } = store.load()!.rooms.r2!.detail as any;
  assert.deepEqual(keptNow, kept);
  assert.ok(triedAt, "the failed read is marked");
});

test("a partial room list never calls rooms added or removed, and keeps missing rooms for later", async () => {
  const { state, client } = fakeAccount();
  const store = new MemorySnapshotStore();
  const c = await connect(client, { snapshots: store, source: "zoom", account: "acct" });
  await call(c);
  state.rooms = [state.rooms[1]];
  state.nextToken = "more";
  const r = await call(c);
  assert.doesNotMatch(r.content[0]!.text, /No longer in the account/);
  assert.match(r.content[0]!.text, /Room One: not in this check's room list, which was not read in full/);
  assert.ok(store.load()!.rooms.r1, "the unread room keeps its last reading");
  // A full list later can say it was removed.
  state.nextToken = "";
  const full = await call(c);
  assert.match(full.content[0]!.text, /Room One:\n- \[changed\] No longer in the account's room list/);
});

test("a new room is only called new between two full lists", async () => {
  const { state, client } = fakeAccount();
  const store = new MemorySnapshotStore();
  const c = await connect(client, { snapshots: store, source: "zoom", account: "acct" });
  await call(c);
  state.rooms = [...state.rooms, { id: "r3", name: "Room Three", status: "Available", health: "Healthy" }];
  const r = await call(c);
  assert.match(r.content[0]!.text, /Room Three:\n- \[changed\] New room in the account \(Available, Healthy\)\./);
});

test("a saved check from another account is refused, not compared or overwritten", async () => {
  const { client } = fakeAccount();
  const store = new MemorySnapshotStore();
  await call(await connect(client, { snapshots: store, source: "zoom", account: "acct-a" }));
  const before = JSON.stringify(store.load());
  const r = await call(await connect(client, { snapshots: store, source: "zoom", account: "acct-b" }));
  assert.equal(r.isError, true);
  assert.match(r.content[0]!.text, /different Zoom account/);
  assert.equal(JSON.stringify(store.load()), before);
  assert.equal(accountFingerprint("123").length, 16);
  assert.notEqual(accountFingerprint("123"), accountFingerprint("124"));
  assert.doesNotMatch(accountFingerprint("123"), /123/);
});

test("the file is private to its owner, and an unreadable file is kept aside", async () => {
  const dir = mkdtempSync(join(tmpdir(), "zr-"));
  const path = join(dir, "sub", "last.json");
  const { client } = fakeAccount();
  const c = await connect(client, { snapshots: new FileSnapshotStore(path), source: "zoom", account: "acct" });
  await call(c);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(statSync(join(dir, "sub")).mode & 0o777, 0o700);
  writeFileSync(path, "{nope");
  const r = await call(c);
  assert.match(r.content[0]!.text, /could not be used: .*kept as .*unreadable-/s);
  const aside = readdirSync(join(dir, "sub")).find((f) => f.includes("unreadable-"))!;
  assert.equal(readFileSync(join(dir, "sub", aside), "utf8"), "{nope");
  writeFileSync(path, JSON.stringify({ version: 1, account: "acct", fullListAt: null, rooms: { r1: { list: { name: 5 } } } }));
  const bad = await call(c, { save: false });
  assert.equal(bad.isError, true);
});

test("pure compare: a room healthy last time with no detail read gets 'new' only for what it shows now", async () => {
  const { state, client } = fakeAccount();
  const first = await readAccount(client, null);
  const snap = nextSnapshot(first, null, "acct", NOW - DAY);
  assert.equal(snap.rooms.r1!.detail, undefined, "a healthy room not read in detail saves no detail");
  state.rooms[0] = { ...state.rooms[0], health: "Warning" };
  state.issues.r1 = [{ issue: "High CPU" }];
  const out = compare(await readAccount(client, snap), snap, NOW);
  assert.ok(out.changes.some((x) => x.text === "New issue: High CPU (the room was healthy at the last check)."));
});

// ---- regressions from the Sonnet adversarial review ----
test("review: a room list in an odd shape is an error, not every room removed; nothing is saved", async () => {
  for (const bad of [{ rooms: "x" }, {}, null, { error: "oops" }]) {
    const { client } = fakeAccount();
    const store = new MemorySnapshotStore();
    await call(await connect(client, { snapshots: store, source: "zoom", account: "acct" }));
    const before = JSON.stringify(store.load());
    const odd: ZoomRoomsClient = { ...client, listRooms: async () => bad };
    const r = await call(await connect(odd, { snapshots: store, source: "zoom", account: "acct" }));
    assert.equal(r.isError, true, JSON.stringify(bad));
    assert.match(r.content[0]!.text, /unexpected shape/);
    assert.equal(JSON.stringify(store.load()), before);
  }
});

test("review: an empty room list after a non-empty one is treated as incomplete", async () => {
  const { state, client } = fakeAccount();
  const store = new MemorySnapshotStore();
  const c = await connect(client, { snapshots: store, source: "zoom", account: "acct" });
  await call(c);
  state.rooms = [];
  const r = await call(c);
  assert.doesNotMatch(r.content[0]!.text, /No longer in the account/);
  assert.match(r.content[0]!.text, /Zoom returned no rooms, though there were rooms last time/);
  assert.equal(Object.keys(store.load()!.rooms).length, 2);
});

test("review: an unreadable or missing issues list is unknown, never 'Issue closed'", async () => {
  for (const variant of ["odd-issue", "no-issues"]) {
    const { state, client } = fakeAccount();
    const store = new MemorySnapshotStore();
    const c = await connect(client, { snapshots: store, source: "zoom", account: "acct" });
    await call(c);
    state.rooms[1] = { ...state.rooms[1], health: "Healthy" };
    state.devices.r2 = [{ name: "Ceiling Mic", device_type: "Microphone", status: "Online" }];
    const shaped: ZoomRoomsClient = { ...client, getRoom: async (id) => (variant === "odd-issue" ? { id, issues: [{ issue_name: "Microphone offline" }] } : { id }) };
    const r = await call(await connect(shaped, { snapshots: store, source: "zoom", account: "acct" }));
    assert.doesNotMatch(r.content[0]!.text, /Issue closed/, variant);
    // Since 11/25 a profile with no issues list (Zoom's documented shape) still has its devices compared.
    if (variant === "odd-issue") assert.match(r.content[0]!.text, /Room Two: issues and devices could not be read/, variant);
    else assert.match(r.content[0]!.text, /Open issues for Room Two: Zoom's room profile gives no issues list, so open issues were not compared/, variant);
  }
});

test("review: Offline to a missing or odd status is not 'back online'", async () => {
  const { state, client } = fakeAccount();
  const store = new MemorySnapshotStore();
  const c = await connect(client, { snapshots: store, source: "zoom", account: "acct" });
  state.rooms[0] = { ...state.rooms[0], status: "Offline" };
  await call(c);
  state.rooms[0] = { id: "r1", name: "Room One", health: "Healthy" };
  const r = await call(c);
  assert.doesNotMatch(r.content[0]!.text, /Back online/);
  assert.match(r.content[0]!.text, /Room One: Zoom gave no status this time, so it was not compared/);
});

// Codex review (11/30, changes.ts:335): Offline, then no status, then Offline again is one outage, never two.
test("review: a missing status between two Offline reads never reports a second outage", async () => {
  const { state, client } = fakeAccount();
  const store = new MemorySnapshotStore();
  const c = await connect(client, { snapshots: store, source: "zoom", account: "acct" });
  await call(c);
  state.rooms[0] = { ...state.rooms[0], status: "Offline" };
  const first = await call(c);
  assert.match(first.content[0]!.text, /Went offline/);
  state.rooms[0] = { id: "r1", name: "Room One", health: state.rooms[0].health };
  await call(c);
  state.rooms[0] = { ...state.rooms[0], status: "Offline" };
  const third = await call(c);
  assert.doesNotMatch(third.content[0]!.text, /Went offline/, third.content[0]!.text);
});

test("review: room ids like 'constructor' and '__proto__' do not crash or corrupt the snapshot", async () => {
  const { state, client } = fakeAccount();
  state.rooms = [{ id: "constructor", name: "C", status: "Available", health: "Healthy" }, { id: "__proto__", name: "P", status: "Available", health: "Healthy" }];
  const dir = mkdtempSync(join(tmpdir(), "zr-"));
  const store = new FileSnapshotStore(join(dir, "s.json"));
  const c = await connect(client, { snapshots: store, source: "zoom", account: "acct" });
  const first = await call(c);
  assert.ok(!first.isError, first.content[0]!.text);
  const again = await call(c);
  assert.ok(!again.isError, again.content[0]!.text);
  assert.equal(again.structuredContent.summary, "Nothing changed since the last check (less than a minute ago).");
  assert.deepEqual(Object.keys(store.load()!.rooms).sort(), ["__proto__", "constructor"]);
});

test("review: duplicate room ids are noted and block added/removed claims", async () => {
  const { state, client } = fakeAccount();
  const store = new MemorySnapshotStore();
  const c = await connect(client, { snapshots: store, source: "zoom", account: "acct" });
  await call(c);
  state.rooms = [state.rooms[0], state.rooms[0]];
  const r = await call(c);
  assert.match(r.content[0]!.text, /room id r1 appeared twice/);
  assert.doesNotMatch(r.content[0]!.text, /No longer in the account/);
});

test("review: 'since the last check' is the latest reading; rooms kept from an older check say how old theirs is", async () => {
  const { state, client } = fakeAccount();
  const store = new MemorySnapshotStore();
  let t = NOW;
  const c = await connect(client, { snapshots: store, source: "zoom", account: "acct", now: () => t });
  await call(c);
  const all = state.rooms;
  state.rooms = [all[1]];
  state.nextToken = "more";
  t = NOW + 3 * DAY;
  await call(c);
  state.rooms = all;
  state.nextToken = "";
  t = NOW + 3 * DAY + 2 * 3_600_000;
  const r = await call(c);
  assert.match(r.structuredContent.summary, /since the last check \(2 hours ago\)/);
  assert.match(r.content[0]!.text, /1 room was compared with an older reading, from 3 days ago/);
});

// From the ship pipeline's Codex review (2026-11-24): an offline device that disappears from Zoom's device list was
// reported "back online", though recovery was never seen.
test("an offline device that is gone from the device list is not 'back online'", async () => {
  const { state, client } = fakeAccount();
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct" });
  await call(c);
  state.devices.r2 = [{ name: "Controller", device_type: "Controller", status: "Online" }];
  const r = await call(c);
  const text = r.content[0]!.text;
  assert.doesNotMatch(text, /Ceiling Mic \(Microphone\): back online/);
  assert.match(text, /\[changed\] Ceiling Mic \(Microphone\): no longer in the room's device list \(was Offline\); not counted as back online\./);
  // Still listed and online now: back online, as before.
  state.devices.r2 = [{ name: "Ceiling Mic", device_type: "Microphone", status: "Offline" }];
  await call(c);
  state.devices.r2 = [{ name: "Ceiling Mic", device_type: "Microphone", status: "Online" }];
  assert.match((await call(c)).content[0]!.text, /\[better\] Ceiling Mic \(Microphone\): back online \(was Offline\)\./);
});

// Sonnet review of 9296d6e: a check saved before device_hostname was read keyed the device "Unnamed device (Type)".
test("a check saved under the old unnamed key does not report the same down device as newly offline", async () => {
  const { state, client } = fakeAccount();
  state.devices = { r2: [{ device_hostname: "Lobby-PC", device_type: "Panel", status: "Offline" }] };
  const store = new MemorySnapshotStore();
  const c = await connect(client, { snapshots: store, source: "zoom", account: "acct" });
  await call(c);
  const old = store.load()!;
  const d = old.rooms.r2!.detail!;
  d.down = { "Unnamed device (Panel)": "Offline" };
  d.seen = ["Unnamed device (Panel)"];
  store.save(old);
  const text = (await call(c)).content[0]!.text;
  assert.doesNotMatch(text, /was online|no longer in the room's device list/, text);
});

// Codex review of b4974a8 (HIGH): two overlapping what_changed calls; the slow older one must not overwrite the newer save.
test("overlapping what_changed calls run one after the other, so the newest reading is the one saved", async () => {
  const { state, client } = fakeAccount();
  const store = new MemorySnapshotStore();
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let slow = true;
  const realList = client.listRooms.bind(client);
  client.listRooms = async () => {
    const snap = structuredClone(await realList());
    if (slow) {
      slow = false;
      await gate;
    }
    return snap;
  };
  const c = await connect(client, { snapshots: store, source: "zoom", account: "acct" });
  const first = call(c); // reads Room One Available, then waits
  await new Promise((r) => setTimeout(r, 10));
  state.rooms = [{ id: "r1", name: "Room One", status: "Offline", health: "Critical" }, state.rooms[1]];
  const second = call(c);
  await new Promise((r) => setTimeout(r, 10));
  release();
  await Promise.all([first, second]);
  assert.equal(store.load()!.rooms.r1!.list.status, "Offline");
});

// Codex review of 8cbfc99 (HIGH): Zoom's documented room profile has no issues list; devices must still be compared.
test("a controller going offline is reported when the room profile has no issues list", async () => {
  const { state, client } = fakeAccount();
  const plain: ZoomRoomsClient = { ...client, getRoom: async (id) => ({ id, basic: { name: id } }) };
  state.rooms = [{ id: "b", name: "Board", status: "Available" }];
  state.devices = { b: [{ device_hostname: "Board-Ctl", device_type: "Controller", status: "Online" }] };
  const store = new MemorySnapshotStore();
  const c = await connect(plain, { snapshots: store, source: "zoom", account: "acct" });
  await call(c);
  state.devices = { b: [{ device_hostname: "Board-Ctl", device_type: "Controller", status: "Offline" }] };
  const text = (await call(c)).content[0]!.text;
  assert.match(text, /Board-Ctl \(Controller\): Offline \(was online\)/, text);
});

// Codex review of 8cbfc99 (HIGH): two server processes share one saved check.
test("a check never overwrites a newer one another process saved while it was reading", async () => {
  const { state, client } = fakeAccount();
  const store = new MemorySnapshotStore();
  const c = await connect(client, { snapshots: store, source: "zoom", account: "acct" });
  await call(c);
  const realList = client.listRooms.bind(client);
  let other: any = null;
  client.listRooms = async () => {
    const out = await realList();
    // Meanwhile another process saves a newer check.
    other = structuredClone(store.load()!);
    other.rooms.r1.list.status = "Offline";
    store.save(other);
    return out;
  };
  state.rooms[0] = { ...state.rooms[0], status: "Available" };
  const r = await call(c);
  assert.match(r.content[0]!.text, /could NOT be saved \(another check was saved while this one was reading Zoom/);
  assert.equal(store.load()!.rooms.r1!.list.status, "Offline");
});

// Codex review of bc4f318 (HIGH): a profile without issues must not erase the last known open issue.
test("an open issue survives a check whose profile has no issues list, and its closure is reported later", async () => {
  const { state, client } = fakeAccount();
  const store = new MemorySnapshotStore();
  const c = await connect(client, { snapshots: store, source: "zoom", account: "acct" });
  await call(c); // Room Two: "Microphone offline" open
  const plain: ZoomRoomsClient = { ...client, getRoom: async (id) => ({ id }) };
  await call(await connect(plain, { snapshots: store, source: "zoom", account: "acct" }));
  assert.deepEqual(store.load()!.rooms.r2!.detail!.issues, ["Microphone offline"]);
  const kept = store.load()!.rooms.r2!.detail!;
  assert.ok(kept.issuesAt && kept.issuesAt <= kept.at, JSON.stringify(kept));
  state.issues = { r2: [] };
  const text = (await call(c)).content[0]!.text;
  assert.match(text, /Issue closed: Microphone offline/, text);
});

// Follow-up of changes.ts:759 (12/2): issues kept from an older reading date a closure or a new issue by that reading.
test("an issue closed after checks with no issues list is dated by the reading that last saw its issues", async () => {
  const { state, client } = fakeAccount();
  const store = new MemorySnapshotStore();
  let t = NOW;
  const clock = { now: () => t };
  const c = await connect(client, { snapshots: store, source: "zoom", account: "acct", ...clock });
  await call(c); // Room Two: "Microphone offline" open
  t += 3_600_000;
  const plain: ZoomRoomsClient = { ...client, getRoom: async (id) => ({ id }) };
  await call(await connect(plain, { snapshots: store, source: "zoom", account: "acct", ...clock }));
  t += 3_600_000;
  state.issues = { r2: [{ issue: "Camera offline" }] };
  const text = (await call(c)).content[0]!.text;
  assert.match(text, /Issue closed: Microphone offline \(still open when issues were last read, 2 hours ago\)/, text);
  assert.match(text, /New issue: Camera offline \(not open when issues were last read, 2 hours ago\)/, text);
  // The headline says "since the last check", so the issue reading's age is said under Not compared (Codex, 12/2).
  assert.match(text, /Room Two: issues compared with their last reading, from 2 hours ago \(Zoom gave no issues list in between\), so an issue change may be older than the last check/, text);
  // The next check read issues itself, so it dates nothing.
  t += 3_600_000;
  state.issues = { r2: [] };
  const after = (await call(c)).content[0]!.text;
  assert.match(after, /Issue closed: Camera offline\./, after);
  assert.doesNotMatch(after, /issues were last read/, after);
});

// Codex review of 0c9bae4: the failed-read note and the closure line must not give the issues two different ages.
test("after a failed read, devices and issues are each dated by their own last reading", async () => {
  const { state, client } = fakeAccount();
  const store = new MemorySnapshotStore();
  let t = NOW;
  const clock = { now: () => t };
  const c = await connect(client, { snapshots: store, source: "zoom", account: "acct", ...clock });
  await call(c); // 0h: issues and devices read
  t += 3_600_000;
  const plain: ZoomRoomsClient = { ...client, getRoom: async (id) => ({ id }) };
  await call(await connect(plain, { snapshots: store, source: "zoom", account: "acct", ...clock })); // 1h: devices only
  t += 3_600_000;
  state.failDetail.add("r2");
  await call(c); // 2h: detail read fails
  t += 3_600_000;
  state.failDetail.delete("r2");
  state.issues = { r2: [] };
  const text = (await call(c)).content[0]!.text;
  assert.match(text, /Room Two: devices compared with their last successful reading, from 2 hours ago/, text);
  assert.doesNotMatch(text, /issues and devices compared with their last successful reading/, text);
  assert.match(text, /Issue closed: Microphone offline \(still open when issues were last read, 3 hours ago\)/, text);
  assert.match(text, /Room Two: issues compared with their last reading, from 3 hours ago/, text);
});

// Codex review of 2deaa54: issues not read this time are never said to be compared in the failed-read note.
test("after a failed read, a check with no issues list says only devices were compared", async () => {
  const { state, client } = fakeAccount();
  const store = new MemorySnapshotStore();
  let t = NOW;
  const clock = { now: () => t };
  const c = await connect(client, { snapshots: store, source: "zoom", account: "acct", ...clock });
  const plain = await connect({ ...client, getRoom: async (id) => ({ id }) }, { snapshots: store, source: "zoom", account: "acct", ...clock });
  await call(c); // issues and devices read
  t += 3_600_000;
  await call(plain); // devices only
  t += 3_600_000;
  state.failDetail.add("r2");
  await call(c); // detail read fails
  t += 3_600_000;
  state.failDetail.delete("r2");
  const text = (await call(plain)).content[0]!.text; // devices only again
  assert.match(text, /Room Two: devices compared with their last successful reading, from 2 hours ago/, text);
  assert.doesNotMatch(text, /issues and devices compared/, text);
  assert.match(text, /Open issues for Room Two: Zoom's room profile gives no issues list/, text);
});

test("with no issue change, an old issues reading adds no issues note", async () => {
  const { client } = fakeAccount();
  const store = new MemorySnapshotStore();
  let t = NOW;
  const clock = { now: () => t };
  const c = await connect(client, { snapshots: store, source: "zoom", account: "acct", ...clock });
  await call(c);
  t += 3_600_000;
  const plain: ZoomRoomsClient = { ...client, getRoom: async (id) => ({ id }) };
  await call(await connect(plain, { snapshots: store, source: "zoom", account: "acct", ...clock }));
  t += 3_600_000;
  const text = (await call(c)).content[0]!.text;
  assert.doesNotMatch(text, /issues compared with their last reading/, text);
});

// Follow-up of changes.ts:759 (12/2): a first device read that failed, then a healthy check, is not a baseline.
test("a room whose details were never read is not said to have new problems after a healthy check", async () => {
  const { state, client } = fakeAccount();
  const store = new MemorySnapshotStore();
  let t = NOW;
  const c = await connect(client, { snapshots: store, source: "zoom", account: "acct", now: () => t });
  state.failDetail.add("r2");
  await call(c); // Room Two is Warning; its details fail
  assert.equal(store.load()!.rooms.r2!.list.detailTriedAt, new Date(t).toISOString());
  t += 3_600_000;
  state.rooms[1] = { ...state.rooms[1], health: "Healthy" };
  await call(c); // healthy: details not needed
  assert.equal(store.load()!.rooms.r2!.list.detailTriedAt, new Date(NOW).toISOString(), "the first failure is kept");
  t += 3_600_000;
  state.failDetail.delete("r2");
  state.rooms[1] = { ...state.rooms[1], health: "Warning" };
  const text = (await call(c)).content[0]!.text;
  assert.doesNotMatch(text, /the room was healthy at the last check/, text);
  assert.match(text, /Room Two: its issues and devices were never read before \(a check needed them and did not read them, 2 hours ago: a read failed, Zoom was too slow, or the room was past the detail limit\), so this is their first reading; open now: Ceiling Mic \(Microphone\): Offline; issue "Microphone offline"/, text);
  assert.equal(store.load()!.rooms.r2!.list.detailTriedAt, undefined, "cleared once read");
  // The marker survives a save and load through the file store, and a bad one is refused (Codex review of a34da03).
  const { isSnapshot } = await import("../src/changes.ts");
  const snap = structuredClone(store.load()!);
  snap.rooms.r2!.list.detailTriedAt = new Date(NOW).toISOString();
  const dir = mkdtempSync(join(tmpdir(), "zoom-tried-"));
  try {
    const file = new FileSnapshotStore(join(dir, "s.json"));
    file.save(snap);
    assert.equal(file.load()!.rooms.r2!.list.detailTriedAt, new Date(NOW).toISOString());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  snap.rooms.r2!.list.detailTriedAt = "not a time";
  assert.equal(isSnapshot(snap), false);
});

// Codex review of caf5437: a first reading lists every offline device ahead of issues, and says only devices were read
// when Zoom gave no issues list.
test("a first reading lists offline devices before issues and never claims issues it did not read", async () => {
  const { state, client } = fakeAccount();
  const store = new MemorySnapshotStore();
  let t = NOW;
  const c = await connect(client, { snapshots: store, source: "zoom", account: "acct", now: () => t });
  state.failDetail.add("r2");
  await call(c);
  t += 3_600_000;
  state.failDetail.delete("r2");
  state.issues = { r2: ["one", "two", "three", "four", "five"].map((issue) => ({ issue })) };
  const text = (await call(c)).content[0]!.text;
  assert.match(text, /its issues and devices were not read last time, so this is their first reading; open now: Ceiling Mic \(Microphone\): Offline; issue "five"; issue "four"; issue "one"; issue "three"; and 1 more issue\b/, text);
  const s = structuredClone(store.load()!);
  delete s.rooms.r2!.detail;
  const plain = new MemorySnapshotStore(s);
  const p = await connect({ ...client, getRoom: async (id) => ({ id }) }, { snapshots: plain, source: "zoom", account: "acct", now: () => t + 60_000 });
  const pt = (await call(p)).content[0]!.text;
  assert.match(pt, /Room Two: its devices were not read last time, so this is their first reading; open now: Ceiling Mic \(Microphone\): Offline/, pt);
  assert.doesNotMatch(pt, /its issues and devices were not read last time/, pt);
  // Six offline devices are all listed, with the issues counted after them (Codex review of adc74bd).
  const six = Array.from({ length: 6 }, (_, i) => ({ name: `Mic ${i + 1}`, device_type: "Microphone", status: "Offline" }));
  const s6 = structuredClone(store.load()!);
  delete s6.rooms.r2!.detail;
  state.devices = { r2: six };
  const c6 = await connect(client, { snapshots: new MemorySnapshotStore(s6), source: "zoom", account: "acct", now: () => t + 120_000 });
  const t6 = (await call(c6)).content[0]!.text;
  for (let i = 1; i <= 6; i++) assert.match(t6, new RegExp(`Mic ${i} \\(Microphone\\): Offline`), t6);
  assert.match(t6, /Mic 6 \(Microphone\): Offline; and 5 more issues/, t6);
});

// Codex review of 851a461: issues read now but not at the last reading are not blamed on this check's profile.
test("issues read now after a reading with no issues list say the last reading lacked them", async () => {
  const { client } = fakeAccount();
  const store = new MemorySnapshotStore();
  let t = NOW;
  await call(await connect({ ...client, getRoom: async (id: string) => ({ id }) }, { snapshots: store, source: "zoom", account: "acct", now: () => t }));
  t += 3_600_000;
  const text = (await call(await connect(client, { snapshots: store, source: "zoom", account: "acct", now: () => t }))).content[0]!.text;
  assert.match(text, /Open issues for Room Two \(open now: Microphone offline\): read this time, but the last reading had no issues list, so there was nothing to compare them with/, text);
  assert.doesNotMatch(text, /compared from the next check/, text);
  assert.doesNotMatch(text, /gives no issues list/, text);
  // Rooms with nothing open share one line (Sonnet review of 0632c22).
  const { state: st2, client: cl2 } = fakeAccount();
  st2.issues = {};
  st2.rooms.push({ id: "r3", name: "Room Three", status: "Available", health: "Warning" });
  const s2 = new MemorySnapshotStore();
  await call(await connect({ ...cl2, getRoom: async (id: string) => ({ id }) }, { snapshots: s2, source: "zoom", account: "acct", now: () => t }));
  const t2 = (await call(await connect(cl2, { snapshots: s2, source: "zoom", account: "acct", now: () => t + 60_000 }))).content[0]!.text;
  assert.match(t2, /Open issues for 2 rooms: none open now, but the last reading had no issues list/, t2);
  assert.doesNotMatch(t2, /Open issues for Room (Two|Three)/, t2);
});

// Codex review of adc74bd: a first reading with everything online and no issues list still says issues were not read.
test("a first reading with all devices online and no issues list says issues were not read", async () => {
  const { state, client } = fakeAccount();
  const store = new MemorySnapshotStore();
  let t = NOW;
  const plain = { ...client, getRoom: async (id: string) => ({ id }) };
  const c = await connect(plain, { snapshots: store, source: "zoom", account: "acct", now: () => t });
  state.failDetail.add("r2");
  await connect(client, { snapshots: store, source: "zoom", account: "acct", now: () => t }).then(call);
  t += 3_600_000;
  state.failDetail.delete("r2");
  state.devices = { r2: [{ name: "Ceiling Mic", device_type: "Microphone", status: "Online" }] };
  const text = (await call(c)).content[0]!.text;
  assert.match(text, /Open issues for Room Two: Zoom's room profile gives no issues list/, text);
  assert.doesNotMatch(text, /nothing else changed|No changes since|Nothing changed since/i, text);
  assert.doesNotMatch(text, /Room Two: .*devices compared/, text);
});

test("a room never tried before still reports what is open as new after a healthy check", async () => {
  const { state, client } = fakeAccount();
  const store = new MemorySnapshotStore();
  let t = NOW;
  state.rooms[1] = { ...state.rooms[1], health: "Healthy" };
  const c = await connect(client, { snapshots: store, source: "zoom", account: "acct", now: () => t });
  await call(c);
  assert.equal(store.load()!.rooms.r2!.list.detailTriedAt, undefined);
  t += 3_600_000;
  state.rooms[1] = { ...state.rooms[1], health: "Warning" };
  const text = (await call(c)).content[0]!.text;
  assert.match(text, /New issue: Microphone offline \(the room was healthy at the last check\)/, text);
});

test("issues read in the last check are compared without an age", async () => {
  const { state, client } = fakeAccount();
  const store = new MemorySnapshotStore();
  let t = NOW;
  const c = await connect(client, { snapshots: store, source: "zoom", account: "acct", now: () => t });
  await call(c);
  t += 3_600_000;
  state.issues = { r2: [] };
  const text = (await call(c)).content[0]!.text;
  assert.match(text, /Issue closed: Microphone offline\./, text);
  assert.doesNotMatch(text, /issues were last read/, text);
});

test("the file store's save lock: a fresh lock blocks, a stale one is taken over", async () => {
  const { mkdtempSync, writeFileSync: write, utimesSync, existsSync: exists } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(`${tmpdir()}/zoom-lock-`);
  const store = new FileSnapshotStore(`${dir}/state.json`);
  write(`${dir}/state.json.lock`, "");
  assert.throws(() => store.exclusive(() => 1), /another check is being saved right now/);
  const old = new Date(Date.now() - 60_000);
  utimesSync(`${dir}/state.json.lock`, old, old);
  assert.equal(store.exclusive(() => 2), 2);
  assert.equal(exists(`${dir}/state.json.lock`), false);
});

test("review: a lock is removed only by its holder, and a stale one is taken over by rename", async () => {
  const { mkdtempSync, writeFileSync: write, utimesSync, readFileSync: read, existsSync: exists } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(`${tmpdir()}/zoom-lock2-`);
  const store = new FileSnapshotStore(`${dir}/state.json`);
  // Inside the first holder's run, another process takes the lock over (as if this save ran past the stale age).
  store.exclusive(() => write(`${dir}/state.json.lock`, "someone-else"));
  assert.equal(read(`${dir}/state.json.lock`, "utf8"), "someone-else");
  const old = new Date(Date.now() - 60_000);
  utimesSync(`${dir}/state.json.lock`, old, old);
  assert.equal(store.exclusive(() => 3), 3);
  assert.equal(exists(`${dir}/state.json.lock`), false);
});

// ---- Codex review 11/25 (HIGH): 25 rooms with slow device reads must still answer inside the 60 s MCP deadline ----
const slowAccount = (n: number, deviceMs: number) => {
  // Zoom omits health, so every room needs a detail read.
  const rooms = Array.from({ length: n }, (_, i) => ({ id: `s${i}`, name: `Slow ${i}`, status: "Available" }));
  const client: ZoomRoomsClient = {
    listRooms: async () => ({ rooms, next_page_token: "" }),
    getRoom: async (id) => ({ id, issues: [] }),
    getRoomDevices: () => new Promise((resolve) => setTimeout(() => resolve({ devices: [{ name: "Controller", device_type: "Controller", status: "Offline" }] }), deviceMs)),
  };
  return client;
};

test("review: 25 rooms whose device reads take 3 s each are all read well inside 60 s", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: NOW });
  try {
    let done: Awaited<ReturnType<typeof readAccount>> | undefined;
    const p = readAccount(slowAccount(25, 3_000), null).then((r) => (done = r));
    for (let s = 0; s < 60 && !done; s++) {
      mock.timers.tick(1_000);
      for (let k = 0; k < 20; k++) await Promise.resolve();
    }
    assert.ok(done, "what_changed's reading did not finish within 60 s");
    await p;
    assert.equal(done!.details.size, 25);
    assert.ok(Date.now() - NOW <= 20_000, `took ${(Date.now() - NOW) / 1000} s`);
  } finally {
    mock.timers.reset();
  }
});

test("review: when Zoom is too slow for the time budget, the check answers in time, names unread rooms and keeps their last reading", async () => {
  // First check: every room read, each with an offline controller.
  const fast = slowAccount(25, 0);
  const first = await readAccount(fast, null);
  const snap = nextSnapshot(first, null, "acct", NOW - DAY);
  assert.equal(Object.values(snap.rooms).filter((r) => r.detail).length, 25);
  // Second check: device reads take 100 ms, budget 250 ms, 5 at a time -> only some rooms read.
  const t0 = Date.now();
  const reading = await readAccount(slowAccount(25, 100), snap, { budgetMs: 250, concurrency: 5 });
  const took = Date.now() - t0;
  assert.ok(took < 1_000, `took ${took} ms; reads were not bounded`);
  assert.ok(reading.details.size > 0 && reading.details.size < 25, `read ${reading.details.size}`);
  const unread = [...reading.rooms.keys()].filter((id) => !reading.details.has(id));
  const out = compare(reading, snap, NOW);
  for (const id of unread) assert.ok(out.notCompared.some((n) => n.startsWith(`${reading.rooms.get(id)!.name}: issues and devices not read; Zoom was slow`)), id);
  const next = nextSnapshot(reading, snap, "acct", NOW);
  for (const id of unread) {
    const { triedAt, ...keptNow } = next.rooms[id]!.detail as any;
    assert.deepEqual(keptNow, snap.rooms[id]!.detail, `${id} lost its last reading`);
    assert.ok(triedAt, `${id}: the unread check is marked`);
  }
});

// Codex review of b4974a8 (MEDIUMs, 11/25).
test("review: an issue whose status turns resolved reads as closed", async () => {
  const { state, client } = fakeAccount();
  const store = new MemorySnapshotStore();
  const c = await connect(client, { snapshots: store, source: "zoom", account: "acct" });
  state.issues.r2 = [{ issue: "Camera disconnected", status: "open" }];
  await call(c);
  state.issues.r2 = [{ issue: "Camera disconnected", status: "resolved" }];
  const r = await call(c);
  assert.match(r.content[0]!.text, /Issue closed: Camera disconnected\./);
});

test("review: two rooms with one name that both go offline are two changed rooms, each with its id", async () => {
  const { state, client } = fakeAccount();
  state.rooms = [
    { id: "l1", name: "Lobby", status: "Available", health: "Healthy" },
    { id: "l2", name: "Lobby", status: "Available", health: "Healthy" },
  ];
  state.issues = {};
  state.devices = {};
  const store = new MemorySnapshotStore();
  const c = await connect(client, { snapshots: store, source: "zoom", account: "acct" });
  await call(c);
  state.rooms = state.rooms.map((r) => ({ ...r, status: "Offline" }));
  const r = await call(c);
  assert.match(r.structuredContent.summary, /^2 rooms changed, 2 for the worse/);
  assert.match(r.content[0]!.text, /Lobby \(Zoom room l1\):\n- \[worse\] Went offline/);
  assert.match(r.content[0]!.text, /Lobby \(Zoom room l2\):\n- \[worse\] Went offline/);
});

test("review: a first check that could not read a room's devices says so in its text", async () => {
  const { state, client } = fakeAccount();
  state.failDetail.add("r2");
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct" });
  const r = await call(c);
  assert.match(r.content[0]!.text, /Not read in this first check:\n- Room Two: issues and devices could not be read/);
});

test("review: a first check on a partial list words its notes for a first check", async () => {
  const { state, client } = fakeAccount();
  state.nextToken = "more";
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct" });
  const text = (await call(c)).content[0]!.text;
  assert.match(text, /- Room list: more rooms exist than were read\n/);
  assert.doesNotMatch(text, /added or removed|not compared/);
});

// Codex review of cdd6d8e / b4974a8 (MEDIUM, changes.ts:153): two controllers with one name collapsed into one entry.
const panel = (id: string | undefined, status: string) => ({ ...(id ? { id } : {}), device_hostname: "Panel", device_type: "Controller", status });
test("review: two same-named controllers are told apart by Zoom device id; one dropping while the other recovers is reported", async () => {
  const { state, client } = fakeAccount();
  state.devices.r2 = [panel("p1", "Offline"), panel("p2", "Online")];
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct" });
  await call(c);
  state.devices.r2 = [panel("p1", "Online"), panel("p2", "Offline")];
  const text = (await call(c)).content[0]!.text;
  assert.match(text, /\[worse\] Panel \(Controller, Zoom device p2\): Offline \(was online\)\./, text);
  assert.match(text, /\[better\] Panel \(Controller, Zoom device p1\): back online \(was Offline\)\./, text);
});

test("review: a check saved before device ids were kept is not misread when a name now covers two devices", async () => {
  const { state, client } = fakeAccount();
  state.devices.r2 = [panel(undefined, "Offline")];
  const store = new MemorySnapshotStore();
  const c = await connect(client, { snapshots: store, source: "zoom", account: "acct" });
  await call(c);
  assert.deepEqual(store.load()!.rooms.r2!.detail!.down, { "Panel (Controller)": "Offline" });
  state.devices.r2 = [panel("p1", "Offline"), panel("p2", "Online")];
  const r = await call(c);
  const text = r.content[0]!.text;
  assert.doesNotMatch(text, /was online|no longer in the room's device list|back online/, text);
  assert.match(text, /Panel \(Controller\) could not be matched to this check's devices with that name/, text);
  // The next check compares them one by one.
  state.devices.r2 = [panel("p1", "Online"), panel("p2", "Offline")];
  const next = (await call(c)).content[0]!.text;
  assert.match(next, /Zoom device p2\): Offline \(was online\)/, next);
  assert.match(next, /Zoom device p1\): back online/, next);
});

test("review: a down device keeps its history when a second device with its name arrives, and when it leaves", async () => {
  const { state, client } = fakeAccount();
  state.devices.r2 = [panel("p1", "Offline")];
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct" });
  await call(c);
  state.devices.r2 = [panel("p1", "Offline"), panel("p2", "Online")];
  const joined = (await call(c)).content[0]!.text;
  assert.doesNotMatch(joined, /was online|no longer in the room's device list|back online/, joined);
  state.devices.r2 = [panel("p1", "Offline")];
  const left = (await call(c)).content[0]!.text;
  assert.doesNotMatch(left, /was online|no longer in the room's device list|back online/, left);
  state.devices.r2 = [panel("p1", "Online")];
  assert.match((await call(c)).content[0]!.text, /\[better\] Panel \(Controller\): back online \(was Offline\)\./);
});

test("review: same-named devices with no Zoom id are compared as one and say so", async () => {
  const { state, client } = fakeAccount();
  state.devices.r2 = [panel(undefined, "Online"), panel(undefined, "Offline")];
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct" });
  const text = (await call(c)).content[0]!.text;
  assert.match(text, /more than one Panel \(Controller\) and Zoom gave no device id to tell them apart, so they were (compared|read) as one/, text);
});

// Sonnet review of 65b2000.
test("review: a second same-named device that arrives down is reported, even when the old check predates ids", async () => {
  const { state, client } = fakeAccount();
  state.devices.r2 = [panel(undefined, "Online")];
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct" });
  await call(c);
  state.devices.r2 = [panel("p1", "Online"), panel("p2", "Offline")];
  const text = (await call(c)).content[0]!.text;
  assert.match(text, /\[worse\] Panel \(Controller, Zoom device p2\): Offline \(at the last check this name read as one device, online/, text);
});

// Follow-ups changes.ts:683/684/687 (12/2): the single-device reading is dated by when devices were last read.
test("a same-named device that splits after a failed read is dated by the last device reading", async () => {
  const { state, client } = fakeAccount();
  let t = NOW;
  state.devices.r2 = [panel(undefined, "Online")];
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct", now: () => t });
  await call(c); // 0h: one Panel, online
  t += 3_600_000;
  state.failDetail.add("r2");
  await call(c); // 1h: detail read fails
  t += 3_600_000;
  state.failDetail.delete("r2");
  state.devices.r2 = [panel("p1", "Online"), panel("p2", "Offline")];
  const text = (await call(c)).content[0]!.text;
  assert.match(text, /Panel \(Controller, Zoom device p2\): Offline \(at its last device reading, 2 hours ago, this name read as one device, online/, text);
  assert.doesNotMatch(text, /at the last check this name read as one device/, text);
});

// Codex review of c9fa814: two id-less same-named devices saved as one key are not called one device later.
test("two same-named devices once read with no ids are not called one device when ids appear", async () => {
  const { state, client } = fakeAccount();
  state.devices.r2 = [panel(undefined, "Online"), panel(undefined, "Online")];
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct" });
  await call(c);
  state.devices.r2 = [panel("p1", "Online"), panel("p2", "Offline")];
  const text = (await call(c)).content[0]!.text;
  assert.match(text, /Panel \(Controller, Zoom device p2\): Offline \(at the last check this name read as more than one device with no Zoom ids, all online; Zoom now lists more than one with ids\)/, text);
  assert.doesNotMatch(text, /read as one device/, text);
});

test("review: a down device under an old key, now two online same-named devices, is not called back online", async () => {
  const { state, client } = fakeAccount();
  state.devices.r2 = [panel(undefined, "Offline")];
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct" });
  await call(c);
  state.devices.r2 = [panel("p1", "Online"), panel("p2", "Online")];
  const text = (await call(c)).content[0]!.text;
  assert.match(text, /\[changed\] Panel \(Controller\): was Offline; Zoom now lists more than one device with this name, all online \(it may have been replaced, so not counted as back online\)/, text);
  assert.doesNotMatch(text, /back online \(/);
});

test("review: a duplicate that gains a Zoom id keeps its history", async () => {
  const { state, client } = fakeAccount();
  state.devices.r2 = [panel("p1", "Online"), panel(undefined, "Offline")];
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct" });
  await call(c);
  state.devices.r2 = [panel("p1", "Online"), panel("p2", "Offline")];
  const text = (await call(c)).content[0]!.text;
  assert.doesNotMatch(text, /was online|no longer in the room's device list|back online/, text);
});

test("review: the shared-name note is said once, not on every check", async () => {
  const { state, client } = fakeAccount();
  state.devices.r2 = [panel(undefined, "Online"), panel(undefined, "Offline")];
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct" });
  assert.match((await call(c)).content[0]!.text, /as one/);
  assert.doesNotMatch((await call(c)).content[0]!.text, /as one/);
});

// Codex review of cdd6d8e / b4974a8 (MEDIUM, changes.ts:186): deleting the last room was never reported.
test("review: deleting the last rooms is reported once a second clean read in a row also finds none", async () => {
  const { state, client } = fakeAccount();
  const store = new MemorySnapshotStore();
  let t = NOW;
  const c = await connect(client, { snapshots: store, source: "zoom", account: "acct", now: () => t });
  mock.timers.enable({ apis: ["Date"], now: NOW });
  try {
  await call(c);
  state.rooms = [];
  const first = (await call(c)).content[0]!.text;
  assert.doesNotMatch(first, /No longer in the account/);
  assert.match(first, /If a saved check 10 minutes to a week after the first saved empty one also finds none, the rooms are reported removed/);
  // An immediate re-run does not confirm (Sonnet review, 11/27), and does not restart the wait.
  t += 5 * 60_000;
  mock.timers.setTime(t);
  assert.doesNotMatch((await call(c)).content[0]!.text, /No longer in the account/);
  assert.equal(store.load()!.emptyListAt, new Date(NOW).toISOString());
  t += 6 * 60_000;
  mock.timers.setTime(t);
  const second = (await call(c)).content[0]!.text;
  assert.match(second, /Room One:\n- \[changed\] No longer in the account's room list/, second);
  assert.match(second, /Room Two:\n- \[changed\] No longer in the account's room list/, second);
  assert.equal(Object.keys(store.load()!.rooms).length, 0);
  assert.equal(store.load()!.emptyListAt, undefined);
  assert.match((await call(c)).content[0]!.text, /^Nothing changed/);
  } finally {
    mock.timers.reset();
  }
});

test("review: a held empty read older than a week does not confirm; the wait starts again", async () => {
  const { state, client } = fakeAccount();
  const store = new MemorySnapshotStore();
  const c = await connect(client, { snapshots: store, source: "zoom", account: "acct" });
  await call(c);
  state.rooms = [];
  await call(c);
  const s = store.load()!;
  const old = new Date(Date.now() - 9 * DAY).toISOString();
  s.emptyListAt = old;
  store.save(s);
  assert.doesNotMatch((await call(c)).content[0]!.text, /No longer in the account/);
  assert.notEqual(store.load()!.emptyListAt, old);
});

test("review: an empty read between two full ones does not confirm a later empty read", async () => {
  const { state, client } = fakeAccount();
  const rooms = state.rooms;
  const store = new MemorySnapshotStore();
  const c = await connect(client, { snapshots: store, source: "zoom", account: "acct" });
  await call(c);
  state.rooms = [];
  await call(c);
  state.rooms = rooms;
  await call(c);
  assert.equal(store.load()!.emptyListAt, undefined);
  state.rooms = [];
  assert.doesNotMatch((await call(c)).content[0]!.text, /No longer in the account/);
});

test("review: an empty page that still has a next-page token never confirms a deletion", async () => {
  const { state, client } = fakeAccount();
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct" });
  await call(c);
  state.rooms = [];
  state.nextToken = "more";
  await call(c);
  assert.doesNotMatch((await call(c)).content[0]!.text, /No longer in the account/);
});

// Codex review of af2032a.
const twoEmptyReads = async (listRooms: ZoomRoomsClient["listRooms"]) => {
  const { state, client } = fakeAccount();
  let t = NOW;
  const c = await connect({ ...client, listRooms: async (o) => (state.rooms.length ? client.listRooms(o) : listRooms(o)) }, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct", now: () => t });
  mock.timers.enable({ apis: ["Date"], now: NOW });
  try {
    await call(c);
    state.rooms = [];
    await call(c);
    t += 11 * 60_000;
    mock.timers.setTime(t);
    return (await call(c)).content[0]!.text;
  } finally {
    mock.timers.reset();
  }
};
test("review: an empty page that still counts rooms (total_records) never confirms a deletion", async () => {
  assert.doesNotMatch(await twoEmptyReads(async () => ({ rooms: [], total_records: 2, next_page_token: "" })), /No longer in the account/);
});
test("review: two empty pages with a next-page token 11 minutes apart never confirm a deletion", async () => {
  assert.doesNotMatch(await twoEmptyReads(async () => ({ rooms: [], next_page_token: "more" })), /No longer in the account/);
});
test("review: the same two empty reads with no count and no token do confirm it", async () => {
  assert.match(await twoEmptyReads(async () => ({ rooms: [], next_page_token: "" })), /No longer in the account/);
});

test("review: a device the last check never listed that first shows Offline is new, not 'was online'", async () => {
  const { state, client } = fakeAccount();
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct" });
  await call(c);
  state.devices.r2 = [...state.devices.r2!, { name: "Rear Camera", device_type: "Camera", status: "Offline" }];
  const text = (await call(c)).content[0]!.text;
  assert.match(text, /\[worse\] Rear Camera \(Camera\): Offline \(new in the room's device list since the last check\)\./, text);
  assert.doesNotMatch(text, /Rear Camera.*was online/);
});

test("review: an Offline room behind 25 Warning rooms is still read in detail", async () => {
  const { state, client } = fakeAccount();
  const read: string[] = [];
  const spy: ZoomRoomsClient = { ...client, getRoomDevices: async (id) => (read.push(id), client.getRoomDevices(id)) };
  state.rooms = [...Array.from({ length: 25 }, (_, i) => ({ id: `w${i}`, name: `Warn ${i}`, status: "Available", health: "Warning" })), { id: "off", name: "Down Room", status: "Offline", health: "Critical" }];
  const reading = await readAccount(spy, null);
  assert.ok(read.includes("off"), "the Offline room was read");
  assert.ok(reading.skippedDetail.includes("Warn 24") || reading.skippedDetail.length === 1);
  assert.ok(!reading.skippedDetail.includes("Down Room"));
});

// Codex review of af2032a: device matching.
test("review: two devices that swap names keep their own histories by Zoom device id", async () => {
  const { state, client } = fakeAccount();
  state.devices.r2 = [{ id: "a", name: "Panel", device_type: "Controller", status: "Offline" }, { id: "b", name: "Backup", device_type: "Controller", status: "Online" }];
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct" });
  await call(c);
  state.devices.r2 = [{ id: "a", name: "Backup", device_type: "Controller", status: "Offline" }, { id: "b", name: "Panel", device_type: "Controller", status: "Online" }];
  const r = await call(c);
  const text = r.content[0]!.text;
  assert.ok(!r.isError, text);
  assert.doesNotMatch(text, /back online|was online|no longer in the room's device list|Controller\)/, text);
  assert.match(text, /^(Nothing changed|No changes in what could be compared)/, text);
});

test("review: id-less same-named devices listed in another order are not a status change", async () => {
  const { state, client } = fakeAccount();
  state.devices.r2 = [panel(undefined, "Offline"), panel(undefined, "Disconnected")];
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct" });
  await call(c);
  state.devices.r2 = [panel(undefined, "Disconnected"), panel(undefined, "Offline")];
  assert.doesNotMatch((await call(c)).content[0]!.text, /Panel \(Controller\): now/);
});

test("review: an id-less down Panel removed while a new p2 joins p1 is not called recovered", async () => {
  const { state, client } = fakeAccount();
  state.devices.r2 = [panel("p1", "Online"), panel(undefined, "Offline")];
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct" });
  await call(c);
  state.devices.r2 = [panel("p1", "Online"), panel("p2", "Online")];
  const text = (await call(c)).content[0]!.text;
  assert.doesNotMatch(text, /back online|was online/, text);
  assert.match(text, /could not be matched/, text);
});

test("review: a first detailed reading that groups id-less devices says so", async () => {
  const { state, client } = fakeAccount();
  state.devices.r1 = [{ name: "Controller", device_type: "Controller", status: "Online" }];
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct" });
  await call(c);
  state.rooms[0] = { ...state.rooms[0], status: "Offline" };
  state.devices.r1 = [panel(undefined, "Offline"), panel(undefined, "Offline")];
  assert.match((await call(c)).content[0]!.text, /Room One: more than one Panel \(Controller\) and Zoom gave no device id/);
});

// Sonnet review of a95979d.
test("review: an online id-less twin replaced by a new id'd device that is down is reported", async () => {
  const { state, client } = fakeAccount();
  state.devices.r2 = [panel("p1", "Online"), panel(undefined, "Online")];
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct" });
  await call(c);
  state.devices.r2 = [panel("p1", "Online"), panel("p2", "Offline")];
  assert.match((await call(c)).content[0]!.text, /\[worse\] Panel \(Controller, Zoom device p2\): Offline \(at the last check/);
});

test("review: a down device that leaves while another takes its name is reported as no longer listed", async () => {
  const { state, client } = fakeAccount();
  state.devices.r2 = [{ id: "a", name: "A", device_type: "Controller", status: "Offline" }, { id: "b", name: "B", device_type: "Controller", status: "Offline" }];
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct" });
  await call(c);
  state.devices.r2 = [{ id: "a", name: "B", device_type: "Controller", status: "Offline" }];
  const text = (await call(c)).content[0]!.text;
  assert.match(text, /B \(Controller\) \(Zoom device b\): no longer in the room's device list \(was Offline\)/, text);
  assert.doesNotMatch(text, /\[better\]|was online/, text);
});

// Codex review of 76d775b.
test("review: a last page with no token that counts more rooms than it returned never reports removals", async () => {
  const { state, client } = fakeAccount();
  const c = await connect({ ...client, listRooms: async (o) => ({ ...((await client.listRooms(o)) as object), total_records: 2 }) }, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct" });
  await call(c);
  state.rooms = [state.rooms[0]];
  const text = (await call(c)).content[0]!.text;
  assert.doesNotMatch(text, /No longer in the account/, text);
  assert.match(text, /Zoom counts 2 rooms but returned 1/, text);
});

test("review: an offline controller replaced by an online one with the same name (new Zoom id) is not back online", async () => {
  const { state, client } = fakeAccount();
  state.devices.r2 = [panel("a", "Offline")];
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct" });
  await call(c);
  state.devices.r2 = [panel("b", "Online")];
  const text = (await call(c)).content[0]!.text;
  assert.doesNotMatch(text, /\[better\]/, text);
  assert.match(text, /Panel \(Controller\) \(Zoom device a\): no longer in the room's device list \(was Offline\)/, text);
  // And a down replacement is new, not "was online" or "now Offline (was Offline)".
  state.devices.r2 = [panel("c", "Offline")];
  const next = (await call(c)).content[0]!.text;
  assert.match(next, /\[worse\] Panel \(Controller\): Offline \(new in the room's device list since the last check\)/, next);
});

test("review: saved ids settle an offline p1 replaced by online p2 and p3", async () => {
  const { state, client } = fakeAccount();
  state.devices.r2 = [panel("p1", "Offline")];
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct" });
  await call(c);
  state.devices.r2 = [panel("p2", "Online"), panel("p3", "Online")];
  const text = (await call(c)).content[0]!.text;
  assert.doesNotMatch(text, /could not be matched|\[better\]|may have been replaced/, text);
  assert.match(text, /\(Zoom device p1\): no longer in the room's device list \(was Offline\)/, text);
});

test("review: a new offline room with id-less twins names the grouping", async () => {
  const { state, client } = fakeAccount();
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct" });
  await call(c);
  state.rooms = [...state.rooms, { id: "r3", name: "Room Three", status: "Offline", health: "Critical" }];
  state.devices.r3 = [panel(undefined, "Offline"), panel(undefined, "Offline")];
  assert.match((await call(c)).content[0]!.text, /Room Three: more than one Panel \(Controller\) and Zoom gave no device id/);
});

// Sonnet review of 0d2d8bf.
test("review: a down device whose Zoom id changes between reads stays one device still down", async () => {
  const { state, client } = fakeAccount();
  let n = 0;
  state.devices.r2 = [];
  const churn: ZoomRoomsClient = { ...client, getRoomDevices: async () => ({ devices: [{ id: `x${n++}`, name: "Mic", device_type: "Microphone", status: "Offline" }] }) };
  const c = await connect(churn, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct" });
  await call(c);
  const r = await call(c);
  const text = r.content[0]!.text;
  assert.ok(!r.isError, text);
  assert.match(text, /^(Nothing changed|No changes in what could be compared)/, text);
  assert.doesNotMatch(text, /Mic \(Microphone\)/, text);
});

// Codex review of 436202c.
test("review: a room count in an odd shape is ignored, never a crash", async () => {
  const { client } = fakeAccount();
  const odd = { ...client, listRooms: async (o: any) => ({ ...((await client.listRooms(o)) as object), total_records: { toString: null, valueOf: null } }) } as ZoomRoomsClient;
  const c = await connect(odd, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct" });
  await call(c);
  const r = await call(c);
  assert.ok(!r.isError, r.content[0]!.text);
});

test("review: a new room seen in a partial list blames this check's list when the last one was whole", async () => {
  const { state, client } = fakeAccount();
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct" });
  await call(c);
  state.rooms = [state.rooms[0], { id: "r9", name: "Room Nine", status: "Available", health: "Healthy" }];
  state.nextToken = "more";
  const text = (await call(c)).content[0]!.text;
  assert.match(text, /Room Nine: not in the last check's room list, and this check's list was not read in full/, text);
});

// Codex review of efdce73: a room first seen in a partial list is still reported added by the next full read.
test("review: a room first seen in a partial list after a full one is reported new at the next full read", async () => {
  const { state, client } = fakeAccount();
  const store = new MemorySnapshotStore();
  const c = await connect(client, { snapshots: store, source: "zoom", account: "acct" });
  await call(c);
  state.rooms = [...state.rooms, { id: "r9", name: "Room Nine", status: "Available", health: "Healthy" }];
  state.nextToken = "more";
  await call(c);
  await call(c);
  state.nextToken = "";
  const text = (await call(c)).content[0]!.text;
  assert.match(text, /Room Nine:\n- \[changed\] New room in the account \(Available, Healthy\); seen in a partial room list [^\n]+ ago, confirmed by this full one\./, text);
  assert.equal(store.load()!.rooms.r9!.list.unconfirmed, undefined);
  assert.doesNotMatch((await call(c)).content[0]!.text, /Room Nine/);
});

// Sonnet review of d6a561c.
test("review: an unconfirmed room missing from the next full list is not called removed", async () => {
  const { state, client } = fakeAccount();
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct" });
  await call(c);
  const rooms = state.rooms;
  state.rooms = [...rooms, { id: "r9", name: "Room Nine", status: "Available", health: "Healthy" }];
  state.nextToken = "more";
  await call(c);
  state.rooms = rooms;
  state.nextToken = "";
  const text = (await call(c)).content[0]!.text;
  assert.doesNotMatch(text, /No longer in the account/, text);
  assert.match(text, /Room Nine: seen only in an earlier partial room list/, text);
});

test("review: an unconfirmed room that also changed gets one 'New room' line", async () => {
  const { state, client } = fakeAccount();
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct" });
  await call(c);
  state.rooms = [...state.rooms, { id: "r9", name: "Nine", status: "Available", health: "Healthy" }];
  state.nextToken = "more";
  await call(c);
  state.rooms[2] = { id: "r9", name: "Room Nine", status: "Offline", health: "Critical" };
  state.nextToken = "";
  const text = (await call(c)).content[0]!.text;
  assert.match(text, /Room Nine:\n- \[worse\] New room in the account \(Offline, Critical\); seen in a partial room list [^\n]+ ago, then Available, Healthy; confirmed by this full one\.\n\n/, text);
  assert.doesNotMatch(text, /Went offline|Renamed from|Health worse/, text);
});

// Codex review of 2942407.
test("review: a room seen only in a first, partial check is not called removed by the first full one", async () => {
  const { state, client } = fakeAccount();
  const rooms = state.rooms;
  state.rooms = [...rooms, { id: "r9", name: "Room Nine", status: "Available", health: "Healthy" }];
  state.nextToken = "more";
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct" });
  await call(c);
  state.rooms = rooms;
  state.nextToken = "";
  const r = await call(c);
  const text = r.content[0]!.text;
  assert.ok(!r.isError, text);
  assert.doesNotMatch(text, /No longer in the account/, text);
  assert.match(text, /Room Nine: seen only in an earlier partial room list and not in this full one/, text);
});

test("review: the full read that confirms a new room still names its grouped devices", async () => {
  const { state, client } = fakeAccount();
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct" });
  await call(c);
  state.rooms = [...state.rooms, { id: "r9", name: "Room Nine", status: "Available", health: "Healthy" }];
  state.nextToken = "more";
  await call(c);
  state.rooms[2] = { ...state.rooms[2], status: "Offline" };
  state.devices.r9 = [panel(undefined, "Offline"), panel(undefined, "Offline")];
  state.nextToken = "";
  assert.match((await call(c)).content[0]!.text, /Room Nine: more than one Panel \(Controller\)/);
});

// Codex review of c03d33d (11/30).
test("review: Zoom's own 'Unknown' status between two Offline reads never reports a second outage", async () => {
  const { state, client } = fakeAccount();
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct" });
  await call(c);
  state.rooms[0] = { ...state.rooms[0], status: "Offline" };
  await call(c);
  state.rooms[0] = { ...state.rooms[0], status: "Unknown" };
  const mid = await call(c);
  assert.match(mid.content[0]!.text, /Zoom gave no status this time/);
  state.rooms[0] = { ...state.rooms[0], status: "Offline" };
  const third = await call(c);
  assert.doesNotMatch(third.content[0]!.text, /Went offline/, third.content[0]!.text);
});

test("review: a carried-over status keeps when it was read, apart from the check time", async () => {
  const { state, client } = fakeAccount();
  const store = new MemorySnapshotStore();
  let t = NOW;
  const c = await connect(client, { snapshots: store, source: "zoom", account: "acct", now: () => t });
  state.rooms[0] = { ...state.rooms[0], status: "Offline" };
  await call(c);
  t += 86_400_000;
  const first = JSON.parse(JSON.stringify(await store.load()));
  const firstAt = Object.values<any>(first.rooms).find((r) => r.list.name === "Room One")!.list.at;
  state.rooms[0] = { id: "r1", name: "Room One", health: state.rooms[0].health };
  await call(c);
  const second: any = await store.load();
  const kept = Object.values<any>(second.rooms).find((r) => r.list.name === "Room One")!.list;
  assert.equal(kept.status, "Offline");
  assert.equal(kept.statusAt, firstAt);
  assert.notEqual(kept.at, firstAt);
  // Back online after the gap: dated by when the Offline status was last read, a day earlier.
  t += 60_000;
  state.rooms[0] = { ...state.rooms[0], status: "Available" };
  const back = await call(c);
  assert.match(back.content[0]!.text, /Back online \(now Available; was Offline, last read 1 day ago\)\./, back.content[0]!.text);
});

test("review: a saved literal Unknown status is never given a last-read age", async () => {
  const { state, client } = fakeAccount();
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct" });
  state.rooms[0] = { ...state.rooms[0], status: "Unknown" };
  await call(c);
  const r = await call(c);
  assert.doesNotMatch(r.content[0]!.text, /status last read/, r.content[0]!.text);
});

// Codex review of 737690f (11/30): a saved check from before 11/30 holding a literal "Unknown".
const legacy = (status: string, health: string) => new MemorySnapshotStore({
  version: 1, account: "acct", fullListAt: new Date(NOW - 86_400_000).toISOString(),
  rooms: { r1: { list: { name: "Room One", status, health, at: new Date(NOW - 86_400_000).toISOString() } }, r2: { list: { name: "Room Two", status: "Available", health: "Warning", at: new Date(NOW - 86_400_000).toISOString() } } },
} as any);

test("review: a saved literal Unknown status gets no last-read age and is not carried", async () => {
  const { state, client } = fakeAccount();
  const store = legacy("Unknown", "Healthy");
  const c = await connect(client, { snapshots: store, source: "zoom", account: "acct" });
  state.rooms[0] = { id: "r1", name: "Room One", health: "Healthy" };
  const r = await call(c);
  assert.doesNotMatch(r.content[0]!.text, /last read|Zoom gave no status/, r.content[0]!.text);
  const saved: any = store.load();
  assert.equal(saved.rooms.r1.list.statusAt, undefined);
  assert.equal(saved.rooms.r1.list.status, "unknown");
});

test("review: a saved literal Unknown health and a missing one are no change", async () => {
  const { state, client } = fakeAccount();
  const c = await connect(client, { snapshots: legacy("Available", "Unknown"), source: "zoom", account: "acct" });
  state.rooms[0] = { id: "r1", name: "Room One", status: "Available" };
  const r = await call(c);
  assert.ok(!r.isError, r.content[0]!.text);
  assert.match(r.content[0]!.text, /^(No changes|Nothing changed)/, r.content[0]!.text);
  assert.doesNotMatch(r.content[0]!.text, /Health now reads/, r.content[0]!.text);
});

// Codex review (11/30, changes.ts:270): two rooms named Lobby, one unreadable: its note says which Lobby.
test("review: a read failure for one of two same-named rooms names it by Zoom room id", async () => {
  const { state, client } = fakeAccount();
  state.rooms = [{ id: "l1", name: "Lobby", status: "Available", health: "Warning" }, { id: "l2", name: "Lobby", status: "Available", health: "Warning" }];
  state.issues = { l1: [{ issue: "Camera disconnected" }], l2: [{ issue: "Camera disconnected" }] };
  state.devices = {};
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct" });
  await call(c);
  state.failDetail.add("l1");
  const r = await call(c);
  assert.match(r.content[0]!.text, /Lobby \(Zoom room l1\): issues and devices could not be read/, r.content[0]!.text);
  assert.doesNotMatch(r.content[0]!.text, /Lobby \(Zoom room l2\): issues and devices/, r.content[0]!.text);
  assert.doesNotMatch(r.content[0]!.text, /Lobby: issues and devices/, r.content[0]!.text);
  assert.equal(r.content[0]!.text.match(/Lobby \(Zoom room l1\): issues and devices/g)?.length, 1, r.content[0]!.text);
});

// Codex review of c066fe3 (11/30): the legacy Unknown-status test also needs a real answer.
test("review: a saved literal Unknown status with none given now still gives a real answer", async () => {
  const { state, client } = fakeAccount();
  const c = await connect(client, { snapshots: legacy("Unknown", "Healthy"), source: "zoom", account: "acct" });
  state.rooms[0] = { id: "r1", name: "Room One", health: "Healthy" };
  const r = await call(c);
  assert.ok(!r.isError, r.content[0]!.text);
  assert.match(r.content[0]!.text, /^(No changes|Nothing changed)/, r.content[0]!.text);
});

test("review: a removed same-named room still makes the read-failure note carry the id", async () => {
  const { state, client } = fakeAccount();
  state.rooms = [{ id: "l1", name: "Lobby", status: "Available", health: "Warning" }, { id: "l2", name: "Lobby", status: "Available", health: "Warning" }];
  state.issues = { l1: [{ issue: "Camera disconnected" }], l2: [] };
  state.devices = {};
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct" });
  await call(c);
  state.rooms = [state.rooms[0]];
  state.failDetail.add("l1");
  const r = await call(c);
  assert.match(r.content[0]!.text, /Lobby \(Zoom room l1\): issues and devices could not be read/, r.content[0]!.text);
});

test("review: in a partial list, an unlisted same-named room still makes both notes carry ids", async () => {
  const { state, client } = fakeAccount();
  state.rooms = [{ id: "l1", name: "Lobby", status: "Available", health: "Warning" }, { id: "l2", name: "Lobby", status: "Available", health: "Warning" }];
  state.issues = { l1: [{ issue: "Camera disconnected" }], l2: [] };
  state.devices = {};
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct" });
  await call(c);
  state.rooms = [state.rooms[0]];
  state.nextToken = "more";
  state.failDetail.add("l1");
  const r = await call(c);
  assert.match(r.content[0]!.text, /Lobby \(Zoom room l1\): issues and devices could not be read/, r.content[0]!.text);
  assert.doesNotMatch(r.content[0]!.text, /(^|\n)- Lobby:/, r.content[0]!.text);
  assert.match(r.content[0]!.text, /Lobby \(Zoom room l2\): not in this check's room list/, r.content[0]!.text);
});

// Codex review of 002a260 (11/30): every per-room note for same-named rooms carries the id.
test("review: a first detail reading for one of two Lobbies names it by id", async () => {
  const { state, client } = fakeAccount();
  state.rooms = [{ id: "l1", name: "Lobby", status: "Available", health: "Warning" }, { id: "l2", name: "Lobby", status: "Available", health: "Healthy" }];
  state.issues = { l1: [{ issue: "Camera disconnected" }] };
  state.devices = {};
  state.failDetail.add("l1");
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct" });
  await call(c);
  state.failDetail.delete("l1");
  const r = await call(c);
  assert.ok(!r.isError, r.content[0]!.text);
  assert.match(r.content[0]!.text, /Lobby \(Zoom room l1\): its issues and devices were not read last time, so this is their first reading/, r.content[0]!.text);
});

// Codex review (11/30, changes.ts:311): Sunday's device reading, Monday's read failed, Tuesday compares with Sunday.
test("review: a comparison with an older device reading says which reading it used", async () => {
  const { state, client } = fakeAccount();
  let t = NOW;
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct", now: () => t });
  await call(c);
  t += 1_800_000;
  state.failDetail.add("r2");
  await call(c);
  t += 1_800_000;
  state.failDetail.delete("r2");
  state.devices = { r2: [{ name: "Ceiling Mic", device_type: "Microphone", status: "Online" }] };
  const r = await call(c);
  assert.match(r.content[0]!.text, /Room Two: issues and devices compared with their last successful reading, from 1 hour ago/, r.content[0]!.text);
  assert.match(r.content[0]!.text, /Ceiling Mic \(Microphone\): back online/, r.content[0]!.text);
});

test("review: an ordinary day-to-day comparison adds no older-reading note", async () => {
  const { state, client } = fakeAccount();
  let t = NOW;
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct", now: () => t });
  await call(c);
  t += 86_400_000;
  state.devices = { r2: [{ name: "Ceiling Mic", device_type: "Microphone", status: "Online" }] };
  const r = await call(c);
  assert.ok(!r.isError, r.content[0]!.text);
  assert.match(r.content[0]!.text, /Ceiling Mic \(Microphone\): back online/, r.content[0]!.text);
  assert.doesNotMatch(r.content[0]!.text, /last successful reading/, r.content[0]!.text);
});

test("review: a healthy room whose details were simply not needed gets no older-reading note when it turns unhappy", async () => {
  const { state, client } = fakeAccount();
  let t = NOW;
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct", now: () => t });
  state.rooms = [{ id: "r1", name: "Lobby", status: "Available", health: "Warning" }];
  state.issues = { r1: [] };
  state.devices = {};
  await call(c);
  for (let i = 0; i < 3; i++) {
    t += 86_400_000;
    state.rooms = [{ id: "r1", name: "Lobby", status: "Available", health: "Healthy" }];
    await call(c);
  }
  t += 86_400_000;
  state.rooms = [{ id: "r1", name: "Lobby", status: "Available", health: "Warning" }];
  state.issues = { r1: [{ issue: "Camera disconnected" }] };
  const r = await call(c);
  assert.ok(!r.isError, r.content[0]!.text);
  assert.match(r.content[0]!.text, /New issue: Camera disconnected/, r.content[0]!.text);
  assert.doesNotMatch(r.content[0]!.text, /last successful reading/, r.content[0]!.text);
});

// Codex review of 55aad9e (11/30, changes.ts:649): Warning, then Healthy with the follow-up read failing, then Warning:
// the comparison used the older reading and says so.
test("review: an older reading after a failed follow-up read is flagged even if the room looked healthy last time", async () => {
  const { state, client } = fakeAccount();
  let t = NOW;
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct", now: () => t });
  state.rooms = [{ id: "r1", name: "Lobby", status: "Available", health: "Warning" }];
  state.issues = { r1: [] };
  state.devices = { r1: [{ name: "Ceiling Mic", device_type: "Microphone", status: "Online" }] };
  await call(c);
  t += 1_800_000;
  state.rooms = [{ id: "r1", name: "Lobby", status: "Available", health: "Healthy" }];
  state.failDetail.add("r1");
  await call(c);
  t += 1_800_000;
  state.failDetail.delete("r1");
  state.rooms = [{ id: "r1", name: "Lobby", status: "Available", health: "Warning" }];
  state.devices = { r1: [{ name: "Ceiling Mic", device_type: "Microphone", status: "Offline" }] };
  const r = await call(c);
  assert.ok(!r.isError, r.content[0]!.text);
  assert.match(r.content[0]!.text, /Ceiling Mic \(Microphone\): Offline/, r.content[0]!.text);
  assert.match(r.content[0]!.text, /Lobby: issues and devices compared with their last successful reading, from 1 hour ago/, r.content[0]!.text);
});

// Codex review of cf51636 (11/30, changes.ts:685): a device new since an older reading is not "new since the last check".
test("review: a device first seen after a failed read is new since the last device reading, not the last check", async () => {
  const { state, client } = fakeAccount();
  let t = NOW;
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct", now: () => t });
  await call(c);
  t += 1_800_000;
  state.failDetail.add("r2");
  await call(c);
  t += 1_800_000;
  state.failDetail.delete("r2");
  state.devices = { r2: [{ name: "Ceiling Mic", device_type: "Microphone", status: "Offline" }, { name: "Wall Panel", device_type: "Controller", status: "Offline" }] };
  const r = await call(c);
  assert.ok(!r.isError, r.content[0]!.text);
  assert.match(r.content[0]!.text, /Wall Panel \(Controller\): Offline \(new in the room's device list since its last device reading, 1 hour ago\)/, r.content[0]!.text);
  assert.doesNotMatch(r.content[0]!.text, /Wall Panel[^\n]*since the last check/, r.content[0]!.text);
});

test("review: a device new after a healthy check that skipped details is dated by the last device reading", async () => {
  const { state, client } = fakeAccount();
  let t = NOW;
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct", now: () => t });
  state.rooms = [{ id: "r1", name: "Lobby", status: "Available", health: "Warning" }];
  state.issues = { r1: [] };
  state.devices = { r1: [{ name: "Ceiling Mic", device_type: "Microphone", status: "Online" }] };
  await call(c);
  t += 3_600_000;
  state.rooms = [{ id: "r1", name: "Lobby", status: "Available", health: "Healthy" }];
  await call(c);
  t += 3_600_000;
  state.rooms = [{ id: "r1", name: "Lobby", status: "Available", health: "Healthy" }];
  await call(c);
  t += 3_600_000;
  state.rooms = [{ id: "r1", name: "Lobby", status: "Available", health: "Warning" }];
  state.devices = { r1: [{ name: "Ceiling Mic", device_type: "Microphone", status: "Online" }, { name: "Wall Panel", device_type: "Controller", status: "Offline" }] };
  const r = await call(c);
  assert.ok(!r.isError, r.content[0]!.text);
  assert.match(r.content[0]!.text, /Wall Panel \(Controller\): Offline \(new in the room's device list since its last device reading, 2 hours ago\)/, r.content[0]!.text);
});

test("review: a room missing from a partial list is dated by its last device reading at the next full check", async () => {
  const { state, client } = fakeAccount();
  let t = NOW;
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct", now: () => t });
  await call(c);
  t += 3_600_000;
  const all = state.rooms;
  state.rooms = [all[0]];
  state.nextToken = "more";
  await call(c);
  t += 3_600_000;
  state.rooms = all;
  state.nextToken = "";
  state.devices = { r2: [{ name: "Ceiling Mic", device_type: "Microphone", status: "Offline" }, { name: "Wall Panel", device_type: "Controller", status: "Offline" }] };
  const r = await call(c);
  assert.ok(!r.isError, r.content[0]!.text);
  assert.match(r.content[0]!.text, /Wall Panel \(Controller\): Offline \(new in the room's device list since its last device reading, 2 hours ago\)/, r.content[0]!.text);
});

test("review: after a partial check that saw only another room, the summary dates from that check", async () => {
  const { state, client } = fakeAccount();
  let t = NOW;
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct", now: () => t });
  await call(c);
  t += 3_600_000;
  const all = state.rooms;
  state.rooms = [all[0]];
  state.nextToken = "more";
  await call(c);
  t += 3_600_000;
  state.rooms = [{ ...all[1], status: "Offline" }];
  const r = await call(c);
  assert.ok(!r.isError, r.content[0]!.text);
  assert.match(r.content[0]!.text, /since the last check \(1 hour ago\)/, r.content[0]!.text);
  assert.match(r.content[0]!.text, /compared with an older reading, from 2 hours ago/, r.content[0]!.text);
});

test("review: a held empty read counts as the last check when dating new devices", async () => {
  const { state, client } = fakeAccount();
  let t = NOW;
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct", now: () => t });
  await call(c);
  t += 3_600_000;
  const all = state.rooms;
  state.rooms = [];
  await call(c);
  t += 3_600_000;
  state.rooms = all;
  state.devices = { r2: [{ name: "Ceiling Mic", device_type: "Microphone", status: "Offline" }, { name: "Wall Panel", device_type: "Controller", status: "Offline" }] };
  const r = await call(c);
  assert.ok(!r.isError, r.content[0]!.text);
  assert.match(r.content[0]!.text, /Wall Panel \(Controller\): Offline \(new in the room's device list since its last device reading, 2 hours ago\)/, r.content[0]!.text);
});

// Codex review of 63cde26 (11/30): the saved check time dates the report.
test("review: two held empty reads, then rooms again: the report dates from the latest check", async () => {
  const { state, client } = fakeAccount();
  let t = NOW;
  const store = new MemorySnapshotStore();
  const c = await connect(client, { snapshots: store, source: "zoom", account: "acct", now: () => t });
  await call(c);
  const all = state.rooms;
  state.rooms = [];
  t += 3_600_000;
  await call(c);
  t += 3_000_000;
  await call(c);
  assert.equal(store.load()!.checkedAt, new Date(t).toISOString());
  t += 600_000;
  state.rooms = all;
  const r = await call(c);
  assert.ok(!r.isError, r.content[0]!.text);
  assert.match(r.content[0]!.text, /since the last check \(10 minutes ago\)/, r.content[0]!.text);
});

test("review: a check where only new rooms were listed still says when the last check was", async () => {
  const { state, client } = fakeAccount();
  let t = NOW;
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct", now: () => t });
  await call(c);
  t += 3_600_000;
  state.rooms = [{ id: "r9", name: "Room Nine", status: "Offline", health: "Critical" }];
  state.nextToken = "more";
  const r = await call(c);
  assert.ok(!r.isError, r.content[0]!.text);
  assert.match(r.content[0]!.text, /since the last check \(1 hour ago\)/, r.content[0]!.text);
});

// Codex review of 12c3aca (changes.ts:729): a confirmation alone is not counted as a room that changed.
test("review: a new room confirmed with the same status is not counted as changed since the last check", async () => {
  const { state, client } = fakeAccount();
  let t = NOW;
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct", now: () => t });
  await call(c);
  t += 1_800_000;
  state.rooms = [...state.rooms, { id: "r9", name: "Room Nine", status: "Available", health: "Healthy" }];
  state.nextToken = "more";
  await call(c);
  t += 1_800_000;
  state.nextToken = "";
  const text = (await call(c)).content[0]!.text;
  assert.doesNotMatch(text, /room changed|rooms changed/, text);
  // Room Two has been offline in all 3 checks, so it is now a repeat problem (12/11), counted apart from changes.
  assert.match(text, /^1 new room confirmed by this full room list \(seen earlier in a partial one\); 1 room is now a repeat problem \(a problem in 3 checks in a row\); nothing else changed since the last check \(30 minutes ago\)\./, text);
  assert.match(text, /Room Nine:\n- \[changed\] New room in the account/, text);
});

test("review: a confirmed new room next to a real change is counted apart from it", async () => {
  const { state, client } = fakeAccount();
  let t = NOW;
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct", now: () => t });
  await call(c);
  t += 1_800_000;
  state.rooms = [...state.rooms, { id: "r9", name: "Room Nine", status: "Offline", health: "Critical" }];
  state.nextToken = "more";
  await call(c);
  t += 1_800_000;
  state.nextToken = "";
  state.rooms[0] = { ...state.rooms[0], status: "Offline", health: "Critical" };
  const text = (await call(c)).content[0]!.text;
  assert.match(text, /^1 room changed, 1 for the worse since the last check \(30 minutes ago\); 1 new room confirmed by this full room list \(seen earlier in a partial one\), 1 with a problem; 1 room is now a repeat problem \(a problem in 3 checks in a row\)\./, text);
});

// Codex review of 12c3aca (test 912): the "seen in a partial list" age is the real one, not any "ago".
test("review: a confirmed new room says how long ago the partial list showed it", async () => {
  const { state, client } = fakeAccount();
  let t = NOW;
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct", now: () => t });
  await call(c);
  t += 600_000;
  state.rooms = [...state.rooms, { id: "r9", name: "Room Nine", status: "Available", health: "Healthy" }];
  state.nextToken = "more";
  await call(c);
  t += 2 * 3_600_000;
  state.nextToken = "";
  const text = (await call(c)).content[0]!.text;
  assert.match(text, /seen in a partial room list 2 hours ago, confirmed by this full one\./, text);
});

// Sonnet review of dcb6be3: a confirmed new room in trouble still shows in the headline.
test("review: a confirmed new room that is offline is named as a problem in the summary", async () => {
  const { state, client } = fakeAccount();
  let t = NOW;
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct", now: () => t });
  await call(c);
  t += 1_800_000;
  state.rooms = [...state.rooms, { id: "r9", name: "Room Nine", status: "Offline", health: "Critical" }];
  state.nextToken = "more";
  await call(c);
  t += 1_800_000;
  state.nextToken = "";
  const r = await call(c);
  assert.match(r.structuredContent.summary, /^1 new room confirmed by this full room list \(seen earlier in a partial one\), 1 with a problem;/, r.structuredContent.summary);
});

// Codex review of d260601 (changes.ts:592): a saved zero-room check from before 11/30 still dates the next report.
test("review: upgrading from a saved zero-room check with no checkedAt still says when the last check ran", async () => {
  const { state, client } = fakeAccount();
  const store = new MemorySnapshotStore({ version: 1, account: "acct", fullListAt: new Date(NOW - 3 * 3_600_000).toISOString(), rooms: {} } as any);
  state.rooms = [{ id: "r9", name: "Room Nine", status: "Available", health: "Healthy" }];
  const c = await connect(client, { snapshots: store, source: "zoom", account: "acct" });
  const text = (await call(c)).content[0]!.text;
  assert.match(text, /^1 room changed since the last check \(3 hours ago\)\./, text);
});

// Codex review of 12c3aca (changes.ts:592): the saved checkedAt is the last check, even after the clock moved back.
test("review: after the clock moved back, the report dates from the saved check, not an older room's reading", async () => {
  const { state, client } = fakeAccount();
  let t = NOW;
  const store = new MemorySnapshotStore();
  const c = await connect(client, { snapshots: store, source: "zoom", account: "acct", now: () => t });
  await call(c);
  t -= 2 * 3_600_000;
  const all = state.rooms;
  state.rooms = all.slice(1);
  state.nextToken = "more";
  await call(c);
  assert.equal(store.load()!.checkedAt, new Date(t).toISOString());
  t += 600_000;
  state.rooms = all;
  state.nextToken = "";
  const text = (await call(c)).content[0]!.text;
  assert.match(text, /since the last check \(10 minutes ago\)/, text);
});

// Codex review of 4bdec48 (changes.ts:728): a room literally named like another's label still counts as changed.
test("review: a confirmed new Lobby never hides an outage in a room named 'Lobby (Zoom room a)'", async () => {
  const { state, client } = fakeAccount();
  let t = NOW;
  state.rooms = [{ id: "l2", name: "Lobby", status: "Available", health: "Healthy" }, { id: "x", name: "Lobby (Zoom room a)", status: "Available", health: "Healthy" }];
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct", now: () => t });
  await call(c);
  t += 1_800_000;
  state.rooms = [...state.rooms, { id: "a", name: "Lobby", status: "Available", health: "Healthy" }];
  state.nextToken = "more";
  await call(c);
  t += 1_800_000;
  state.nextToken = "";
  state.rooms[1] = { ...state.rooms[1]!, status: "Offline", health: "Critical" };
  const r = await call(c);
  assert.match(r.structuredContent.summary, /^1 room changed, 1 for the worse since the last check \(30 minutes ago\); 1 new room confirmed by this full room list \(seen earlier in a partial one\)\.$/, r.structuredContent.summary);
});

// Codex review of 4bdec48 (changes.ts:609): a confirmed new room that went offline since the partial list says so.
test("review: a confirmed new room that went offline since the partial list says what it read then", async () => {
  const { state, client } = fakeAccount();
  let t = NOW;
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct", now: () => t });
  await call(c);
  t += 1_800_000;
  state.rooms = [...state.rooms, { id: "r9", name: "Room Nine", status: "Available", health: "Healthy" }];
  state.nextToken = "more";
  await call(c);
  t += 1_800_000;
  state.nextToken = "";
  state.rooms[state.rooms.length - 1] = { id: "r9", name: "Room Nine", status: "Offline", health: "Critical" };
  const text = (await call(c)).content[0]!.text;
  assert.match(text, /- \[worse\] New room in the account \(Offline, Critical\); seen in a partial room list 30 minutes ago, then Available, Healthy; confirmed by this full one\./, text);
});

test("review: a confirmed new room that reads the same as in the partial list repeats nothing", async () => {
  const { state, client } = fakeAccount();
  let t = NOW;
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct", now: () => t });
  await call(c);
  t += 1_800_000;
  state.rooms = [...state.rooms, { id: "r9", name: "Room Nine", status: "Available", health: "Healthy" }];
  state.nextToken = "more";
  await call(c);
  t += 1_800_000;
  state.nextToken = "";
  const text = (await call(c)).content[0]!.text;
  assert.match(text, /seen in a partial room list 30 minutes ago, confirmed by this full one\./, text);
});

// Codex review of 4bdec48 (changes.ts:733): unknown health is not called a problem in the headline.
test("review: a confirmed new Available room with no health from Zoom is not counted as a problem", async () => {
  const { state, client } = fakeAccount();
  let t = NOW;
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct", now: () => t });
  await call(c);
  t += 1_800_000;
  state.rooms = [...state.rooms, { id: "r9", name: "Room Nine", status: "Available" } as any];
  state.nextToken = "more";
  await call(c);
  t += 1_800_000;
  state.nextToken = "";
  const r = await call(c);
  assert.doesNotMatch(r.structuredContent.summary, /with a problem/, r.structuredContent.summary);
  assert.match(r.structuredContent.summary, /^1 new room confirmed by this full room list \(seen earlier in a partial one\), 1 with no health from Zoom;/, r.structuredContent.summary);
});

// Sonnet review of a2031cb.
test("review: a confirmed new room with an unfamiliar health is a problem; one with no health is not tagged worse", async () => {
  const { state, client } = fakeAccount();
  let t = NOW;
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct", now: () => t });
  await call(c);
  t += 1_800_000;
  state.rooms = [...state.rooms, { id: "r9", name: "Room Nine", status: "Available", health: "Degraded" }, { id: "r8", name: "Room Eight", status: "Available" } as any];
  state.nextToken = "more";
  await call(c);
  t += 1_800_000;
  state.nextToken = "";
  const r = await call(c);
  assert.match(r.structuredContent.summary, /^2 new rooms confirmed by this full room list \(seen earlier in a partial one\), 1 with a problem, 1 with no health from Zoom;/, r.structuredContent.summary);
  assert.match(r.content[0]!.text, /Room Eight:\n- \[changed\] New room in the account \(Available, unknown\)/, r.content[0]!.text);
  assert.match(r.content[0]!.text, /Room Nine:\n- \[worse\] New room in the account \(Available, Degraded\)/, r.content[0]!.text);
});

test("review: a confirmed new room whose status Zoom left out this time is not shown as changed from the partial list", async () => {
  const { state, client } = fakeAccount();
  let t = NOW;
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct", now: () => t });
  await call(c);
  t += 1_800_000;
  state.rooms = [...state.rooms, { id: "r9", name: "Room Nine", status: "Offline", health: "Critical" }];
  state.nextToken = "more";
  await call(c);
  t += 1_800_000;
  state.nextToken = "";
  state.rooms[state.rooms.length - 1] = { id: "r9", name: "Room Nine", health: "Critical" } as any;
  const text = (await call(c)).content[0]!.text;
  assert.doesNotMatch(text, /then Offline|was Offline|Back online/, text);
  // Codex review of c091b1d (test 1521, changes.ts:624): the outage the partial list saw is named, not dropped.
  assert.match(text, /Room Nine: Zoom gave no status in this full list, so it was not compared with the partial list's Offline \(read 30 minutes ago\)/, text);
});

test("review: a confirmed new room's carried-over status says when it was really read", async () => {
  const { state, client } = fakeAccount();
  let t = NOW;
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct", now: () => t });
  await call(c);
  t += 1_800_000;
  state.rooms = [...state.rooms, { id: "r9", name: "Room Nine", status: "Offline", health: "Healthy" }];
  state.nextToken = "more";
  await call(c);
  t += 2 * 3_600_000;
  state.rooms[state.rooms.length - 1] = { id: "r9", name: "Room Nine", health: "Healthy" } as any;
  await call(c);
  t += 600_000;
  state.nextToken = "";
  state.rooms[state.rooms.length - 1] = { id: "r9", name: "Room Nine", status: "Available", health: "Healthy" };
  const text = (await call(c)).content[0]!.text;
  assert.match(text, /seen in a partial room list 10 minutes ago, then Offline \(status last read 2 hours ago\); confirmed by this full one\./, text);
});

// Codex review of c091b1d (changes.ts:620): a carried-over health is dated to when it was really read.
test("review: a confirmed new room's carried-over health says when it was really read", async () => {
  const { state, client } = fakeAccount();
  let t = NOW;
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct", now: () => t });
  await call(c);
  t += 1_800_000;
  state.rooms = [...state.rooms, { id: "r9", name: "Room Nine", status: "Available", health: "Critical" }];
  state.nextToken = "more";
  await call(c);
  t += 2 * 3_600_000;
  state.rooms[state.rooms.length - 1] = { id: "r9", name: "Room Nine", status: "Available" } as any;
  await call(c);
  t += 600_000;
  state.nextToken = "";
  state.rooms[state.rooms.length - 1] = { id: "r9", name: "Room Nine", status: "Available", health: "Healthy" };
  const text = (await call(c)).content[0]!.text;
  assert.match(text, /seen in a partial room list 10 minutes ago, then Critical \(health last read 2 hours ago\); confirmed by this full one\./, text);
});

// Codex review of c091b1d (changes.ts:752): every confirmed room with no health is counted, Offline ones too.
test("review: two confirmed rooms with no health, one Offline, are both counted as having no health", async () => {
  const { state, client } = fakeAccount();
  let t = NOW;
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct", now: () => t });
  await call(c);
  t += 1_800_000;
  state.rooms = [...state.rooms, { id: "r9", name: "Room Nine", status: "Offline" } as any, { id: "r8", name: "Room Eight", status: "Available" } as any];
  state.nextToken = "more";
  await call(c);
  t += 1_800_000;
  state.nextToken = "";
  const r = await call(c);
  assert.match(r.structuredContent.summary, /^2 new rooms confirmed by this full room list \(seen earlier in a partial one\), 1 with a problem, 2 with no health from Zoom;/, r.structuredContent.summary);
});

// Codex review of c091b1d (changes.ts:606): a new room seen first in a full list follows the same rule.
test("review: a new Available room with no health, first seen in a full list, is not tagged worse", async () => {
  const { state, client } = fakeAccount();
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct" });
  await call(c);
  state.rooms = [...state.rooms, { id: "r9", name: "Room Nine", status: "Available" } as any];
  const text = (await call(c)).content[0]!.text;
  assert.match(text, /Room Nine:\n- \[changed\] New room in the account \(Available, unknown\)\./, text);
});

// Codex review of 804b85f (changes.ts:656): a health change after a gap says when the old health was read.
test("review: a health change after Zoom left health out says when the old health was last read", async () => {
  const { state, client } = fakeAccount();
  let t = NOW;
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct", now: () => t });
  state.rooms[0] = { ...state.rooms[0]!, health: "Critical" };
  await call(c);
  t += 2 * 3_600_000;
  state.rooms[0] = { id: state.rooms[0]!.id, name: state.rooms[0]!.name, status: state.rooms[0]!.status } as any;
  await call(c);
  t += 600_000;
  state.rooms[0] = { ...state.rooms[0]!, health: "Healthy" };
  const text = (await call(c)).content[0]!.text;
  assert.match(text, /Health better: Healthy \(was Critical, last read 2 hours ago\)\./, text);
});

// Codex review of 9851731 (changes.ts:653): a room back from a partial-list gap says how old its compared reading is.
test("review: a room missing from a partial list in between dates its old health and is named in the note", async () => {
  const { state, client } = fakeAccount();
  let t = NOW;
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct", now: () => t });
  state.rooms[0] = { ...state.rooms[0]!, health: "Critical" };
  await call(c);
  t += 2 * 3_600_000;
  const all = state.rooms;
  state.rooms = all.slice(1);
  state.nextToken = "more";
  await call(c);
  t += 600_000;
  state.rooms = all;
  state.rooms[0] = { ...state.rooms[0]!, health: "Healthy" };
  state.nextToken = "";
  const text = (await call(c)).content[0]!.text;
  assert.match(text, /Health better: Healthy \(was Critical, last read 2 hours ago\)\./, text);
  assert.match(text, /1 room was compared with an older reading, from 2 hours ago \(missing from a partial room list in between\): Room One/, text);
});

// Sonnet review of ba4377b: the oldest room is named first, matching "from X ago".
test("review: the older-reading note names the oldest room first", async () => {
  const { state, client } = fakeAccount();
  let t = NOW;
  state.rooms = [...state.rooms, { id: "r3", name: "Room Three", status: "Available", health: "Healthy" }];
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct", now: () => t });
  await call(c);
  const all = state.rooms;
  t += 3 * 86_400_000;
  state.rooms = [all[0], all[2]];
  state.nextToken = "more";
  await call(c);
  t += 2 * 3_600_000;
  state.rooms = [all[2]];
  await call(c);
  t += 2 * 3_600_000;
  state.rooms = all;
  state.nextToken = "";
  const text = (await call(c)).content[0]!.text;
  assert.match(text, /2 rooms were compared with an older reading, the oldest from 3 days ago \(missing from a partial room list in between\): Room Two \(3 days ago\), Room One \(4 hours ago\)/, text);
});

// Codex review of 1a1be42 (changes.ts:639): a gap shorter than an hour is still dated on the room's line.
test("review: a room missing from a partial list 20 minutes earlier dates its old health", async () => {
  const { state, client } = fakeAccount();
  let t = NOW;
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct", now: () => t });
  await call(c);
  t += 20 * 60_000;
  const all = state.rooms;
  state.rooms = all.slice(1);
  state.nextToken = "more";
  await call(c);
  t += 5 * 60_000;
  state.rooms = all;
  state.rooms[0] = { ...state.rooms[0]!, health: "Critical" };
  state.nextToken = "";
  const text = (await call(c)).content[0]!.text;
  assert.match(text, /Health worse: Critical \(was Healthy, last read 25 minutes ago\)\./, text);
  // Sonnet review of e6c61b3: the note agrees with the room's line.
  assert.match(text, /1 room was compared with an older reading, from 25 minutes ago \(missing from a partial room list in between\): Room One/, text);
});

// Codex review of 1a1be42 (changes.ts:650, 657): an old "unknown" was never read, so it gets no "last read" time.
test("review: an old status or health Zoom never gave is not dated as a reading", async () => {
  const { state, client } = fakeAccount();
  let t = NOW;
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct", now: () => t });
  state.rooms[0] = { id: "r1", name: "Room One" };
  await call(c);
  t += 2 * 3_600_000;
  const all = state.rooms;
  state.rooms = all.slice(1);
  state.nextToken = "more";
  await call(c);
  t += 600_000;
  state.rooms = all;
  state.rooms[0] = { id: "r1", name: "Room One", status: "Offline", health: "Healthy" };
  state.nextToken = "";
  const text = (await call(c)).content[0]!.text;
  assert.doesNotMatch(text, /was unknown, last read|was "unknown", last read/, text);
  // Codex review of 7b37405 (test 1688): both transitions are still reported, just undated.
  assert.match(text, /Room One:\n- \[worse\] Went offline \(was unknown\)\.\n- \[changed\] Health now reads "Healthy" \(was "unknown"\)\./, text);
});

// Codex review of 7b37405 (changes.ts:640): even a 30-second gap is dated and noted.
test("review: a room skipped by a partial list 30 seconds after its reading is still dated", async () => {
  const { state, client } = fakeAccount();
  let t = NOW;
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct", now: () => t });
  await call(c);
  t += 30_000;
  const all = state.rooms;
  state.rooms = all.slice(1);
  state.nextToken = "more";
  await call(c);
  t += 600_000;
  state.rooms = all;
  state.rooms[0] = { ...state.rooms[0]!, status: "Offline" };
  state.nextToken = "";
  const text = (await call(c)).content[0]!.text;
  assert.match(text, /Went offline \(was Available, last read 10 minutes ago\)\./, text);
  assert.match(text, /1 room was compared with an older reading, from 10 minutes ago \(missing from a partial room list in between\): Room One/, text);
});

// Codex review of 396e4ed (changes.ts:640): after the clock moved back, a skipped room is still flagged.
test("review: a room skipped by a partial list after the clock moved back is still flagged as an older reading", async () => {
  const { state, client } = fakeAccount();
  let t = NOW;
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct", now: () => t });
  await call(c);
  t -= 5 * 60_000;
  const all = state.rooms;
  state.rooms = all.slice(1);
  state.nextToken = "more";
  await call(c);
  t += 20 * 60_000;
  state.rooms = all;
  state.rooms[0] = { ...state.rooms[0]!, status: "Offline" };
  state.nextToken = "";
  const text = (await call(c)).content[0]!.text;
  assert.match(text, /Went offline \(was Available, last read 15 minutes ago\)\./, text);
  assert.match(text, /compared with an older reading[^\n]*: Room One/, text);
});

// Sonnet review of b89c4bf: a skipped room saved later than now is not called "older" and the note reads cleanly.
test("review: a skipped room whose reading is later than now gets a clock note, not 'from at a time'", async () => {
  const { state, client } = fakeAccount();
  let t = NOW;
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct", now: () => t });
  await call(c);
  t -= 5 * 60_000;
  const all = state.rooms;
  state.rooms = all.slice(1);
  state.nextToken = "more";
  await call(c);
  t += 3 * 60_000;
  state.rooms = all;
  state.nextToken = "";
  const text = (await call(c)).content[0]!.text;
  assert.doesNotMatch(text, /from at a time/, text);
  assert.match(text, /1 room was compared with a reading from another check, saved at a time later than now; this computer's clock may have changed \(missing from a partial room list in between\): Room One/, text);
});

// Codex review of 7c7a26c (changes.ts:764, 765): past and future readings are split; any future one gets the clock note.
test("review: two skipped rooms both saved later than now share one clock note and no older-reading note", async () => {
  const { state, client } = fakeAccount();
  let t = NOW;
  state.rooms = [...state.rooms, { id: "r3", name: "Room Three", status: "Available", health: "Healthy" }];
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct", now: () => t });
  const all = state.rooms;
  await call(c); // all at NOW
  t += 15 * 60_000;
  state.rooms = [all[1], all[2]];
  state.nextToken = "more";
  await call(c); // r2, r3 at NOW+15m
  t -= 25 * 60_000;
  state.rooms = [all[2]];
  await call(c); // r3 at NOW-10m (clock back); r1 at NOW, r2 at NOW+15m
  state.rooms = all;
  state.nextToken = "";
  const text = (await call(c)).content[0]!.text; // now = NOW-10m
  assert.doesNotMatch(text, /older reading/, text);
  assert.match(text, /2 rooms were compared with a reading from another check, saved at a time later than now[^\n]*: Room One, Room Two/, text);
});

test("review: a skipped room saved 30 seconds in the future gets the clock note", async () => {
  const { state, client } = fakeAccount();
  let t = NOW;
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct", now: () => t });
  await call(c);
  t -= 30_000;
  const all = state.rooms;
  state.rooms = all.slice(1);
  state.nextToken = "more";
  await call(c);
  state.rooms = all;
  state.nextToken = "";
  const text = (await call(c)).content[0]!.text;
  assert.doesNotMatch(text, /older reading/, text);
  assert.match(text, /1 room was compared with a reading from another check, saved at a time later than now[^\n]*: Room One/, text);
});

test("review: one past and one future skipped room are each named in their own note", async () => {
  const { state, client } = fakeAccount();
  let t = NOW;
  state.rooms = [...state.rooms, { id: "r3", name: "Room Three", status: "Available", health: "Healthy" }];
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct", now: () => t });
  const all = state.rooms;
  await call(c); // all at NOW
  t += 20 * 60_000;
  state.rooms = [all[1], all[2]];
  state.nextToken = "more";
  await call(c); // r2, r3 at NOW+20m
  t -= 10 * 60_000;
  state.rooms = [all[2]];
  await call(c); // r3 at NOW+10m; r1 at NOW (past), r2 at NOW+20m (future)
  state.rooms = all;
  state.nextToken = "";
  const text = (await call(c)).content[0]!.text;
  assert.match(text, /1 room was compared with an older reading, from 10 minutes ago \(missing from a partial room list in between\): Room One/, text);
  assert.match(text, /1 room was compared with a reading from another check, saved at a time later than now[^\n]*: Room Two/, text);
});

// Codex review of ec0d7b6 (changes.ts:766): the room's own line uses the same clock wording as the note.
test("review: a skipped room saved 30 seconds in the future says so on its own line too", async () => {
  const { state, client } = fakeAccount();
  let t = NOW;
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct", now: () => t });
  await call(c);
  t -= 30_000;
  const all = state.rooms;
  state.rooms = all.slice(1);
  state.nextToken = "more";
  await call(c);
  state.rooms = all;
  state.rooms[0] = { ...state.rooms[0]!, status: "Offline" };
  state.nextToken = "";
  const text = (await call(c)).content[0]!.text;
  assert.doesNotMatch(text, /last read less than a minute ago/, text);
  assert.match(text, /Went offline \(was Available, saved at a time later than now, so this computer's clock may have changed\)\./, text);
});

// Sonnet review of 2caa6e8: every place that dates a reading later than now reads cleanly.
test("review: a reading later than now is never phrased 'from at a time' or with a semicolon inside parentheses", async () => {
  const { state, client } = fakeAccount();
  let t = NOW;
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct", now: () => t });
  await call(c);
  t -= 2 * 3_600_000;
  const text = (await call(c)).content[0]!.text;
  assert.doesNotMatch(text, /from at a|\([^)]*;[^)]*\)/, text);
  assert.match(text, /since the last check \(at a later time by this computer's clock, which may have changed\)/, text);
});

// Firmware drift follow-through (Muse assignment, 12/7; built 12/8): a device's firmware change shows in what_changed.
const cam = (id: string | undefined, firmware: string | undefined, status = "Online", host = "cam-1") =>
  ({ ...(id ? { id } : {}), device_hostname: host, device_model: "Rally Bar", device_type: "Camera", status, ...(firmware === undefined ? {} : { device_firmware: firmware }) });
const fwRun = async (first: any[], second: any[]) => {
  const { state, client } = fakeAccount();
  state.devices.r2 = first;
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct" });
  await call(c);
  state.devices.r2 = second;
  return (await call(c)).content[0]!.text;
};

test("a device whose firmware changed between checks is reported, matched by Zoom device id", async () => {
  const text = await fwRun([cam("c1", "1.8.230"), panel("p1", "Offline")], [cam("c1", "1.9.0"), panel("p1", "Offline")]);
  assert.match(text, /\[changed\] cam-1 \(Camera\): firmware now 1\.9\.0 \(was 1\.8\.230\)\./, text);
});

test("a firmware change is found by device id even when the device was renamed", async () => {
  const text = await fwRun([cam("c1", "1.8"), panel("p1", "Offline")], [cam("c1", "1.9", "Online", "cam-renamed"), panel("p1", "Offline")]);
  assert.match(text, /cam-renamed \(Camera\): firmware now 1\.9 \(was 1\.8\)/, text);
});

test("a device with no Zoom id is compared by name, unless the name covers more than one device", async () => {
  const one = await fwRun([cam(undefined, "1.8"), panel("p1", "Offline")], [cam(undefined, "1.9"), panel("p1", "Offline")]);
  assert.match(one, /cam-1 \(Camera\): firmware now 1\.9 \(was 1\.8\)/, one);
  const two = await fwRun([cam(undefined, "1.8"), cam(undefined, "1.8"), panel("p1", "Offline")], [cam(undefined, "1.9"), cam(undefined, "1.8"), panel("p1", "Offline")]);
  assert.doesNotMatch(two, /firmware now/, two);
});

test("same firmware, placeholder firmware, a missing firmware, or a replaced device is not a firmware change", async () => {
  for (const [a, b] of [
    [cam("c1", "1.8"), cam("c1", "1.8")],
    [cam("c1", "1.8"), cam("c1", "N/A")],
    [cam("c1", "Unknown"), cam("c1", "1.9")],
    [cam("c1", "1.8"), cam("c1", undefined)],
    [cam("c1", "1.8"), cam("c2", "1.9")],
  ] as const) {
    const text = await fwRun([a, panel("p1", "Offline")], [b, panel("p1", "Offline")]);
    assert.doesNotMatch(text, /firmware now/, `${JSON.stringify([a, b])}\n${text}`);
  }
});

test("firmware is saved per device and a snapshot saved before firmware was kept is read without a change", async () => {
  const { state, client } = fakeAccount();
  const store = new MemorySnapshotStore();
  state.devices.r2 = [cam("c1", "1.8"), panel("p1", "Offline")];
  const c = await connect(client, { snapshots: store, source: "zoom", account: "acct" });
  await call(c);
  assert.deepEqual(store.load()!.rooms.r2!.detail!.firmware, { "id:c1": "1.8" });
  const old = store.load()!;
  delete old.rooms.r2!.detail!.firmware;
  state.devices.r2 = [cam("c1", "1.9"), panel("p1", "Offline")];
  const c2 = await connect(client, { snapshots: new MemorySnapshotStore(old), source: "zoom", account: "acct" });
  const text = (await call(c2)).content[0]!.text;
  assert.doesNotMatch(text, /firmware now/, text);
});

test("review: a firmware change across a reading with placeholder firmware is still reported", async () => {
  const { state, client } = fakeAccount();
  const store = new MemorySnapshotStore();
  state.devices.r2 = [cam("c1", "1.8"), panel("p1", "Offline")];
  const c = await connect(client, { snapshots: store, source: "zoom", account: "acct" });
  await call(c);
  state.devices.r2 = [cam("c1", "N/A"), panel("p1", "Offline")];
  assert.doesNotMatch((await call(c)).content[0]!.text, /firmware now/);
  state.devices.r2 = [cam("c1", "1.9"), panel("p1", "Offline")];
  const text = (await call(c)).content[0]!.text;
  assert.match(text, /cam-1 \(Camera\): firmware now 1\.9 \(was 1\.8, last read /, text);
});

test("review: a removed device's firmware is not kept", async () => {
  const { state, client } = fakeAccount();
  const store = new MemorySnapshotStore();
  state.devices.r2 = [cam("c1", "1.8"), panel("p1", "Offline")];
  const c = await connect(client, { snapshots: store, source: "zoom", account: "acct" });
  await call(c);
  state.devices.r2 = [panel("p1", "Offline")];
  await call(c);
  assert.equal(store.load()!.rooms.r2!.detail!.firmware, undefined);
});

test("review (Codex, 2e6e54d): case-only firmware differences and spaced placeholders are not changes", async () => {
  assert.doesNotMatch(await fwRun([cam("c1", "V1.8"), panel("p1", "Offline")], [cam("c1", "v1.8"), panel("p1", "Offline")]), /firmware now/);
  assert.doesNotMatch(await fwRun([cam("c1", "1.8"), panel("p1", "Offline")], [cam("c1", "N / A"), panel("p1", "Offline")]), /firmware now/);
});

test("review (Codex, 2e6e54d): a version kept across a reading with no firmware says when it was last read", async () => {
  const { state, client } = fakeAccount();
  const store = new MemorySnapshotStore();
  let t = NOW;
  state.devices.r2 = [cam("c1", "1.8"), panel("p1", "Offline")];
  const c = await connect(client, { snapshots: store, source: "zoom", account: "acct", now: () => t });
  await call(c);
  t += DAY;
  state.devices.r2 = [cam("c1", "N/A"), panel("p1", "Offline")];
  await call(c);
  t += DAY;
  state.devices.r2 = [cam("c1", "1.9"), panel("p1", "Offline")];
  const text = (await call(c)).content[0]!.text;
  assert.match(text, /firmware now 1\.9 \(was 1\.8, last read 2 days ago\)/, text);
});

test("review (Codex, 2e6e54d): a name's firmware is not carried through a reading where the name also covers a device with an id", async () => {
  const { state, client } = fakeAccount();
  const store = new MemorySnapshotStore();
  state.devices.r2 = [cam(undefined, "1.8"), panel("p1", "Offline")];
  const c = await connect(client, { snapshots: store, source: "zoom", account: "acct" });
  await call(c);
  state.devices.r2 = [cam(undefined, undefined), cam("c9", "2.0"), panel("p1", "Offline")];
  await call(c);
  state.devices.r2 = [cam(undefined, "1.9"), panel("p1", "Offline")];
  const text = (await call(c)).content[0]!.text;
  assert.doesNotMatch(text, /firmware now 1\.9 \(was 1\.8/, text);
});

test("review (Codex, 30c9615): a placeholder firmware saved by an earlier release is not compared", async () => {
  const { state, client } = fakeAccount();
  const store = new MemorySnapshotStore();
  state.devices.r2 = [cam("c1", "1.8"), panel("p1", "Offline")];
  const c = await connect(client, { snapshots: store, source: "zoom", account: "acct" });
  await call(c);
  const old = store.load()!;
  for (const ph of ["N / A", "Not available", "Unavailable", "TBD", "N.A.", "not_available", "00", "0.0.0.0"]) {
    // A second camera with a real saved version proves the comparison ran.
    old.rooms.r2!.detail!.firmware = { "id:c1": ph, "id:c2": "2.0" };
    state.devices.r2 = [cam("c1", "1.9"), cam("c2", "2.1", "Online", "cam-2"), panel("p1", "Offline")];
    const c2 = await connect(client, { snapshots: new MemorySnapshotStore(old), source: "zoom", account: "acct" });
    const r = await call(c2);
    const text = r.content[0]!.text;
    // A real comparison ran (no error), and it named no firmware change.
    assert.ok(!r.isError, text);
    assert.match(text, /cam-2 \(Camera\): firmware now 2\.1 \(was 2\.0\)/, text);
    assert.doesNotMatch(text, /cam-1 \(Camera\): firmware now/, `${ph}: ${text}`);
  }
});

// Unknown-to-known firmware (Muse assignment, 12/9): a device Zoom gave no real firmware for at the last reading, and a
// real version now, is said as first reported, never as a firmware change; unknown-to-unknown says nothing.
const FIRST = /cam-1 \(Camera\): Zoom now reports firmware 1\.9; its last device reading, [^;]*, had none for it/;
test("unknown-to-known firmware is said as first reported, not as a change", async () => {
  for (const before of [cam("c1", "N/A"), cam("c1", undefined), cam("c1", "Not available")]) {
    const text = await fwRun([before, panel("p1", "Offline")], [cam("c1", "1.9"), panel("p1", "Offline")]);
    assert.match(text, FIRST, `${JSON.stringify(before)}\n${text}`);
    assert.doesNotMatch(text, /firmware now|\[changed\][^\n]*firmware/, text);
  }
  // By name, for a device with no Zoom id.
  const byName = await fwRun([cam(undefined, "N/A"), panel("p1", "Offline")], [cam(undefined, "1.9"), panel("p1", "Offline")]);
  assert.match(byName, FIRST, byName);
});

test("unknown-to-unknown firmware says nothing; known-to-known same says nothing, different is a change", async () => {
  const unk = await fwRun([cam("c1", "N/A"), panel("p1", "Offline")], [cam("c1", "Unknown"), panel("p1", "Offline")]);
  assert.doesNotMatch(unk, /firmware/i, unk);
  const same = await fwRun([cam("c1", "1.9"), panel("p1", "Offline")], [cam("c1", "1.9"), panel("p1", "Offline")]);
  assert.doesNotMatch(same, /firmware/i, same);
  const diff = await fwRun([cam("c1", "1.8"), panel("p1", "Offline")], [cam("c1", "1.9"), panel("p1", "Offline")]);
  assert.match(diff, /firmware now 1\.9 \(was 1\.8\)/, diff);
  assert.doesNotMatch(diff, /now reports firmware/, diff);
});

test("a device new to the room, replaced, or under a name shared by two devices is not 'first reported'", async () => {
  const added = await fwRun([panel("p1", "Offline")], [cam("c1", "1.9"), panel("p1", "Offline")]);
  assert.doesNotMatch(added, /now reports firmware/, added);
  const replaced = await fwRun([cam("c1", "N/A"), panel("p1", "Offline")], [cam("c2", "1.9"), panel("p1", "Offline")]);
  assert.doesNotMatch(replaced, /now reports firmware/, replaced);
  const twins = await fwRun([cam(undefined, "N/A"), cam(undefined, "N/A"), panel("p1", "Offline")], [cam(undefined, "1.9"), panel("p1", "Offline")]);
  assert.doesNotMatch(twins, /now reports firmware/, twins);
});

test("a reading saved before firmware was kept is not read as unknown firmware", async () => {
  const { state, client } = fakeAccount();
  const store = new MemorySnapshotStore();
  state.devices.r2 = [cam("c1", "N/A"), panel("p1", "Offline")];
  const c = await connect(client, { snapshots: store, source: "zoom", account: "acct" });
  await call(c);
  assert.deepEqual(store.load()!.rooms.r2!.detail!.firmwareUnknown, ["id:c1", "id:p1"]);
  const old = store.load()!;
  delete old.rooms.r2!.detail!.firmwareUnknown;
  old.rooms.r2!.detail!.firmwareRead = true; // the 12/9 morning marker alone is not evidence
  state.devices.r2 = [cam("c1", "1.9"), panel("p1", "Offline")];
  const c2 = await connect(client, { snapshots: new MemorySnapshotStore(old), source: "zoom", account: "acct" });
  const text = (await call(c2)).content[0]!.text;
  assert.doesNotMatch(text, /now reports firmware/, text);
});

test("first-reported firmware is saved, so the next check compares it as known-to-known", async () => {
  const { state, client } = fakeAccount();
  state.devices.r2 = [cam("c1", "N/A"), panel("p1", "Offline")];
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct" });
  await call(c);
  state.devices.r2 = [cam("c1", "1.9"), panel("p1", "Offline")];
  assert.match((await call(c)).content[0]!.text, FIRST);
  state.devices.r2 = [cam("c1", "2.0"), panel("p1", "Offline")];
  const third = (await call(c)).content[0]!.text;
  assert.match(third, /firmware now 2\.0 \(was 1\.9\)/, third);
  assert.doesNotMatch(third, /now reports firmware/, third);
});

test("review: a no-id device that shared its name with an id'd device is never 'first reported'", async () => {
  const text = await fwRun([cam("c1", "1.8"), cam(undefined, "1.8"), panel("p1", "Offline")], [cam(undefined, "1.9"), panel("p1", "Online")]);
  assert.match(text, /Panel \(Controller\): back online/, text); // the comparison ran (Codex review of 6dcc495)
  assert.doesNotMatch(text, /now reports firmware/, text);
});

// Codex review of af0f058: only a device saved as unknown is ever "first reported".
test("review: a device whose id two rows shared last time is never 'first reported'", async () => {
  const camB = (fw: string) => ({ ...cam("c1", fw, "Online", "cam-b") });
  const text = await fwRun([cam("c1", "1.8"), camB("1.8"), camB("1.8"), panel("p1", "Offline")], [cam("c1", "1.9"), panel("p1", "Online")]);
  assert.match(text, /Panel \(Controller\): back online/, text); // the comparison ran (Codex review of 6dcc495)
  assert.doesNotMatch(text, /now reports firmware/, text);
});

test("review: an unnamed no-id device replaced by a named one is never 'first reported'", async () => {
  const unnamed = { device_model: "Rally Bar", device_type: "Camera", status: "Online", device_firmware: "1.8" };
  const text = await fwRun([unnamed, panel("p1", "Offline")], [cam(undefined, "1.9"), panel("p1", "Offline")]);
  assert.doesNotMatch(text, /now reports firmware/, text);
});

// Known-to-unknown (Muse assignment, 12/9 second item): a device that had a real version and now reads unknown is said
// once as "firmware no longer reported" with its last known version, never as a firmware change.
const GONE = /cam-1 \(Camera\): firmware no longer reported \(last known 1\.8, read [^)]*\); Zoom gives none for it now/;
test("known-to-unknown firmware is said as no longer reported, with the last known version, not as a change", async () => {
  for (const after of [cam("c1", "N/A"), cam("c1", undefined), cam("c1", "Not available")]) {
    const text = await fwRun([cam("c1", "1.8"), panel("p1", "Offline")], [after, panel("p1", "Online")]);
    assert.match(text, /Panel \(Controller\): back online/, text);
    assert.match(text, GONE, `${JSON.stringify(after)}\n${text}`);
    assert.doesNotMatch(text, /firmware now|\[changed\][^\n]*firmware/, text);
  }
  const byName = await fwRun([cam(undefined, "1.8"), panel("p1", "Offline")], [cam(undefined, "N/A"), panel("p1", "Online")]);
  assert.match(byName, GONE, byName);
});

test("no longer reported is said once, and the version is compared again when Zoom reports one", async () => {
  const { state, client } = fakeAccount();
  state.devices.r2 = [cam("c1", "1.8"), panel("p1", "Offline")];
  const c = await connect(client, { snapshots: new MemorySnapshotStore(), source: "zoom", account: "acct" });
  await call(c);
  state.devices.r2 = [cam("c1", "N/A"), panel("p1", "Offline")];
  assert.match((await call(c)).content[0]!.text, GONE);
  state.devices.r2 = [cam("c1", "N/A"), panel("p1", "Online")];
  const again = (await call(c)).content[0]!.text;
  assert.match(again, /back online/, again);
  assert.doesNotMatch(again, /no longer reported/, again);
  state.devices.r2 = [cam("c1", "1.9"), panel("p1", "Online")];
  const back = (await call(c)).content[0]!.text;
  assert.match(back, /firmware now 1\.9 \(was 1\.8, last read /, back);
  assert.doesNotMatch(back, /no longer reported|now reports firmware/, back);
});

test("a removed or replaced device, or one under a shared name, is never 'no longer reported'", async () => {
  const removed = await fwRun([cam("c1", "1.8"), panel("p1", "Offline")], [panel("p1", "Online")]);
  assert.match(removed, /back online/, removed);
  assert.doesNotMatch(removed, /no longer reported/, removed);
  const replaced = await fwRun([cam("c1", "1.8"), panel("p1", "Offline")], [cam("c2", "N/A"), panel("p1", "Online")]);
  assert.match(replaced, /back online/, replaced);
  assert.doesNotMatch(replaced, /no longer reported/, replaced);
  const twins = await fwRun([cam(undefined, "1.8"), panel("p1", "Offline")], [cam(undefined, "N/A"), cam(undefined, "N/A"), panel("p1", "Online")]);
  assert.match(twins, /back online/, twins);
  assert.doesNotMatch(twins, /no longer reported/, twins);
});

test("unknown-to-unknown and known-to-known stay as shipped alongside known-to-unknown", async () => {
  const unk = await fwRun([cam("c1", "N/A"), panel("p1", "Offline")], [cam("c1", "Unknown"), panel("p1", "Online")]);
  assert.match(unk, /back online/, unk);
  assert.doesNotMatch(unk, /firmware/i, unk);
  const same = await fwRun([cam("c1", "1.8"), panel("p1", "Offline")], [cam("c1", "1.8"), panel("p1", "Online")]);
  assert.doesNotMatch(same, /firmware/i, same);
  const up = await fwRun([cam("c1", "N/A"), panel("p1", "Offline")], [cam("c1", "1.9"), panel("p1", "Online")]);
  assert.match(up, /Zoom now reports firmware 1\.9/, up);
  assert.doesNotMatch(up, /no longer reported/, up);
});
