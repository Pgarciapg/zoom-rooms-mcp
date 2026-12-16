// "Is something shared going on across these rooms?" (2026-11-20). get_rooms_needing_attention already ranks the
// problem rooms; diagnose_room explains one. This one runs diagnose_room on every problem room and looks for causes the
// rooms share, so a tech with ten unhappy rooms fixes one switch or one firmware instead of visiting ten rooms:
// - room computers offline in the same place (building and floor both known, or the same location id),
// - the same device model failing in several rooms,
// - failing devices of one kind on the same firmware, across different models,
// - firmware drift: failing units of one model on one firmware while working units of that model run another,
// - the same kind of problem (camera, microphone, ...) in several rooms when no group above already covers it.
// Only real failures count (a device that is "Updating" is not failing), and devices in a room whose computer is offline
// are left out of the device groups: they are most likely a side effect. Groups come worst first, each with one check,
// then a short per-room list. Read-only; it never reports all clear while any room could not be read, and it never says
// "no shared cause" without saying which rooms it did not get to.
import { cleanName } from "./move-to.ts";
import { levelOf } from "./attention.ts";
import { alertsNote, devicesClearLine, NO_ALERTS } from "./all-clear.ts";
import { listIsPartial, type ZoomRoomsClient } from "./client.ts";
import { PlaceNamer } from "./locations.ts";
import { ago } from "./ago.ts";
import { firmwareKey, GENERIC_DEVICE, NO_MODEL, realFirmware } from "./device-fields.ts";
import { diagnoseRoom, FAILURE, UP_STATUS, type FindingLevel, type RoomDiagnosis } from "./diagnose.ts";

export type PatternKind = "location-offline" | "same-model" | "same-firmware" | "firmware-drift" | "same-problem";

export interface RoomPattern {
  kind: PatternKind;
  level: FindingLevel;
  /** Plain description, e.g. "3 room computers offline on Building 1, 4th Floor". */
  title: string;
  /** Room names, one per room (rooms are told apart by id, so two rooms with one name both appear). */
  rooms: string[];
  roomIds: string[];
  /** One line of evidence per room or device. */
  evidence: string[];
  check: string;
}

export interface RoomRow {
  id: string;
  name: string;
  level: FindingLevel | "could_not_check";
  findings: number;
  top: string | null;
  couldNotCheck: number;
  /** Triage class (12/9): "offline" (the room computer or a device offline or disconnected), "faulted" (any other
   *  problem), "unread" (the room's data could not be read). Rooms are listed in this order. */
  triage: "offline" | "faulted" | "unread";
  /** What to check first: the top finding's check, or null when the room could not be read. */
  firstCheck: string | null;
  /** Saved checks in a row, newest first, in which the room list showed this room with a problem (12/10); set only
   *  when the saved history could be read and holds at least REPEAT_MIN checks. */
  repeat?: number;
  /** The streak's span: when its oldest and newest saved checks ran. */
  repeatSpan?: { from: string; to: string };
  /** Problem age (12/10): saved checks in a row, newest first, showing this room with a problem (1 or more), and when
   *  the first of them ran. Absent when no saved check shows it, or none could be read. */
  streak?: number;
  streakSince?: string;
  /** The kind of problem across the streak (12/10): one kind ("offline", "critical", "warning") when every check in it
   *  recorded the same, "varied" when they differ; absent when any check in it recorded no kind (older saves). */
  streakKind?: string;
  /** Where the room is (12/10): building and floor from its profile, else its Zoom location from the room list; null
   *  when Zoom reports none (the line then says "location not reported"). */
  where: string | null;
}

export interface RoomsDiagnosis {
  summary: string;
  view: "rooms-diagnosis";
  total: number;
  needAttention: number;
  patterns: RoomPattern[];
  rooms: RoomRow[];
  /** Problem rooms past the detail limit: counted and named, not diagnosed. */
  notDiagnosed: string[];
  /** The diagnosed rooms by outcome (12/15): critical and warning from rooms whose diagnosis finished, and those that
   *  could not be read, or were only partly read, counted apart, never as fine. Absent when no room needed a diagnosis. */
  outcomes?: { diagnosed: number; critical: number; warning: number; partlyRead: number; couldNotBeRead: number; notDiagnosed: number };
  couldNotCheck: string[];
  allClear: boolean;
  /**
   * Every room is up and every device read is online, with the only gap that Zoom's room profile carries no alerts for
   * some rooms. Never true when allClear is; says the account looks fine as far as Zoom lets it be read.
   */
  devicesClear: boolean;
  /** Why any place shows a Zoom location code instead of a name, or null. Never affects allClear. */
  placeNote: string | null;
  /** Repeat problems (12/10): how many saved checks were looked at, or why none could be. Absent when not asked. */
  history?: { checks: number; note: string | null };
}

/** Saved checks in a row a room must show a problem in to be a repeat problem (Muse assignment, 12/10). */
export const REPEAT_MIN = 3;
/** What diagnose_rooms is given about saved checks: the checks (oldest first), or why they could not be read. */
export type CheckHistoryInput = { checks: { at: string; problems: string[]; full?: boolean; kinds?: Record<string, string> }[] } | { error: string };
const PROBLEM_KIND_WORDS: Record<string, string> = { offline: "offline", critical: "Critical health", warning: "Warning health" };

/** Problem rooms diagnosed per call, the same cap as get_rooms_needing_attention. */
export const ROOMS_DETAIL_LIMIT = 15;
/** Offline times this close together read as one event. */
const SAME_EVENT_MS = 15 * 60_000;

