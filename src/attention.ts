// "Which rooms need attention right now?" (2026-11-17). The other tools return raw Zoom data; this one rolls the account
// up: problem rooms worst first, each with its open issues, the devices that are not online, whether a meeting is running
// in it right now, and a plain next step. Read-only: it only calls listRooms, getRoom and getRoomDevices, plus listLocations to name a place
// Zoom gives only as a location code. Anything it
// could not read is listed apart, and it never reports all clear while something could not be read.
import { alertsNote, devicesClearLine } from "./all-clear.ts";
import { listIsPartial, type ZoomRoomsClient } from "./client.ts";
import { PlaceNamer } from "./locations.ts";
import { allocateMoveTo, cleanName, sizeWords, freeRoomsIn, lookUpFits, readCapacity, type RoomFit } from "./move-to.ts";
import { ago } from "./ago.ts";
import { deviceName } from "./device-fields.ts";
import { PROBLEM_KIND_WORDS, streakOf, streakWords, type SavedChecks } from "./streak.ts";

/** A room computer that is up (same rule as diagnose.ts; kept here so the two modules do not import each other). */
const UP_STATUS = /^(available|online|in ?meeting|idle|connected)$/i;

export type Level = "critical" | "warning";

export interface RoomIssue {
  issue: string;
  severity: string;
  since: string | null;
  /** How long it has been open ("about 3 h"), when `since` is a readable past time. Attention list only. */
  age?: string | null;
}

export interface AttentionRoom {
  id: string;
  name: string;
  level: Level;
  status: string;
  health: string;
  where: string | null;
  inMeeting: boolean;
  lastOnline: string | null;
  issues: RoomIssue[];
  /** Devices whose status is not Online or Connected, e.g. "Logitech Rally (Camera): Disconnected". */
  devices: string[];
  next: string;
  /** For a room in a meeting: up to three rooms in the same Zoom location that are free and healthy now, its own
   * pick first; no two meetings are given the same first room (see move-to.ts). */
  moveTo: { id: string; name: string }[];
  /** When every free room nearby was already suggested for a worse room above: which rooms, and for whom. */
  moveToNote: string | null;
  /** The seats of the first suggested room (moveTo[0]) from Zoom's room profile. This list has no meeting size, so the
   * fit is always "not_compared"; diagnose_room compares when given one. Null when nothing is suggested. */
  moveToSize: RoomFit | null;
  /** This room's own seats from its Zoom profile (basic.capacity), or null. */
  seats: number | null;
  /** Problem streak (Muse assignment, 12/11): saved checks in a row, newest first, in which the room list showed this
   *  room with a problem, and when the first of them ran. Absent when no saved check shows it, or none could be read. */
  streak?: number;
  streakSince?: string;
  /** One kind ("offline", "critical", "warning") when every check in the streak recorded the same, "varied" when they
   *  differ; absent when any check in it recorded no kind (saves from before 12/10). */
  streakKind?: string;
  /** The streak in the text answer's words, so the card shows it as sent (Codex review of ea2b124). */
  streakText?: string;
}

export interface Attention {
  summary: string;
  total: number;
  needAttention: number;
  counts: Record<Level, number>;
  rooms: AttentionRoom[];
  /** Problem rooms past the detail limit: counted and named, not read in detail. */
  notReadInDetail: string[];
  couldNotCheck: string[];
  allClear: boolean;
  /** Every room up and every device read online; the only gap is that Zoom's room profile gave no alerts for some rooms. */
  devicesClear: boolean;
  /** Why any place shows a Zoom location code instead of a name, or null. Never affects allClear. */
  placeNote: string | null;
  /** Problem streaks (12/11): how many saved checks were looked at, or why none could be. Absent when not asked. */
  history?: { checks: number; note: string | null };
}

/** Problem rooms read in detail per call; the rest are still counted and named. */
export const DETAIL_LIMIT = 15;

// An object (a malformed id) reads as blank, never String() on it, which can throw (Codex review, 11/30).
const str = (v: unknown): string => (typeof v === "string" ? v : v == null || typeof v === "object" ? "" : String(v));
/** A row's Zoom id: `id`, or `room_id` when `id` is blank, as the dedupe reads it (Codex review, 11/30). */
const rowId = (r: any): string => str(r.id).trim() || str(r.room_id).trim();
const arr = (v: unknown): any[] => (Array.isArray(v) ? v : []);
const roomsOf = (data: unknown): any[] => (Array.isArray(data) ? data : arr((data as any)?.rooms));
const OK_DEVICE = /^(online|connected|available|in ?use)$/i;

