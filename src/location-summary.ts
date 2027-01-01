// "How are the rooms in each building and floor doing?" (2026-12-03). rooms_by_location answers it in one reply from
// Zoom's room list alone: per Zoom location, how many rooms, how many are in a meeting, available, offline or of unknown
// status, and which have problems (offline, or Critical or Warning health), worst place first. It only reads: the room
// list, plus each free room's profile for its seats (capped), and since 12/14 each named problem room's issues and devices for
// its standing (capped at KIND_LOOKUP_TOTAL), so it stays fast on a big account. It never says "no problems" while part of the list
// could not be read, or while Zoom gives no health for some rooms (Zoom's documented room list often has none).
import { listIsPartial, type ZoomRoomsClient } from "./client.ts";
import { cleanName, FIT_LOOKUP_LIMIT, readCapacity } from "./move-to.ts";
import { findPlace, PlaceNamer } from "./locations.ts";
import { REPEAT_MIN, type CheckHistoryInput } from "./diagnose-rooms.ts";
import { ago } from "./ago.ts";
import { roomKinds } from "./problem-kinds.ts";
import { deviceName } from "./device-fields.ts";

const str = (v: unknown): string => (typeof v === "string" ? v.trim() : v == null ? "" : typeof v === "object" ? "" : String(v));
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
/** Control characters out, but never cut: a cut place name can make two places read as one (Sonnet review, 12/3). */
const tidy = (n: string) => n.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Named problem rooms whose issues and devices are read for their kind of problem (2 Zoom calls each), in all. */
export const KIND_LOOKUP_TOTAL = 30;
const OK_DEVICE = /^(online|connected|available|in ?use)$/i;

/** How many problem rooms a place names before "and N more". */
const NAMED_PROBLEMS = 3;
/** Free rooms whose seats are read per place (each is one Zoom call), and in all, so a big account stays fast. */
const SEAT_LOOKUP_PER_PLACE = FIT_LOOKUP_LIMIT;
const SEAT_LOOKUP_TOTAL = 40;
/** Most room profiles read for the every_room view's seats (Muse assignment 12/22); past that, "seats not looked up". */
export const EVERY_ROOM_SEATS = 40;

type Status = "offline" | "unknown" | "in_meeting" | "available";
type Health = "critical" | "warning" | "other" | "healthy" | "none";
/** Worse first: a room Zoom lists twice keeps its worse row, like the other tools. */
const STATUS_RANK: Record<Status, number> = { offline: 3, unknown: 2, in_meeting: 1, available: 0 };
const HEALTH_RANK: Record<Health, number> = { critical: 4, warning: 3, other: 2, healthy: 1, none: 0 };
/** How bad one row is: a reported problem (offline or Critical, then Warning) first, so a busy healthy row never outranks
 * a Critical one (Codex review of 65abedd); then status, then health. */
const rowSeverity = (r: { status: Status; health: Health }) => (r.status === "offline" || r.health === "critical" ? 2 : r.health === "warning" ? 1 : 0);
const rowRank = (r: { status: Status; health: Health }) => rowSeverity(r) * 100 + STATUS_RANK[r.status] * 10 + HEALTH_RANK[r.health];

const statusOf = (r: Record<string, unknown>): Status => {
  const s = str(r.status).toLowerCase().replace(/[\s_-]+/g, "");
  if (s === "offline") return "offline";
  if (s === "inmeeting") return "in_meeting";
  if (s === "available") return "available";
  return "unknown";
};
const healthOf = (r: Record<string, unknown>): Health => {
  const h = str(r.health).toLowerCase();
  if (!h) return "none";
  if (h === "healthy") return "healthy";
  if (h === "critical") return "critical";
  if (h === "warning") return "warning";
  // Any other word ("Unknown") is neither a confirmed problem nor healthy: shown as given, and it blocks "No problems"
  // (Codex review of d5672bd).
  return "other";
};

export interface PlaceSummary {
  /** Zoom's location code; "" for rooms with no Zoom location. */
  code: string;
  name: string;
  rooms: number;
  inMeeting: number;
  available: number;
  offline: number;
  unknownStatus: number;
  critical: number;
  warning: number;
  /** Rooms Zoom gives no health for: their problems are not known. */
  noHealth: number;
  /** Rooms with a health word other than Healthy, Warning or Critical, as "name: word". */
  otherHealth: string[];
  /** Rooms that need attention here: offline, or Warning or Critical health (the problems list's length). */
  needAttention: number;
  /** Rooms here that are not problems but whose status or health Zoom did not give (or gave as another word): never
   *  counted as fine (Muse assignment, 12/15). */
  notKnown: number;
  /** Rooms here whose status Zoom did not give (12/15, for the problems-only view): never treated as fine. */
  statusUnknown: string[];
  /** Problem rooms, worst first: offline or Critical first, then Warning. */
  problems: { id: string; name: string; text: string; standing?: string; label?: string }[];
  /** Rooms free right now: Available, and Healthy or no health from Zoom (like find_free_room). */
  freeNow: number;
  /** The largest free room with known seats (of those looked up); null when none has known seats or none is free. */
  largestFree: { id: string; name: string; seats: number; noHealth: boolean } | null;
  /** Free rooms looked up whose seats are unknown: no capacity in Zoom, a failed read, or no Zoom id. */
  freeSeatsUnknown: number;
  /** Free rooms past the lookup limit, whose seats were not read. */
  freeNotLookedUp: number;
  /** Problem rooms here with a problem in each of the last REPEAT_MIN or more saved checks (12/10); absent when the
   *  saved history could not be read or is too short. */
  repeatProblems?: number;
}

export interface LocationSummaryAnswer {
  summary: string;
  view: "locations";
  places: PlaceSummary[];
  couldNotCheck: string[];
}