// An object reads as blank, never String() on it, which can throw (Codex review, 11/30).
const str = (v: unknown): string => (typeof v === "string" ? v.trim() : v == null || typeof v === "object" ? "" : String(v));
const arr = (v: unknown): any[] => (Array.isArray(v) ? v : []);
const plural = (n: number, word: string, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;
const names = (list: string[], max = 6) => (list.length <= max ? list.join(", ") : `${list.slice(0, max).join(", ")} and ${list.length - max} more`);
const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

const KIND_WORDS: [string, RegExp][] = [
  ["camera", /camera/i],
  ["microphone", /\bmics?\b|microphone/i],
  ["speaker", /speaker|\baudio\b/i],
  ["display", /display|screen|hdmi|\btv\b/i],
  ["controller", /controller|touch ?panel/i],
  ["room computer load", /\bcpu\b|memory|overload/i],
];
const kindOf = (text: string): string | null => KIND_WORDS.find(([, re]) => re.test(text))?.[0] ?? null;

/** A name that only says what the device is ("Display", "Camera 1", "Zoom Rooms Controller") is not a model. */
const GENERIC = GENERIC_DEVICE;
const isModel = (name: string) => {
  const base = name.replace(/[\s#-]*\d+$/, "").replace(/\s+/g, " ").trim();
  return base.length >= 4 && !GENERIC.test(base) && !NO_MODEL.test(base);
};
/** Zoom's own `device_model` is a model unless it is a placeholder or only names the kind of device. Short models such
 *  as "T7" or "X50" count; the trailing-number rule above is for device names like "Camera 1" (Sonnet review, 12/7). */
// Spaces are folded first, so "Touch  Panel" is as generic as "Touch Panel" (Codex review of 1d5c655).
const isZoomModel = (model: string) => {
  const m = model.replace(/\s+/g, " ").trim();
  return !NO_MODEL.test(m) && !GENERIC.test(m);
};

const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));
const levelOfAll = (levels: FindingLevel[]): FindingLevel => (levels.includes("critical") ? "critical" : "warning");

/** Build the shared-cause groups from per-room diagnoses. Exported for tests. */
/** `notes` (optional) receives what a pattern check could not decide, such as drift held back by unknown firmware. */
/** Device statuses that mean the device is not there at all, for triage (12/9). */
const OFFLINE_DEVICE = /offline|disconnected|not\s*connected|unplugged/i;

export const findPatterns = (diagnoses: RoomDiagnosis[], notes?: string[]): RoomPattern[] => {
  const patterns: RoomPattern[] = [];
  const read = diagnoses.filter((d) => d.room);
  const isOffline = (d: RoomDiagnosis) => d.findings.some((f) => f.subject === "Room computer offline");

  // 1. Room computers offline in the same place.
  const offlineBy = new Map<string, RoomDiagnosis[]>();
  for (const d of read.filter(isOffline)) {
    if (!d.room!.placeKey) continue;
    offlineBy.set(d.room!.placeKey, [...(offlineBy.get(d.room!.placeKey) ?? []), d]);
  }
  for (const ds of offlineBy.values()) {
    if (ds.length < 2) continue;
    const where = ds[0]!.room!.where!;
    const times = ds.map((d) => Date.parse(d.room!.lastOnline ?? ""));
    const known = times.every((t) => !Number.isNaN(t));
    const spread = known ? Math.max(...times) - Math.min(...times) : Infinity;
    patterns.push({
      kind: "location-offline",
      level: "critical",
      title: `${plural(ds.length, "room computer")} offline on ${where}${spread <= SAME_EVENT_MS ? `, last online within ${Math.max(1, Math.round(spread / 60_000))} min of each other` : ""}`,
      rooms: ds.map((d) => d.room!.name),
      roomIds: ds.map((d) => d.room!.id),
      evidence: ds.map((d) => `${d.room!.name}: offline${d.room!.lastOnline ? `, last online ${d.room!.lastOnline}` : ""}`),
      check: `Check the network switch and power that serve ${where} first; if they are fine, restart each room computer.`,
    });
  }

  // Failing devices: a failure status only, and not in rooms whose computer is offline (likely a side effect).
  // `model` is Zoom's device_model when it is a real model, else the device name when that reads as a model, else null.
  // Zoom's documented rows name a device by its host name, so two hosts of one model only match through device_model
  // (followup diagnose-rooms.ts:137, 12/7).
  type Failing = { roomId: string; room: string; name: string; model: string | null; knownModel: boolean; type: string; firmware: string | null; status: string; level: FindingLevel };
  const failing: Failing[] = [];
  for (const d of read.filter((x) => !isOffline(x)))
    for (const dev of d.devices.filter((x) => !x.ok && FAILURE.test(x.status))) {
      const finding = d.findings.find((f) => f.subject.startsWith(`${dev.name} (${dev.type}):`));
      const said = dev.model ? dev.model.replace(/\s+/g, " ").trim() : "";
      // A model-like host name ("Logitech Rally") may still group the same unit across rooms (11/25), but never after
      // Zoom said it does not know the model, and it is never proof of a *different* model (Codex review of df25e7e).
      const zoomModel = said && isZoomModel(said) ? dev.model! : null;
      const named = isModel(dev.name) && !(dev.nameIsHost && said && NO_MODEL.test(said)) ? dev.name : null;
      const model = zoomModel ?? named;
      const knownModel = zoomModel !== null || (named !== null && !dev.nameIsHost);
      failing.push({ roomId: d.room!.id, room: d.room!.name, name: dev.name, model, knownModel, type: dev.type, firmware: realFirmware(dev.firmware), status: dev.status, level: finding?.level ?? "warning" });
    }
  // What kind of problem each device group covers, read from the same "name (type): status" text step 4 reads, so a
  // model name such as "Poly Display Controller" never hides which kind the group is (Sonnet review, 12/7).
  // Keyed by room id and the exact finding text, so a second failure in one room that the group does not explain still
  // gets its own same-problem group (Sonnet review of ad9d0b4).
  // Counted, so two findings with the same text in one room are two findings (Codex review of 1d5c655).
  const covers = new Map<RoomPattern, Map<string, number>>();
  const tally = (keys: string[]) => keys.reduce((m, k) => m.set(k, (m.get(k) ?? 0) + 1), new Map<string, number>());
  const kindsOf = (fs: Pick<Failing, "roomId" | "name" | "type" | "status">[]) => tally(fs.map((f) => `${f.roomId}\u0000${f.name} (${f.type}): ${f.status}`));
  const roomsOf = (fs: Pick<Failing, "roomId" | "room">[]) => {
    const seen = new Map<string, string>();
    for (const f of fs) if (!seen.has(f.roomId)) seen.set(f.roomId, f.room);
    return { roomIds: [...seen.keys()], rooms: [...seen.values()] };
  };

  // 2. The same device model failing in several rooms.
  const byModel = new Map<string, Failing[]>();
  for (const f of failing.filter((x) => x.model)) {
    const k = `${norm(f.model!)}|${norm(f.type)}`;
    byModel.set(k, [...(byModel.get(k) ?? []), f]);
  }
  for (const fs of byModel.values()) {
    const { roomIds, rooms } = roomsOf(fs);
    if (roomIds.length < 2) continue;
    const fw = fs[0]!.firmware;
    // One version written two ways ("V 1.8", "v1.8") is still one firmware (Codex review of 30c9615).
    const oneFirmware = fw !== null && fs.every((f) => f.firmware !== null && firmwareKey(f.firmware) === firmwareKey(fw));
    const pattern: RoomPattern = {
      kind: "same-model",
      level: levelOfAll(fs.map((f) => f.level)),
      title: `${fs[0]!.model} (${fs[0]!.type}) failing in ${plural(roomIds.length, "room")}${oneFirmware ? `, all on firmware ${fw}` : ""}`,
      rooms,
      roomIds,
      evidence: fs.map((f) => `${f.room}: ${norm(f.name) === norm(f.model!) ? "" : `${f.name}, `}${f.status}${f.firmware ? `, firmware ${f.firmware}` : ""}`),
      check: `Look for a known issue or a recent firmware change for the ${fs[0]!.model} before swapping hardware; fix one room first and confirm it holds.`,
    };
    patterns.push(pattern);
    covers.set(pattern, kindsOf(fs));
  }

  // 3. One kind of device failing on the same firmware across different models.
  const byFirmware = new Map<string, Failing[]>();
  for (const f of failing.filter((x) => x.firmware)) {
    const k = `${norm(f.type)}|${firmwareKey(f.firmware!)}`;
    byFirmware.set(k, [...(byFirmware.get(k) ?? []), f]);
  }
  for (const fs of byFirmware.values()) {
    const { roomIds, rooms } = roomsOf(fs);
    // Only known models count; a device with no known model could be any of them (Codex review of 1d5c655).
    const known = fs.filter((f) => f.model && f.knownModel);
    const models = new Set(known.map((f) => norm(f.model!)));
    // The known models must come from at least two rooms; two models in one room plus an unknown elsewhere is no
    // cross-room evidence (Codex review of d7fce6d).
    if (roomIds.length < 2 || models.size < 2 || new Set(known.map((f) => f.roomId)).size < 2) continue;
    const type = fs[0]!.type.toLowerCase();
    const pattern: RoomPattern = {
      kind: "same-firmware",
      level: levelOfAll(fs.map((f) => f.level)),
      title: `${plural(fs.length, `failing ${type}`)} on firmware ${fs[0]!.firmware} across ${plural(roomIds.length, "room")}`,
      rooms,
      roomIds,
      evidence: fs.map((f) => `${f.room}: ${f.model && norm(f.model) !== norm(f.name) ? `${f.name} (${f.model})` : f.name}, ${f.status}`),
      check: `Firmware ${fs[0]!.firmware} is the common factor: check its release notes and whether a newer or older version fixes it, in one room first.`,
    };
    patterns.push(pattern);
    covers.set(pattern, kindsOf(fs));
  }

  // 3b. Firmware drift (Muse assignment 12/7, built 12/8): units of one model, as Zoom reports it in device_model, where
  // every failing unit runs a firmware no working unit runs. Host names and placeholder or generic models never make two
  // units the same model, units with no real firmware and units that are neither failing nor up ("Updating") are left
  // out, and rooms whose computer is offline are skipped because their device statuses are a side effect.
  type Unit = { roomId: string; room: string; name: string; model: string; type: string; firmware: string; status: string; failing: boolean; level: FindingLevel };
  const units = new Map<string, Unit[]>();
  for (const d of read.filter((x) => !isOffline(x)))
    for (const dev of d.devices) {
      const model = dev.model ? dev.model.replace(/\s+/g, " ").trim() : "";
      if (!model || !isZoomModel(model)) continue;
      const isFailing = !dev.ok && FAILURE.test(dev.status);
      if (!isFailing && !dev.ok) continue;
      // A unit with no real firmware is kept as "" so the group knows its split is unproven (Sonnet review of 07d12d1).
      const firmware = realFirmware(dev.firmware) ?? "";
      // This unit's own finding, by its status too, so a same-named device's alert never sets its level (Codex, 2e6e54d).
      const finding = d.findings.find((f) => f.subject === `${dev.name} (${dev.type}): ${dev.status}`);
      const k = `${norm(model)}|${norm(dev.type)}`;
      units.set(k, [...(units.get(k) ?? []), { roomId: d.room!.id, room: d.room!.name, name: dev.name, model, type: dev.type, firmware, status: dev.status, failing: isFailing, level: finding?.level ?? "warning" }]);
    }
  for (const us of units.values()) {
    const bad = us.filter((u) => u.failing);
    const good = us.filter((u) => !u.failing);
    // Versions are compared ignoring case and spacing ("V1.8" is "v1.8"), and shown as Zoom first wrote them.
    const versions = (xs: Unit[]) => [...new Map(xs.map((u) => [firmwareKey(u.firmware), u.firmware] as const)).values()];
    const badFw = versions(bad);
    const goodFw = versions(good);
    const { roomIds, rooms } = roomsOf(us);
    // Any unit of the model with unknown firmware could be on either side, so no split is claimed; it is said, so a split
    // is not read as ruled out (Muse assignment, 12/9: unknown firmware is surfaced, never counted as a finding).
    const unknownFw = us.filter((u) => !u.firmware).length;
    // Not when a failing and a working unit already share a known version: that rules drift out whatever the rest run.
    const sharedKnown = badFw.some((f) => f && goodFw.some((g) => g && firmwareKey(g) === firmwareKey(f)));
    if (bad.length && good.length && roomIds.length >= 2 && unknownFw && !sharedKnown)
      notes?.push(`${us[0]!.model} (${us[0]!.type}): Zoom gives no firmware for ${unknownFw} of its ${us.length} units, so whether the failing units run a different firmware from the working ones was not checked.`);
    if (!bad.length || !good.length || roomIds.length < 2 || us.some((u) => !u.firmware) || badFw.some((f) => goodFw.some((g) => firmwareKey(g) === firmwareKey(f)))) continue;
    const or = (fws: string[]) => (fws.length === 1 ? fws[0]! : `${fws.slice(0, -1).join(", ")} or ${fws.at(-1)}`);
    const unitWord = (n: number, what: string) => `the ${n === 1 ? `1 ${what} unit` : `${n} ${what} units`}`;
    const pattern: RoomPattern = {
      kind: "firmware-drift",
      level: levelOfAll(bad.map((u) => u.level)),
      title: `${us[0]!.model} (${us[0]!.type}): ${unitWord(bad.length, "failing")} ${bad.length === 1 ? "runs" : "run"} firmware ${or(badFw)}; ${unitWord(good.length, "working")} ${good.length === 1 ? "runs" : "run"} ${or(goodFw)}`,
      rooms,
      roomIds,
      evidence: [...bad, ...good].map((u) => `${u.room}: ${u.name}, ${u.status}, firmware ${u.firmware}`),
      check: `Move one failing ${us[0]!.model} to firmware ${or(goodFw)}, the version the working units run, and confirm it holds before updating the rest.`,
    };
    patterns.push(pattern);
    covers.set(pattern, kindsOf(bad));
  }

  // 4. The same kind of problem in several rooms (not counting offline rooms), unless a group above already covers that
  // kind of problem in exactly these rooms.
  const byKind = new Map<string, { roomId: string; room: string; text: string; level: FindingLevel }[]>();
  const allOfKind = new Map<string, string[]>(); // every "room id + finding text" behind each kind
  for (const d of read.filter((x) => !isOffline(x)))
    for (const f of d.findings) {
      // A device finding counts only when the device has really failed (not "Updating" or similar).
      const dev = d.devices.find((x) => f.subject === `${x.name} (${x.type}): ${x.status}`);
      if (dev && !FAILURE.test(dev.status)) continue;
      const kind = kindOf(f.subject);
      if (!kind) continue;
      allOfKind.set(kind, [...(allOfKind.get(kind) ?? []), `${d.room!.id}\u0000${f.subject}`]);
      const list = byKind.get(kind) ?? [];
      // Every failing device of this kind is listed, not only the room's first (Codex review of 1d5c655).
      const mine = list.find((x) => x.roomId === d.room!.id);
      if (!mine) list.push({ roomId: d.room!.id, room: d.room!.name, text: f.subject, level: f.level });
      else {
        mine.text += `; ${f.subject}`;
        if (f.level === "critical") mine.level = "critical";
      }
      byKind.set(kind, list);
    }
  for (const [kind, list] of byKind) {
    const roomIds = list.map((x) => x.roomId);
    if (roomIds.length < 2 || patterns.some((p) => sameSet(p.roomIds, roomIds) && (covers.has(p) ? [...tally(allOfKind.get(kind)!)].every(([k, n]) => (covers.get(p)!.get(k) ?? 0) >= n) : kindOf(p.title) === kind))) continue;
    patterns.push({
      kind: "same-problem",
      level: levelOfAll(list.map((x) => x.level)),
      title: `${kind[0]!.toUpperCase()}${kind.slice(1)} problems in ${plural(roomIds.length, "room")}`,
      rooms: list.map((x) => x.room),
      roomIds,
      evidence: list.map((x) => `${x.room}: ${x.text}`),
      check: "Same symptom in several rooms: check what these rooms share (network segment, recent change, Zoom Rooms version) before treating them one by one.",
    });
  }

  const order: Record<PatternKind, number> = { "location-offline": 0, "same-model": 1, "same-firmware": 2, "firmware-drift": 3, "same-problem": 4 };
  return patterns.sort((a, b) => (a.level === b.level ? 0 : a.level === "critical" ? -1 : 1) || order[a.kind] - order[b.kind] || b.roomIds.length - a.roomIds.length);
};

export const diagnoseRooms = async (client: ZoomRoomsClient, now = Date.now(), limit = ROOMS_DETAIL_LIMIT, opts: { history?: CheckHistoryInput } = {}): Promise<RoomsDiagnosis> => {
  const couldNotCheck: string[] = [];
  let rooms: any[];
  // More pages than were read: rooms on them could share a cause, so "looks local" is never said (Codex, 9a60238).
  let listPartial = false;
  try {
    const all = (await client.listRooms()) as any;
    const raw = Array.isArray(all) ? all : arr(all?.rooms);
    rooms = raw.filter((r) => r !== null && typeof r === "object" && !Array.isArray(r));
    if (rooms.length < raw.length) couldNotCheck.push(`Room list: ${plural(raw.length - rooms.length, "entry", "entries")} could not be read.`);
    listPartial = listIsPartial(all);
    if (listPartial) couldNotCheck.push("Room list: Zoom has more pages of rooms than were read.");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { summary: `Could not read the room list, so the rooms could not be diagnosed: ${reason}. This is not an all-clear.`, view: "rooms-diagnosis", total: 0, needAttention: 0, patterns: [], rooms: [], notDiagnosed: [], couldNotCheck: [`Room list: ${reason}`], allClear: false, devicesClear: false, placeNote: null };
  }

  // A room listed twice is one room, kept by its worse row and named, so a duplicate never hides a problem behind
  // a reassuring answer (Sonnet review, 11/26).
  const rank = (r: any) => (levelOf(r) === "critical" ? 2 : levelOf(r) === "warning" ? 1 : 0);
  const kept = new Map<string, number>();
  const deduped: any[] = [];
  for (const r of rooms) {
    const id = str(r.id) || str(r.room_id);
    if (!id) {
      deduped.push(r);
      continue;
    }
    const at = kept.get(id);
    if (at === undefined) {
      kept.set(id, deduped.length);
      deduped.push(r);
      continue;
    }
    couldNotCheck.push(`Room list: room id ${cleanName(id)} appeared twice; its worse row was kept.`);
    if (rank(r) > rank(deduped[at])) deduped[at] = r;
  }
  rooms = deduped;

  // Rooms that are not problems but whose health or status could not be classed: they are named in the answer too.
  let unclassed = rooms.filter((r) => !levelOf(r) && (!/^healthy$/i.test(str(r.health)) || !UP_STATUS.test(str(r.status))));
  // Offline first, then critical, then warning: the same order as get_rooms_needing_attention.
  const problems = rooms
    .map((r) => ({ r, level: levelOf(r) }))
    .filter((x) => x.level !== null)
    .sort((a, b) => (a.level === b.level ? Number(str(b.r.status).toLowerCase() === "offline") - Number(str(a.r.status).toLowerCase() === "offline") : a.level === "critical" ? -1 : 1));

  // One location-list read shared by every room in this call.
  const places = new PlaceNamer(client);
  // A row with only room_id is read by that id, never by an empty one (Codex review, 11/24).
  const diagnoses = await Promise.all(problems.slice(0, limit).map(({ r }) => diagnoseRoom(client, str(r.id) || str(r.room_id), now, r, places)));
  // Zoom's documented room list has no health field (Codex review, 11/25): an up room with none could still have a
  // device down, so it is read too, with whatever room is left under the limit. One with a finding is a problem room.
  const quiet = rooms.filter((r) => !levelOf(r) && !str(r.health) && UP_STATUS.test(str(r.status)) && (str(r.id) || str(r.room_id)));
  const spare = Math.max(0, limit - diagnoses.length);
  const probed = await Promise.all(quiet.slice(0, spare).map((r) => diagnoseRoom(client, str(r.id) || str(r.room_id), now, r, places).then((d) => ({ r, d }))));
  const probeFailed: { r: any; why: string }[] = [];
  // Read with every device online, but Zoom's profile had no alerts list (the documented profile never does).
  const alertsUnread: any[] = [];
  for (const { r, d } of probed) {
    // diagnoseRoom always notes the missing health; that is why the room was read, so it is not repeated here.
    const gaps = d.couldNotCheck.filter((c) => !/^Health: "not reported"/.test(c));
    if (!d.findings.length) {
      // Read cleanly (devices online, open issues read and none open): its health comes from that reading, so it is
      // not listed as unclassed (11/26: on a real account allClear was never true). Missing alerts are named once.
      if (d.room && gaps.length && gaps.every((g) => NO_ALERTS.test(g))) {
        alertsUnread.push(r);
        unclassed = unclassed.filter((u) => u !== r);
      } else if (d.room && !gaps.length) unclassed = unclassed.filter((u) => u !== r);
      else {
        probeFailed.push({ r, why: d.room ? `part of it could not be read (${gaps.join("; ")})` : `it could not be read (${d.summary})` });
        unclassed = unclassed.filter((u) => u !== r);
      }
      continue;
    }
    problems.push({ r, level: d.findings.some((f) => f.level === "critical") ? "critical" : "warning" });
    diagnoses.push(d);
    unclassed = unclassed.filter((u) => u !== r);
  }
  // Rooms found by reading them keep the worst-first order (critical before warning, offline first) with the rest.
  if (probed.some(({ d }) => d.findings.length)) {
    const rank = (x: { r: any; level: string | null }) => (x.level === "critical" ? 0 : 2) - Number(str(x.r.status).toLowerCase() === "offline");
    const pairs = problems.map((x, i) => ({ x, d: diagnoses[i]! })).sort((a, b) => rank(a.x) - rank(b.x));
    problems.splice(0, problems.length, ...pairs.map((p) => p.x));
    diagnoses.splice(0, diagnoses.length, ...pairs.map((p) => p.d));
  }
  const unprobed = quiet.length - probed.length;
  const probeNotes: string[] = [];
  if (unprobed > 0) probeNotes.push(`${plural(unprobed, "more room")} with no health from Zoom ${unprobed === 1 ? "was" : "were"} not read (past the limit of ${limit} rooms read per call).`);
  // A name two rooms named in this answer share (problem rooms and unclassed rooms) carries Zoom's room id, the same
  // label the other tools use for problem rooms. Healthy rooms are never named, so a healthy twin adds nothing.
  // get_rooms_needing_attention never names unclassed rooms, so there a problem room with only an unclassed twin
  // stays bare; adding the id here is more information, never a different room.
  const named = [...problems.map(({ r }) => r), ...unclassed, ...probeFailed.map((p) => p.r)];
  const shared = (name: string) => named.filter((r) => (str(r.name) || str(r.id)).toLowerCase() === name.toLowerCase()).length > 1;
  const labelOf = (name: string, id: string) => (shared(name) && id && name !== id ? `${name} (Zoom room ${cleanName(id)})` : name);
  // One label per room, from its row in the room list (the detail's name can differ), looked up by id everywhere.
  const idOf = (r: any) => str(r.id) || str(r.room_id);
  const labels = new Map(problems.map(({ r }) => [idOf(r), labelOf(str(r.name) || idOf(r), idOf(r))]));
  for (const r of unclassed) {
    const label = labelOf(str(r.name) || idOf(r), idOf(r));
    if (!/^healthy$/i.test(str(r.health))) couldNotCheck.push(`${label}: health is "${str(r.health) || "not reported"}", so it could not be classed as healthy.`);
    else couldNotCheck.push(`${label}: status is "${str(r.status) || "not reported"}", so the room computer could not be classed as up.`);
  }
  for (const { r, why } of probeFailed) couldNotCheck.push(`${labelOf(str(r.name) || idOf(r), idOf(r))}: Zoom gives no health and ${why}.`);
  if (alertsUnread.length) couldNotCheck.push(alertsNote(alertsUnread.length));
  couldNotCheck.push(...probeNotes);
  const notDiagnosed = problems.slice(limit).map(({ r }) => labels.get(idOf(r))!);
  const patternNotes: string[] = [];
  const patterns = findPatterns(diagnoses, patternNotes);
  couldNotCheck.push(...patternNotes);

  // A room's place (Muse assignment, 12/10): its profile's building and floor when read, else the room list's location
  // code named from Zoom's location list (shared namer), else null. Never a guess.
  // Control characters out but never cut (a cut place could read as another); a profile place that differs from the
  // room list's place says both (Sonnet review of 9063986).
  const flat = (t: string) => t.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  const whereOf = async (d: (typeof diagnoses)[number], r: any): Promise<string | null> => {
    const code = str(r.location_id);
    const listed = code ? flat((await places.lookup(code)).text || code) : "";
    const own = flat(d.room?.where ?? "");
    // One place inside the other (a code for the whole building, a profile with the building only) agrees: the more
    // exact one is shown (Codex review of 3b3df9f).
    const within = (inner: string, outer: string) => inner.toLowerCase().startsWith(`${outer.toLowerCase()},`);
    if (own && listed && within(own, listed)) return own;
    if (own && listed && within(listed, own)) return listed;
    if (own && listed && own.toLowerCase() !== listed.toLowerCase()) return `${own} (the room list says ${listed})`;
    return own || listed || null;
  };
  const wheres = await Promise.all(diagnoses.map((d, i) => whereOf(d, problems[i]!.r)));
  // After every place lookup, so a code named only for a triage line is covered too.
  const placeNote = places.note();
  const rows: RoomRow[] = diagnoses.map((d, i) => {
    const r = problems[i]!.r;
    const where = wheres[i]!;
    if (!d.room) return { id: str(r.id) || str(r.room_id), name: str(r.name) || str(r.id) || str(r.room_id), level: "could_not_check", findings: 0, top: null, couldNotCheck: d.couldNotCheck.length, triage: "unread", firstCheck: null, where };
    const level: FindingLevel = d.findings.some((f) => f.level === "critical") ? "critical" : "warning";
    // Offline: the room computer, a device Zoom lists offline or disconnected, or an open alert saying a device is
    // (an alert counts even when the device list could not be read; Codex review of 80080f4).
    const offlineSubjects = new Set(["Room computer offline", ...d.devices.filter((dev) => !dev.ok && OFFLINE_DEVICE.test(dev.status)).map((dev) => `${dev.name} (${dev.type}): ${dev.status}`)]);
    // Only the status part of a device finding ("Name (Type): Status") is read, never the device's name: a camera named
    // "Offline Studio" in Error is not offline (Codex review of 364a1e3). An alert finding has no such part.
    const statusPart = (subject: string) => subject.slice(subject.lastIndexOf("): ") >= 0 ? subject.lastIndexOf("): ") + 3 : 0);
    const isOffline = (f: { subject: string }) => offlineSubjects.has(f.subject) || OFFLINE_DEVICE.test(statusPart(f.subject));
    const offline = d.findings.some(isOffline) || offlineSubjects.size > 1;
    // Unread: the room's details could not be read and its only findings are the room list's health word, or it was
    // read with no finding but with parts unread. A device fault read despite a failed profile stays a fault (Codex).
    const detailsUnread = d.couldNotCheck.some((c) => /^Room details:/.test(c));
    const onlyListHealth = d.findings.every((f) => /^Health is /.test(f.subject));
    const triage = offline ? "offline" : (detailsUnread && onlyListHealth) || (!d.findings.length && d.couldNotCheck.length) ? "unread" : "faulted";
    // An offline room is checked first for what is offline, never for another finding that sorts ahead of it (Sonnet
    // review of b6ad4f3); the room line names the same finding, so it gives one starting point (Codex review of 80080f4).
    const lead = (offline ? d.findings.find((f) => f.subject === "Room computer offline") ?? d.findings.find(isOffline) : undefined) ?? d.findings[0];
    return { id: d.room.id, name: d.room.name, level, findings: d.findings.length, top: lead?.subject ?? null, couldNotCheck: d.couldNotCheck.length, triage, firstCheck: lead?.check ?? null, where };
  });
  // Which diagnoses could not be read, by the same triage the outcome line counts, taken before the rows are sorted, so
  // the headline and the counts line never disagree (Muse assignment, 12/16).
  const unreadDiagnoses = new Set(diagnoses.filter((_, i) => rows[i]!.triage === "unread"));
  // Of those, a room whose device list was read still feeds the shared-cause patterns (its devices' models and firmware),
  // so it is partly included, never said to be left out (Codex review of 8d3a4d9, Muse assignment 12/16).
  // Only a room whose details failed: one unread for another reason (alerts, say) had its details read, so the sentence
  // "its details could not be read" would be false there (Sonnet review).
  const devicesRead = (d: RoomDiagnosis) => !!d.room && d.couldNotCheck.some((c) => /^Room details:/.test(c)) && !d.couldNotCheck.some((c) => /^Devices:/.test(c));
  const partlyIncluded = [...unreadDiagnoses].filter(devicesRead).length;
  // Triage order (Muse assignment, 12/9): offline first, then faults, then unread; ties keep the order above (offline
  // room computers first). Array sort is stable.
  const TRIAGE_RANK = { offline: 0, faulted: 1, unread: 2 } as const;
  // Within a group, critical before warning by the room's own reading, not the list's health word (Codex, 80080f4).
  const LEVEL_RANK = { critical: 0, warning: 1, could_not_check: 2 } as const;
  // A room whose computer is offline goes before others at its level (Codex review of 364a1e3).
  const computerDown = (r: RoomRow) => Number(r.top !== "Room computer offline");
  // Each row's id in the room list, kept before sorting (repeat problems are keyed by it).
  const listIdOf = new Map(rows.map((row, i) => [row, idOf(problems[i]!.r)]));
  // Repeat problems (Muse assignment, 12/10): a room the saved checks (what_changed saves one per run) showed with a
  // problem in each of the last REPEAT_MIN or more. Fewer saved checks: said too short, never guessed.
  let history: RoomsDiagnosis["history"];
  let historyLine: string | null = null;
  const H = opts.history;
  if (H && "error" in H) {
    history = { checks: 0, note: H.error };
    historyLine = `Repeat problems: not checked; the saved checks could not be read (${H.error}).`;
  } else if (H) {
    // Every saved check counts, and a room missing from any of them ends its streak, even from a partly read list: a
    // streak is never bridged across a check that did not show the problem (Codex review of 2b58038).
    const checks = H.checks;
    // Problem age (Muse assignment, 12/10): each room's streak of saved checks in a row, newest first, by its room-list
    // id (never the profile's; Sonnet review). A room in none of them gets no age claim.
    for (const row of rows) {
      const id = listIdOf.get(row) ?? "";
      let n = 0;
      for (let i = checks.length - 1; i >= 0 && id && checks[i]!.problems.includes(id); i--) n++;
      if (n) {
        row.streak = n;
        row.streakSince = checks[checks.length - n]!.at;
        // The kind only when every check in the streak recorded one; a save from before kinds claims none.
        // An unknown kind word (a later version, a hand edit) is no kind recorded, never a reason to drop the file.
        const kinds = checks.slice(checks.length - n).map((c) => (c.kinds && Object.hasOwn(c.kinds, id) ? c.kinds[id] : undefined));
        if (kinds.every((k) => k && Object.hasOwn(PROBLEM_KIND_WORDS, k))) row.streakKind = new Set(kinds).size === 1 ? kinds[0]! : "varied";
      }
      if (n >= REPEAT_MIN) {
        row.repeat = n;
        row.repeatSpan = { from: checks[checks.length - n]!.at, to: checks[checks.length - 1]!.at };
      }
    }
    if (checks.length < REPEAT_MIN) {
      const note = `only ${plural(checks.length, "saved check")}; ${REPEAT_MIN} are needed (each what_changed run that saves adds one)`;
      history = { checks: checks.length, note };
      historyLine = `Repeat problems: not checked; ${note}.`;
    } else {
      history = { checks: checks.length, note: null };
      const flagged = rows.filter((r) => r.repeat).length;
      historyLine = flagged
        ? `Repeat problems: ${plural(flagged, "room")} had a problem in each of the last ${REPEAT_MIN} or more saved checks (marked below).`
        : `Repeat problems: none of these rooms had a problem in each of the last ${REPEAT_MIN} saved checks.`;
    }
  }
  // When the newest saved check ran, so a days-old save is never read as live (Sonnet review of 58af3b4).
  if (H && !("error" in H) && H.checks.length && historyLine) {
    const last = ago(H.checks[H.checks.length - 1]!.at, now);
    if (last) historyLine += ` The newest saved check ran ${last} ago.`;
  }
  // Within a severity group (triage group, level, room computer first), the longer-running problem first (12/10); rooms
  // with no streak keep their order (stable sort).
  rows.sort((a, b) => TRIAGE_RANK[a.triage] - TRIAGE_RANK[b.triage] || LEVEL_RANK[a.level] - LEVEL_RANK[b.level] || computerDown(a) - computerDown(b) || (b.streak ?? 0) - (a.streak ?? 0));
  diagnoses.forEach((d, i) => {
    // By the room's row in the list, not the detail's id, which Zoom could give differently.
    const label = labels.get(idOf(problems[i]!.r)) ?? d.room?.name ?? "A room";
    if (d.couldNotCheck.length) couldNotCheck.push(...d.couldNotCheck.map((c) => `${label}: ${c}`));
  });

  // Rooms the patterns did not see: past the limit, or not read at all.
  const unread = unreadDiagnoses.size - partlyIncluded;
  const unseen = notDiagnosed.length + unread;
  const caveat = unseen ? ` ${plural(unseen, "problem room")} could not be included (${[notDiagnosed.length ? `${notDiagnosed.length} past the limit` : "", unread ? `${unread} could not be read` : ""].filter(Boolean).join(", ")}), so a shared cause involving ${unseen === 1 ? "it" : "them"} would not show here.` : "";
  const partlyIncludedNote = partlyIncluded ? ` ${partlyIncluded === 1 ? "1 problem room was" : `${partlyIncluded} problem rooms were`} partly included: ${partlyIncluded === 1 ? "its" : "their"} details could not be read, but ${partlyIncluded === 1 ? "its" : "their"} devices were.` : "";

  // Problem rooms read but whose devices could not be (Codex review, 11/24): a shared device cause could hide there, so
  // the summary never calls each problem local without saying so.
  // A room that could not be read is already named in the caveat, so it is not counted here again (Muse assignment, 12/16).
  const partly = diagnoses.filter((d) => d.room && !unreadDiagnoses.has(d) && d.couldNotCheck.some((c) => /^Devices:/.test(c))).length;
  // One neutral sentence, true whatever causes were found: classifying causes as device or not kept misreading edge
  // cases (Codex and Sonnet, 11/27 to 11/30).
  const partlyNote = partly ? ` ${partly === 1 ? "1 problem room's devices" : `${partly} problem rooms' devices`} could not be read, so shared device causes here may leave out ${partly === 1 ? "that room" : "those rooms"} or be missed entirely.` : "";
  // Offline rooms with no known place cannot be grouped into an outage (Codex review, 11/27), so two or more never
  // read as "each problem looks local".
  // One placeless offline room beside another offline room could be on its floor, so it counts too (Codex, 11/30).
  const offlineRead = diagnoses.filter((d) => d.room && d.findings.some((f) => f.subject === "Room computer offline"));
  const placeless = offlineRead.filter((d) => !d.room!.placeKey).length;
  const placelessNote = placeless && offlineRead.length > 1 ? ` ${placeless === 1 ? "1 offline room has" : `${placeless} offline rooms have`} no full location (building and floor, or a Zoom location code), so a shared outage involving ${placeless === 1 ? "it" : "them"} would not show here.` : "";
  const allClear = rooms.length > 0 && problems.length === 0 && couldNotCheck.length === 0;
  const devicesClear = !allClear && rooms.length > 0 && problems.length === 0 && alertsUnread.length > 0 && couldNotCheck.length === 1 && rooms.every((r) => UP_STATUS.test(str(r.status)));
  const lines: string[] = [];
  let outcomes: RoomsDiagnosis["outcomes"];
  if (rooms.length === 0) lines.push(`The account has no rooms to diagnose${couldNotCheck.length ? " that could be read" : ""}. This is not an all-clear: there is nothing to check.`);
  else if (allClear) lines.push(rooms.length === 1 ? "The 1 room is healthy and not offline." : `All ${rooms.length} rooms are healthy and none is offline.`);
  else if (devicesClear) lines.push(devicesClearLine(rooms.length, alertsUnread.length, rooms.filter((r) => str(r.health)).length));
  else if (problems.length === 0) lines.push("No room reports a problem, but not everything could be read, so this is not an all-clear.");
  else {
    const head = `${problems.length} of ${plural(rooms.length, "room")} ${problems.length === 1 ? "needs" : "need"} attention.`;
    const among = unseen || partlyIncluded ? `among the ${plural(diagnoses.length - unread, "room")} diagnosed` : "across the rooms";
    lines.push(
      `${head} ${
        patterns.length
          ? `${plural(patterns.length, "shared cause")} found ${among}; start with: ${patterns[0]!.title}.`
          // Rooms past the limit or unread could share a cause with the rest, so "looks local" is never said (follow-up, 12/2).
          // Rooms with no health that went unread (past the limit or a failed probe) could share it too (Codex, 0ce4755).
          // Anything not read (a list entry, a page, a room's health, alerts, details) could hide a shared cause, so
          // "looks local" is said only when everything was read (Codex review of b47518f).
          : partly || partlyIncluded || placelessNote || unseen || unprobed > 0 || probeFailed.length > 0 || listPartial || couldNotCheck.length > 0
            ? `No shared cause found ${among} in what could be read, so work down the list.`
            : `No shared cause ${among}: each problem looks local, so work down the list.`
      }${caveat}${partlyIncludedNote}${partlyNote}${placelessNote}`,
    );
    // The outcome counts (Muse assignment, 12/15), in the words the per-room list uses: a room that could not be read
    // (its whole diagnosis, or all but the room list's health word) is counted apart, never as critical, warning or fine.
    // Problem rooms past the limit are said as not diagnosed. Second line, so the headline and the card read as before.
    // A room read with some parts unread did not finish either: counted apart as partly read, its level so far said
    // in the per-room list (Sonnet review of 9b49844).
    const unreadRows = rows.filter((r) => r.triage === "unread").length;
    const partRead = (r: RoomRow) => r.triage !== "unread" && r.couldNotCheck > 0;
    const done = (r: RoomRow, level: string) => r.triage !== "unread" && !partRead(r) && r.level === level;
    outcomes = { diagnosed: rows.length, critical: rows.filter((r) => done(r, "critical")).length, warning: rows.filter((r) => done(r, "warning")).length, partlyRead: rows.filter(partRead).length, couldNotBeRead: unreadRows, notDiagnosed: notDiagnosed.length };
    if (rows.length) {
      const parts = [outcomes.critical && `${outcomes.critical} critical`, outcomes.warning && `${outcomes.warning} warning`, outcomes.partlyRead && `${outcomes.partlyRead} partly read`, outcomes.couldNotBeRead && `${outcomes.couldNotBeRead} could not be read`].filter(Boolean).join(", ");
      lines.push(`Diagnosed: ${plural(rows.length, "room")} (${parts})${notDiagnosed.length ? `; ${plural(notDiagnosed.length, "more problem room")} not diagnosed` : ""}.`);
    }
    if (patterns.length) {
      lines.push("", "Shared causes, worst first:");
      patterns.forEach((p, i) => lines.push(`${i + 1}. [${p.level}] ${p.title}`, ...p.evidence.map((e) => `   - ${e}`), `   Check: ${p.check}`));
    }
    if (historyLine) lines.push("", historyLine);
    function kindWords(r: RoomRow) {
      if (!r.streakKind) return "";
      // Said as what the room list showed, so it never reads as the row's device findings (Sonnet review of 432bcba).
      if (r.streakKind === "varied") return ", the room list's problem varied";
      return `, the room list showed ${PROBLEM_KIND_WORDS[r.streakKind]}${r.streak === 1 ? "" : " each time"}`;
    }
    function sinceWords(at: string) {
      const a = ago(at, now);
      // First SEEN in a saved check, not when it started (Sonnet review of 58af3b4).
      return a ? ` (first seen ${a} ago)` : "";
    }
    function spanWords(sp: { from: string; to: string }) {
      const a = ago(sp.from, now);
      const b = ago(sp.to, now);
      return a && b ? ` (from ${a} ago to ${b} ago)` : "";
    }
    lines.push("", "Per room, worst first (diagnose_room with its id for the full answer):");
    const HEAD = { offline: "Offline (the room computer or a device):", faulted: "Other faults:", unread: "Could not be read:" } as const;
    let group: RoomRow["triage"] | null = null;
    for (const row of rows) {
      if (row.triage !== group) lines.push(HEAD[(group = row.triage)]);
      lines.push(`- ${flat(row.name)}, ${row.where ?? "location not reported"} (id ${row.id}): ${row.level === "could_not_check" ? "could not be read" : `${row.level}, ${plural(row.findings, "finding")}${row.top ? `; first: ${row.top}` : ""}`}${row.level !== "could_not_check" && row.couldNotCheck ? `; ${plural(row.couldNotCheck, "part")} could not be read` : ""}${row.firstCheck ? `; check first: ${row.firstCheck}` : ""}${row.repeat ? `; repeat problem: a problem in each of the last ${row.repeat} saved checks${spanWords(row.repeatSpan!)}${kindWords(row)}` : row.streak ? `; a problem in the last ${row.streak === 1 ? "saved check" : `${row.streak} saved checks`}${sinceWords(row.streakSince!)}${kindWords(row)}` : ""}`);
    }
    // Healthy rooms as a count, not a list (Muse, 12/9): rooms Zoom reports no problem for, minus those it could not class.
    // Rooms that could not be fully read (a failed probe, no alerts list) are named under "Could not check", never counted
    // here (Sonnet review of b6ad4f3); with a partial room list the count is a floor.
    const quietRooms = rooms.length - problems.length - unclassed.length - probeFailed.length - alertsUnread.length;
    if (quietRooms > 0) lines.push(`${listPartial ? "At least " : ""}${quietRooms} other ${quietRooms === 1 ? "room reports" : "rooms report"} no problem (not listed)${listPartial ? "; Zoom has more rooms than were read" : ""}.`);
    if (notDiagnosed.length) lines.push(`${plural(notDiagnosed.length, "more problem room")} not diagnosed in this call: ${names(notDiagnosed, 10)}.`);
  }
  if (couldNotCheck.length) lines.push("", "Could not check:", ...couldNotCheck.map((c) => `- ${c}`));
  if (placeNote) lines.push("", placeNote);
  return { summary: lines.join("\n"), view: "rooms-diagnosis", total: rooms.length, needAttention: problems.length, patterns, rooms: rows, notDiagnosed, couldNotCheck, allClear, devicesClear, placeNote, ...(history ? { history } : {}), ...(outcomes ? { outcomes } : {}) };
};