export const levelOf = (room: any): Level | null => {
  const health = str(room.health).toLowerCase();
  const status = str(room.status).toLowerCase();
  if (health === "critical" || status === "offline") return "critical";
  if (health === "warning") return "warning";
  return null;
};

/** Plain next step from the open issue and device text. The most specific rule wins. */
export const nextStep = (room: Pick<AttentionRoom, "status" | "issues" | "devices" | "lastOnline">, now?: number): string => {
  // An offline room computer comes first: nothing else in the room can be checked until it is back.
  const offline = room.status.toLowerCase() === "offline";
  const specific = deviceStep(room);
  // How long, by diagnose_room's rule; no age when the time is unreadable or later than now.
  const gone = now === undefined ? null : ago(room.lastOnline, now);
  if (offline)
    return `The room computer is offline${room.lastOnline ? ` (last online ${room.lastOnline}${gone ? `, ${gone} ago` : ""})` : ""}: check its power and network, then restart Zoom Rooms.${specific ? ` Then: ${specific}` : ""}`;
  return specific ?? "Open the room in the Zoom admin portal and read its full alert.";
};

export const deviceStep = (room: Pick<AttentionRoom, "issues" | "devices">): string | null => {
  const text = [...room.issues.map((i) => i.issue), ...room.devices].join(" ").toLowerCase();
  if (/camera/.test(text) && /disconnect|offline|not detected/.test(text))
    return "Reseat the camera's USB (or network) cable at the room computer, then restart the Zoom Rooms app.";
  if (/(mic|microphone)/.test(text) && /offline|disconnect/.test(text)) return "Check the microphone's network or PoE port, then confirm it is selected in the room's Zoom Rooms settings.";
  if (/(speaker|audio)/.test(text) && /offline|disconnect/.test(text)) return "Check the speaker's cable and power, then reselect it in the room's audio settings.";
  if (/cpu|memory|overload|slow/.test(text)) return "Restart the controller. If it comes back, check for a firmware or Zoom Rooms update.";
  if (/display|hdmi|screen/.test(text) && /offline|disconnect|no signal/.test(text)) return "Check the display's power and HDMI, and that it is on the right input.";
  if (/controller|touch/.test(text) && /offline|disconnect/.test(text)) return "Check the controller's network cable or Wi-Fi, then re-pair it with the room.";
  if (/firmware|update/.test(text)) return "Update the device firmware from the Zoom admin portal.";
  return null;
};