interface Room {
  id: string;
  name: string;
  code: string;
  status: Status;
  health: Health;
  /** Zoom's own health word, shown as given ("Unknown" is never relabelled "warning"). */
  healthText: string;
}

export const locationSummary = async (client: ZoomRoomsClient, opts: { place?: string | null; history?: CheckHistoryInput; problemsOnly?: boolean; everyRoom?: boolean; now?: number } = {}): Promise<LocationSummaryAnswer> => {
  const couldNotCheck: string[] = [];
  let rows: Record<string, unknown>[];
  let partial = false;
  try {
    const all = (await client.listRooms()) as any;
    // A reply with no room list in it is never an empty account (Codex review of d5672bd).
    if (!Array.isArray(all) && !Array.isArray(all?.rooms)) couldNotCheck.push("Room list: Zoom's reply had no list of rooms in it, so no room could be read.");
    const raw: unknown[] = Array.isArray(all) ? all : Array.isArray(all?.rooms) ? all.rooms : [];
    // An entry with nothing to go on (no id, name, status or location) is not read as an unnamed room.
    const blank = (r: Record<string, unknown>) => !str(r.id) && !str(r.room_id) && !str(r.name) && !str(r.status) && !str(r.location_id);
    rows = raw.filter(isObj).filter((r) => !blank(r));
    if (rows.length < raw.length) couldNotCheck.push(`Room list: ${plural(raw.length - rows.length, "entry", "entries")} could not be read.`);
    if (listIsPartial(all)) {
      partial = true;
      // listIsPartial also fires on a room count higher than the rooms sent: said as either (Codex review of d5672bd).
      couldNotCheck.push("Room list: not every room was read (Zoom has more pages, or counts more rooms than it sent), so some rooms and places may be missing.");
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { summary: `Could not read the room list, so no place can be summed up: ${reason}.`, view: "locations", places: [], couldNotCheck: [`Room list: ${reason}`] };
  }
  const gaps = couldNotCheck.length > 0;

  // One building or campus only (12/3): a place by its Zoom location name or code, with every floor under it, matched
  // like find_free_room's "near". Several places by that name: ask which. None: say so, never fall back to everything.
  // `found` false: no place by that name has rooms Zoom places; the answer still checks rooms that could be anywhere.
  let scope: { name: string; codes: Set<string>; found: boolean } | null = null;
  // The location list only partly read: floors of the place may be missing, so no all-clear (Sonnet review, 12/3).
  let placeGap = false;
  // Only the location list being partly read (not unplaced rooms) earns the "some floors may be missing" wording.
  let treeGap = false;
  if (opts.place != null) {
    const squash = (t: string) => tidy(t).toLowerCase();
    const want = squash(opts.place);
    const answer = (summary: string) => ({ summary, view: "locations" as const, places: [], couldNotCheck });
    if (!want) return answer("The place is blank. Give a building, floor or campus by its Zoom location name, or ask without one for every place.");
    if (!client.listLocations) return answer("This connection cannot read Zoom's location list, so no place can be picked by name. Ask without a place for every place.");
    const codes = [...new Set(rows.map((r) => str(r.location_id)).filter(Boolean))];
    const found = await findPlace(client, (t) => squash(t) === want, codes);
    placeGap = treeGap = !!found.problem;
    if (found.problem) couldNotCheck.push(`Places: ${found.problem}, so a place by that name may be missed or incomplete.`);
    // An empty location list read fine is "no such place", not a failed read (Codex review of 90cbc50); rooms that
    // could be anywhere are still checked below (Codex review of c3b83da).
    if (!found.read && found.problem) return answer(`Zoom's location list could not be read, so "${tidy(opts.place)}" can't be found. Ask without a place for every place.`);
    // A name on several places asks which, even when some hold no room, so the wrong building is never picked (Codex
    // review of 6cbfa3c).
    if (found.places.length + found.empty.length > 1) {
      const each = [...found.places, ...found.empty].sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id)).map((p) => `${tidy(p.label)}${p.within ? ` in ${tidy(p.within)}` : ""} (location code ${tidy(p.id)})`);
      return answer(`"${tidy(opts.place)}" matches more than one place (${each.join("; ")}). Say which one by its location code.`);
    }
    scope = found.places.length
      ? { name: tidy(found.places[0]!.label), codes: new Set(found.places[0]!.codes), found: true }
      : { name: found.empty.length === 1 ? tidy(found.empty[0]!.label) || tidy(found.empty[0]!.id) : `"${tidy(opts.place)}"`, codes: new Set(), found: found.empty.length > 0 };
  }

  // One room per Zoom id (its worse row); a room with no id is its own room.
  const rooms = new Map<string, Room>();
  const moved = new Map<string, Set<string>>();
  const codeRank = new Map<string, number>();
  /** Every location code any row gives a room ("" for a row with none). */
  const allCodes = new Map<string, Set<string>>();
  rows.forEach((r, i) => {
    const id = str(r.id) || str(r.room_id);
    const key = id || `\u0000no-id-${i}`;
    (allCodes.get(key) ?? allCodes.set(key, new Set()).get(key)!).add(str(r.location_id));
    const next: Room = { id, name: cleanName(str(r.name)) || cleanName(id) || "Unnamed room", code: str(r.location_id), status: statusOf(r), health: healthOf(r), healthText: tidy(str(r.health)).toLowerCase().slice(0, 40) };
    const seen = rooms.get(key);
    if (!seen) {
      codeRank.set(key, next.code ? rowRank(next) : -1);
      return void rooms.set(key, next);
    }
    // Two rows for one room in two different places: counted once, in the place of its worse row, with the room's worst
    // status and health from any row. Its problem line names the other places, both places are said, and neither reads
    // "No problems" (Codex and Sonnet reviews, 12/3).
    if (seen.code && next.code && next.code !== seen.code) (moved.get(key) ?? moved.set(key, new Set([seen.code])).get(key)!).add(next.code);
    // A row with no location never moves a room off the floor another row gives it.
    if (!seen.code || (next.code && rowRank(next) > codeRank.get(key)!)) {
      if (next.code) codeRank.set(key, rowRank(next));
      seen.code = next.code || seen.code;
    }
    if (STATUS_RANK[next.status] > STATUS_RANK[seen.status]) seen.status = next.status;
    if (HEALTH_RANK[next.health] > HEALTH_RANK[seen.health]) {
      seen.health = next.health;
      seen.healthText = next.healthText;
    }
  });

  const namer = new PlaceNamer(client);
  // Every place a room is listed in is named from Zoom's location list, even one left with no rooms (Sonnet, 12/3).
  const placeLabel = new Map<string, string>();
  for (const codes of moved.values()) for (const c of codes) if (!placeLabel.has(c)) placeLabel.set(c, c ? tidy(await namer.name(c)) || tidy(c) : "no Zoom location");
  /** Each problem line's other places, closed once place labels are final. */
  const alsoIn = new Map<object, string[]>();
  const keyOf = new Map<Room, string>([...rooms].map(([k, r]) => [r, k]));
  const byCode = new Map<string, Room[]>();
  for (const r of rooms.values()) byCode.set(r.code, [...(byCode.get(r.code) ?? []), r]);

  const places: PlaceSummary[] = [];
  let looseRooms = 0;
  const hardCount = new Map<PlaceSummary, number>();
  /** Each place's free rooms with the label they are named by (Zoom id added for two of one name). */
  const freeOf = new Map<PlaceSummary, { room: Room; label: string }[]>();
  const softCount = new Map<PlaceSummary, number>();
  for (const [code, list] of byCode) {
    const label = code ? await namer.lookup(code) : null;
    const name = label ? tidy(label.text) || tidy(code) : "No Zoom location";
    const n = (f: (r: Room) => boolean) => list.filter(f).length;
    const severity = (r: Room) => (r.status === "offline" || r.health === "critical" ? 2 : r.health === "warning" ? 1 : 0);
    const nameCount = new Map<string, number>();
    for (const r of list) nameCount.set(r.name.toLowerCase(), (nameCount.get(r.name.toLowerCase()) ?? 0) + 1);
    const idless = new Map<string, number>();
    const problems = list
      .filter((r) => severity(r) > 0)
      .sort((a, b) => severity(b) - severity(a) || a.name.localeCompare(b.name, undefined, { numeric: true }))
      .map((r) => {
        const what = [r.status === "offline" && "offline", r.health !== "healthy" && r.health !== "none" && r.healthText].filter(Boolean).join(", ");
        // Two problem rooms with one name in the same place: add the Zoom id so they never read as one.
        const twin = (nameCount.get(r.name.toLowerCase()) ?? 0) > 1;
        // Id-less twins are numbered, so two offline "Nook"s never read the same (Codex review of d5672bd).
        const k = r.id ? 0 : (idless.set(r.name.toLowerCase(), (idless.get(r.name.toLowerCase()) ?? 0) + 1), idless.get(r.name.toLowerCase())!);
        const label = twin ? `${r.name} (${r.id ? `Zoom room ${cleanName(r.id)}` : `no Zoom id, #${k}`})` : r.name;
        const others = [...(moved.get(keyOf.get(r)!) ?? [])].filter((c) => c !== r.code);
        const problem = { id: r.id, name: r.name, label, text: `${label} (${what}` };
        alsoIn.set(problem, others);
        return problem;
      });
    const place: PlaceSummary = {
      code,
      name,
      rooms: list.length,
      inMeeting: n((r) => r.status === "in_meeting"),
      available: n((r) => r.status === "available"),
      offline: n((r) => r.status === "offline"),
      unknownStatus: n((r) => r.status === "unknown"),
      critical: n((r) => r.health === "critical"),
      warning: n((r) => r.health === "warning"),
      noHealth: n((r) => r.health === "none"),
      otherHealth: list.filter((r) => r.health === "other").map((r) => `${r.name}: ${r.healthText}`),
      needAttention: problems.length,
      notKnown: n((r) => severity(r) === 0 && (r.status === "unknown" || r.health === "none" || r.health === "other")),
      statusUnknown: list.filter((r) => severity(r) === 0 && r.status === "unknown").map((r) => r.name).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })),
      problems,
      freeNow: 0,
      largestFree: null,
      freeSeatsUnknown: 0,
      freeNotLookedUp: 0,
    };
    // Free: Available, and Healthy or no health (rows already merged worst first, so a room listed once busy is not free).
    const idlessFree = new Map<string, number>();
    const free = list
      .filter((r) => r.status === "available" && (r.health === "healthy" || r.health === "none"))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }) || a.id.localeCompare(b.id))
      .map((r) => {
        const twin = (nameCount.get(r.name.toLowerCase()) ?? 0) > 1;
        const k = r.id ? 0 : (idlessFree.set(r.name.toLowerCase(), (idlessFree.get(r.name.toLowerCase()) ?? 0) + 1), idlessFree.get(r.name.toLowerCase())!);
        return { room: r, label: twin ? `${r.name} (${r.id ? `Zoom room ${cleanName(r.id)}` : `no Zoom id, #${k}`})` : r.name };
      });
    place.freeNow = free.length;
    freeOf.set(place, free);
    places.push(place);
    hardCount.set(place, n((r) => severity(r) === 2));
    softCount.set(place, n((r) => severity(r) === 1));
  }
  // Two places that still read the same (a location literally named "No Zoom location", or names PlaceNamer could
  // not tell apart) get their code, so no two lines look like one place (Sonnet review, 12/3).
  for (const p of places) if (places.some((q) => q !== p && q.name.toLowerCase() === p.name.toLowerCase())) p.name = `${p.name} (${p.code ? `location ${tidy(p.code)}` : "no Zoom location"})`;
  // Still alike after that (a place literally named like another's label): marked until unique (Codex review of d5672bd).
  const used = new Set<string>();
  for (const p of places) {
    while (used.has(p.name.toLowerCase())) p.name = `${p.name} (another place)`;
    used.add(p.name.toLowerCase());
  }
  // Places in the notes use the final labels; a place with no rooms left takes its Zoom name, kept apart from every
  // counted place's label (Codex review of 65abedd).
  const labelOf = (c: string): string => {
    const counted = places.find((p) => p.code === c);
    if (counted) return counted.name;
    let l = placeLabel.get(c)!;
    if (places.some((p) => p.name.toLowerCase() === l.toLowerCase())) l = `${l} (${c ? `location ${tidy(c)}` : "no Zoom location"})`;
    return l;
  };
  for (const p of places)
    for (const x of p.problems) {
      const others = alsoIn.get(x) ?? [];
      x.text += `${others.length ? `; Zoom also lists it in ${others.map(labelOf).join("; ")}` : ""})`;
    }
  // With a place, only its floors are shown; a room listed both inside and outside it is still said.
  // Rooms outside the place that Zoom does not place anywhere may still be in it: said, and no all-clear (Codex, 12/3).
  // One check (Codex review of c3b83da): a room counted outside the place may still be in it when any of its rows has no
  // location, or a location Zoom's list does not place (missing, cut off, or unnamed). Each room is counted once.
  if (scope) {
    const loose = new Map<string, boolean>();
    for (const c of new Set([...allCodes.values()].flatMap((x) => [...x]))) {
      if (!c) loose.set(c, true);
      else {
        const l = await namer.lookup(c);
        loose.set(c, l.issue === "missing" || l.issue === "partial" || l.issue === "unnamed");
      }
    }
    let n = 0;
    let bad = 0;
    for (const [key, r] of rooms) {
      if (scope.codes.has(r.code)) continue;
      if (![...allCodes.get(key)!].some((c) => loose.get(c))) continue;
      n++;
      if (r.status === "offline" || r.health === "critical" || r.health === "warning") bad++;
    }
    if (n) {
      placeGap = true;
      couldNotCheck.push(`${plural(n, "room")} ${n === 1 ? "has" : "have"} no Zoom location or one Zoom's location list does not place, so ${n === 1 ? "it" : "they"} may be in ${scope.name}${bad ? ` (${bad} of them offline or unhealthy)` : ""}; ask without a place to see ${n === 1 ? "it" : "them"}.`);
    }
    looseRooms = n;
    for (let i = places.length - 1; i >= 0; i--) if (!scope.codes.has(places[i]!.code)) places.splice(i, 1);
  }
  // Each named problem room's standing (Muse assignment, 12/14): the kind of problem from its open issues and devices,
  // by get_rooms_needing_attention's kind rules. Only the rooms the answer names, in the places shown (after place
  // scoping), worst first, capped, a few at a time; a room whose detail could not be read says so, never a guessed kind.
  // The counts above never change (Sonnet review of ce78a11).
  {
    const severe = (x: { text: string }) => (/\(offline|, critical|\(critical/.test(x.text) ? 1 : 0);
    // The problems-only view (12/15) names every problem room, so each gets a standing, within the same lookup cap.
    const named = places.flatMap((p) => p.problems.slice(0, opts.problemsOnly ? undefined : NAMED_PROBLEMS)).map((x, i) => ({ x, i })).sort((a, b) => severe(b.x) - severe(a.x) || a.i - b.i).map(({ x }) => x);
    const listStatus = new Map<string, string>();
    for (const r of rooms.values()) if (r.id && !listStatus.has(r.id)) listStatus.set(r.id, r.status === "offline" ? "Offline" : r.status === "in_meeting" ? "In Meeting" : r.status === "available" ? "Available" : "");
    const work = named.filter((x) => {
      if (!x.id) x.standing = "needs attention; Zoom gives it no room id, so its issues and devices could not be read";
      return !!x.id;
    });
    work.slice(KIND_LOOKUP_TOTAL).forEach((x) => (x.standing = `needs attention; kind not read (past the ${KIND_LOOKUP_TOTAL}-room limit)`));
    const queue = work.slice(0, KIND_LOOKUP_TOTAL);
    const one = async (x: (typeof queue)[number]) => {
      try {
        // The two reads apart: either one failing keeps what the other gave (Codex reviews of 992ca85 and 70ff045);
        // only both failing leaves the kind unknown.
        const [detailR, devsR] = await Promise.allSettled([client.getRoom(x.id), client.getRoomDevices(x.id)]);
        if (detailR.status === "rejected" && devsR.status === "rejected") throw detailR.reason;
        const detail = detailR.status === "fulfilled" ? detailR.value : null;
        const devs = devsR.status === "fulfilled" ? devsR.value : null;
        // No issues list read is never "no open issue" (Codex review of 471c53c, as diagnose_room).
        const issuesRead = isObj(detail) && Array.isArray((detail as any).issues) && (detail as any).issues.every((i: unknown) => isObj(i));
        const issues = (Array.isArray((detail as any)?.issues) ? (detail as any).issues : [])
          // A resolved or closed issue is not open (1/1, as diagnose_room and get_rooms_needing_attention).
          .filter((i: unknown) => isObj(i) && !/^(resolved|closed|cleared|fixed)$/i.test(str((i as any).status).trim()))
          .map((i: any) => ({ issue: str(i.issue ?? i.description ?? i.name), severity: str(i.severity), since: null }));
        // An empty or missing device list is no device read, never "no device fault" (Codex review of 3b644fa).
        // A list of only unusable rows is none read too (Codex reviews of 7bd9bb2 and 56bfc8b).
        const devicesRead = Array.isArray((devs as any)?.devices) && (devs as any).devices.some((d: unknown) => isObj(d));
        const devices = (Array.isArray((devs as any)?.devices) ? (devs as any).devices : [])
          .filter((d: unknown) => isObj(d) && !OK_DEVICE.test(str((d as any).status)))
          .map((d: any) => `${deviceName(d) || "Device"} (${str(d.device_type) || "device"}): ${str(d.status) || "no status"}`);
        // The room's own detail status is newer than the list row when Zoom gives one.
        const kinds = roomKinds({ status: str((detail as any)?.status) || listStatus.get(x.id) || "", issues, devices });
        x.standing =
          kinds.length === 1 && kinds[0] === "other" && !issues.length && !devices.length
            ? issuesRead && devicesRead
              ? "needs attention: Warning or Critical health, but no open issue or device fault was found"
              : `needs attention: Warning or Critical health; ${[issuesRead ? "no open issue found" : "its open issues could not be read", devicesRead ? "no device fault found" : "its devices could not be read"].join(", ")}`
            : `needs attention: ${kinds.join(", ")}${issuesRead ? "" : "; its open issues could not be read"}${devicesRead ? "" : "; its devices could not be read"}`;
      } catch {
        x.standing = "needs attention; its detail could not be read, so the kind of problem is not known";
      }
    };
    // A few rooms at a time, so a big account is not hit with 60 calls at once.
    for (let i = 0; i < queue.length; i += 5) await Promise.all(queue.slice(i, i + 5).map(one));
  }
  const inScope = (codes: Set<string>) => !scope || [...codes].some((c) => scope!.codes.has(c));
  const unsure = new Set([...moved.values()].filter(inScope).flatMap((c) => [...c]));
  for (const [key, codes] of moved) {
    if (!inScope(codes)) continue;
    const r = rooms.get(key)!;
    const names = [...codes].map(labelOf);
    couldNotCheck.push(`${r.name}${r.id ? ` (Zoom room ${tidy(r.id)})` : ""}: Zoom lists it in ${codes.size} places (${names.join("; ")}); it is counted once, under ${labelOf(r.code)}.`);
  }
  // Place-name notes only for places shown (a filtered-out code is never said "shown as its code").
  const placeNote = namer.note(scope ? places.map((p) => p.code) : undefined);
  if (placeNote) couldNotCheck.push(placeNote);

  // Worst first: offline or Critical rooms, then Warning, then the bigger place, then by name.
  const hard = (p: PlaceSummary) => hardCount.get(p) ?? 0;
  const soft = (p: PlaceSummary) => softCount.get(p) ?? 0;
  places.sort((a, b) => hard(b) - hard(a) || soft(b) - soft(a) || b.rooms - a.rooms || a.name.localeCompare(b.name, undefined, { numeric: true }));

  // Largest free room per place (Muse assignment, 12/10): seats from each free room's Zoom profile, read in parallel, up
  // to SEAT_LOOKUP_PER_PLACE per place (by name) and SEAT_LOOKUP_TOTAL in all, worst place first. Unknown seats are said
  // as unknown; a failed read goes under could not check; nothing free is "none free", never a guessed room.
  const seatNote = new Map<PlaceSummary, string>();
  // One profile read per room for this answer, shared by the free-room seats and the every_room view.
  const seatReads = new Map<string, Promise<{ seats: number | null; failed: boolean }>>();
  const seatOf = (id: string) => {
    if (!seatReads.has(id))
      seatReads.set(
        id,
        client.getRoom(id).then(
          (d) => ({ seats: readCapacity(d), failed: false }),
          () => ({ seats: null, failed: true }),
        ),
      );
    return seatReads.get(id)!;
  };
  const failedSeats: string[] = [];
  let budgetLeft = SEAT_LOOKUP_TOTAL;
  const plans = places.map((p) => {
    const free = freeOf.get(p) ?? [];
    const withId = free.filter((f) => f.room.id);
    const look = withId.slice(0, Math.max(0, Math.min(SEAT_LOOKUP_PER_PLACE, budgetLeft)));
    budgetLeft -= look.length;
    return { p, free, look, noId: free.length - withId.length, skipped: withId.length - look.length };
  });
  const seatsRead = await Promise.all(
    plans.map(({ look }) =>
      Promise.all(
        look.map(async (f) => ({ f, ...(await seatOf(f.room.id)) })),
      ),
    ),
  );
  plans.forEach(({ p, free, look, noId, skipped }, i) => {
    // Rooms may be missing from this place (part of a list unread, loose or moved rooms): no "none free", and a caveat.
    const doubt = gaps || placeGap || treeGap || unsure.has(p.code);
    // Rooms here that might be free and larger: status unknown, or Available with a health word Zoom gives that is not
    // Healthy, Warning or Critical (Codex review of 576054c).
    const unsureHere = (list: Room[]) => list.filter((r) => (r.status === "unknown" || r.status === "available") && r.health !== "warning" && r.health !== "critical" && (r.status === "unknown" || r.health === "other")).length;
    const maybe = unsureHere(byCode.get(p.code) ?? []);
    const read = seatsRead[i]!;
    const failed = read.filter((x) => x.failed);
    for (const x of failed) failedSeats.push(`${x.f.label} in ${p.name}`);
    const sized = read.filter((x): x is typeof x & { seats: number } => x.seats != null);
    p.freeSeatsUnknown = read.length - sized.length + noId;
    p.freeNotLookedUp = skipped;
    if (!free.length) {
      seatNote.set(p, maybe ? " No room known to be free now." : doubt ? " No free room found in what was read." : " None free now.");
      return;
    }
    if (!sized.length) {
      // Why no seats: each cause said once, for the rooms it covers.
      const them = (n: number) => (n === 1 ? "it" : "them");
      const noCap = read.length - failed.length;
      const why = [noCap && `Zoom gives no capacity for ${them(noCap)}`, failed.length && `${failed.length === 1 ? "its size" : "their sizes"} could not be read`, noId && `no Zoom id to look ${them(noId)} up`].filter(Boolean);
      const known = look.length || noId ? ` seats unknown for ${skipped ? `the ${look.length + noId} checked` : "all"} (${why.join("; ")})` : " seats not looked up";
      seatNote.set(p, ` ${free.length} free now,${known}${skipped && (look.length || noId) ? `; ${plural(skipped, "more free room")} not looked up` : ""}, so no largest is named.`);
      return;
    }
    const top = Math.max(...sized.map((x) => x.seats));
    const best = sized.filter((x) => x.seats === top);
    const lead = best[0]!.f.room;
    p.largestFree = { id: lead.id, name: best[0]!.f.label, seats: top, noHealth: lead.health === "none" };
    const names = best.length > 2 ? `${best[0]!.f.label}, ${best[1]!.f.label} or ${best.length - 2} more` : best.map((x) => x.f.label).join(" or ");
    const health = best.length === 1 && lead.health === "none" ? "; Zoom gives no health for it" : best.some((x) => x.f.room.health === "none") ? "; Zoom gives no health for some" : "";
    const of = skipped ? ` of the first ${look.length} looked up` : p.freeSeatsUnknown ? " with known seats" : "";
    const extra = [p.freeSeatsUnknown && `seats unknown for ${plural(p.freeSeatsUnknown, "other free room")}`, skipped && `${plural(skipped, "more free room")} not looked up`].filter(Boolean);
    seatNote.set(p, ` Largest free now${of}: ${names} (seats ${top}${best.length > 1 ? " each" : ""}${health})${extra.length ? `; ${extra.join("; ")}` : ""}${gaps ? " (in what was read)" : doubt ? " (some rooms may be missing here, see below)" : ""}${maybe ? `; ${plural(maybe, "room")} here of unknown status or health could be free and larger` : ""}.`);
  });
  if (failedSeats.length)
    couldNotCheck.push(`Seats: ${failedSeats.length === 1 ? "1 free room's size" : `${failedSeats.length} free rooms' sizes`} could not be read (${failedSeats.slice(0, 5).join("; ")}${failedSeats.length > 5 ? "; ..." : ""}), so a larger free room may be missed.`);

  // Repeat problems per place (Muse assignment, 12/10): the same saved checks and rule as diagnose_rooms (a room in
  // each of the last REPEAT_MIN or more, never bridged). Too short or unreadable: no count is claimed.
  let repeatNote: string | null = null;
  const H = opts.history;
  if (H && "error" in H) repeatNote = `Repeat problems: not counted; the saved checks could not be read (${H.error}).`;
  else if (H && H.checks.length < REPEAT_MIN) repeatNote = `Repeat problems: not counted; only ${plural(H.checks.length, "saved check")}, ${REPEAT_MIN} are needed (each what_changed run that saves adds one).`;
  else if (H) {
    const streak = (id: string) => {
      let n = 0;
      for (let i = H.checks.length - 1; i >= 0 && id && H.checks[i]!.problems.includes(id); i--) n++;
      return n;
    };
    // A place whose problem rooms all lack a Zoom id gets no count: none of them could be checked (Codex review of 9c4261d).
    for (const p of places) if (p.problems.some((x) => x.id)) p.repeatProblems = p.problems.filter((x) => streak(x.id) >= REPEAT_MIN).length;
    // When the newest saved check ran, so an old save is never read as live (Sonnet review of 438bce8).
    // The server's clock, like the other tools, so the age matches diagnose_rooms' (manager harness 12/29).
    const last = ago(H.checks[H.checks.length - 1]!.at, opts.now ?? Date.now());
    repeatNote = `Repeat problems are counted from the last ${plural(H.checks.length, "saved check")}${last ? `; the newest ran ${last} ago` : ""}.`;
  }
  const repeatWords = (p: PlaceSummary) => {
    if (p.repeatProblems === undefined || !p.problems.length) return "";
    // A room with no Zoom id is never in the saved checks, so it is never called a one-off.
    const known = p.problems.filter((x) => x.id).length;
    const noId = p.problems.length - known;
    const skip = noId ? ` (${plural(noId, "problem room")} with no Zoom id not counted)` : "";
    if (p.repeatProblems) return ` Repeat problems: ${p.repeatProblems} of ${plural(known, "problem room")} (a problem in each of the last ${REPEAT_MIN} or more saved checks)${skip}.`;
    if (!known) return "";
    // "Not a repeat problem", never "one-off": a room can recur with a gap (Sonnet review of 438bce8).
    return ` ${known === 1 ? "Its problem room is not a repeat problem" : `None of its ${known} problem rooms is a repeat problem`} (not in each of the last ${REPEAT_MIN} saved checks)${skip}.`;
  };

  const total = (k: keyof Pick<PlaceSummary, "rooms" | "inMeeting" | "available" | "offline" | "unknownStatus" | "noHealth">) => places.reduce((s, p) => s + p[k], 0);
  const counts = (p: { inMeeting: number; available: number; offline: number; unknownStatus: number }) =>
    [p.inMeeting && `${p.inMeeting} in a meeting`, p.available && `${p.available} available`, p.offline && `${p.offline} offline`, p.unknownStatus && `${p.unknownStatus} status unknown`].filter(Boolean).join(", ");

  const where = `${scope ? ` in ${scope.name}` : ""}${gaps ? `${scope ? "," : ""} in the part of Zoom's room list that could be read` : ""}${treeGap ? " (Zoom's location list was only partly read, so some of its floors may be missing)" : ""}`;
  const movedHere = [...moved.values()].filter(inScope).length;
  if (!places.length && scope && movedHere) {
    // Its only room is counted in another place it is also listed in: never a bare "no rooms" (Sonnet review, 12/3).
    const summary = `No room is counted in ${scope.name}: Zoom also lists ${movedHere === 1 ? "a room" : `${movedHere} rooms`} here, counted in another place (see below).\n\nCould not check:\n${couldNotCheck.map((c) => `- ${c}`).join("\n")}`;
    return { summary, view: "locations", places, couldNotCheck };
  }
  if (!places.length && scope) {
    const list = gaps ? "the part of Zoom's room list that could be read" : "Zoom's room list";
    const head = scope.found ? `No rooms in ${scope.name} in ${list}` : `No place called ${scope.name} has rooms in ${list}`;
    const summary = `${head}${looseRooms ? ` that Zoom places, but ${plural(looseRooms, "room")} could be anywhere (see below)` : ""}. Ask without a place to see every place.${couldNotCheck.length ? `\n\nCould not check:\n${couldNotCheck.map((c) => `- ${c}`).join("\n")}` : ""}`;
    return { summary, view: "locations", places, couldNotCheck };
  }
  if (!places.length) {
    const summary = `No rooms${where || " are in Zoom's room list"}.${couldNotCheck.length ? `\n\nCould not check:\n${couldNotCheck.map((c) => `- ${c}`).join("\n")}` : ""}`;
    return { summary, view: "locations", places, couldNotCheck };
  }

  const troubled = places.filter((p) => p.problems.length);
  const noHealth = total("noHealth");
  const otherHealth = places.reduce((s, p) => s + p.otherHealth.length, 0);
  const unknown = total("unknownStatus");
  let head = `${plural(total("rooms"), "room")} in ${plural(places.length, "place")}${where}.`;
  if (troubled.length) {
    const named = troubled.slice(0, 5).map((p) => p.name);
    head += ` ${troubled.length === 1 ? "1 place has a problem" : `${troubled.length} places have problems`}: ${named.join("; ")}${troubled.length > named.length ? ` and ${troubled.length - named.length} more` : ""}.`;
  } else if (!gaps && !placeGap && !noHealth && !unknown && !otherHealth && !unsure.size) head += " No place has a problem.";
  else head += ` No offline room or room with Warning or Critical health was found${gaps || placeGap ? "" : " in what Zoom gives"}, but this is not an all-clear.`;
  head += ` Across them: ${counts({ inMeeting: total("inMeeting"), available: total("available"), offline: total("offline"), unknownStatus: unknown })}.`;
  if (noHealth) head += ` Zoom gives no health for ${plural(noHealth, "room")}, so only offline rooms count as problems there.`;

  // Every room view (Muse assignment 12/22, building guide): each room read in each place, by name ("Room 2" before
  // "Room 10"), with its status and health as read and its seats from its own Zoom profile, up to EVERY_ROOM_SEATS
  // profiles in all, worst place first. A room never reads as fine from what was not read.
  const roomRows = new Map<PlaceSummary, string[]>();
  if (opts.everyRoom && !opts.problemsOnly) {
    let left = EVERY_ROOM_SEATS;
    let notLooked = 0;
    const failedRooms: string[] = [];
    const statusW: Record<Status, string> = { available: "available", in_meeting: "in a meeting", offline: "offline", unknown: "status unknown" };
    const healthW = (r: Room) => (r.health === "healthy" ? "healthy" : r.health === "warning" ? "warning" : r.health === "critical" ? "critical" : r.health === "none" ? "no health from Zoom" : `health "${r.healthText || "other"}" from Zoom`);
    const planned = places.map((p) => {
      const list = [...(byCode.get(p.code) ?? [])].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }) || a.id.localeCompare(b.id));
      return list.map((r) => {
        const look = !!r.id && left > 0;
        if (look) left--;
        else if (r.id) notLooked++;
        return { r, read: look ? seatOf(r.id) : null };
      });
    });
    const done = await Promise.all(planned.map((rows) => Promise.all(rows.map(async (x) => ({ ...x, got: x.read ? await x.read : null })))));
    places.forEach((p, i) => {
      const rows = done[i]!;
      const problem = new Map(p.problems.map((x) => [x.id, x]));
      roomRows.set(
        p,
        rows.map(({ r, got }, k) => {
          // Two rooms of one name (any case) here: Zoom's id added, or a number for one with no id, so no two rows read alike (Sonnet review of 8dc9ce1).
          const same = rows.filter((y) => y.r.name.toLowerCase() === r.name.toLowerCase());
          const label = same.length > 1 ? `${r.name} (${r.id ? `Zoom room ${cleanName(r.id)}` : `no Zoom id, #${same.findIndex((y) => y === rows[k]) + 1}`})` : r.name;
          const x = r.id ? problem.get(r.id) : undefined;
          const kind = x?.standing ? x.standing.replace(/^needs attention:\s*/, "") : "";
          // A room with no id is never matched to the problems list; it needs attention by the same rule (offline, Warning or Critical).
          const bad = x || (!r.id && (r.status === "offline" || r.health === "warning" || r.health === "critical"));
          const needs = bad ? `, needs attention${kind && kind !== x?.standing ? ` (${kind})` : ""}` : "";
          if (got?.failed) failedRooms.push(`${label} in ${p.name}`);
          const seats = !r.id ? "seats not looked up (no Zoom id)" : !got ? "seats not looked up" : got.failed ? "seats could not be read" : got.seats != null ? `seats ${got.seats}` : "seats unknown (Zoom gives no capacity)";
          return `  - ${label}: ${statusW[r.status]}, ${healthW(r)}${needs}, ${seats}.`;
        }),
      );
    });
    if (failedRooms.length) couldNotCheck.push(`Seats: ${failedRooms.length === 1 ? "1 room's size" : `${failedRooms.length} rooms' sizes`} could not be read (${failedRooms.slice(0, 5).join("; ")}${failedRooms.length > 5 ? "; ..." : ""}).`);
    if (notLooked) couldNotCheck.push(`Seats: only the first ${EVERY_ROOM_SEATS} rooms' sizes were looked up; ${notLooked} more say seats not looked up. Ask for one building or floor to see them.`);
  }

  const lines = places.map((p) => {
    const health = `${p.noHealth ? `; no health from Zoom for ${p.noHealth}` : ""}${p.otherHealth.length ? `; other health from Zoom for ${p.otherHealth.length} (${p.otherHealth.slice(0, NAMED_PROBLEMS).join(", ")}${p.otherHealth.length > NAMED_PROBLEMS ? ", ..." : ""})` : ""}`;
    const shown = p.problems.slice(0, NAMED_PROBLEMS).map((x) => x.text);
    const more = p.problems.length > shown.length ? ` and ${p.problems.length - shown.length} more` : "";
    // "No problems" only when the whole list was read and every room here has a known status and health (Sonnet review, 12/3).
    const probs = p.problems.length ? ` Problems: ${shown.join(", ")}${more}.` : gaps || placeGap || p.noHealth || p.unknownStatus || p.otherHealth.length || unsure.has(p.code) ? " No offline room and no Warning or Critical health found; not an all-clear." : " No problems.";
    // Each named problem room's standing on its own line under the place, so the place line reads as before (12/14).
    const standing = p.problems.slice(0, NAMED_PROBLEMS).filter((x) => x.standing).map((x) => `  - ${x.label ?? x.name}: ${x.standing}.`);
    // The place's counts first (Muse assignment, 12/15): how many need attention, and how many could not be fully read,
    // which are never counted as fine.
    const need = p.needAttention ? `${p.needAttention} ${p.needAttention === 1 ? "needs" : "need"} attention` : "none needs attention";
    // Rooms that may belong here but were not read (a partial list or location list, or a room Zoom lists in two
    // places) are said on the counts too, never left to read as zero (Sonnet review of 04ea934).
    const missing = gaps || placeGap || treeGap || unsure.has(p.code) ? " in what was read (some rooms here may be missing)" : "";
    const notKnown = `${missing}${p.notKnown ? ` (${p.notKnown} more with status or health unknown, not counted as fine)` : ""}`;
    return [`- ${p.name}: ${plural(p.rooms, "room")}, ${need}${notKnown}: ${counts(p)}${health}.${probs}${repeatWords(p)}${seatNote.get(p) ?? ""}`, ...(roomRows.get(p) ?? standing)].join("\n");
  });
  // Problems only (Muse assignment, 12/15): each place with a problem room or a room of unknown status lists them all,
  // still grouped by place in the same order; a place where every read room is fine is one line, clear in what was read
  // (with its caveat when health or the list was not all read); a room of unknown status is never fine.
  if (opts.problemsOnly) {
    const pLines = places.map((p) => {
      const doubt = gaps || placeGap || treeGap || unsure.has(p.code);
      if (!p.problems.length && !p.statusUnknown.length) {
        const why = [p.noHealth && `Zoom gives no health for ${plural(p.noHealth, "room")}`, p.otherHealth.length && `other health from Zoom for ${p.otherHealth.join(", ")}`, doubt && "some rooms here may not have been read"].filter(Boolean).join("; ");
        // "Clear" only when nothing here is in doubt; otherwise no problem found, with why (Sonnet review of 6febb7e).
        return why ? `- ${p.name}: no problem found in what was read (${plural(p.rooms, "room")}), but not an all-clear: ${why}.` : `- ${p.name}: clear in what was read (${plural(p.rooms, "room")}).`;
      }
      const need = p.needAttention ? `${p.needAttention} ${p.needAttention === 1 ? "needs" : "need"} attention` : "none needs attention";
      const unk = p.statusUnknown.length ? `, ${plural(p.statusUnknown.length, "room")} with status unknown` : "";
      const rows = [
        ...p.problems.map((x) => `  - ${x.text}${x.standing ? `: ${x.standing}` : ""}.`),
        ...p.statusUnknown.map((nm) => `  - ${nm}: status unknown, not counted as fine.`),
      ];
      const rep = repeatWords(p).trim();
      return [`- ${p.name}: ${plural(p.rooms, "room")}, ${need}${unk}${doubt ? " in what was read (some rooms here may be missing)" : ""}:${rep ? ` ${rep}` : ""}`, ...rows].join("\n");
    });
    const outP = [head, "", ...pLines];
    if (repeatNote && troubled.length) outP.push("", repeatNote);
    // Free-room seats are not part of this view, so their read gaps are not said here (Sonnet review of 6febb7e).
    const gapsP = couldNotCheck.filter((c) => !c.startsWith("Seats: "));
    if (gapsP.length) outP.push("", "Could not check:", ...gapsP.map((c) => `- ${c}`));
    return { summary: outP.join("\n"), view: "locations", places, couldNotCheck };
  }
  const out = [head, "", ...lines];
  if (repeatNote && troubled.length) out.push("", repeatNote);
  if (couldNotCheck.length) out.push("", "Could not check:", ...couldNotCheck.map((c) => `- ${c}`));
  return { summary: out.join("\n"), view: "locations", places, couldNotCheck };
};
