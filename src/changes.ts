// "What changed since the last check?" (2026-11-20). The other tools see only the account as it is now; this one keeps a
// small snapshot of every room (status, health, open issues, devices that are not online) and compares the next check
// with it: rooms that went offline or came back, health that got worse or better, issues opened or closed, devices that
// dropped or recovered, device firmware that changed, rooms added or removed. Worst first. Read-only toward Zoom; it writes only its own snapshot file.
// Anything not read this time keeps its last good reading and is listed as not compared, never as fixed or cleared.
import { createHash } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";

/** A save lock older than this was left by a process that stopped mid-save. */
export const LOCK_STALE_MS = 30_000;
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { roomCount, type ZoomRoomsClient } from "./client.ts";
import { deviceFirmware, deviceName, firmwareKey, realFirmware } from "./device-fields.ts";

/** Rooms read in detail (issues and devices) per check: rooms that look unhappy now or did last time. */
export const DETAIL_LIMIT = 25;
/** Room detail reads run this many at a time. */
export const DETAIL_CONCURRENCY = 5;
/**
 * Room details stop being read this long after the check starts (room list included), so what_changed answers well
 * inside an MCP client's usual 60 s deadline even when Zoom is slow; rooms not read in time are named and keep their
 * last saved reading.
 */
export const DETAIL_BUDGET_MS = 40_000;
/** An empty room list is confirmed only by a second empty read at least this long after the first... */
export const EMPTY_CONFIRM_MIN_MS = 10 * 60_000;
/** ...and no longer than this after it (a week, so a daily check still confirms); an older hold starts again. */
export const EMPTY_CONFIRM_MAX_MS = 7 * 86_400_000;

export interface RoomListFacts {
  name: string;
  status: string;
  health: string;
}
export interface RoomDetailFacts {
  /** Open issue texts, lowercased and sorted. */
  issues: string[];
  /** Devices not online, as "name (type)" -> status. */
  down: Record<string, string>;
  /** Every device listed, as "name (type)", sorted. Missing in readings saved before 2026-11-24. */
  seen?: string[];
  /** False when Zoom's room profile had no issues list (its documented shape): devices were read, issues were not. */
  issuesRead?: boolean;
  /** When the saved issues were last actually read, if earlier than `at` (kept because Zoom gave no issues list since). */
  issuesAt?: string;
  /** When a check last needed these details and could not read them (failed, out of time, past the limit); 11/30. */
  triedAt?: string;
  /** Zoom's device id for each device key that has one (saved since 2026-11-27), so a renamed key still finds its device. */
  ids?: Record<string, string>;
  /** Keys that stand for more than one device: same name and type, and Zoom gave no device id to tell them apart. */
  shared?: string[];
  /** Firmware per device (saved since 2026-12-08): "id:<Zoom device id>" when Zoom gives one, else "key:<device key>".
   *  Placeholder firmware ("N/A", "Unknown") and keys shared by several devices are left out. */
  firmware?: Record<string, string>;
  /** For a firmware kept from an earlier reading (Zoom gave none since), when it was last actually read. */
  firmwareAt?: Record<string, string>;
  /** Saved by the 12/9 morning release only; no longer read (firmwareUnknown replaced it). */
  firmwareRead?: boolean;
  /** Devices read with no real firmware from Zoom (missing or a placeholder), by the same refs as `firmware`, and only
   *  devices that ref stands for alone (saved since 2026-12-09, Codex review of af0f058). Only a device listed here can
   *  later be called "first reported"; a reading without it never says a device's firmware was unknown. */
  firmwareUnknown?: string[];
}
export interface RoomSnapshot {
  /** `unconfirmed`: first seen in a partial list after a full one, so the next full read still reports it added. */
  /** statusAt: when a status carried over (Zoom gave none since) was last actually read (11/30). */
  /** detailTriedAt: a check needed this room's issues and devices before any were ever read, and could not read them
   * (failed, out of time, past the limit); kept until a read succeeds, so a first reading is never called new (12/2). */
  list: RoomListFacts & { at: string; unconfirmed?: boolean; statusAt?: string; healthAt?: string; detailTriedAt?: string };
  detail?: RoomDetailFacts & { at: string };
}
export interface Snapshot {
  version: 1;
  /** A one-way fingerprint of the Zoom account, so two accounts are never compared. "demo" for demo data. */
  account: string;
  /** When the whole room list was last read in full. Rooms are called added or removed only between two full reads. */
  fullListAt: string | null;
  /** Set when a clean, complete read found no rooms though there were rooms before; a second such read confirms it. */
  emptyListAt?: string;
  /** When this check ran (saved since 11/30), so the next report dates from it whatever the list held. */
  checkedAt?: string;
  rooms: Record<string, RoomSnapshot>;
  /** The last saved checks, oldest first (saved since 12/10, up to HISTORY_KEEP): when each ran and the ids of rooms the
   *  room list showed with a problem (offline, Warning or Critical). diagnose_rooms reads it for repeat problems. */
  history?: SavedCheck[];
}

export interface SavedCheck {
  at: string;
  problems: string[];
  /** False when the room list was only partly read. It still counts toward a streak: a room it lists with a problem
   *  keeps the streak, and a room it does not list ends it (never bridged; Codex review of 2b58038). */
  full?: boolean;
  /** The kind of each problem room's problem (saved since 12/10 midmorning): offline first, else its health. */
  kinds?: Record<string, ProblemKind>;
}
export type ProblemKind = "offline" | "critical" | "warning";
/** The kind of problem the room list shows: offline before Critical before Warning; null when none. */
export const problemKind = (f: { status: string; health: string }): ProblemKind | null =>
  /^offline$/i.test(f.status.trim()) ? "offline" : /^critical$/i.test(f.health.trim()) ? "critical" : /^warning$/i.test(f.health.trim()) ? "warning" : null;
/** Saved checks kept for repeat problems. */
export const HISTORY_KEEP = 5;
/** Saved checks in a row with a problem before a recovery is called out in what_changed (12/10). */
export const RECOVERY_MIN = 3;
/** Checks in a row with a problem, this one included, at which what_changed says "now a repeat problem" (12/11; the
 *  repeat-problem bar diagnose_rooms uses). */
export const REPEAT_CALLOUT = 3;
/** A room the room list shows with a problem: offline, or Warning or Critical health. */
export const listProblem = (f: { status: string; health: string }) => /^offline$/i.test(f.status.trim()) || /^(warning|critical)$/i.test(f.health.trim());

export interface SnapshotStore {
  load(): Snapshot | null;
  save(s: Snapshot): void;
  /** Runs fn while no other process can save to the same place (file stores); a store in memory just runs it. */
  exclusive?<T>(fn: () => T): T;
  readonly where: string;
}

const isObj = (v: unknown): v is Record<string, any> => v !== null && typeof v === "object" && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const isTime = (v: unknown) => isStr(v) && !Number.isNaN(Date.parse(v));
const validRoom = (r: unknown): boolean =>
  isObj(r) && isObj(r.list) && isStr(r.list.name) && isStr(r.list.status) && isStr(r.list.health) && isTime(r.list.at) && (r.list.unconfirmed === undefined || typeof r.list.unconfirmed === "boolean") &&
  (r.list.statusAt === undefined || isTime(r.list.statusAt)) && (r.list.healthAt === undefined || isTime(r.list.healthAt)) && (r.list.detailTriedAt === undefined || isTime(r.list.detailTriedAt)) &&
  (r.detail === undefined || (isObj(r.detail) && isTime(r.detail.at) && Array.isArray(r.detail.issues) && r.detail.issues.every(isStr) &&
    isObj(r.detail.down) && Object.values(r.detail.down).every(isStr) &&
    (r.detail.seen === undefined || (Array.isArray(r.detail.seen) && r.detail.seen.every(isStr))) &&
    (r.detail.issuesRead === undefined || typeof r.detail.issuesRead === "boolean") &&
    (r.detail.issuesAt === undefined || isTime(r.detail.issuesAt)) &&
    (r.detail.triedAt === undefined || isTime(r.detail.triedAt)) &&
    (r.detail.ids === undefined || (isObj(r.detail.ids) && Object.values(r.detail.ids).every(isStr))) &&
    (r.detail.shared === undefined || (Array.isArray(r.detail.shared) && r.detail.shared.every(isStr))) &&
    (r.detail.firmware === undefined || (isObj(r.detail.firmware) && Object.values(r.detail.firmware).every(isStr))) &&
    (r.detail.firmwareAt === undefined || (isObj(r.detail.firmwareAt) && Object.values(r.detail.firmwareAt).every(isTime))) &&
    (r.detail.firmwareRead === undefined || typeof r.detail.firmwareRead === "boolean") &&
    (r.detail.firmwareUnknown === undefined || (Array.isArray(r.detail.firmwareUnknown) && r.detail.firmwareUnknown.every(isStr)))));
const validHistory = (h: unknown) => h === undefined || (Array.isArray(h) && h.every((c) => isObj(c) && isTime(c.at) && Array.isArray(c.problems) && c.problems.every(isStr) && (c.full === undefined || typeof c.full === "boolean") && (c.kinds === undefined || (isObj(c.kinds) && Object.values(c.kinds).every(isStr)))));
export const isSnapshot = (x: unknown): x is Snapshot =>
  isObj(x) && x.version === 1 && validHistory(x.history) && isStr(x.account) && (x.fullListAt === null || isTime(x.fullListAt)) && (x.emptyListAt === undefined || isTime(x.emptyListAt)) && (x.checkedAt === undefined || isTime(x.checkedAt)) && isObj(x.rooms) && Object.values(x.rooms).every(validRoom);

export class MemorySnapshotStore implements SnapshotStore {
  readonly where = "demo memory only (nothing is written to disk)";
  #data: Snapshot | null;
  constructor(initial: Snapshot | null = null) {
    this.#data = initial ? structuredClone(initial) : null;
  }
  load() {
    return this.#data ? structuredClone(this.#data) : null;
  }
  save(s: Snapshot) {
    this.#data = structuredClone(s);
  }
}

/** One file per Zoom account (named by the account fingerprint), so accounts never share a starting point. */
export const defaultSnapshotPath = (account: string, env: NodeJS.ProcessEnv = process.env) => env.ZOOM_ROOMS_STATE || join(homedir(), ".zoom-rooms-mcp", `last-check-${account}.json`);
/** A one-way fingerprint of the account id: enough to tell accounts apart, never the id itself. */
export const accountFingerprint = (accountId: string) => createHash("sha256").update(`zoom-rooms-mcp:${accountId}`).digest("hex").slice(0, 16);