export const roomsNeedingAttention = async (client: ZoomRoomsClient, limit = DETAIL_LIMIT, now = Date.now(), opts: { history?: SavedChecks; place?: ((label: string) => "here" | "maybe" | "elsewhere") | null } = {}): Promise<Attention> => {
  const couldNotCheck: string[] = [];
  let rooms: any[];
  try {
    const list = await client.listRooms();
    rooms = roomsOf(list);
    if (listIsPartial(list)) couldNotCheck.push("Room list: Zoom has more pages of rooms than were read.");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { summary: `Could not read the room list: ${reason}`, total: 0, needAttention: 0, counts: { critical: 0, warning: 0 }, rooms: [], notReadInDetail: [], couldNotCheck: [`Room list: ${reason}`], allClear: false, devicesClear: false, placeNote: null };
  }

  // One room listed twice (on two pages) is one room, never counted twice; its worse row is kept, like diagnose_rooms
  // (Codex review, 11/27).
  {
    // A row that is not an object can't be read: noted and skipped, never a crash (Sonnet review, 11/27).
    const bad = rooms.filter((r) => !r || typeof r !== "object" || Array.isArray(r)).length;
    if (bad) couldNotCheck.push(`Room list: ${bad === 1 ? "1 row" : `${bad} rows`} could not be read and ${bad === 1 ? "was" : "were"} skipped.`);
    rooms = rooms.filter((r) => r && typeof r === "object" && !Array.isArray(r));
    const rank = (r: any) => (levelOf(r) === "critical" ? 2 : levelOf(r) === "warning" ? 1 : 0);
    const kept = new Map<string, number>();
    const deduped: any[] = [];
    for (const r of rooms) {
      const id = rowId(r);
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
  }

  const unknownHealth = rooms.filter((r) => !levelOf(r) && !/^healthy$/i.test(str(r.health)));

  // Streaks by the room list's own id, read before the detail cut so the longest-running problems are read in detail
  // (Codex review of ea2b124).
  const H = opts.history;
  const savedChecks = H && !("error" in H) ? H.checks : [];
  // Each row's streak worked out once, not inside the sort (Codex review of 061fbe9: 15,000 rooms took seconds).
  const streakCache = new Map<any, number>();
  const streakFor = (r: any) => {
    let n = streakCache.get(r);
    if (n === undefined) streakCache.set(r, (n = savedChecks.length ? streakOf(savedChecks, str(r.id).trim())?.streak ?? 0 : 0));
    return n;
  };
  const problems = rooms
    .map((r) => ({ r, level: levelOf(r) }))
    .filter((x): x is { r: any; level: Level } => x.level !== null)
    .sort((a, b) => (a.level === b.level ? Number(str(b.r.status).toLowerCase() === "offline") - Number(str(a.r.status).toLowerCase() === "offline") || streakFor(b.r) - streakFor(a.r) : a.level === "critical" ? -1 : 1));

  const places = new PlaceNamer(client);
  // With a place (Muse assignment, 12/15): the rooms Zoom's room-list location code puts there are read in detail first,
  // then rooms whose code could be there (none, unnamed, or coarser), and rooms coded to a different building or floor
  // last, so a place's problem rooms are not cut by the detail limit when other places' rooms rank worse. Only the read
  // order changes: the place answer still goes by each room's own detail, and an unread room is never claimed to be
  // elsewhere, since its detail could say otherwise (Sonnet review of 84eb80f). With no place, nothing moves.
  const side = new Map<any, number>();
  if (opts.place) {
    const match = opts.place;
    const rank = { here: 0, maybe: 1, elsewhere: 2 } as const;
    const byCode = new Map<string, number>();
    for (const r of rooms) {
      const code = str(r.location_id);
      if (!byCode.has(code)) {
        const label = await places.peek(code);
        byCode.set(code, label === null ? 1 : rank[match(label)]);
      }
      side.set(r, byCode.get(code)!);
    }
    problems.sort((a, b) => side.get(a.r)! - side.get(b.r)!);
  }
  // How each room's own reads went, for the no-health rooms read below.
  const readOk = new Map<string, { clean: boolean; noAlerts: boolean }>();
  // Each detailed room's own `id` in the room list, the key what_changed saves problem rooms by (never room_id).
  const listIds = new Map<AttentionRoom, string>();
  const readOne = async ({ r, level }: { r: any; level: Level }): Promise<AttentionRoom> => {
      const id = rowId(r);
      const name = str(r.name) || id;
      let detail: any = null;
      let devices: any[] = [];
      // No usable Zoom id: nothing is requested with a blank one; said instead (Codex review, 11/30).
      if (!id) couldNotCheck.push(`${name || "A room with no name"}: no usable Zoom id, so its details and devices could not be read`);
      else {
        try {
          detail = await client.getRoom(id);
        } catch (error) {
          couldNotCheck.push(`${name} details: ${error instanceof Error ? error.message : String(error)}`);
        }
        try {
          devices = arr(((await client.getRoomDevices(id)) as any)?.devices);
        } catch (error) {
          couldNotCheck.push(`${name} devices: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      const loc = detail?.location;
      const fromDetail = loc && typeof loc === "object" ? [str(loc.building), str(loc.floor)].filter(Boolean).join(", ") : typeof loc === "string" ? str(loc) : "";
      // A location code gets its name from Zoom's location tree (read once per call, only when needed).
      // Zoom's documented profile keeps the code under `basic`, read the same way as diagnose_room (Sonnet review, 11/27).
      const profileCode = str(detail?.location_id) || (detail && typeof detail.basic === "object" && detail.basic ? str(detail.basic.location_id) : "");
      const code = profileCode || str(r.location_id);
      const where = fromDetail || (code ? await places.name(code) : null);
      readOk.set(id, {
        // The profile's own status and health count too (Sonnet review, 11/26): a list row can lag behind it.
        clean:
          !!detail &&
          typeof detail === "object" &&
          devices.length > 0 &&
          (detail.issues == null || Array.isArray(detail.issues)) &&
          // An issue row that could not be read is a gap, never part of an all-clear (Codex review of 5a15922).
          !arr(detail.issues).some((i) => !i || typeof i !== "object" || Array.isArray(i)) &&
          (!str(detail.status) || UP_STATUS.test(str(detail.status))) &&
          (!str(detail.health) || /^healthy$/i.test(str(detail.health))),
        // `issues: null` is no list either, never "no alerts" (Codex review, 11/27).
        noAlerts: !!detail && typeof detail === "object" && (!("issues" in detail) || detail.issues === null),
      });
      // An issue row that is not an object is skipped and said, never a crash of the whole list (Codex reviews of cfdeb11
      // and 5a15922).
      const badIssues = arr(detail?.issues).filter((i) => !i || typeof i !== "object" || Array.isArray(i)).length;
      if (badIssues) couldNotCheck.push(`${name} open issues: ${badIssues === 1 ? "1 issue row" : `${badIssues} issue rows`} could not be read and ${badIssues === 1 ? "was" : "were"} skipped.`);
      // A resolved or closed issue is not open, as diagnose_room and what_changed read it (1/1, follow-up MEDIUM).
      const issues: RoomIssue[] = arr(detail?.issues).filter((i) => i && typeof i === "object" && !Array.isArray(i) && !/^(resolved|closed|cleared|fixed)$/i.test(str((i as any).status).trim())).map((i: any) => ({ issue: str(i.issue ?? i.description ?? i.name), severity: str(i.severity), since: i.since ? str(i.since) : null, age: i.since ? ago(str(i.since), now) : null }));
      const bad = devices.filter((d) => !OK_DEVICE.test(str(d.status))).map((d) => `${deviceName(d) || "Device"} (${str(d.device_type) || "device"}): ${str(d.status) || "no status"}`);
      const base = { status: str(r.status), issues, devices: bad, lastOnline: detail?.last_online ? str(detail.last_online) : null };
      // Exactly "In Meeting" (any case or spacing): "Not in meeting" is not a meeting.
      const inMeeting = /^\s*in ?meeting\s*$/i.test(str(r.status));
      // Where the meeting can go, from the room list already read (no extra Zoom call).
      const candidates = inMeeting
        ? freeRoomsIn(rooms, new Set([id, str(r.room_id), str(detail?.room_id)].filter(Boolean)), new Set([profileCode, str(r.location_id)].filter(Boolean)))
        : [];
      const room: AttentionRoom = { id, name, level, health: str(r.health), where, inMeeting, ...base, next: nextStep(base, now), moveTo: candidates, moveToNote: null, moveToSize: null as RoomFit | null, seats: readCapacity(detail) };
      listIds.set(room, str(r.id).trim());
      return room;
  };
  const detailed = await Promise.all(problems.slice(0, limit).map(readOne));
  // Zoom's documented room list has no health field (Codex review, 11/25): an up room with none could still have a
  // device down or an open issue, so it is read too, with whatever room is left under the limit.
  const quiet = rooms.filter((r) => !levelOf(r) && !str(r.health) && UP_STATUS.test(str(r.status)) && rowId(r));
  if (opts.place) quiet.sort((a, b) => side.get(a)! - side.get(b)!);
  const spare = Math.max(0, limit - detailed.length);
  let alertsUnread = 0;
  for (const room of await Promise.all(quiet.slice(0, spare).map((r) => readOne({ r, level: "warning" })))) {
    if (!room.devices.length && !room.issues.length) {
      // Read cleanly with every device online: its health comes from that reading (11/26: allClear was never true on
      // a real account). A profile without alerts is named once below; a failed read keeps it unclassed.
      const how = readOk.get(room.id);
      const q = quiet.find((x) => rowId(x) === room.id);
      if (how?.clean && q && unknownHealth.includes(q)) {
        unknownHealth.splice(unknownHealth.indexOf(q), 1);
        if (how.noAlerts) alertsUnread++;
      }
      continue;
    }
    if (room.issues.some((i) => /^critical$/i.test(i.severity))) room.level = "critical";
    const r = quiet.find((q) => rowId(q) === room.id)!;
    problems.push({ r, level: room.level });
    detailed.push(room);
    if (unknownHealth.includes(r)) unknownHealth.splice(unknownHealth.indexOf(r), 1);
  }
  if (quiet.length > spare) couldNotCheck.push(`${quiet.length - spare} more ${quiet.length - spare === 1 ? "room" : "rooms"} with no health from Zoom ${quiet.length - spare === 1 ? "was" : "were"} not read (past the limit of ${limit} rooms read per call).`);
  if (alertsUnread) couldNotCheck.push(alertsNote(alertsUnread));
  for (const r of unknownHealth) couldNotCheck.push(`${str(r.name) || rowId(r)}: health is "${str(r.health) || "not reported"}", so it could not be classed as healthy.`);
  // Problem streaks (Muse assignment, 12/11), by the same saved checks and rule as diagnose_rooms: keyed by the room
  // list's own id, as what_changed saves it. A room no saved check shows gets no streak claim.
  let history: Attention["history"];
  let historyLine: string | null = null;
  if (H && "error" in H) {
    history = { checks: 0, note: H.error };
    historyLine = `Problem streaks: not shown; the saved checks could not be read (${H.error}).`;
  } else if (H && H.checks.length) {
    history = { checks: H.checks.length, note: null };
    for (const room of detailed) {
      const s = streakOf(H.checks, listIds.get(room) ?? "");
      if (!s) continue;
      room.streak = s.streak;
      room.streakSince = s.since;
      if (s.kind) room.streakKind = s.kind;
    }
    const last = ago(H.checks[H.checks.length - 1]!.at, now);
    historyLine = `Problem streaks: from the last ${H.checks.length === 1 ? "saved check" : `${H.checks.length} saved checks`} (what_changed saves one each time it saves)${last ? `; the newest ran ${last} ago` : ""}.`;
  } else if (H) history = { checks: 0, note: null };
  // Within a level: offline first, then the longer problem streak (12/11; no streak counts as none, ties keep the order
  // below), then the oldest open issue first. A level never reorders on streak: a long-running warning never jumps a
  // critical.
  const firstSince = (room: AttentionRoom) => room.issues.map((i) => i.since ?? "~").sort()[0] ?? "~";
  detailed.sort((a, b) => (a.level === b.level ? Number(b.status.toLowerCase() === "offline") - Number(a.status.toLowerCase() === "offline") || (b.streak ?? 0) - (a.streak ?? 0) || firstSince(a).localeCompare(firstSince(b)) : a.level === "critical" ? -1 : 1));
  // Several meetings in the same place: each gets a different free room, worst room first (same order as the list).
  // A room this answer lists as needing attention is never a room to move to (1/1, follow-up MEDIUM).
  // Every room needing attention counts, those past the detail limit too (Sonnet review of 5b21d04).
  const listed = new Set([...detailed.map((room) => room.id), ...problems.flatMap((p) => [str(p.r.id), str(p.r.room_id)])].filter(Boolean));
  for (const room of detailed) room.moveTo = room.moveTo.filter((c) => !listed.has(c.id));
  allocateMoveTo(detailed.map((room) => ({ name: room.name, candidates: room.moveTo }))).forEach((m, i) => Object.assign(detailed[i]!, m));
  // The seats of each meeting's first suggestion (one profile read each; picks never repeat across meetings).
  const picked = detailed.filter((room) => room.moveTo.length);
  (await lookUpFits(client, picked.map((room) => room.moveTo[0]!.id), null)).forEach((f, i) => (picked[i]!.moveToSize = f));

  const counts = { critical: problems.filter((p) => p.level === "critical").length, warning: problems.filter((p) => p.level === "warning").length };
  const hidden = problems.length - detailed.length;
  // A name another room in the list shares carries Zoom's room id, as what_changed labels it (Codex review of
  // 1d858a9), here and on each listed room; never an empty "Zoom room" label.
  // Counted once per call, not once per room (Codex review of 7e56a61: a large account rescanned the list per room).
  const nameCount = new Map<string, number>();
  for (const o of rooms) { const k = str(o.name).trim().toLowerCase(); nameCount.set(k, (nameCount.get(k) ?? 0) + 1); }
  const shared = (name: string) => (nameCount.get(name.trim().toLowerCase()) ?? 0) > 1;
  // Names, as other tools match them; the text below adds the id.
  const notReadInDetail = problems.slice(limit).map((p) => str(p.r.name) || rowId(p.r));
  const unreadLabels = problems.slice(limit).map((p) => {
    const nm = str(p.r.name);
    const id = rowId(p.r);
    return !nm ? id : shared(nm) && id ? `${nm} (Zoom room ${id})` : nm;
  });
  const allClear = problems.length === 0 && couldNotCheck.length === 0;
  const devicesClear = !allClear && rooms.length > 0 && problems.length === 0 && alertsUnread > 0 && couldNotCheck.length === 1 && rooms.every((r) => UP_STATUS.test(str(r.status)));
  const lines: string[] = [];
  if (allClear) lines.push(`All ${rooms.length} rooms are healthy and none is offline.`);
  else if (devicesClear) lines.push(devicesClearLine(rooms.length, alertsUnread, rooms.filter((r) => str(r.health)).length));
  else if (problems.length === 0) lines.push(`No room reports a problem, but not everything could be read, so this is not an all-clear.`);
  else {
    const parts = [counts.critical ? `${counts.critical} critical` : "", counts.warning ? `${counts.warning} warning` : ""].filter(Boolean).join(", ");
    lines.push(`${problems.length} of ${rooms.length} rooms need attention: ${parts}.`);
    detailed.forEach((room, i) => {
      // A room whose name another room in the list shares also carries Zoom's room id, the label diagnose_room uses
      // for it. Counted over the whole list, as what_changed counts, so a listed room with a healthy twin is told
      // apart too and the two tools name the same room the same way (Sonnet review of d6145c2).
      // Names compared trimmed, as what_changed trims them (Codex review of 190b2f3).
      const twin = shared(room.name) && cleanName(room.id) !== "";
      const place = [room.where, twin ? `Zoom room ${cleanName(room.id)}` : null].filter(Boolean).join(", ");
      const head = `${i + 1}. [${room.level === "critical" ? "Critical" : "Warning"}] ${room.name}${place ? ` (${place})` : ""}: ${room.status}${room.inMeeting ? `, in a meeting right now (fix after it ends${room.moveTo.length ? `, or move it to ${room.moveTo[0]!.name}${sizeWords(room)}, free now in the same Zoom location` : room.moveToNote ? `; ${room.moveToNote}` : ""})` : ""}.`;
      lines.push(head);
      if (room.streak) {
        const kind = !room.streakKind ? "" : room.streakKind === "varied" ? ", the room list's problem varied" : `, the room list showed ${PROBLEM_KIND_WORDS[room.streakKind]}${room.streak === 1 ? "" : " each time"}`;
        room.streakText = `${streakWords(room, now, savedChecks.length)}${kind}`;
        lines.push(`   Problem streak: ${room.streakText}.`);
      }
      for (const issue of room.issues) lines.push(`   Issue: ${issue.issue}${issue.since ? ` (since ${issue.since}${issue.age ? `, ${issue.age} ago` : ""})` : ""}.`);
      if (room.devices.length) lines.push(`   Devices not online: ${room.devices.join("; ")}.`);
      lines.push(`   Next: ${room.next}`);
    });
    if (hidden > 0) lines.push(`${hidden} more problem room${hidden === 1 ? "" : "s"} not read in detail: ${unreadLabels.join(", ")}.`);
    if (historyLine) lines.push(historyLine);
    lines.push("For one room's full answer, call diagnose_room with its id.");
  }
  if (couldNotCheck.length) lines.push("", "Could not check:", ...couldNotCheck.map((c) => `- ${c}`));
  const placeNote = places.note();
  if (placeNote) lines.push("", placeNote);
  return { summary: lines.join("\n"), total: rooms.length, needAttention: problems.length, counts, rooms: detailed, notReadInDetail, couldNotCheck, allClear, devicesClear, placeNote, ...(history ? { history } : {}) };
};
