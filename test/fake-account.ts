// Shared fake Zoom account for the prompt fixture harnesses (digest 12/24, shift handoff 12/28): the real tools
// through the MCP server, on demo rooms the tests can change between checks.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { DemoZoomRoomsClient, ZoomApiError } from "../src/client.ts";
import { MOCK_ROOMS } from "../src/demo-data.ts";
import { MemorySnapshotStore } from "../src/changes.ts";
import { createServer } from "../src/server.ts";

export const NOW = Date.parse("2026-12-24T15:00:00Z");
export class FakeAccount extends DemoZoomRoomsClient {
  rooms = structuredClone(MOCK_ROOMS);
  fail = false;
  // Room list reads left before it fails (a partial outage between the digest's steps).
  listOk = Infinity;
  detailsFail = false;
  noIssues = false;
  // No open issues, and every device not online left out of the list (it vanished rather than came back).
  dropDown = false;
  // Every device online, the camera under a new name with the same Zoom device id.
  renamedCam = false;
  // A second camera added, online (two new cameras: an old unnamed one cannot be matched to either).
  extraCam = false;
  // Device statuses set by Zoom device id, over the demo data (12/28: one device back while another stays down).
  deviceStatus: Record<string, string> = {};
  // A room's own profile changed since the room list was read (1/1, swap note end to end: a free room now busy).
  roomPatch: Record<string, Record<string, unknown>> = {};
  /** Rooms past the demo data (1/1, swap note rare answers): added to the room list with seats and one online controller. */
  addRoom(id: string, name: string, seats: number, location_id = "bldg-1-floor-4") {
    (this.rooms.rooms as any[]).push({ id, name, status: "Available", health: "Healthy", location_id });
    this.extra[id] = { detail: { id, name, status: "Available", health: "Healthy", issues: [], basic: { name, capacity: seats } }, devices: [{ id: `${id}-ctrl`, device_type: "Controller", name: "Zoom Rooms Controller", status: "Online", firmware: "5.17.0" }] };
  }
  extra: Record<string, { detail: any; devices: any[] }> = {};
  override async getRoom(id: string) {
    if (this.detailsFail) throw new ZoomApiError(503, "Zoom returned 503 Service Unavailable.");
    const d: any = { ...(this.extra[id] ? this.extra[id].detail : await super.getRoom(id)), ...(this.roomPatch[id] ?? {}) };
    if (this.noIssues) { const { issues, ...rest } = d; return rest; }
    if (this.dropDown || this.renamedCam) return { ...d, issues: [] };
    return d;
  }
  override async getRoomDevices(id: string) {
    if (this.detailsFail) throw new ZoomApiError(503, "Zoom returned 503 Service Unavailable.");
    const d: any = this.extra[id] ? { devices: this.extra[id].devices } : await super.getRoomDevices(id);
    // A copy: the demo client hands back the shared demo object itself (Sonnet review of e13f46c).
    if (Object.keys(this.deviceStatus).length) return { ...d, devices: d.devices.map((x: any) => (x.id in this.deviceStatus ? { ...x, status: this.deviceStatus[x.id] } : x)) };
    if (this.dropDown) return { ...d, devices: d.devices.filter((x: any) => /^(online|connected)$/i.test(x.status)) };
    if (this.renamedCam) {
      const devices = d.devices.map((x: any) => (x.id === "dev-001" ? { ...x, name: "Rally Camera", status: "Online" } : x));
      if (this.extraCam && id === "rm-001") devices.push({ id: "dev-099", device_type: "Camera", name: "Side Camera", status: "Online", firmware: "1.0" });
      return { ...d, devices };
    }
    return d;
  }
  set(id: string, status: string, health: string) {
    const r = this.rooms.rooms.find((x) => x.id === id)!;
    Object.assign(r, { status, health });
  }
  override async listRooms() {
    if (this.fail || this.listOk-- <= 0) throw new ZoomApiError(503, "Zoom returned 503 Service Unavailable.");
    return this.rooms as any;
  }
}
export const setup = async (snapshots = new MemorySnapshotStore()) => {
  const zoom = new FakeAccount();
  let at = NOW;
  const server = createServer({ client: zoom, source: "zoom", cardHtml: null, snapshots, account: "fake", now: () => at });
  const c = new Client({ name: "t", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([c.connect(a), server.connect(b)]);
  const call = async (name: string, args: Record<string, unknown>) => {
    const r: any = await c.callTool({ name, arguments: args });
    return (r.content as any[]).filter((x) => x.type === "text").map((x) => x.text).join("\n");
  };
  const raw = (name: string, args: Record<string, unknown>) => c.callTool({ name, arguments: args });
  return { zoom, call, raw, later: (ms: number) => (at += ms) };
};
export const first = (t: string) => t.split("\n")[0]!;
