// rooms_by_location problems_only (Muse assignment, 12/15): only rooms needing attention, every one named, grouped by
// place; a place where every read room is fine is one line, clear in what was read; status unknown is never fine.
// A working device by default: an empty list is no device read (Codex review of 7bd9bb2).
import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { locationSummary } from "../src/location-summary.ts";
import { DemoZoomRoomsClient, type ZoomRoomsClient } from "../src/client.ts";
import { createServer } from "../src/server.ts";

const room = (id: string, name: string, location_id: string, status = "Available", health: string | null = "Healthy") => ({ id, name, status, location_id, ...(health === null ? {} : { health }) });
const TREE = { locations: [{ id: "b1", name: "Building 1", type: "building", parent_location_id: "" }, { id: "f1", name: "1st Floor", type: "floor", parent_location_id: "b1" }, { id: "f2", name: "2nd Floor", type: "floor", parent_location_id: "b1" }, { id: "f3", name: "3rd Floor", type: "floor", parent_location_id: "b1" }] };
const fake = (rooms: unknown[], more = false): ZoomRoomsClient => ({
  listRooms: async () => ({ rooms, ...(more ? { next_page_token: "x" } : {}) }),
  getRoom: async (id) => ({ id, issues: [{ issue: "Camera disconnected", severity: "warning" }] }),
  getRoomDevices: async () => ({ devices: [{ id: "ok-1", device_type: "Controller", name: "Controller", status: "Online" }] }),
  listLocations: async () => TREE,
});
const rows = [
  room("a", "A1", "f1", "Offline", "Critical"), room("b", "B1", "f1", "Available", "Warning"), room("c", "C1", "f1"), room("d", "D1", "f1"), room("e", "E1", "f1", "Available", "Warning"),
  room("g", "G2", "f2"), room("h", "H2", "f2", "Weird", "Healthy"),
  room("i", "I3", "f3"), room("j", "J3", "f3"),
];

test("every problem room named under its place, status unknown shown, fine places one line", async () => {
  const a = await locationSummary(fake(rows), { problemsOnly: true });
  const t = a.summary;
  assert.match(t, /\n- Building 1, 1st Floor: 5 rooms, 3 need attention:\n  - A1 \(offline, critical[^\n]*\n  - B1 \(warning[^\n]*\n  - E1 \(warning[^\n]*/);
  assert.match(t, /\n- Building 1, 2nd Floor: 2 rooms, none needs attention, 1 room with status unknown:\n  - H2: status unknown, not counted as fine\./);
  assert.match(t, /\n- Building 1, 3rd Floor: clear in what was read \(2 rooms\)\./);
  assert.doesNotMatch(t, /- (C1|D1|G2|I3|J3)\b/);
  // Every problem room has a standing, not just the first three.
  assert.match(t, /E1 \(warning[^\n]*: needs attention: camera\./);
});

test("a partial list never reads as clear without its caveat", async () => {
  const a = await locationSummary(fake([room("i", "I3", "f3")], true), { problemsOnly: true });
  assert.match(a.summary, /- Building 1, 3rd Floor: no problem found in what was read \(1 room\), but not an all-clear: some rooms here may not have been read\./);
});

test("no health from Zoom is never clear without saying so", async () => {
  const a = await locationSummary(fake([room("i", "I3", "f3", "Available", null)]), { problemsOnly: true });
  assert.match(a.summary, /no problem found in what was read \(1 room\), but not an all-clear: Zoom gives no health for 1 room\./);
});

test("no option: unchanged; through the server", async () => {
  const plain = await locationSummary(fake(rows));
  assert.match(plain.summary, /\n- Building 1, 1st Floor: 5 rooms, 3 need attention: /);
  const server = createServer({ client: new DemoZoomRoomsClient(), source: "demo", now: () => Date.parse("2026-03-28T17:00:00Z") } as any);
  const client = new Client({ name: "t", version: "0" });
  const [x, y] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(x), server.connect(y)]);
  const r = (await client.callTool({ name: "rooms_by_location", arguments: { problems_only: true } })) as any;
  assert.match(r.content[0].text, /\n- Building 1, 4th Floor: 4 rooms, 1 needs attention:\n  - Conference 4B \(offline, critical\): needs attention: offline, camera\./);
  assert.match(r.content[0].text, /\n- Building 1, 1st Floor: clear in what was read \(6 rooms\)\./);
  const full = (await client.callTool({ name: "rooms_by_location", arguments: {} })) as any;
  assert.doesNotMatch(full.content[0].text, /clear in what was read/);
});

test("repeat counts show on the place lines when the note is given (Sonnet review of 6febb7e)", async () => {
  const at = (h: number) => new Date(Date.parse("2026-03-28T17:00:00Z") - h * 3_600_000).toISOString();
  const history = { checks: [0, 1, 2].map((h) => ({ at: at(h), problems: ["a"] })) } as any;
  const a = await locationSummary(fake(rows), { problemsOnly: true, history });
  assert.match(a.summary, /\n- Building 1, 1st Floor: 5 rooms, 3 need attention: Repeat problems: 1 of 3 problem rooms/);
});