/** One JSON file on this computer, readable only by its owner, replaced atomically. */
export class FileSnapshotStore implements SnapshotStore {
  readonly where: string;
  constructor(where: string) {
    this.where = where;
  }
  load(): Snapshot | null {
    if (!existsSync(this.where)) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.where, "utf8"));
    } catch (error) {
      // JSON.parse's message quotes the file's start, which could be a token if the path points at the wrong file, so it
      // is never echoed (Codex review of ea2b124).
      throw new Error(error instanceof SyntaxError ? `the saved check at ${this.where} is not valid JSON` : `the saved check at ${this.where} could not be read (${error instanceof Error ? (error as NodeJS.ErrnoException).code ?? error.message : String(error)})`);
    }
    if (!isSnapshot(parsed)) throw new Error(`the saved check at ${this.where} is not in the expected shape`);
    return parsed;
  }
  save(s: Snapshot) {
    mkdirSync(dirname(this.where), { recursive: true, mode: 0o700 });
    const tmp = `${this.where}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(s), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.where);
  }
  /**
   * Runs fn holding a lock file next to the saved check, so two copies of this server (two chats) never check and save
   * at the same time (Codex review, 11/25). A lock left by a crashed process is taken over after LOCK_STALE_MS.
   */
  exclusive<T>(fn: () => T): T {
    mkdirSync(dirname(this.where), { recursive: true, mode: 0o700 });
    const lock = `${this.where}.lock`;
    const mine = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const take = () => {
      const fd = openSync(lock, "wx", 0o600);
      try {
        writeFileSync(fd, mine);
      } finally {
        closeSync(fd);
      }
    };
    try {
      take();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let stale = false;
      try {
        stale = Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS;
      } catch {
        stale = true;
      }
      if (!stale) throw new Error("another check is being saved right now");
      // Take over a stale lock by renaming it away (one process wins the rename), never by deleting it, so two
      // processes can never both clear it and both hold the lock (Sonnet review, 11/25).
      try {
        renameSync(lock, `${lock}.stale-${mine}`);
        rmSync(`${lock}.stale-${mine}`, { force: true });
        take();
      } catch {
        throw new Error("another check is being saved right now");
      }
    }
    try {
      return fn();
    } finally {
      // Remove the lock only if it is still ours (a slow save never removes the next holder's lock).
      try {
        if (readFileSync(lock, "utf8") === mine) rmSync(lock, { force: true });
      } catch {
        // already gone
      }
    }
  }
  /** Moves an unreadable file aside (kept, not deleted) so a fresh starting point can be saved. */
  setAside(now: number): string {
    const aside = `${this.where}.unreadable-${new Date(now).toISOString().replace(/[:.]/g, "-")}`;
    renameSync(this.where, aside);
    return aside;
  }
}

// ---------- reading the account ----------

// An object reads as blank, never String() on it, which can throw (Codex review, 11/30).
const str = (v: unknown): string => (typeof v === "string" ? v.trim() : v == null || typeof v === "object" ? "" : String(v));
const arr = (v: unknown): any[] => (Array.isArray(v) ? v : []);
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const OK_DEVICE = /^(online|connected|available|in ?use)$/i;
const RESOLVED = /^(resolved|closed|cleared|fixed)$/i;
/** Own entries only, so a room id like "constructor" is never mistaken for a built-in. */
const prevRoom = (s: Snapshot | null | undefined, id: string): RoomSnapshot | undefined => (s && Object.hasOwn(s.rooms, id) ? s.rooms[id] : undefined);
const UP_STATUS = /^(available|online|in ?meeting|idle|connected)$/i;
const issueKey = (t: string) => t.toLowerCase().replace(/\s+/g, " ").trim();
const HEALTH_RANK: Record<string, number> = { healthy: 0, warning: 1, critical: 2 };
/** A new room's problem: Offline, Warning, Critical or a health Zoom names but this tool does not know. */
const newRoomProblem = (f: RoomListFacts) => /^offline$/i.test(f.status) || (!/^unknown$/i.test(f.health) && !/^healthy$/i.test(f.health));
const unhappy = (f: RoomListFacts) => /^offline$/i.test(f.status) || /^(warning|critical)$/i.test(f.health) || !(f.health.toLowerCase() in HEALTH_RANK);

export interface Reading {
  rooms: Map<string, RoomListFacts>;
  details: Map<string, RoomDetailFacts>;
  /** True when every page of the room list was read and every row had an id. */
  fullList: boolean;
  couldNotCheck: string[];
  /** Rooms that needed a detail read but were past DETAIL_LIMIT. */
  skippedDetail: string[];
  /** Ids of rooms whose unread details already have a note (past the limit, failed or out of time), so a second
   *  "not read" note is never added, and one room's note never stands in for a same-named room's (Codex, 11/30). */
  detailNoted?: Set<string>;
  /** True when a clean, complete read found no rooms though the last check had rooms. */
  emptyList?: boolean;
  /** When the held empty read still waiting for its confirmation started (kept, so the wait is not restarted). */
  emptyHeldAt?: string;
  /** Each room's Zoom location code from the room list, when it gives one (12/14, for what_changed's place filter).
   *  Read from the same list call; never saved. */
  places?: Map<string, string>;
}

const readDetail = async (client: ZoomRoomsClient, id: string): Promise<RoomDetailFacts> => {
  const [room, devices] = await Promise.all([client.getRoom(id), client.getRoomDevices(id)]);
  if (!isObj(room)) throw new Error("the room detail came back in an unexpected shape");
  // No issues list, or an issue in a shape we cannot read, means the issues are unknown, never "none".
  const rawIssues = (room as any).issues;
  // Zoom's documented room profile has no issues list (Codex review, 11/25): the devices are still read and compared;
  // the issues are marked unread, never "none".
  if (rawIssues != null && !Array.isArray(rawIssues)) throw new Error("its open issues came back in an unexpected shape");
  const issuesRead = Array.isArray(rawIssues);
  const rawDevices = isObj(devices) ? (devices as any).devices : Array.isArray(devices) ? devices : undefined;
  if (!Array.isArray(rawDevices)) throw new Error("its device list came back in an unexpected shape");
  // Kept as written; compared ignoring case and spacing.
  const byKey = new Map<string, string>();
  for (const i of issuesRead ? rawIssues : []) {
    // A resolved or closed issue is not open, whatever its text (Codex review, 11/25).
    if (isObj(i) && RESOLVED.test(str(i.status))) continue;
    const text = str(isObj(i) ? i.issue ?? i.message ?? i.description : i).replace(/\s+/g, " ");
    if (!text) throw new Error("an open issue came back in a shape that could not be read");
    if (!byKey.has(issueKey(text))) byKey.set(issueKey(text), text);
  }
  const issues = [...byKey.values()].sort();
  // A device is keyed "name (type)". Two devices with one name and type in the same room (two "Panel" controllers) are
  // told apart by Zoom's device id, so one going offline while the other recovers is still a change (Codex review, 11/24).
  const rows = rawDevices.map((d) => {
    if (!isObj(d)) throw new Error("a device came back in a shape that could not be read");
    const nm = deviceName(d) || "Unnamed device";
    const type = str(d.device_type) || "device";
    return { nm, type, base: `${nm} (${type})`, id: str(d.id) || str(d.device_id), status: str(d.status), firmware: realFirmware(deviceFirmware(d)) };
  });
  const perBase = new Map<string, number>();
  for (const r of rows) perBase.set(r.base, (perBase.get(r.base) ?? 0) + 1);
  const down: Record<string, string> = {};
  const seen = new Set<string>();
  const ids: Record<string, string> = {};
  const shared = new Set<string>();
  for (const r of rows) {
    const key = (perBase.get(r.base) ?? 0) > 1 && r.id ? `${r.nm} (${r.type}, Zoom device ${r.id})` : r.base;
    if (seen.has(key)) shared.add(key);
    seen.add(key);
    if (r.id && !shared.has(key)) ids[key] = r.id;
    if (OK_DEVICE.test(r.status)) continue;
    // A shared key is down when any of its devices is; its status is the same whatever order Zoom lists them in.
    const st = r.status || "unknown";
    if (!(key in down) || st.localeCompare(down[key]!) < 0) down[key] = st;
  }
  for (const k of shared) delete ids[k];
  // Firmware by Zoom device id when there is one, so a renamed or re-keyed device keeps its firmware history; by key
  // only for a key that stands for one device. Two rows with one id are left out, never guessed between.
  const firmware: Record<string, string> = {};
  const idCount = new Map<string, number>();
  for (const r of rows) if (r.id) idCount.set(r.id, (idCount.get(r.id) ?? 0) + 1);
  const firmwareUnknown: string[] = [];
  for (const r of rows) {
    // The one ref this device alone stands for, or none (an id two rows share, a name several devices share).
    const ref = r.id ? (idCount.get(r.id) === 1 ? `id:${r.id}` : null) : (perBase.get(r.base) ?? 0) === 1 && !shared.has(r.base) ? `key:${r.base}` : null;
    if (!ref) continue;
    if (r.firmware) firmware[ref] = r.firmware;
    else firmwareUnknown.push(ref);
  }
  return {
    issues,
    down,
    seen: [...seen].sort(),
    ...(issuesRead ? {} : { issuesRead: false }),
    ...(Object.keys(ids).length ? { ids } : {}),
    ...(shared.size ? { shared: [...shared].sort() } : {}),
    ...(Object.keys(firmware).length ? { firmware } : {}),
    ...(firmwareUnknown.length ? { firmwareUnknown: firmwareUnknown.sort() } : {}),
  };
};

/**
 * Lines up last check's device keys with this check's before comparing. A device whose key changed (a second device
 * with its name arrived, so both are now keyed by Zoom device id, or one left so the id is dropped again) is found by
 * its saved id. A check saved before ids were kept cannot say which of two same-named devices was which: those are
 * named once as not compared and start fresh, never reported as "was online" or "no longer listed".
 */
// A device the saved reading had down that this reading does not list (matched by Zoom device id first, as the device
// comparison does, so a rename or a new ", Zoom device <id>" key is not a missing device), or that could not be matched
// to one device (Sonnet review of 83f534a).
const downNotBack = (was: RoomDetailFacts, now_: RoomDetailFacts) => {
  if (!Object.keys(was.down).length) return false;
  const lined = carryIds(was, now_);
  const nowKeys = new Set([...Object.keys(now_.down), ...(now_.seen ?? [])]);
  // Unnamed devices from checks saved before 11/25 are matched as the device comparison matches them, so a device it
  // calls back online is never also missing (Codex review of 9c5ae37).
  const w = carryUnnamed(lined.was, now_);
  return lined.removed.length > 0 || lined.recovered.length > 0 || lined.split.some((k) => Object.hasOwn(was.down, k)) || Object.keys(w.down).some((k) => !nowKeys.has(k));
};

const carryIds = <T extends RoomDetailFacts>(
  was: T,
  now_: RoomDetailFacts,
): { was: T; skip: Set<string>; split: string[]; fresh: Set<string>; recovered: [string, string][]; removed: [string, string][]; newcomer: Set<string> } => {
  const nowKeys = new Set([...Object.keys(now_.down), ...(now_.seen ?? [])]);
  const oldKeys = new Set([...Object.keys(was.down), ...(was.seen ?? [])]);
  const keyById = new Map(Object.entries(now_.ids ?? {}).map(([k, id]) => [id, k]));
  // Zoom's device id wins over the name: two devices that swapped names keep their own histories (Codex review, 11/27).
  const rename = new Map<string, string>();
  for (const [k, id] of Object.entries(was.ids ?? {})) {
    const to = keyById.get(id);
    if (to && to !== k) rename.set(k, to);
  }
  const skip = new Set<string>();
  const fresh = new Set<string>();
  const newcomer = new Set<string>();
  const split: string[] = [];
  const recovered: [string, string][] = [];
  const left: [string, string][] = [];
  const drop = new Set<string>();
  const nowIdSet = new Set(Object.values(now_.ids ?? {}));
  const targets0 = new Set(rename.values());
  // Saved ids settle a replacement: the old device's id is gone and a different id now has its name, so the old one
  // left and the new one is new; never "back online" by name (Codex review, 11/27).
  const leftById = (k: string) => was.ids?.[k] !== undefined && !nowIdSet.has(was.ids[k]!);
  for (const k of oldKeys) {
    if (rename.has(k) || targets0.has(k) || !nowKeys.has(k) || !leftById(k)) continue;
    const nid = now_.ids?.[k];
    if (nid === undefined || nid === was.ids![k]) continue;
    // Down before and down now under one name: compared as the same device, so a Zoom id that changes on a re-pair
    // never reads as a removal plus a new outage every check (Sonnet review, 11/27).
    if (Object.hasOwn(was.down, k) && Object.hasOwn(now_.down, k)) continue;
    drop.add(k);
    if (Object.hasOwn(was.down, k)) left.push([k, was.down[k]!]);
    if (Object.hasOwn(now_.down, k)) newcomer.add(k);
  }
  for (const old of oldKeys) {
    if (nowKeys.has(old) || rename.has(old) || !old.endsWith(")")) continue;
    const stem = `${old.slice(0, -1)}, Zoom device `;
    const taken = new Set(rename.values());
    const parts = [...nowKeys].filter((k) => k.startsWith(stem) && !oldKeys.has(k) && !taken.has(k));
    if (!parts.length) continue;
    if (leftById(old)) {
      drop.add(old);
      if (Object.hasOwn(was.down, old)) left.push([old, was.down[old]!]);
      for (const p of parts) if (Object.hasOwn(now_.down, p)) newcomer.add(p);
      continue;
    }
    if (parts.length === 1) {
      // A same-named device was already told apart by id last time, and the one with no id then is gone while a new id
      // appeared: either it gained an id or it was replaced, and nothing tells which (Sonnet and Codex reviews, 11/27).
      // Said once, never a false recovery or outage.
      if ([...oldKeys].some((k) => k.startsWith(stem))) {
        drop.add(old);
        // Online before: if the new one is down, that is news either way (Sonnet review, 11/27).
        if (!Object.hasOwn(was.down, old)) {
          if (Object.hasOwn(now_.down, parts[0]!)) fresh.add(parts[0]!);
        } else {
          skip.add(parts[0]!);
          split.push(old);
        }
      }
      continue;
    }
    drop.add(old);
    const oldDown = Object.hasOwn(was.down, old) ? was.down[old]! : undefined;
    const partsDown = parts.filter((p) => Object.hasOwn(now_.down, p));
    if (oldDown === undefined) {
      // It was one device and online: any of them down now is news, worded so a just-installed device is not
      // claimed to have been online (Sonnet review, 11/27).
      for (const p of partsDown) fresh.add(p);
    } else if (!partsDown.length) {
      // All online now, but the down device was never seen again under its old key: it may have been replaced.
      recovered.push([old, oldDown]);
    } else {
      // Down before and some down now: which one is which cannot be told, so it is said once and starts fresh.
      for (const p of parts) skip.add(p);
      split.push(old);
    }
  }
  if (!rename.size && !drop.size) return { was, skip, split, fresh, recovered, removed: [], newcomer };
  // An old key with no saved id that another device's id now claims cannot be told apart: dropped, not guessed.
  const targets = new Set(rename.values());
  const gone = (k: string) => drop.has(k) || (!rename.has(k) && targets.has(k));
  // A down device dropped that way whose own saved id is no longer listed has left the room: said, not swallowed.
  const nowIds = new Set(Object.values(now_.ids ?? {}));
  const removed: [string, string][] = [
    ...left,
    ...Object.entries(was.down).filter(([k]) => !drop.has(k) && !rename.has(k) && targets.has(k) && was.ids?.[k] !== undefined && !nowIds.has(was.ids[k]!)),
  ];
  const down: Record<string, string> = {};
  for (const [k, s] of Object.entries(was.down)) if (!gone(k)) down[rename.get(k) ?? k] = s;
  const seen = was.seen?.filter((k) => !gone(k)).map((k) => rename.get(k) ?? k);
  return { was: { ...was, down, ...(seen ? { seen } : {}) }, skip, split, fresh, recovered, removed, newcomer };
};

/**
 * Checks saved before 11/25 keyed a device Zoom names only by `device_hostname` as "Unnamed device (Type)". When the
 * room now has exactly one device of that type under a name the old check never saw, it is the same device, so the old
 * entry is read under the new name (never a false "was online" plus "no longer listed" pair after the upgrade).
 */
const carryUnnamed = <T extends RoomDetailFacts>(was: T, now_: RoomDetailFacts): T => {
  const oldKeys = new Set([...Object.keys(was.down), ...(was.seen ?? [])]);
  const nowKeys = [...new Set([...Object.keys(now_.down), ...(now_.seen ?? [])])];
  const down = { ...was.down };
  let seen = was.seen ? [...was.seen] : was.seen;
  let changed = false;
  for (const old of oldKeys) {
    const m = /^Unnamed device (\(.*\))$/.exec(old);
    if (!m || nowKeys.includes(old)) continue;
    const fresh = nowKeys.filter((k) => k.endsWith(` ${m[1]}`) && !oldKeys.has(k));
    if (fresh.length !== 1) continue;
    // Both Zoom device ids known and different: a replacement, not the same device (1/1, follow-up MEDIUM).
    const idWas = was.ids?.[old];
    const idNow = now_.ids?.[fresh[0]!];
    if (idWas && idNow && idWas !== idNow) continue;
    changed = true;
    if (old in down) {
      down[fresh[0]!] = down[old]!;
      delete down[old];
    }
    if (seen) seen = seen.map((k) => (k === old ? fresh[0]! : k));
  }
  return changed ? { ...was, down, ...(seen ? { seen } : {}) } : was;
};

/** Reads the room list, then the detail of every room that looks unhappy now or did last time (up to DETAIL_LIMIT). */
export const readAccount = async (client: ZoomRoomsClient, previous: Snapshot | null, opts: { budgetMs?: number; concurrency?: number; deadline?: number } = {}): Promise<Reading> => {
  const started = Date.now();
  const couldNotCheck: string[] = [];
  // One deadline for the whole reading, room-list pages included. A caller that already waited (what_changed queued
  // behind another call) passes its own earlier deadline, so the wait counts against the same budget.
  const deadline = Math.min(started + (opts.budgetMs ?? DETAIL_BUDGET_MS), opts.deadline ?? Infinity);
  const list = await client.listRooms({ deadline });
  const rawRows = Array.isArray(list) ? list : (list as any)?.rooms;
  // A list in a shape we cannot read is an error, never an empty account (that would read as every room removed).
  if (!Array.isArray(rawRows)) throw new Error("Zoom returned the room list in an unexpected shape, so nothing was compared or saved.");
  const rows: unknown[] = rawRows;
  let fullList = !(isObj(list) && str((list as any).next_page_token));
  if (!fullList) couldNotCheck.push("Room list: more rooms exist than were read, so rooms are not called added or removed");
  // A last page with no token that still counts more rooms than were returned is not whole either (Codex review, 11/27).
  // Read safely: a count in an odd shape is ignored, never a crash (Codex review, 11/27).
  const counted = roomCount(list);
  if (fullList && counted !== undefined && counted > rawRows.length) {
    fullList = false;
    couldNotCheck.push(`Room list: Zoom counts ${counted} rooms but returned ${rawRows.length}, so rooms are not called added or removed`);
  }
  const rooms = new Map<string, RoomListFacts>();
  const places = new Map<string, string>();
  for (const r of rows) {
    const id = isObj(r) ? str((r as any).id) : "";
    if (!id) {
      fullList = false;
      couldNotCheck.push("Room list: a row had no room id and was skipped");
      continue;
    }
    if (rooms.has(id)) {
      fullList = false;
      couldNotCheck.push(`Room list: room id ${id} appeared twice; kept the last row, and rooms are not called added or removed this time`);
    }
    // Zoom's own "Unknown" (any case) is the same as not given (Codex review, 11/30).
    const given = (v: unknown) => (/^unknown$/i.test(str(v)) ? "" : str(v));
    const code = str((r as any).location_id);
    if (code) places.set(id, code);
    rooms.set(id, { name: str((r as any).name) || id, status: given((r as any).status) || "unknown", health: given((r as any).health) || "unknown" });
  }
  // An empty list where there were rooms last time is more likely a bad read than a deleted account, so the first one
  // is held back. A second clean empty read in a row confirms it, and the rooms are reported removed (Codex review,
  // 11/25: deleting the last room was otherwise never reported).
  // The confirming read must come 10 minutes to a day after the first (Sonnet review, 11/27), so an immediate re-run
  // never confirms a removal that a lost permission or a wrong account produced, and a week-old hold never does either.
  let emptyList = false;
  let emptyHeldAt: string | undefined;
  if (rooms.size === 0 && previous && Object.keys(previous.rooms).length) {
    // A page that says rooms exist (total_records above zero) is not a clean empty list (Codex review, 11/27).
    const total = roomCount(list) ?? NaN;
    emptyList = fullList && rows.length === 0 && !(total > 0);
    const heldFor = previous.emptyListAt ? started - Date.parse(previous.emptyListAt) : NaN;
    const confirms = emptyList && heldFor >= EMPTY_CONFIRM_MIN_MS && heldFor <= EMPTY_CONFIRM_MAX_MS;
    if (emptyList && heldFor >= 0 && heldFor < EMPTY_CONFIRM_MIN_MS) emptyHeldAt = previous.emptyListAt;
    if (!confirms) {
      fullList = false;
      couldNotCheck.push(
        emptyList
          ? "Room list: Zoom returned no rooms, though there were rooms last time; held back as a possible bad read (a lost permission or a different account also looks like this). If a saved check 10 minutes to a week after the first saved empty one also finds none, the rooms are reported removed"
          : "Room list: Zoom returned no rooms, though there were rooms last time; treated as an incomplete read",
      );
    }
  }
  const wanted = [...rooms.entries()].filter(([id, f]) => {
    const before = prevRoom(previous, id);
    return unhappy(f) || (before && (unhappy(before.list) || (before.detail && (before.detail.issues.length || Object.keys(before.detail.down).length))));
  });
  // Worst now first (offline, then critical, then the rest), so the cap drops the healthiest (Codex review, 11/24).
  const severity = (f: RoomListFacts) => (/^offline$/i.test(f.status) ? 3 : /^critical$/i.test(f.health) ? 2 : unhappy(f) ? 1 : 0);
  wanted.sort(([, a], [, b]) => severity(b) - severity(a));
  const details = new Map<string, RoomDetailFacts>();
  // Two rooms with one name get Zoom's room id in their notes, as in the rest of the report (Codex review, 11/30).
  const twins = new Map<string, number>();
  for (const f of rooms.values()) twins.set(f.name.toLowerCase(), (twins.get(f.name.toLowerCase()) ?? 0) + 1);
  // Counted like the report's own labels: a room removed since the last check still shares its name (Sonnet, 11/30).
  // A partial list keeps unlisted rooms too, so they count either way (Codex review, 11/30).
  if (previous) for (const [id, r] of Object.entries(previous.rooms)) if (!rooms.has(id)) twins.set(r.list.name.toLowerCase(), (twins.get(r.list.name.toLowerCase()) ?? 0) + 1);
  const noteName = (id: string, f: RoomListFacts) => ((twins.get(f.name.toLowerCase()) ?? 0) > 1 && f.name !== id ? `${f.name} (Zoom room ${id})` : f.name);
  const skippedDetail = wanted.slice(DETAIL_LIMIT).map(([id, f]) => noteName(id, f));
  // A few rooms at a time, inside one time budget, so a slow Zoom still gets an answer back before the MCP client's
  // 60 s deadline (Codex review, 11/25). A room not read in time is named and keeps its last saved reading.
  const queue = wanted.slice(0, DETAIL_LIMIT);
  const budgetMs = deadline - started;
  const failed = new Map<string, string>();
  const detailNoted = new Set(wanted.slice(DETAIL_LIMIT).map(([id]) => id));
  let next = 0;
  const worker = async () => {
    while (next < queue.length) {
      const left = deadline - Date.now();
      if (left <= 0) return;
      const [id] = queue[next++]!;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<"late">((resolve) => {
        timer = setTimeout(() => resolve("late"), left);
      });
      try {
        const got = await Promise.race([readDetail(client, id), late]);
        if (got !== "late") details.set(id, got);
      } catch (error) {
        failed.set(id, msg(error));
      } finally {
        clearTimeout(timer);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(opts.concurrency ?? DETAIL_CONCURRENCY, queue.length)) }, worker));
  // In list order, so the report reads the same however the reads interleaved.
  for (const [id, f] of queue) {
    if (details.has(id)) continue;
    detailNoted.add(id);
    if (failed.has(id)) couldNotCheck.push(`${noteName(id, f)}: issues and devices could not be read (${failed.get(id)})`);
    else couldNotCheck.push(`${noteName(id, f)}: issues and devices not read; Zoom was slow, so room details stopped after ${Math.max(0, Math.round(budgetMs / 1000))} s to answer in time`);
  }
  return { rooms, details, fullList, couldNotCheck, skippedDetail, detailNoted, places, ...(emptyList ? { emptyList } : {}), ...(emptyHeldAt ? { emptyHeldAt } : {}) };
};

// ---------- comparing ----------

export type Direction = "worse" | "better" | "changed";
export interface Change {
  room: string;
  /** Zoom's room id for `room` (12/14), so a change can be placed in a building and floor. */
  roomId?: string;
  direction: Direction;
  text: string;
  /** "repeat" on a "Now a repeat problem" line (12/11): the room reads the same as last check, so it is counted apart
   *  from changes in the headline. Absent on every other line. */
  kind?: "repeat";
}
export interface ChangeReport {
  summary: string;
  text: string;
  changes: Change[];
  notCompared: string[];
  firstRun: boolean;
}

const ago = (iso: string, now: number) => {
  const ms = now - Date.parse(iso);
  // Any time later than now, phrased to fit after "read", "since" or a comma (Sonnet review of 2caa6e8).
  if (ms < 0) return "at a later time by this computer's clock, which may have changed";
  const days = Math.floor(ms / 86_400_000);
  if (days >= 1) return `${days} day${days === 1 ? "" : "s"} ago`;
  const hours = Math.floor(ms / 3_600_000);
  if (hours >= 1) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  const mins = Math.floor(ms / 60_000);
  return mins >= 1 ? `${mins} minute${mins === 1 ? "" : "s"} ago` : "less than a minute ago";
};
/** "last read 2 hours ago", or, for a time later than now, the same clock wording as the skipped-rooms note (Codex, 12/1). */
const readAgo = (iso: string, now: number) => (Date.parse(iso) > now ? "saved at a time later than now, so this computer's clock may have changed" : `last read ${ago(iso, now)}`);
const isOffline = (s: string) => /^offline$/i.test(s);
const healthRank = (h: string) => HEALTH_RANK[h.toLowerCase()];

/** Compare a fresh reading with the saved snapshot. */
export const compare = (reading: Reading, previous: Snapshot | null, now: number): ChangeReport => {
  const issuesUnread: string[] = [];
  // Issues read now but not at the last reading: nothing to compare them with yet (Codex review of 851a461).
  const issuesUnreadBefore: string[] = [];
  const issuesNoneBefore: string[] = [];
  const notCompared = [...reading.couldNotCheck, ...reading.skippedDetail.map((n) => `${n}: past the ${DETAIL_LIMIT}-room detail limit, so its issues and devices were not compared`)];
  if (!previous) {
    // Same-named rooms carry their id here too (Codex review, 11/30).
    const firstCount = new Map<string, number>();
    for (const f of reading.rooms.values()) firstCount.set(f.name.toLowerCase(), (firstCount.get(f.name.toLowerCase()) ?? 0) + 1);
    const firstLabel = (id: string) => {
      const name = reading.rooms.get(id)?.name ?? id;
      return (firstCount.get(name.toLowerCase()) ?? 0) > 1 && name !== id ? `${name} (Zoom room ${id})` : name;
    };
    for (const [id, d] of reading.details) for (const k of d.shared ?? []) notCompared.push(`${firstLabel(id)}: more than one ${k} and Zoom gave no device id to tell them apart, so they were compared as one`);
    const summary = "No previous check to compare against.";
    // What this first check could not read is said now, not only in the structured output (Codex review, 11/25), so
    // the saved starting point is never taken as complete when it is not.
    // Worded for a first check: nothing is compared yet, so "not compared" and "added or removed" clauses do not apply.
    const firstWords = (n: string) =>
      n
        .replace(/, so its issues and devices were not compared$/, ", so its issues and devices were not read")
        .replace(/, so they were compared as one$/, ", so they were read as one")
        .replace(/[,;] (and |so )?rooms are not called added or removed( this time)?/, "");
    const text = notCompared.length ? [summary, "", "Not read in this first check:", ...notCompared.map((n) => `- ${firstWords(n)}`)].join("\n") : summary;
    return { summary, text, changes: [], notCompared, firstRun: true };
  }
  const changes: Change[] = [];
  const add = (room: string, direction: Direction, text: string) => {
    const roomId = idOf.get(room);
    changes.push({ room, direction, text, ...(roomId ? { roomId } : {}) });
  };
  // Two rooms with one name ("Lobby" in two buildings) carry Zoom's room id, so their changes are never merged under one
  // heading or counted as one room (Codex review, 11/25).
  const nameCount = new Map<string, number>();
  const count = (name: string) => nameCount.set(name.toLowerCase(), (nameCount.get(name.toLowerCase()) ?? 0) + 1);
  for (const f of reading.rooms.values()) count(f.name);
  for (const [id, before] of Object.entries(previous.rooms)) if (!reading.rooms.has(id)) count(before.list.name);
  const labelFor = (id: string, name: string) => ((nameCount.get(name.toLowerCase()) ?? 0) > 1 && name !== id ? `${name} (Zoom room ${id})` : name);
  // Each label's room id, so every change carries it (12/14); a label two rooms share gets no id rather than a wrong one.
  const idOf = new Map<string, string | null>();
  const note = (id: string, name: string) => {
    const l = labelFor(id, name);
    idOf.set(l, idOf.has(l) && idOf.get(l) !== id ? null : id);
  };
  for (const [id, f] of reading.rooms) note(id, f.name);
  for (const [id, before] of Object.entries(previous.rooms)) if (!reading.rooms.has(id)) note(id, before.list.name);
  const times: string[] = [];
  const timeRooms: [string, string][] = [];
  // Rooms whose only line is a confirmation of a new room: counted apart, not as changed since the last check (Codex, 12/1).
  const confirmedNew = new Map<Change, RoomListFacts>();
  // "Now a repeat problem" lines (12/11): said per room, counted apart from changes in the headline.
  const repeatNew = new Set<Change>();
  // Repeat-problem callout (Muse assignment, 12/11): this check makes the room's problem streak reach REPEAT_CALLOUT
  // checks in a row for the first time (the newest saved checks and this one). Exactly then: a room already at that or
  // more says nothing new; a status or health Zoom left out is never a strike (listProblem needs one given). Called for
  // a room confirmed new too, so one seen with a problem in partial lists is not skipped (Codex review of a779dee).
  const repeatCallout = (id: string, nm: string, now_: RoomListFacts) => {
    if (!listProblem(now_) || !previous?.history) return;
    const h = previous.history;
    let n = 0;
    for (let i = h.length - 1; i >= 0 && h[i]!.problems.includes(id); i--) n++;
    if (n !== REPEAT_CALLOUT - 1) return;
    const run = h.slice(h.length - n);
    const later = run.filter((c) => Date.parse(c.at) > now).length;
    // Only the saved times that are later than now are called so (Codex review of a779dee).
    const span = later ? `; ${later === run.length ? "their saved times are" : "one of their saved times is"} later than now, so this computer's clock may have changed` : ` (from ${ago(run[0]!.at, now)} to ${ago(run[run.length - 1]!.at, now)})`;
    add(nm, "worse", `Now a repeat problem: the room list shows a problem in this check and showed one in each of the last ${n} saved checks${span}, ${REPEAT_CALLOUT} checks in a row.`);
    // Not a change since the last check (the room reads the same): counted apart in the headline, never as "changed".
    changes[changes.length - 1]!.kind = "repeat";
    repeatNew.add(changes[changes.length - 1]!);
  };
  // When the last check ran: the newest list time saved (11/30).
  // A held empty read (waiting for its confirming read) was a check too (Codex review, 11/30).
  // The saved checkedAt is the last check whenever it exists, even if the clock moved back since (Codex review, 12/1).
  // Older files fall back to the newest time saved, including a full list that held no rooms (Codex review, 12/1).
  const savedCheckAt = previous.checkedAt ? Date.parse(previous.checkedAt) : NaN;
  const lastCheckAt = !Number.isNaN(savedCheckAt)
    ? savedCheckAt
    : Math.max(0, ...[...Object.values(previous.rooms).map((r) => Date.parse(r.list.at)), previous.emptyListAt ? Date.parse(previous.emptyListAt) : NaN, previous.fullListAt ? Date.parse(previous.fullListAt) : NaN].filter((n) => !Number.isNaN(n)));
  for (const [id, now_] of reading.rooms) {
    const before = prevRoom(previous, id);
    const nm = labelFor(id, now_.name);
    if (!before) {
      // The same problem rule as a confirmed new room: a health Zoom left out is not "worse" (Codex review of c091b1d).
      if (previous.fullListAt && reading.fullList) add(nm, newRoomProblem(now_) ? "worse" : "changed", `New room in the account (${now_.status}, ${now_.health}).`);
      else notCompared.push(`${nm}: not in the last check's room list, and ${previous.fullListAt ? "this check's list" : "that list"} was not read in full, so it may not be new`);
      for (const k of reading.details.get(id)?.shared ?? []) notCompared.push(`${nm}: more than one ${k} and Zoom gave no device id to tell them apart, so they were read as one`);
      continue;
    }
    // First seen in a partial list after a full one: this full read confirms it is new (Codex review, 11/27).
    // Reported like any new room, with no comparison against the partial reading (Sonnet review, 11/27).
    if (before.list.unconfirmed && reading.fullList && previous.fullListAt) {
      // Says when the partial list showed it, so it is never read as new only since the last check (Codex, 11/30).
      // What the partial list read, when it differs, so a change since then is never hidden (Codex review of 4bdec48).
      // Only fields Zoom gave both times; a carried-over status says when it was really read (Sonnet review of a2031cb).
      const was0 = before.list;
      const thenParts = [
        !/^unknown$/i.test(now_.status) && !/^unknown$/i.test(was0.status) && was0.status.toLowerCase() !== now_.status.toLowerCase() ? `${was0.status}${was0.statusAt ? ` (status last read ${ago(was0.statusAt, now)})` : ""}` : "",
        !/^unknown$/i.test(now_.health) && !/^unknown$/i.test(was0.health) && was0.health.toLowerCase() !== now_.health.toLowerCase() ? `${was0.health}${was0.healthAt ? ` (health last read ${ago(was0.healthAt, now)})` : ""}` : "",
      ].filter(Boolean);
      // A field this full list left out is said plainly, with what the partial list read (Codex review of c091b1d).
      for (const [k, v, vAt] of [["status", was0.status, was0.statusAt], ["health", was0.health, was0.healthAt]] as const) {
        if (/^unknown$/i.test(k === "status" ? now_.status : now_.health) && !/^unknown$/i.test(v)) notCompared.push(`${nm}: Zoom gave no ${k} in this full list, so it was not compared with the partial list's ${v} (read ${ago(vAt ?? was0.at, now)})`);
      }
      const then = thenParts.length ? `, then ${thenParts.join(", ")};` : ",";
      // A health Zoom left out is not a problem by itself here; the headline says the same (Sonnet review of a2031cb).
      add(nm, newRoomProblem(now_) ? "worse" : "changed", `New room in the account (${now_.status}, ${now_.health}); seen in a partial room list ${ago(before.list.at, now)}${then} confirmed by this full one.`);
      confirmedNew.set(changes[changes.length - 1]!, now_);
      repeatCallout(id, nm, now_);
      for (const k of reading.details.get(id)?.shared ?? []) notCompared.push(`${nm}: more than one ${k} and Zoom gave no device id to tell them apart, so they were read as one`);
      continue;
    }
    // Confirmed by this full read with no full list saved before it: nothing to call it new against, so just compared.
    times.push(before.list.at);
    timeRooms.push([before.list.at, nm]);
    // A reading older than the last check (missing from a partial list in between) dates the old values too (Codex, 12/1).
    // Any difference counts, also after the clock moved back: a room read in the last check has exactly its time
    // (Codex reviews of 1a1be42, 7b37405, 396e4ed).
    const staleAt = lastCheckAt !== Date.parse(before.list.at) ? before.list.at : undefined;
    const was = before.list;
    if (was.name !== now_.name) add(nm, "changed", `Renamed from "${was.name}".`);
    // Not given this time: not compared (and the last reading is kept), never "now reads unknown" (Codex review, 11/30).
    // A saved literal "Unknown" (from before 11/30) was never a known reading either (Codex review, 11/30).
    const unk = (v: string) => /^unknown$/i.test(v);
    const gone = [now_.status === "unknown" && !unk(was.status) && "status", now_.health === "unknown" && !unk(was.health) && "health"].filter(Boolean);
    const statusRead = gone.includes("status") ? `; status last read ${ago(was.statusAt ?? before.list.at, now)}` : "";
    if (gone.length) notCompared.push(`${nm}: Zoom gave no ${gone.join(" or ")} this time, so ${gone.length === 1 ? "it was" : "they were"} not compared${statusRead}`);
    // A status change after a gap says when the old status was last read, not only the last check (Codex, 11/30).
    // Attached to the old status it dates: "was Offline, last read 1 day ago" (Sonnet review, 11/30).
    // An old "unknown" was never read, so it is never dated as a reading (Codex review of 1a1be42).
    const lastRead = !/^unknown$/i.test(was.status) && (was.statusAt ?? staleAt) ? `, ${readAgo((was.statusAt ?? staleAt)!, now)}` : "";
    const hw = healthRank(was.health);
    const hn = healthRank(now_.health);
    const healthBetter = !(now_.health === "unknown" && !unk(was.health)) && hw !== undefined && hn !== undefined && hn < hw;
    // What this check read of the room's details, said on a better line so the line is never read as fixed: open
    // devices or issues are not fixed; details or issues wanted and not read are not confirmed fixed (Sonnet review of
    // 1cf1ffd; Codex reviews of ceb3a7f, 2bb7748).
    const left = reading.details.get(id);
    // Devices first, so a device down is never cut behind issues (Sonnet review of 1cf1ffd).
    const open = left ? [...Object.entries(left.down).map(([d, st]) => `${d}: ${st}`), ...left.issues] : [];
    const detailNotFixed = open.length
      ? `; not fixed: its details still show ${open.slice(0, 3).join("; ")}${open.length > 3 ? `; and ${open.length - 3} more` : ""}`
      : "";
    // Every reason a better line is not confirmed fixed, said together so none is dropped (Codex review of 9f285d4).
    const unread: string[] = [];
    // Also when no detail read ever worked: this check wanted it and could not read it (Codex review of ceb3a7f).
    if (!left && (before.detail || reading.detailNoted?.has(id))) unread.push("its details could not be read");
    if (left?.issuesRead === false) unread.push("its issues could not be read");
    // A device that was down and is not listed now was never read as back (Codex review of 101144c).
    if (left && before.detail && downNotBack(before.detail, left)) unread.push("a device that was down is not listed");
    const notConfirmed = (r: string[]) => (r.length ? `; not confirmed fixed: ${r.length > 1 ? `${r.slice(0, -1).join(", ")} and ${r[r.length - 1]}` : r[0]} this time` : "");
    // Back online while the list still reads a health problem is not fixed, whatever a later read says (Codex review of
    // 101144c); open devices or issues read now come first.
    // Better health that still reads Warning or Critical is not fixed either (Codex review of 9c5ae37).
    const healthNotFixed = /^(warning|critical)$/i.test(now_.health.trim()) ? `; not fixed: its health reads ${now_.health.trim()}` : "";
    const betterCaveat = detailNotFixed || healthNotFixed || notConfirmed(unread);
    // Back online with no health given this time: the health was not checked, whatever it was before (Codex reviews of
    // 9c5ae37, 9f285d4).
    const backCaveat = detailNotFixed || healthNotFixed || notConfirmed([...(unk(now_.health) ? ["its health was not given"] : []), ...unread]);
    // On the Back online line even when a Health better line says it too, so neither line reads as fixed alone (Sonnet
    // review of b7cf66c).
    if (now_.status === "unknown" && !unk(was.status)) {
      // nothing to compare
    } else if (!isOffline(was.status) && isOffline(now_.status)) add(nm, "worse", `Went offline (was ${was.status}${lastRead}).`);
    else if (isOffline(was.status) && UP_STATUS.test(now_.status)) add(nm, "better", `Back online (now ${now_.status}; was Offline${lastRead})${backCaveat}.`);
    else if (isOffline(was.status) && !isOffline(now_.status)) add(nm, "changed", `Status now reads "${now_.status}" (was Offline${lastRead}); not counted as back online.`);
    // A health change after a gap says when the old health was last read, like status (Codex review of 804b85f).
    const healthLastRead = !/^unknown$/i.test(was.health) && (was.healthAt ?? staleAt) ? `, ${readAgo((was.healthAt ?? staleAt)!, now)}` : "";
    // Set when better health is said as not fixed or not confirmed fixed: the room is then never also "Recovered"
    // (Codex review of 8e9d6fc); nor is a room whose details this check wanted and could not read (Codex review of 71fc33d).
    let healthCaveat = "";
    if (now_.health === "unknown" && !unk(was.health)) {
      // not given this time: said above
    } else if (hw !== undefined && hn !== undefined && hn !== hw) {
      // Better health while this check read an issue still open or a device still down is not a fix: said on the same
      // line, since the attention check goes by the list's health and would leave the room out (digest fixture
      // harness, 12/24, Muse confirmed).
      // A room read in detail before but not this time (the read failed, was late or over the limit), or whose issues
      // could not be read, is never said as fixed either (Sonnet review of 1cf1ffd).
      const notFixed = healthBetter ? betterCaveat : "";
      healthCaveat = notFixed;
      add(nm, hn > hw ? "worse" : "better", `Health ${hn > hw ? "worse" : "better"}: ${now_.health} (was ${was.health}${healthLastRead})${notFixed}.`);
    }
    // A saved "Unknown" and today's "unknown" are the same non-reading (Codex review, 11/30).
    else if ((hw === undefined) !== (hn === undefined) || (hw === undefined && was.health !== now_.health && !(unk(was.health) && unk(now_.health)))) add(nm, "changed", `Health now reads "${now_.health}" (was "${was.health}"${healthLastRead}).`);
    // Recovery callout (Muse assignment, 12/10): a room the saved checks showed with a problem in each of the last
    // RECOVERY_MIN or more, that the room list now shows up and with no problem. Strict: its status must be read and up,
    // and its health read as Healthy (or not given, when the saved health was no problem either). A shorter problem
    // keeps the plain lines above; a room still showing a problem gets none.
    // Health read as Healthy this time; a health Zoom left out is never a recovery (Codex review of 2437ea0).
    const healthOk = /^healthy$/i.test(now_.health.trim());
    // Never while this check read a device down or an open issue in the room (Sonnet review of 3a1498e).
    const faultsNow = reading.details.get(id);
    // Faults the last saved reading had must be read again as cleared: devices read this time, and issues too when
    // there were open issues (Codex review of 2437ea0).
    const hadDown = !!before.detail && Object.keys(before.detail.down).length > 0;
    const hadIssues = !!before.detail && before.detail.issues.length > 0;
    const stillFaulty =
      (!!faultsNow && (Object.keys(faultsNow.down).length > 0 || faultsNow.issues.length > 0)) ||
      ((hadDown || hadIssues) && !faultsNow) ||
      // Issues Zoom left out this time are never read as cleared, saved issues or not (Codex review of 2bb7748).
      faultsNow?.issuesRead === false ||
      // A device that was down must be listed again (and not down) to count as cleared (Codex review of 31c90c2).
      (hadDown && !!faultsNow && downNotBack(before.detail!, faultsNow));
    if (UP_STATUS.test(now_.status) && !listProblem(now_) && healthOk && !stillFaulty && !healthCaveat && !reading.detailNoted?.has(id) && previous.history) {
      const h = previous.history;
      let n = 0;
      for (let i = h.length - 1; i >= 0 && h[i]!.problems.includes(id); i--) n++;
      // Saved times later than now (the clock moved back) are said once, plainly (Sonnet review of 3a1498e).
      const span = () => (h.slice(h.length - n).some((c) => Date.parse(c.at) > now) ? "; their saved times are later than now, so this computer's clock may have changed" : ` (from ${ago(h[h.length - n]!.at, now)} to ${ago(h[h.length - 1]!.at, now)})`);
      if (n >= RECOVERY_MIN) add(nm, "better", `Recovered: the room list showed a problem in each of the last ${n} saved checks${span()}; it now shows none.`);
    }
    repeatCallout(id, nm, now_);

    const detailNow = reading.details.get(id);
    let detailWas = before.detail;
    if (!detailNow) {
      // Not read this time. Only a problem if it had something open last time, or looks unhappy now.
      const hadOpen = detailWas && (detailWas.issues.length || Object.keys(detailWas.down).length);
      if ((hadOpen || unhappy(now_)) && (reading.detailNoted ? !reading.detailNoted.has(id) : !notCompared.some((n) => n.startsWith(`${nm}:`)))) notCompared.push(`${nm}: issues and devices not read this time`);
      continue;
    }
    if (!detailWas) {
      // No issues list on a first reading: said on the issues line, so "nothing changed" never hides it (Codex, adc74bd).
      if (detailNow.issuesRead === false) issuesUnread.push(nm);
      // First detailed reading of this room: what is open is new only if the room looked healthy last time.
      // A read that was needed and failed before (the room looked healthy at the last check since) means what is open
      // now was never checked, not new (follow-up of changes.ts:759, 12/2).
      if (!unhappy(was) && !was.detailTriedAt) {
        for (const i of detailNow.issues) add(nm, "worse", `New issue: ${i} (the room was healthy at the last check).`);
        for (const [d, s] of Object.entries(detailNow.down)) add(nm, "worse", `${d}: ${s} (the room was healthy at the last check).`);
      } else if (detailNow.issues.length || Object.keys(detailNow.down).length) {
        // What is open now is said, so a first reading never hides an offline device (Codex review of a34da03).
        // Devices first, every one of them: an offline device is never cut to "1 more" behind issues (Codex, caf5437).
        const downNow = Object.entries(detailNow.down).map(([d, st]) => `${d}: ${st}`);
        const issuesNow = detailNow.issues.map((i) => `issue "${i}"`);
        const issueRoom = Math.max(0, 5 - downNow.length);
        const openNow = [...downNow, ...issuesNow.slice(0, issueRoom)];
        const openText = `; open now: ${openNow.join("; ")}${issuesNow.length > issueRoom ? `; and ${issuesNow.length - issueRoom} more issue${issuesNow.length - issueRoom === 1 ? "" : "s"}` : ""}`;
        // With no issues list from Zoom, only devices were read (Codex review of caf5437).
        const what = detailNow.issuesRead === false ? "devices" : "issues and devices";
        notCompared.push(`${was.detailTriedAt && !unhappy(was) ? `${nm}: its ${what} were never read before (a check needed them and did not read them, ${ago(was.detailTriedAt, now)}: a read failed, Zoom was too slow, or the room was past the detail limit), so this is their first reading` : `${nm}: its ${what} were not read last time, so this is their first reading`}${openText}`);
      }
      // Grouped devices are said on their first reading too (Codex review, 11/27).
      for (const k of detailNow.shared ?? []) notCompared.push(`${nm}: more than one ${k} and Zoom gave no device id to tell them apart, so they were compared as one`);
      continue;
    }
    // Issues and devices last read well before the last check (later reads failed): the comparison says which reading
    // it used, so a change is never dated to a check that did not read them (Codex review, 11/30).
    // Only when the last check did try to read them (the room was unhappy, or had something open): a healthy room's
    // details are never read, so their age alone means nothing (Sonnet review, 11/30).
    // A saved marker says a later check needed these details and could not read them, even if the room looked
    // healthy at the very last check (Codex review, 11/30).
    const triedLast = unhappy(was) || detailWas.issues.length > 0 || Object.keys(detailWas.down).length > 0 || (!!detailWas.triedAt && Date.parse(detailWas.triedAt) > Date.parse(detailWas.at));
    // Any older reading counts, not only an hour or more (Codex review, 11/30): it was tried and not read.
    const staleDetail = triedLast && Date.parse(detailWas.at) < Date.parse(before.list.at);
    // With an older reading, "new" is since that reading, not since the last check (Codex review, 11/30).
    // Any older device reading, even one simply not needed at the last check, dates "new" by that reading (Codex, 11/30).
    // Against the last check overall: a room missing from a partial list keeps an older list time too (Codex, 11/30).
    const sinceWhen = Date.parse(detailWas.at) < Math.max(Date.parse(before.list.at), lastCheckAt) ? `since its last device reading, ${ago(detailWas.at, now)}` : "since the last check";
    // Issues kept from an older reading (later profiles had no issues list) are dated by that reading, never by the
    // last check or the devices' reading (follow-up of changes.ts:759; Codex review of 0c9bae4, 12/2).
    const issuesCompared = detailWas.issuesRead !== false && detailNow.issuesRead !== false;
    const issuesOld = issuesCompared && detailWas.issuesAt && Date.parse(detailWas.issuesAt) !== Date.parse(detailWas.at) ? detailWas.issuesAt : undefined;
    if (staleDetail)
      notCompared.push(`${nm}: ${issuesOld || !issuesCompared ? "devices" : "issues and devices"} compared with their last successful reading, ${Date.parse(detailWas.at) > now ? "" : "from "}${ago(detailWas.at, now)}; a later check did not read them (a read failed or the room was past the detail limit), so a change may be older than the last check`);
    const lined = carryIds(detailWas, detailNow);
    detailWas = carryUnnamed(lined.was, detailNow);
    for (const k of lined.split) notCompared.push(`${nm}: ${k.replace(/\)$/, "")}) could not be matched to this check's devices with that name (Zoom device ids changed or were added), so they were not compared this time; they are told apart by id from now on`);
    for (const [k, st] of lined.removed) add(nm, "changed", `${k} (Zoom device ${detailWas.ids?.[k] ?? "?"}): no longer in the room's device list (was ${st}); not counted as back online.`);
    for (const [k, st] of lined.recovered) add(nm, "changed", `${k}: was ${st}; Zoom now lists more than one device with this name, all online (it may have been replaced, so not counted as back online).`);
    // Said when it first happens, not on every check (Sonnet review, 11/27).
    for (const k of (detailNow.shared ?? []).filter((k) => !(detailWas!.shared ?? []).includes(k))) notCompared.push(`${nm}: more than one ${k} and Zoom gave no device id to tell them apart, so they were compared as one`);
    // One line for all such rooms, not one per room per check (Sonnet review, 11/25): on a live account it is all of them.
    if (detailNow.issuesRead === false) issuesUnread.push(nm);
    // Named with what is open, so a first issues list never hides an open issue (Codex review of 207254c).
    else if (detailWas.issuesRead === false && detailNow.issues.length) issuesUnreadBefore.push(`${nm} (open now: ${detailNow.issues.slice(0, 5).join("; ")}${detailNow.issues.length > 5 ? `; and ${detailNow.issues.length - 5} more` : ""})`);
    // Rooms with nothing open are one line together, never one each (Sonnet review of 0632c22).
    else if (detailWas.issuesRead === false) issuesNoneBefore.push(nm);
    else {
      const wasKeys = new Set(detailWas.issues.map(issueKey));
      const nowKeys = new Set(detailNow.issues.map(issueKey));
      // ago() words a time later than now as a clock note.
      const lastIssues = (open: boolean) => (issuesOld ? ` (${open ? "still" : "not"} open when issues were last read, ${ago(issuesOld, now)})` : "");
      const opened = detailNow.issues.filter((i) => !wasKeys.has(issueKey(i)));
      const closed = detailWas.issues.filter((i) => !nowKeys.has(issueKey(i)));
      for (const i of opened) add(nm, "worse", `New issue: ${i}${lastIssues(false)}.`);
      for (const i of closed) add(nm, "better", `Issue closed: ${i}${lastIssues(true)}.`);
      // The headline dates changes by the last check, so an issue change from an older reading says so (Codex, 12/2).
      if (issuesOld && (opened.length || closed.length))
        notCompared.push(`${nm}: issues compared with their last reading, ${Date.parse(issuesOld) > now ? "" : "from "}${ago(issuesOld, now)} (Zoom gave no issues list in between), so an issue change may be older than the last check`);
    }
    for (const [d, s] of Object.entries(detailNow.down)) {
      if (lined.skip.has(d)) continue;
      if (lined.newcomer.has(d)) {
        add(nm, "worse", `${d}: ${s} (new in the room's device list ${sinceWhen}).`);
        continue;
      }
      if (lined.fresh.has(d)) {
        // Dated by the device reading it is compared with, never a check that did not read devices (follow-ups, 12/2).
        // A name saved as several devices with no ids is said as such, never as one device (Codex review of c9fa814).
        const wasShared = (detailWas.shared ?? []).some((k) => k.endsWith(")") && d.startsWith(`${k.slice(0, -1)}, Zoom device `));
        add(nm, "worse", `${d}: ${s} (${sinceWhen === "since the last check" ? "at the last check" : `at its last device reading, ${ago(detailWas.at, now)},`} this name read as ${wasShared ? "more than one device with no Zoom ids, all online" : "one device, online"}; Zoom now lists more than one${wasShared ? " with ids" : ""}).`);
        continue;
      }
      const prev = detailWas.down[d];
      // A device the last check never listed was not online then; it is new (Codex review, 11/24 and 11/27).
      if (prev === undefined) add(nm, "worse", detailWas.seen && !detailWas.seen.includes(d) ? `${d}: ${s} (new in the room's device list ${sinceWhen}).` : `${d}: ${s} (was online).`);
      else if (prev.toLowerCase() !== s.toLowerCase()) add(nm, "changed", `${d}: now ${s} (was ${prev}).`);
    }
    // Firmware changes (12/8): a device read in both checks whose firmware differs. Matched by Zoom device id, or by key
    // when neither check had an id for it; a key that was re-keyed, split, or is new this time is never compared by name.
    const fwWas = detailWas.firmware ?? {};
    const fwNow = detailNow.firmware ?? {};
    const idKey = new Map(Object.entries(detailNow.ids ?? {}).map(([k, id]) => [id, k]));
    for (const [ref, fw] of Object.entries(fwNow)) {
      // A placeholder saved by an earlier release ("N / A") is no version to compare with (Codex review of 30c9615).
      const before = realFirmware(fwWas[ref]);
      if (before === null || firmwareKey(before) === firmwareKey(fw)) continue;
      const label = ref.startsWith("id:") ? idKey.get(ref.slice(3)) ?? `Device (Zoom device ${ref.slice(3)})` : ref.slice(4);
      if (ref.startsWith("key:") && (lined.skip.has(label) || lined.fresh.has(label) || lined.newcomer.has(label))) continue;
      // A version kept across readings with no firmware says when it was last seen (Codex review of 2e6e54d).
      const lastSeen = detailWas.firmwareAt?.[ref];
      add(nm, "changed", `${label}: firmware now ${fw} (was ${before}${lastSeen ? `, last read ${ago(lastSeen, now)}` : ""}).`);
    }
    // Unknown-to-known (Muse assignment, 12/9): a device the last reading read with no real firmware, and a version now,
    // is said as first reported, never as a firmware change. Only on positive evidence: the same ref (Zoom device id, or a
    // name that stood for one device) saved in that reading's firmwareUnknown, so a device whose firmware was simply not
    // saved (a shared id or name, a reading from an older release) is never called unknown (Codex review of af0f058).
    const unknownWas = new Set(detailWas.firmwareUnknown ?? []);
    for (const [ref, fw] of Object.entries(fwNow)) {
      if (!unknownWas.has(ref) || realFirmware(fwWas[ref]) !== null) continue;
      const label = ref.startsWith("id:") ? idKey.get(ref.slice(3)) ?? `Device (Zoom device ${ref.slice(3)})` : ref.slice(4);
      if (ref.startsWith("key:") && (lined.skip.has(label) || lined.fresh.has(label) || lined.newcomer.has(label))) continue;
      // Said as "now reported", never "for the first time": a device whose Zoom id came or went may have had a version
      // under its other ref (Sonnet review of 1a96897). Always dated by the reading itself, never "the last check", which
      // a skipped detail read or a clock change can make untrue (Codex review of 6dcc495).
      notCompared.push(`${nm}: ${label}: Zoom now reports firmware ${fw}; its last device reading, ${ago(detailWas.at, now)}, had none for it, so it was not compared as a firmware change`);
    }
    // Known-to-unknown (Muse assignment, 12/9): a device this reading read with no real firmware (saved as unknown, by the
    // same ref), that the last reading had a real version for, is said once as no longer reported, with that version;
    // never a firmware change. A version already carried across an earlier unknown reading is not said again.
    const unknownNow = detailNow.firmwareUnknown ?? [];
    for (const ref of unknownNow) {
      const before = realFirmware(fwWas[ref]);
      if (before === null || unknownWas.has(ref)) continue;
      const label = ref.startsWith("id:") ? idKey.get(ref.slice(3)) ?? `Device (Zoom device ${ref.slice(3)})` : ref.slice(4);
      if (ref.startsWith("key:") && (lined.skip.has(label) || lined.fresh.has(label) || lined.newcomer.has(label))) continue;
      const lastSeen = detailWas.firmwareAt?.[ref] ?? detailWas.at;
      notCompared.push(`${nm}: ${label}: firmware no longer reported (last known ${before}, read ${ago(lastSeen, now)}); Zoom gives none for it now, so it was not compared as a firmware change`);
    }
    // Back online only when the device is still listed; one that is gone from the list was never seen recover.
    for (const [d, s] of Object.entries(detailWas.down)) {
      if (d in detailNow.down) continue;
      if (detailNow.seen && !detailNow.seen.includes(d)) add(nm, "changed", `${d}: no longer in the room's device list (was ${s}); not counted as back online.`);
      else add(nm, "better", `${d}: back online (was ${s}).`);
    }
  }
  for (const [id, before] of Object.entries(previous.rooms)) {
    if (reading.rooms.has(id)) continue;
    // Seen once in a partial list and never confirmed: not called removed (Sonnet review, 11/27).
    if (reading.fullList && before.list.unconfirmed) notCompared.push(`${labelFor(id, before.list.name)}: seen only in an earlier partial room list and not in this full one, so it is not called added or removed`);
    else if (reading.fullList) add(labelFor(id, before.list.name), "changed", "No longer in the account's room list (removed or renamed to a new id).");
    else notCompared.push(`${labelFor(id, before.list.name)}: not in this check's room list, which was not read in full`);
  }
  const order: Record<Direction, number> = { worse: 0, changed: 1, better: 2 };
  changes.sort((a, b) => order[a.direction] - order[b.direction]);
  if (issuesUnread.length) notCompared.push(`Open issues for ${issuesUnread.length === 1 ? issuesUnread[0] : `${issuesUnread.length} rooms`}: Zoom's room profile gives no issues list, so open issues were not compared`);
  // One line per room, each with what is open; no promise about the next check, which a call that does not save
  // would break (Codex review of 207254c).
  for (const r of issuesUnreadBefore) notCompared.push(`Open issues for ${r}: read this time, but the last reading had no issues list, so there was nothing to compare them with`);
  if (issuesNoneBefore.length) notCompared.push(`Open issues for ${issuesNoneBefore.length === 1 ? issuesNoneBefore[0] : `${issuesNoneBefore.length} rooms`}: none open now, but the last reading had no issues list, so any that closed since could not be told`);
  // "Since the last check" is the latest reading; rooms kept from an older check (a partial list) say how old theirs is.
  times.sort();
  // The newest reading compared, whatever the room order (a carried-over status keeps an older time; Codex, 11/30).
  // The last check overall, not only the rooms compared this time (a partial list in between; Codex review, 11/30).
  const newestCompared = times.length ? times.reduce((a, b) => (Date.parse(b) > Date.parse(a) ? b : a)) : null;
  // With nothing compared (only new rooms), the last check still dates the report (Codex review, 11/30).
  const since = !Number.isNaN(savedCheckAt) ? new Date(savedCheckAt).toISOString() : !newestCompared ? (lastCheckAt > 0 ? new Date(lastCheckAt).toISOString() : null) : lastCheckAt > Date.parse(newestCompared) ? new Date(lastCheckAt).toISOString() : newestCompared;
  // Rooms not read in the last check (missing from a partial room list in between), named with their reading's age,
  // oldest first (Codex 9851731, 1a1be42; Sonnet ba4377b). A reading saved later than now (the clock moved back) is
  // never called older: those rooms get their own clock note (Sonnet b89c4bf; Codex 7c7a26c).
  const skipped = since ? timeRooms.filter(([t]) => Date.parse(since) !== Date.parse(t)).sort((a, b) => Date.parse(a[0]) - Date.parse(b[0])) : [];
  const listNames = (rs: [string, string][], withAge: boolean) => {
    const names = rs.map(([t, n]) => (withAge && rs.length > 1 ? `${n} (${ago(t, now)})` : n));
    return `${names.slice(0, 5).join(", ")}${names.length > 5 ? ` and ${names.length - 5} more` : ""}`;
  };
  const roomsWere = (n: number) => `${n} room${n === 1 ? " was" : "s were"}`;
  const past = skipped.filter(([t]) => Date.parse(t) <= now);
  const future = skipped.filter(([t]) => Date.parse(t) > now);
  if (past.length) notCompared.push(`${roomsWere(past.length)} compared with an older reading, ${past.length > 1 ? "the oldest " : ""}from ${ago(past[0]![0], now)} (missing from a partial room list in between): ${listNames(past, true)}`);
  if (future.length) notCompared.push(`${roomsWere(future.length)} compared with a reading from another check, saved at a time later than now; this computer's clock may have changed (missing from a partial room list in between): ${listNames(future, false)}`);
  const compared = changes.filter((c) => !confirmedNew.has(c) && !repeatNew.has(c));
  const roomsChanged = new Set(compared.map((c) => c.room)).size;
  const roomsWorse = new Set(compared.filter((c) => c.direction === "worse").map((c) => c.room)).size;
  const when = since ? ` since the last check (${ago(since, now)})` : "";
  // A new room confirmed while offline or unhealthy still shows in the headline (Sonnet review of dcb6be3).
  // Offline, Warning or Critical is a problem; a health Zoom left out is said as such, not called one (Codex, 12/1).
  const confirmedFacts = [...confirmedNew.values()];
  const confirmedBad = confirmedFacts.filter(newRoomProblem).length;
  // Every room Zoom gave no health for, Offline ones too (Codex review of c091b1d).
  const confirmedNoHealth = confirmedFacts.filter((f) => /^unknown$/i.test(f.health)).length;
  const confirmed = confirmedNew.size
    ? `${confirmedNew.size} new room${confirmedNew.size === 1 ? "" : "s"} confirmed by this full room list (seen earlier in a partial one)${confirmedBad ? `, ${confirmedBad} with a problem` : ""}${confirmedNoHealth ? `, ${confirmedNoHealth} with no health from Zoom` : ""}`
    : "";
  const repeats = repeatNew.size ? `${repeatNew.size} room${repeatNew.size === 1 ? " is" : "s are"} now a repeat problem (a problem in ${REPEAT_CALLOUT} checks in a row)` : "";
  const summary = roomsChanged
    ? `${roomsChanged} room${roomsChanged === 1 ? "" : "s"} changed${roomsWorse ? `, ${roomsWorse} for the worse` : ""}${when}${confirmed ? `; ${confirmed}` : ""}${repeats ? `; ${repeats}` : ""}.`
    : confirmed || repeats
      ? `${[confirmed, repeats].filter(Boolean).join("; ")}; ${notCompared.length ? `no other changes in what could be compared${when}` : `nothing else changed${when}`}.`
      : notCompared.length
        ? `No changes in what could be compared${when}.`
        : `Nothing changed${when}.`;
  const lines = [summary];
  const byRoom = new Map<string, Change[]>();
  for (const c of changes) byRoom.set(c.room, [...(byRoom.get(c.room) ?? []), c]);
  for (const [room, list] of byRoom) lines.push("", `${room}:`, ...list.map((c) => `- [${c.direction}] ${c.text}`));
  if (notCompared.length) lines.push("", "Not compared:", ...notCompared.map((n) => `- ${n}`));
  return { summary, text: lines.join("\n"), changes, notCompared, firstRun: false };
};

