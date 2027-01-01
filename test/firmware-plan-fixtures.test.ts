// Firmware update plan, run on fake data (1/1, after the building guide harness): firmware_update_plan branches on
// exact group titles and headings from diagnose_rooms. These tests call the real tool through the MCP server on fake
// accounts with the devices each shape needs, and check each phrase the plan quotes is what the tool says.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ZoomApiError, type ZoomRoomsClient } from "../src/client.ts";
import { MemorySnapshotStore } from "../src/changes.ts";
import { createServer } from "../src/server.ts";
import { NOW } from "./fake-account.ts";

const PH = {
  shared: "Shared causes, worst first:",
  diagnosed: "Diagnosed: ",
  allOn: ", all on firmware ",
  across: " on firmware ",
  failingUnits: "failing units run firmware",
  failingUnit: "failing unit runs firmware",
  workingUnits: "working units run",
  workingUnit: "working unit runs",
  newerOlder: "newer or older version",
  couldNot: "Could not check:",
  unread: "Could not be read:",
  notDiagnosed: "not diagnosed in this call",
  listFailed: "Could not read the room list",
  dash: "   - ",
} as const;
const seen = new Set<keyof typeof PH>();
const saw = (t: string, ...keys: (keyof typeof PH)[]) => {
  for (const k of keys) {
    assert.ok(t.includes(PH[k]), `the tool said ${JSON.stringify(PH[k])}`);
    seen.add(k);
  }
};

type Dev = { id: string; device_type: string; device_hostname: string; device_model: string; device_firmware: string; status: string };
const dev = (id: string, model: string, fw: string, status: string, type = "Camera"): Dev => ({ id, device_type: type, device_hostname: id, device_model: model, device_firmware: fw, status });
const fake = (devs: Record<string, Dev[] | "fail" | { partly: Dev[] }>, o: { listFail?: boolean } = {}): ZoomRoomsClient => ({
  listRooms: async () => {
    if (o.listFail) throw new ZoomApiError(503, "Zoom returned 503 Service Unavailable.");
    return { rooms: Object.keys(devs).map((id) => ({ id, name: `Room ${id}`, status: "Available", health: "Warning", location_id: `loc-${id}` })) } as any;
  },
  getRoom: async (id: string) => {
    if (devs[id] === "fail" || (typeof devs[id] === "object" && "partly" in (devs[id] as object))) throw new ZoomApiError(503, "Zoom returned 503 Service Unavailable.");
    return { basic: { name: `Room ${id}` }, issues: [] } as any;
  },
  getRoomDevices: async (id: string) => {
    const d = devs[id];
    if (d === "fail") throw new ZoomApiError(503, "Zoom returned 503 Service Unavailable.");
    return { devices: typeof d === "object" && "partly" in d ? d.partly : d } as any;
  },
  listLocations: async () => ({ locations: [] }) as any,
});
const connect = async (client: ZoomRoomsClient) => {
  const server = createServer({ client, source: "zoom", cardHtml: null, snapshots: new MemorySnapshotStore(), account: "fake", now: () => NOW });
  const c = new Client({ name: "f", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([c.connect(a), server.connect(b)]);
  return c;
};
const run = async (devs: Record<string, Dev[] | "fail" | { partly: Dev[] }>, o: { listFail?: boolean } = {}) => {
  const r: any = await (await connect(fake(devs, o))).callTool({ name: "diagnose_rooms", arguments: {} });
  return (r.content as any[]).filter((x) => x.type === "text").map((x) => x.text).join("\n");
};
const plan = async () => {
  const r: any = await (await connect(fake({}))).getPrompt({ name: "firmware_update_plan" });
  return r.messages[0].content.text as string;
};
const shape = (t: string, k: "A" | "B" | "C") => t.split("\n").find((l) => l.startsWith(`${k}. `)) ?? "";

test("shape A: one model failing in 2 rooms, all on one firmware; its lines carry the firmware", async () => {
  const t = await run({ r1: [dev("c1", "Rally Bar", "1.2", "Offline")], r2: [dev("c2", "Rally Bar", "1.2", "Offline")] });
  assert.match(t, /^Diagnosed: 2 rooms/m);
  assert.match(t, /^Shared causes, worst first:$/m);
  assert.match(t, /^1\. \[warning\] Rally Bar \(Camera\) failing in 2 rooms, all on firmware 1\.2$/m);
  assert.match(t, /^   - Room r1: c1, Offline, firmware 1\.2$/m);
  saw(t, "diagnosed", "shared", "allOn", "dash");
  assert.match(shape(await plan(), "A"), /^A\. "<model> \(<type>\) failing in <n> rooms, all on firmware <version>"/);
});

test("shape B: one kind failing on one firmware across models; its lines give no firmware", async () => {
  const t = await run({ r1: [dev("c1", "Rally Bar", "2.0", "Offline")], r2: [dev("c2", "Studio X", "2.0", "Offline")] });
  assert.match(t, /^1\. \[warning\] 2 failing cameras on firmware 2\.0 across 2 rooms$/m);
  assert.match(t, /^   - Room r1: c1 \(Rally Bar\), Offline$/m);
  assert.match(t, /whether a newer or older version fixes it/);
  saw(t, "across", "newerOlder");
  const b = shape(await plan(), "B");
  assert.match(b, /^B\. "<n> failing <type> on firmware <version> across <n> rooms": its "   - " lines give no firmware/);
  assert.match(b, /Do not repeat its Check line's "newer or older version" wording/);
});

// Found by this harness (1/1): with one failing or one working unit the title says "the 1 failing unit runs firmware"
// and "the 1 working unit runs", which shape C's quoted title (plural only) did not match.
test("shape C: failing and working units of one model on different firmware, singular and plural titles", async () => {
  const one = await run({ r1: [dev("c1", "Rally Bar", "1.2", "Offline")], r2: [dev("c2", "Rally Bar", "1.3", "Online")], r3: [dev("c3", "Rally Bar", "1.3", "Online")] });
  assert.match(one, /^1\. \[warning\] Rally Bar \(Camera\): the 1 failing unit runs firmware 1\.2; the 2 working units run 1\.3$/m);
  saw(one, "failingUnit", "workingUnits");
  const two = await run({ r1: [dev("c1", "Rally Bar", "1.2", "Offline")], r2: [dev("c2", "Rally Bar", "1.2", "Offline")], r3: [dev("c3", "Rally Bar", "1.3", "Online")] });
  assert.match(two, /^\d\. \[warning\] Rally Bar \(Camera\): the 2 failing units run firmware 1\.2; the 1 working unit runs 1\.3$/m);
  saw(two, "failingUnits", "workingUnit");
  const c = shape(await plan(), "C");
  assert.match(c, /^C\. "<model> \(<type>\): the <n> failing units run firmware <version>; the <n> working units run <version>" \(with one unit: "the 1 failing unit runs firmware <version>", "the 1 working unit runs <version>"\)/);
});

test("a model group with no shared firmware, a room whose devices could not be read, the room list down", async () => {
  const t = await run({ r1: [dev("c1", "Rally Bar", "1.2", "Offline")], r2: [dev("c2", "Rally Bar", "1.4", "Offline")], r3: "fail" });
  assert.match(t, /^1\. \[warning\] Rally Bar \(Camera\) failing in 2 rooms$/m);
  assert.match(t, /^Could not be read:$/m);
  saw(t, "unread");
  const down = await run({}, { listFail: true });
  assert.match(down, /^Could not read the room list, so the rooms could not be diagnosed: /);
  saw(down, "listFailed");
  const p = await plan();
  assert.match(p, /A "<model> \(<type>\) failing in <n> rooms" title without ", all on firmware " is a model group/);
  assert.match(p, /If it says "Could not read the room list", say no plan can be made and why, as it says it\./);
});

test("more problem rooms than one call diagnoses: not diagnosed in this call, and Could not check", async () => {
  const devs: Record<string, Dev[] | "fail"> = {};
  for (let i = 0; i < 17; i++) devs[`r${i}`] = [dev(`c${i}`, "Rally Bar", "1.2", "Offline")];
  devs.rx = "fail";
  const t = await run(devs);
  assert.match(t, /not diagnosed in this call: /);
  saw(t, "notDiagnosed");
  assert.match(await plan(), /any problem rooms it says were "not diagnosed in this call"/);
});

// Sonnet review of a2a8732/6847484: the Diagnosed count includes rooms that could not be read or were partly read, and
// some answers have no Diagnosed line at all (every room healthy, no rooms): never a count from nothing.
test("the Diagnosed count keeps its brackets; an answer with no Diagnosed line gives no count", async () => {
  const t = await run({ r1: [dev("c1", "Rally Bar", "1.2", "Offline")], r2: [dev("c2", "Rally Bar", "1.2", "Offline")], r3: "fail" });
  assert.match(t, /^Diagnosed: 3 rooms \(2 warning, 1 could not be read\)\.$/m);
  saw(t, "couldNot");
  // A room whose details fail but whose devices load is partly read, never counted as fully diagnosed.
  const part = await run({ r1: [dev("c1", "Rally Bar", "1.2", "Offline")], r2: [dev("c2", "Rally Bar", "1.2", "Offline")], r3: { partly: [dev("c3", "Rally Bar", "1.2", "Offline")] } });
  assert.match(part, /^Diagnosed: 3 rooms \([^)]*partly read[^)]*\)\.$/m);
  const none = await run({});
  assert.doesNotMatch(none, /Diagnosed: /);
  const p = await plan();
  assert.match(p, /Give the count on its "Diagnosed: " line as it gives it, with its brackets, like "3 rooms \(2 warning, 1 could not be read\)": a room it says "could not be read" or "partly read" was looked at but not fully diagnosed, so never call it diagnosed in full\./);
  assert.match(p, /If its answer has no "Diagnosed: " line or no "Shared causes, worst first:" list, or it returns an error, say what it says and that there is no firmware pattern to plan; never give a count or a plan it does not state\./);
});

// Codex review of 795e003: one failing unit and one working unit of a model, in two rooms, is a shape C group, so the
// one-room rule is only for a failing device no group names.
test("one failing and one working unit in two rooms make a shape C group, which the one-room rule does not drop", async () => {
  const t = await run({ ra: [dev("c1", "Rally Bar", "1.2", "Offline")], rb: [dev("c2", "Rally Bar", "1.3", "Online")] });
  assert.match(t, /^1\. \[warning\] Rally Bar \(Camera\): the 1 failing unit runs firmware 1\.2; the 1 working unit runs 1\.3$/m);
  assert.match(await plan(), /a failing device that no firmware or model group above names \(shapes A, B, C or "Same model failing, firmware not shared"\) is not part of this plan, even if another shared cause names it/);
  // Codex review of 37845f9: the per-room list shows a room's first finding only, so other failing devices go to diagnose_room.
  assert.match(await plan(), /a room's line in the per-room list may show only its first finding, so a room in a plan item may have other failing devices: say to use diagnose_room for that room\./);
});

// Kept last: node runs a file's tests in order, so every run above has filled `seen` first.
test("the plan quotes the phrases these tool runs produce", async (t) => {
  const text = await plan();
  if (seen.size === 0) {
    for (const k of Object.keys(PH) as (keyof typeof PH)[]) assert.ok(text.includes(PH[k]), `the plan quotes ${JSON.stringify(PH[k])}`);
    t.skip("run with the whole file: no tool run above filled the phrases it saw");
    return;
  }
  for (const k of Object.keys(PH) as (keyof typeof PH)[]) {
    assert.ok(seen.has(k), `a tool run above produced ${JSON.stringify(PH[k])}`);
    assert.ok(text.includes(PH[k]), `the plan quotes ${JSON.stringify(PH[k])}`);
  }
});