/**
 * Issues not read this time (no issues list in Zoom's room profile) keep their last reading, so a later check that can
 * read them still sees an open camera issue close (Codex review, 11/25). Devices are always this reading's.
 */
const keepIssues = (now_: RoomDetailFacts, before: (RoomDetailFacts & { at: string }) | undefined): RoomDetailFacts => {
  if (now_.issuesRead !== false || !before || before.issuesRead === false) return now_;
  const { issuesRead: _unread, ...rest } = now_;
  // The kept issues say when they were read, so a saved check never passes them off as fresh.
  return { ...rest, issues: [...before.issues], issuesAt: before.issuesAt ?? before.at };
};

/** The next snapshot: this reading, with every part not read this time kept from the last one. */
/**
 * A device still listed whose firmware Zoom left out or gave as a placeholder this time keeps its last known firmware,
 * so 1.8, then "N/A", then 1.9 is still reported as a change (Sonnet review of 07d12d1).
 */
const keepFirmware = <T extends RoomDetailFacts>(now_: T, was: (RoomDetailFacts & { at: string }) | undefined): T => {
  if (!was?.firmware) return now_;
  const ids = new Set(Object.values(now_.ids ?? {}));
  const idKeys = new Set(Object.keys(now_.ids ?? {}));
  const seen = new Set(now_.seen ?? []);
  const shared = new Set(now_.shared ?? []);
  const firmware = { ...(now_.firmware ?? {}) };
  const firmwareAt: Record<string, string> = {};
  // A name that now also covers a device told apart by id is ambiguous: its firmware is not carried (Codex, 2e6e54d).
  const alsoById = (key: string) => key.endsWith(")") && [...seen].some((k) => k.startsWith(`${key.slice(0, -1)}, Zoom device `));
  for (const [ref, fw] of Object.entries(was.firmware)) {
    if (ref in firmware) continue;
    const key = ref.slice(4);
    const present = ref.startsWith("id:") ? ids.has(ref.slice(3)) : seen.has(key) && !idKeys.has(key) && !shared.has(key) && !alsoById(key);
    if (!present) continue;
    firmware[ref] = fw;
    firmwareAt[ref] = was.firmwareAt?.[ref] ?? was.at;
  }
  return Object.keys(firmware).length ? { ...now_, firmware, ...(Object.keys(firmwareAt).length ? { firmwareAt } : {}) } : now_;
};

export const nextSnapshot = (reading: Reading, previous: Snapshot | null, account: string, now: number): Snapshot => {
  const at = new Date(now).toISOString();
  const rooms: Record<string, RoomSnapshot> = Object.create(null);
  // Rooms missing from a partial list keep their last reading, so a later full read can still compare them.
  if (previous && !reading.fullList) for (const [id, r] of Object.entries(previous.rooms)) rooms[id] = structuredClone(r);
  for (const [id, f] of reading.rooms) {
    const before = prevRoom(previous, id);
    const detail = reading.details.get(id);
    // A room new since the last full list, seen only in a partial one, stays unconfirmed until a full read.
    // Also when no full list was ever saved, so a room seen only in partial lists is never called removed (Codex, 11/27).
    const unconfirmed = !reading.fullList && (before ? !!before.list.unconfirmed : true);
    // A status or health Zoom left out this time keeps its last reading, so the next read never re-reports a known
    // outage as new (Codex review, 11/30).
    const kept = { ...f, ...(before && f.status === "unknown" && !/^unknown$/i.test(before.list.status) ? { status: before.list.status } : {}), ...(before && f.health === "unknown" && !/^unknown$/i.test(before.list.health) ? { health: before.list.health } : {}) };
    // A carried-over status says when it was last read, in its own field, so the check time itself stays current
    // (Codex and Sonnet, 11/30).
    const statusAt = before && f.status === "unknown" && !/^unknown$/i.test(before.list.status) ? before.list.statusAt ?? before.list.at : undefined;
    // The same for a carried-over health (Codex review of c091b1d).
    const healthAt = before && f.health === "unknown" && !/^unknown$/i.test(before.list.health) ? before.list.healthAt ?? before.list.at : undefined;
    // No details ever read: a needed read that failed is remembered (the first one) until a read succeeds (12/2).
    const detailTriedAt = detail || before?.detail ? undefined : before?.list.detailTriedAt ?? (reading.detailNoted?.has(id) ? at : undefined);
    rooms[id] = {
      list: { ...kept, at, ...(statusAt ? { statusAt } : {}), ...(healthAt ? { healthAt } : {}), ...(detailTriedAt ? { detailTriedAt } : {}), ...(unconfirmed ? { unconfirmed: true } : {}) },
      // Only what was actually read is saved; a part not read keeps its last reading (or stays unknown).
      ...(detail ? { detail: { ...keepFirmware(keepIssues(detail, before?.detail), before?.detail), at } } : before?.detail ? { detail: { ...structuredClone(before.detail), ...(reading.detailNoted?.has(id) ? { triedAt: at } : {}) } } : {}),
    };
  }
  return {
    version: 1,
    account,
    fullListAt: reading.fullList ? at : previous?.fullListAt ?? null,
    checkedAt: at,
    // Kept from the first empty read, so the confirming read is the next one with no rooms.
    ...(reading.emptyList && !reading.fullList ? { emptyListAt: reading.emptyHeldAt ?? at } : {}),
    rooms,
    // This check's problem rooms, only from what Zoom said this time: a status or health it left out is never a strike,
    // so no streak is made up (Codex review of 753fcc0; a missed streak beats a false one). A partly read list is marked.
    history: [
      ...(previous?.history ?? []),
      (() => {
        const hit = [...reading.rooms].filter(([, f]) => listProblem(f)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
        // Own properties even for odd ids ("__proto__"), so no kind is dropped or inherited (Sonnet review of 432bcba).
        const kinds: Record<string, ProblemKind> = Object.fromEntries(hit.map(([id, f]) => [id, problemKind(f)!]));
        return { at, full: reading.fullList && !reading.emptyList, problems: hit.map(([id]) => id), kinds };
      })(),
    ].slice(-HISTORY_KEEP),
  };
};
