// "Which room is free right now for 8 people?" (2026-11-24). The move-to suggestion only appeared inside a problem
// room's diagnosis. find_free_room answers it directly: rooms that are Available and Healthy in Zoom's room list, in the
// same Zoom location as a room the person names (or anywhere when none is named), with each room's seats from its Zoom
// profile. With a meeting size, rooms that fit come first, smallest first (so a big room is not used for a small meeting).
// It only reads: nothing is booked. Zoom's room list says whether a room is in a meeting now, not whether it is booked
// later, so the answer says to check the room's calendar before taking it.
import { listIsPartial, type ZoomRoomsClient } from "./client.ts";
import { cleanName, FIT_LOOKUP_LIMIT, freeRoomsIn, isFreeNow, lookUpFits, type Fit } from "./move-to.ts";
import { findPlace, PlaceNamer } from "./locations.ts";
import { placeTokens } from "./place-filter.ts";
import { longestRun, problemCount, type SavedChecks } from "./streak.ts";
import { ago } from "./ago.ts";

/** Saved checks in a row with a problem before a free room gets a reliability note (12/11; the repeat-problem bar). */
export const FLAKY_MIN = 3;

const str = (v: unknown): string => (typeof v === "string" ? v.trim() : v == null ? "" : typeof v === "object" ? "" : String(v));
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export interface FreeRoom {
  id: string;
  name: string;
  /** Seats from Zoom's room profile; null when Zoom gives none, it could not be read, or it was not looked up. */
  seats: number | null;
  fit: Fit | "not_looked_up";
  text: string;
  /** Reliability (Muse assignment, 12/11): the longest run of saved checks in a row that showed this room with a
   *  problem, when it is FLAKY_MIN or more, with when its first and last checks ran. Absent otherwise. */
  problemRun?: Run;
}
/** A run of saved checks in a row with a problem; `ongoing` when it reaches the newest saved check. */
export type Run = { checks: number; from: string; to: string; ongoing: boolean; /** Saved checks after the run. */ later: number; /** How many of those showed a problem again. */ again: number };

export interface FreeRoomAnswer {
  summary: string;
  view: "free-rooms";
  attendees: number | null;
  /** The room named as "near", when one was found; problemRun as for a free room (12/11). */
  near: { id: string; name: string; free?: boolean; problemRun?: Run } | null;
  /** The place named as "near" (a floor or a building), when no room had that name (2026-11-24). */
  place?: { name: string; locations: string[] };
  rooms: FreeRoom[];
  /** Free rooms whose seats were not looked up (past the lookup limit). */
  notLookedUp: number;
  /** With a meeting size no free room fits (12/10): the largest free room with known seats, too small for the group;
   *  null otherwise. `where` is its Zoom place, or null when Zoom gives the room no location. */
  largestTooSmall?: { id: string; name: string; seats: number; where: string | null } | null;
  /** With a seat floor (12/15): the floor, how many free rooms read as too small (left out), and how many have no known
   *  capacity (listed apart, never counted as fitting). `rooms` then holds only the fitting rooms, then the unknown ones. */
  minSeats?: { floor: number; fitting: number; tooSmall: number; unknown: number };
  couldNotCheck: string[];
  /** Reliability notes (12/11): how many saved checks were looked at, or why none could be. Absent when not asked. */
  history?: { checks: number; note: string | null; /** Free rooms listed without the id the saved checks use. */ unchecked?: number };
}

// Not "healthy" for every room: Zoom's documented room list gives no health, and such rooms are marked (11/26).
const CALENDAR = "Free here means not in a meeting in Zoom's room list right now, and healthy where Zoom gives health; Zoom's room list does not show later bookings, so check the room's calendar before taking it.";

export const findFreeRoom = async (client: ZoomRoomsClient, opts: { attendees?: number | null; near?: string | null; history?: SavedChecks; now?: number; minSeats?: number | null } = {}): Promise<FreeRoomAnswer> => {
  const attendees = opts.attendees ?? null;
  const base = { view: "free-rooms" as const, attendees, near: null, rooms: [], notLookedUp: 0, largestTooSmall: null };
  const couldNotCheck: string[] = [];
  // Reliability notes (Muse assignment, 12/11): a free room the saved checks showed with a problem in FLAKY_MIN or more
  // checks in a row, anywhere in the kept checks (a room that keeps breaking and coming back is the flaky one). Keyed by
  // the room list's own id, as what_changed saves it. Fewer than FLAKY_MIN saved checks: no claim either way.
  const now = opts.now ?? Date.now();
  const H = opts.history;
  const savedChecks = H && !("error" in H) && H.checks.length >= FLAKY_MIN ? H.checks : null;
  const runOf = (row: unknown): Run | undefined => {
    if (!savedChecks || !isObj(row) || !str(row.id)) return undefined;
    const run = longestRun(savedChecks, str(row.id));
    if (!run || run.checks < FLAKY_MIN) return undefined;
    const { end, ...rest } = run;
    const later = savedChecks.length - 1 - end;
    return { ...rest, ongoing: later === 0, later, again: problemCount(savedChecks, str(row.id), end + 1) };
  };
  const runWords = (run: Run | undefined) => {
    if (!run) return "";
    const a = ago(run.from, now);
    const b = ago(run.to, now);
    // After the run: the newest check showed a problem again, or the newer checks did not (Codex review of 2f08b70).
    // Counted, so a problem in a middle check is never said as "not in the newer checks" (Codex review of be2f171).
    const after = run.ongoing
      ? ""
      : run.again
        ? run.later === 1
          ? ", and the newer saved check showed a problem again"
          : `, and ${run.again} of the ${run.later} newer saved checks showed a problem again`
        : `, not in the ${run.later === 1 ? "newer saved check" : `${run.later} newer saved checks`}`;
    return `reliability: the room list showed a problem in ${run.checks} saved checks in a row${a && b ? ` (from ${a} ago to ${b} ago)` : ""}${after}, so confirm it works before you use it`;
  };
  // The summary's reliability line: what was looked at, how many free rooms are marked, and any that could not be checked.
  const reliabilityLine = (flagged: number, checked: number, unchecked: number): { history?: FreeRoomAnswer["history"]; line: string | null } => {
    if (!H) return { line: null };
    if ("error" in H) return { history: { checks: 0, note: H.error }, line: `Reliability: not checked; the saved checks could not be read (${H.error}).` };
    if (!savedChecks) {
      const note = `only ${plural(H.checks.length, "saved check")}; ${FLAKY_MIN} are needed (what_changed saves one each time it saves)`;
      return { history: { checks: H.checks.length, note }, line: `Reliability: not checked; ${note}.` };
    }
    const last = ago(savedChecks[savedChecks.length - 1]!.at, now);
    const from = `the last ${plural(savedChecks.length, "saved check")}${last ? `; the newest ran ${last} ago` : ""}`;
    const not = unchecked ? `; ${plural(unchecked, "free room")} listed without the id the saved checks use ${unchecked === 1 ? "was" : "were"} not checked` : "";
    const line = flagged
      ? `Reliability: ${plural(flagged, "free room")} had a problem in ${FLAKY_MIN} or more saved checks in a row (marked), from ${from}${not}.`
      : unchecked
        ? `Reliability: none of the ${plural(checked, "free room")} checked had a problem in ${FLAKY_MIN} saved checks in a row (from ${from})${not}.`
        : `Reliability: none of these free rooms had a problem in ${FLAKY_MIN} saved checks in a row (from ${from}).`;
    return { history: { checks: savedChecks.length, note: null, ...(unchecked ? { unchecked } : {}) }, line };
  };
  let rooms: Record<string, unknown>[];
  try {
    const all = (await client.listRooms()) as any;
    const raw: unknown[] = Array.isArray(all) ? all : Array.isArray(all?.rooms) ? all.rooms : [];
    rooms = raw.filter(isObj);
    if (rooms.length < raw.length) couldNotCheck.push(`Room list: ${plural(raw.length - rooms.length, "entry", "entries")} could not be read.`);
    if (listIsPartial(all)) couldNotCheck.push("Room list: Zoom has more pages of rooms than were read, so a free room may be missing.");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { ...base, summary: `Could not read the room list, so no free room can be named: ${reason}.`, couldNotCheck: [`Room list: ${reason}`] };
  }

  const idOf = (r: Record<string, unknown>) => str(r.id) || str(r.room_id);
  // With a meeting size, the named room's own seats are looked up too, so "free" never reads as "fits". A room with no
  // Zoom id has no room profile to read: its seats are said as unknown, never looked up with an empty id.
  let nearFits = false;
  // With a seat floor (12/15) the named room is held to it too, so a smaller room is never read as an option (Sonnet
  // review of 7fec290): its seats against the floor, or that its capacity is unknown and so not counted as fitting.
  const floor = opts.minSeats ?? null;
  const ownFit = async (room: { id: string }) => {
    if (attendees == null && floor == null) return "";
    if (!room.id) return ` (its seats can't be looked up: it has no Zoom id${floor != null ? `, so it is not counted as seating ${floor}` : ""})`;
    const fit = (await lookUpFits(client, [room.id], attendees))[0]!;
    nearFits = fit.fit === "fits";
    if (floor == null) return ` (${fit.text})`;
    const seats = fit.capacity;
    const vsFloor = seats == null ? `capacity unknown, not counted as seating ${floor}` : seats >= floor ? `seats ${seats}, at least ${floor}` : `seats ${seats}, fewer than ${floor}, so it does not meet the floor`;
    if (seats == null || seats < floor) nearFits = false;
    return ` (${attendees == null ? vsFloor : `${fit.text}; ${vsFloor}`})`;
  };
  let near: { id: string; name: string; location: string } | null = null;
  let nearRow: unknown = null;
  let place: { name: string; codes: Set<string> } | null = null;
  let nearFree = false;
  let nearNoHealth = "";
  if (opts.near != null && opts.near !== "") {
    // Cleaned the same way stored names are (control characters, length), and runs of spaces count as one.
    const squash = (t: string) => cleanName(t).replace(/\s+/g, " ").toLowerCase();
    const want = squash(opts.near);
    // Only spaces or control characters would match rooms with no name or id: never a search (Codex review, 11/25).
    if (!want.trim()) return { ...base, summary: "The room or place to search near is blank. Give a room's name or id, or a place like a floor, or ask without one to see free rooms anywhere.", couldNotCheck };
    // An exact id (case and all) is one room even when another id differs only in case (1/1, follow-up MEDIUM).
    const loose_ = rooms.filter((r) => squash(idOf(r)) === want);
    const exactId = loose_.filter((r) => cleanName(idOf(r)) === cleanName(str(opts.near)).trim());
    const byId = exactId.length && new Set(exactId.map(idOf)).size === 1 ? exactId : loose_;
    const byName = rooms.filter((r) => squash(str(r.name)) === want);
    // One room by its id and another by its name: never pick one silently, ask which (by id).
    const matches = byId.length && byName.some((r) => !byId.some((b) => idOf(b) === idOf(r))) ? [...byId, ...byName] : byId.length ? byId : byName;
    // Rooms with no Zoom id are each their own room (never merged under an empty id).
    const distinct = [...new Map(matches.map((r, i) => [idOf(r) || `\u0000no-id-${i}`, r])).values()];
    // No room by that name or id: a place (a floor, a building, a campus) by its Zoom location name, with everything
    // under it. Several places by that name: ask which. A location list that could not be fully read is said.
    let placeRead = false;
    // Places by that name Zoom knows but with no room (1/1): said as no rooms there, never as no such place.
    let emptyPlaces: string[] = [];
    let unknownCodes = new Set<string>();
    // Whether the room list itself was only partly read (a places problem is said separately).
    const roomListPartial = couldNotCheck.length > 0;
    if (!distinct.length && client.listLocations) {
      const codes = [...new Set(rooms.map((r) => str(r.location_id)).filter(Boolean))];
      let found = await findPlace(client, (t) => squash(t) === want, codes);
      // No place by that exact name (Muse assignment, 12/15): building and floor words in any order, by the attention
      // list's place rules ("3rd Floor Building 1" finds "Building 1, 3rd Floor"; "Building 1" is never "Building 10").
      // Only for a phrase that names a building or floor, and every word must be in the place's name; exact names and
      // location codes keep matching first, and several matches are asked about the same way.
      const words = placeTokens(opts.near);
      // Not when the exact name is a real place with no rooms: that place is meant (Codex review of 37845f9).
      if (!found.places.length && !found.empty.length && found.read && [...words].some((w) => /^(building|floor):/.test(w))) {
        const byWords = await findPlace(client, (t) => { const have = placeTokens(t); return [...words].every((w) => have.has(w)); }, codes);
        if (byWords.places.length || (byWords.empty.length && !found.empty.length)) found = { ...byWords, problem: found.problem ?? byWords.problem };
        // A second read that failed or was partial is said, never an absence stated as fact (Sonnet review of 45c16bf).
        else if (!byWords.read || byWords.problem) found = { ...found, read: found.read && byWords.read, problem: found.problem ?? byWords.problem ?? "Zoom's location list could not be read again to match the building and floor words" };
      }
      placeRead = found.read;
      emptyPlaces = found.empty.map((p) => cleanName(p.label) || cleanName(p.id));
      unknownCodes = new Set(found.unknown);
      if (found.problem) couldNotCheck.push(`Places: ${found.problem}, so a place by that name may be missed or incomplete.`);
      // A name on several places asks which, even when some hold no room (Codex review of 6cbfa3c).
      const all = [...found.places, ...found.empty];
      if (all.length > 1) {
        const labels = all.map((p) => cleanName(p.label)).sort();
        // One label for several places ("Building 1, 2nd Floor" on two campuses): suggest each one's location code,
        // never the same ambiguous label again (Codex review, 11/24).
        // Codes too when a label is the name asked for, so the suggestion never repeats the same ambiguity (Codex review of 37845f9).
        // Codes also when a label is another location's own name, so retrying that label is never ambiguous again (Codex
        // review of d9f6603).
        const names = new Set(found.names.map(squash));
        if (new Set(labels.map(squash)).size < labels.length || labels.some((l) => squash(l) === want || names.has(squash(l)))) {
          const opts_ = [...all].sort((a, b) => a.label.localeCompare(b.label) || a.within.localeCompare(b.within) || a.id.localeCompare(b.id));
          const each = opts_.map((p) => `${cleanName(p.label)}${p.within ? ` in ${cleanName(p.within)}` : ""} (location code ${cleanName(p.id)})`);
          return { ...base, summary: `"${cleanName(opts.near)}" matches more than one place (${each.join("; ")}). Say which one by its location code, like "${cleanName(opts_[0]!.id)}".`, couldNotCheck };
        }
        return { ...base, summary: `"${cleanName(opts.near)}" matches more than one place (${labels.join("; ")}). Say which one, like "${labels[0]}".`, couldNotCheck };
      }
      if (found.places.length === 1) {
        place = { name: found.places[0]!.label, codes: new Set(found.places[0]!.codes) };
        // Free rooms Zoom cannot place could be in it: said, never left out silently (Codex review of af2d149).
        const seenIds = new Set<string>();
        // Not a room already in the place, and not one a busy twin row keeps out of the free list (Codex review of 9d55d4e).
        const inPlace = place.codes;
        // A twin shares its id or room_id (either field): a busy twin keeps it out of the free list, and a twin placed in
        // this place is already counted there (Codex review of 5b11a59).
        const keys = (r: Record<string, unknown>) => [str(r.id), str(r.room_id)].filter(Boolean);
        const twinRules = (r: Record<string, unknown>) => rooms.some((x) => x !== r && isObj(x) && keys(x).some((k) => keys(r).includes(k)) && (!isFreeNow(x) || inPlace.has(str(x.location_id))));
        const loose = rooms.filter((r) => (!str(r.location_id) || (unknownCodes.has(str(r.location_id)) && !inPlace.has(str(r.location_id)))) && isFreeNow(r) && !twinRules(r)).filter((r) => { const ks = keys(r); if (!ks.length) return true; if (ks.some((k) => seenIds.has(k))) return false; ks.forEach((k) => seenIds.add(k)); return true; });
        if (loose.length) {
          const shown = loose.slice(0, 5).map((r) => cleanName(str(r.name)) || "a room with no name").join(", ");
          couldNotCheck.push(`Places: ${loose.length === 1 ? "1 free room has" : `${loose.length} free rooms have`} no Zoom location or one Zoom's location list does not place, so ${loose.length === 1 ? "it" : "they"} could be in ${cleanName(place.name)} (${shown}${loose.length > 5 ? ", ..." : ""}).`);
        }
      }
    }
    if (!distinct.length && !place) {
      // Only part of the list was read: the room may be on a page that was not, so absence is not stated as fact.
      const partial = roomListPartial;
      if (emptyPlaces.length) {
        const name = emptyPlaces.length === 1 && emptyPlaces[0] ? emptyPlaces[0] : `"${cleanName(opts.near)}"`;
        // Rooms with no Zoom location could be there, so that is said, never a flat none (Codex review of 37845f9).
        // One per room (its id; a row with no id is its own room), as the rest of this tool counts rooms.
        const loose = rooms.filter((r) => !str(r.location_id) || unknownCodes.has(str(r.location_id)));
        const unplaced = new Set(loose.map((r, i) => idOf(r) || `#${i}`)).size;
        const maybe = unplaced ? `, but ${unplaced === 1 ? "1 room has" : `${unplaced} rooms have`} no Zoom location or one Zoom's location list does not place, so ${unplaced === 1 ? "it" : "they"} could be there` : "";
        return { ...base, summary: `No rooms in ${name} in ${partial ? "the part of Zoom's room list that could be read" : "Zoom's room list"}${maybe ? `${maybe}. No nearby free room can be named.` : ", so no nearby free room can be named."} Ask without a room to see free rooms anywhere.`, couldNotCheck };
      }
      return { ...base, summary: `No room${placeRead ? " or place" : ""} called "${cleanName(opts.near)}" is in ${partial ? "the part of Zoom's room list that could be read" : "Zoom's room list"}, so no nearby free room can be named. Use a name or id from list_zoom_rooms.`, couldNotCheck };
    }
    // Nothing tells them apart (no Zoom id on any of them): say so, never pick one.
    if (distinct.length > 1 && distinct.every((r) => !idOf(r)))
      return { ...base, summary: `${distinct.length} rooms are called "${cleanName(opts.near)}" and none of them has a Zoom id, so I can't tell which one you mean. Rename one in Zoom, or ask without a room to see free rooms anywhere.`, couldNotCheck };
    // A room with no Zoom id can't be picked by id: say so, so the question is never a dead end.
    const noIds = distinct.filter((r) => !idOf(r)).length;
    const pickNote = noIds ? ` ${noIds === 1 ? "The one with no Zoom id can't be picked by id" : `The ${noIds} with no Zoom id can't be picked by id`}; to ask about ${noIds === 1 ? "it" : "them"}, rename ${noIds === 1 ? "it" : "them"} in Zoom first.` : "";
    if (distinct.length > 1)
      return { ...base, summary: `${distinct.length} rooms match "${cleanName(opts.near)}" by name or Zoom id (${distinct.map((r) => `${cleanName(str(r.name)) ? `"${cleanName(str(r.name))}"` : "no name"} (Zoom room ${cleanName(idOf(r)) || "with no id"})`).join(", ")}). Say which one by its id.${pickNote}`, couldNotCheck };
    // A place: free rooms in it (below). A room: free rooms in its location.
    if (!place) {
    const r = distinct[0]!;
    nearRow = r;
    near = { id: idOf(r), name: cleanName(str(r.name)) || cleanName(idOf(r)), location: str(r.location_id) };
    // The named room itself is never listed as "nearby", but when it is free and healthy that is the first thing to say.
    // Free only if every row Zoom gave for this room says so, whatever their order (Sonnet review of b7c0ab8).
    nearFree = isFreeNow(r) && !(idOf(r) && rooms.some((x) => x !== r && idOf(x) === idOf(r) && !isFreeNow(x)));
    nearNoHealth = str(r.health) ? "" : " (Zoom gives no health)";
    // A room with no Zoom location has no "same location": say so rather than guess a floor. Its own seats are still
    // looked up for a meeting size, and the calendar reminder still applies to it (Codex review, 11/25).
    if (!near.location) {
      const own = nearFree ? await ownFit(near) : "";
      const run = nearFree ? runOf(r) : undefined;
      const rel = nearFree ? reliabilityLine(run ? 1 : 0, str(r.id) ? 1 : 0, str(r.id) ? 0 : 1) : { line: null };
      const summary = nearFree
        ? `${near.name} itself is ${nearNoHealth ? `free right now${nearNoHealth}` : "free and healthy right now"}${own}${run ? `; ${runWords(run)}` : ""}, but it has no Zoom location, so no other room can be called nearby. Ask without a room to see free rooms anywhere.${rel.line ? `\n\n${rel.line}` : ""}\n\n${CALENDAR}`
        : `${near.name} has no Zoom location, so no room can be called nearby. Ask without a room to see free rooms anywhere.`;
      return { ...base, near: { id: near.id, name: near.name, free: nearFree, ...(run ? { problemRun: run } : {}) }, summary, couldNotCheck, ...(rel.history ? { history: rel.history } : {}) };
    }
    }
  }

  const locations = place ? place.codes : near ? new Set([near.location]) : new Set(rooms.map((r) => str(r.location_id)));
  const free = freeRoomsIn(rooms, new Set(near ? [near.id] : []), locations);
  // A free room with no Zoom id can't be listed by id, but it is free: named here, so "no room is free" is never said
  // over it (Codex review, 11/24).
  // The named room itself is said on its own, never again here (Sonnet review, 11/27).
  const readGaps = couldNotCheck.length;
  const idless = rooms.filter((r): r is Record<string, unknown> => isObj(r) && r !== nearRow && !str(r.id) && !str(r.room_id) && locations.has(str(r.location_id)) && isFreeNow(r));
  // Two id-less rooms with one name (a "Nook" on two floors) carry their place, so the notices never read the same;
  // rooms still alike after that are said once with their count (Codex review, 11/27).
  const named_ = idless.filter((r) => cleanName(str(r.name)));
  const nameKey = (r: Record<string, unknown>) => cleanName(str(r.name)).toLowerCase();
  const placeNamer = new PlaceNamer(client);
  // Keyed without case ("Nook" and "nook" are one name), shown as first written (Sonnet review, 11/30).
  const idlessLabels = new Map<string, { label: string; n: number; loc: string; twin: boolean }>();
  for (const r of named_) {
    const twin = named_.filter((x) => nameKey(x) === nameKey(r)).length > 1;
    const loc = str(r.location_id);
    const at = twin ? (loc ? ` in ${cleanName(await placeNamer.name(loc))}` : " with no Zoom location") : "";
    const label = `${cleanName(str(r.name))}${at}`;
    // Grouped by name and location code, never by the label text, which a third room's name could repeat (Codex, 11/30).
    const key = `${nameKey(r)}\u0000${twin ? loc : ""}`;
    const seen = idlessLabels.get(key);
    idlessLabels.set(key, { label: seen?.label ?? label, n: (seen?.n ?? 0) + 1, loc, twin });
  }
  // Two groups that still read the same (a room literally named "Nook in 2nd Floor", or place names cut at 60
  // characters) get their location code, so no two notices are identical (Codex review, 11/30).
  const groups = [...idlessLabels.values()];
  const same = (g: { label: string }) => groups.filter((x) => x.label.toLowerCase() === g.label.toLowerCase()).length > 1;
  // Only twin groups take the code: a plain name never matches another plain name (those would be twins).
  for (const g of groups.filter((x) => x.twin && same(x))) g.label = `${g.label} (${g.loc ? `location ${cleanName(g.loc)}` : "no Zoom location"})`;
  // Any label still alike (a room literally named after another's label) is marked, so no two notices are identical.
  const used = new Set<string>();
  for (const g of groups) {
    while (used.has(g.label.toLowerCase())) g.label = `${g.label} (another room)`;
    used.add(g.label.toLowerCase());
  }
  for (const { label, n } of groups)
    couldNotCheck.push(n === 1 ? `${label}: looks free but has no Zoom id, so it is not listed; check it in Zoom.` : `${n} rooms called ${label}: look free but have no Zoom id, so they are not listed; check them in Zoom.`);
  // A place shown as a code says why (Sonnet review, 11/30).
  const idlessPlaceNote = placeNamer.note();
  if (idlessPlaceNote) couldNotCheck.push(idlessPlaceNote);
  const nameless = idless.filter((r) => !cleanName(str(r.name))).length;
  if (nameless) couldNotCheck.push(`${nameless === 1 ? "A room with no name and no Zoom id looks" : `${nameless} rooms with no name and no Zoom id look`} free but can't be listed; check ${nameless === 1 ? "it" : "them"} in Zoom.`);
  const where = place ? ` in ${place.name}` : near ? ` in the same Zoom location as ${near.name}` : "";
  const placeOut = place ? { place: { name: place.name, locations: [...place.codes] } } : {};
  const nearRun = near && nearFree ? runOf(nearRow) : undefined;
  const nearOut = near ? { id: near.id, name: near.name, free: nearFree, ...(nearRun ? { problemRun: nearRun } : {}) } : null;
  // The named room itself counts as a free room for the reliability line (Sonnet review of 2870e46).
  const nearChecked = near && nearFree ? (isObj(nearRow) && str(nearRow.id) ? 1 : 0) : 0;
  const nearUnchecked = near && nearFree ? 1 - nearChecked : 0;
  // With a meeting size, the named room's own seats are looked up too, so "free" never reads as "fits".
  let itself = "";
  if (near && nearFree) itself = `${near.name} itself is ${nearNoHealth ? `free right now${nearNoHealth}` : "free and healthy right now"}${await ownFit(near)}${nearRun ? `; ${runWords(nearRun)}` : ""}. `;
  if (!free.length) {
    // The named room itself free is still a room to check the calendar of (Codex review, 11/25).
    // An id-less free room is said in the first line too, never only under "could not check" (Codex review, 11/27).
    // A room with no name is never promised as "named below" (follow-up of free-room.ts:178, 12/2).
    const unnamed = nameless === idless.length ? (idless.length === 1 ? "it has no name either; see below" : "they have no names either; see below") : nameless ? `${idless.length - nameless} named below, ${nameless} with no name` : "named below";
    const idlessWords = idless.length ? ` ${idless.length === 1 ? "1 room without a Zoom id looks" : `${idless.length} rooms without a Zoom id look`} free (${unnamed}); check ${idless.length === 1 ? "it" : "them"} in Zoom.` : "";
    // "Named below" is in the text too, not only in the structured result (Codex review, 11/30).
    const below = couldNotCheck.length ? `\n\nCould not check:\n${couldNotCheck.map((c) => `- ${c}`).join("\n")}` : "";
    // Id-less free rooms are free rooms not checked too, said even when no other room is (Codex review of be2f171).
    const rel = itself || idless.length ? reliabilityLine(nearRun ? 1 : 0, nearChecked, nearUnchecked + idless.length) : { line: null };
    const summary = `${itself}No ${itself ? "other " : ""}room${idless.length ? " with a Zoom id" : ""} is free and healthy${where} right now in Zoom's room list.${idlessWords}${readGaps ? " Not everything could be read, so this may be incomplete." : ""}${rel.line ? `\n\n${rel.line}` : ""}${itself ? `\n\n${CALENDAR}` : ""}${below}`;
    return { ...base, near: nearOut, ...placeOut, summary, couldNotCheck, ...(rel.history ? { history: rel.history } : {}) };
  }

  const looked = free.slice(0, FIT_LOOKUP_LIMIT);
  const fits = await lookUpFits(client, looked.map((r) => r.id), attendees);
  const out: FreeRoom[] = looked.map((r, i) => ({ id: r.id, name: r.name, seats: fits[i]!.capacity, fit: fits[i]!.fit, text: fits[i]!.text }));
  // A seat read that failed is not "no seats in Zoom": it is said apart, and listed under could not check.
  const failedRead = (r: FreeRoom) => r.seats == null && /could not be read/.test(r.text);
  for (const r of out) if (failedRead(r)) couldNotCheck.push(`Seats for ${r.name}: its Zoom room profile could not be read.`);
  if (attendees != null) {
    // Fits first, smallest first, so a big room stays free for a big meeting; then not compared; then too small.
    const rank: Record<string, number> = { fits: 0, not_compared: 1, too_small: 2 };
    out.sort((a, b) => rank[a.fit]! - rank[b.fit]! || (a.fit === "fits" ? a.seats! - b.seats! : 0));
  }
  const rest = free.slice(FIT_LOOKUP_LIMIT).map((r) => ({ id: r.id, name: r.name, seats: null, fit: "not_looked_up" as const, text: "seats not looked up" }));
  const rooms_: FreeRoom[] = [...out, ...rest];
  const people = (n: number) => `${n} ${n === 1 ? "person" : "people"}`;

  // Past the lookup limit only the first rooms by name have seats, so "smallest" and "largest" are of those, said so.
  const ofLooked = rest.length ? ` of the ${looked.length} looked up (the first by name)` : "";
  let head: string;
  let largestTooSmall: FreeRoomAnswer["largestTooSmall"] = null;
  if (attendees == null) {
    // Rooms Zoom gives no health for are free, not known healthy (Codex review, 11/25).
    const noHealth = free.filter((r) => r.name.includes("(Zoom gives no health)")).length;
    head = !noHealth
      ? `${plural(free.length, "room is", "rooms are")} free and healthy${where} right now.`
      : noHealth === free.length
        ? `${plural(free.length, "room is", "rooms are")} free${where} right now (Zoom gives no health for ${free.length === 1 ? "it" : "them"}).`
        : `${plural(free.length, "room is", "rooms are")} free${where} right now: ${free.length - noHealth} healthy, ${noHealth} with no health from Zoom.`;
    if (rest.length) head += ` Seats were looked up for the first ${looked.length} by name.`;
  } else {
    const ok = out.filter((r) => r.fit === "fits");
    const noSeats = out.filter((r) => r.fit === "not_compared" && !failedRead(r)).length;
    const failed = out.filter(failedRead).length;
    const sized = out.filter((r) => r.seats != null);
    if (ok.length) head = `${plural(ok.length, "free room fits", "free rooms fit")} ${people(attendees)}${where}; the smallest that fits${ofLooked} is ${ok[0]!.name} (seats ${ok[0]!.seats}).`;
    else if (!sized.length) head = `No free room${where} could be compared with ${people(attendees)}: none of the ${plural(looked.length, "room", "rooms")} looked up has readable seats.`;
    else {
      const largest = sized.reduce<FreeRoom | null>((b, r) => (!b || r.seats! > b.seats! ? r : b), null)!;
      // The fallback (Muse assignment, 12/10): the largest free room with its seats and place, plainly too small. Not
      // when the named room itself is free and fits: that is a fit, worded as shipped (Sonnet review of 84682c7).
      if (nearFits) head = `None of the other free rooms${where} that were looked up seats ${people(attendees)}; the largest${ofLooked} is ${largest.name} (seats ${largest.seats}).`;
      else {
        // The row that put the room in the searched places, not the first row with its id (Sonnet review of 84682c7).
        const row = rooms.find((r) => idOf(r) === largest.id && locations.has(str(r.location_id))) ?? rooms.find((r) => idOf(r) === largest.id);
        const loc = str(row?.location_id);
        // Control characters out, never cut: a cut place could drop the code that tells two places apart (Sonnet).
        const flat = (t: string) => t.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
        const placeName = loc ? flat(await placeNamer.name(loc)) || flat(loc) : null;
        const note = loc ? placeNamer.note([loc]) : null;
        if (note && !couldNotCheck.includes(note)) couldNotCheck.push(note);
        largestTooSmall = { id: largest.id, name: largest.name, seats: largest.seats!, where: placeName };
        head = `None of the ${itself ? "other " : ""}free rooms${where} that were looked up seats ${people(attendees)}; the largest${ofLooked} is ${largest.name} (seats ${largest.seats}, ${placeName ? `in ${placeName}` : "no Zoom location"}), too small for ${people(attendees)}.`;
      }
    }
    if (!ok.length && (noSeats || failed)) {
      const parts = [noSeats && `${plural(noSeats, "room has", "rooms have")} no seats in Zoom`, failed && `${plural(failed, "room's", "rooms'")} seats could not be read`].filter(Boolean).join(" and ");
      if (sized.length) head += ` ${parts}, so ${noSeats + failed === 1 ? "it was" : "they were"} not compared.`;
    }
    if (rest.length) head += ` ${plural(rest.length, "more free room was", "more free rooms were")} not looked up.`;
  }
  // A seat floor (Muse assignment, 12/15): only rooms read as seating at least that many are offered, smallest first; a
  // room with no known capacity (none in Zoom, a failed read, or not looked up) is named apart, never counted as fitting;
  // with none fitting it says so plainly, never offering a smaller room instead. No floor: nothing here runs.
  let floorInfo: FreeRoomAnswer["minSeats"];
  const minSeats = opts.minSeats ?? null;
  if (minSeats != null) {
    // Without a meeting size a fitting room says its seats, never "capacity not compared".
    const fitting = out.filter((r) => r.seats != null && r.seats >= minSeats).sort((a, b) => a.seats! - b.seats!).map((r) => (attendees == null ? { ...r, text: `seats ${r.seats}` } : r));
    const tooSmall = out.filter((r) => r.seats != null && r.seats < minSeats).length;
    const unknown = [...out.filter((r) => r.seats == null), ...rest].map((r) => ({ ...r, text: `capacity unknown, not counted as seating ${minSeats} (${r.text})` }));
    floorInfo = { floor: minSeats, fitting: fitting.length, tooSmall, unknown: unknown.length };
    const seatsWords = `at least ${minSeats} ${minSeats === 1 ? "person" : "people"}`;
    head = fitting.length
      ? `${plural(fitting.length, "free room seats", "free rooms seat")} ${seatsWords}${where}; the smallest is ${fitting[0]!.name} (seats ${fitting[0]!.seats}).`
      : `No free room${where} that was read seats ${seatsWords}.`;
    if (tooSmall) head += ` ${plural(tooSmall, "smaller free room was", "smaller free rooms were")} left out.`;
    if (unknown.length) head += ` ${plural(unknown.length, "free room has", "free rooms have")} no known capacity, so ${unknown.length === 1 ? "it is" : "they are"} named below and not counted as fitting${rest.length ? ` (${rest.length} of them past the seat lookup limit of ${FIT_LOOKUP_LIMIT}, not looked up, so a room that fits could be among them)` : ""}.`;
    largestTooSmall = null;
    rooms_.splice(0, rooms_.length, ...fitting, ...unknown);
  }
  head = `${itself}${head}`;
  // Each listed room's run, by the row freeRoomsIn kept for it (the first free row here with that id): a room listed only
  // by room_id is not checked, never given another room's run (Sonnet review of 2870e46).
  // Rooms with no id at all are listed apart (could not check), but they are free rooms not checked too (Codex, 2f08b70).
  let unchecked = nearUnchecked + idless.length;
  // freeRoomsIn's busy rule: a row whose id or room_id is busy in any row was not listed, so it never lends its run.
  const busy = new Set<string>();
  for (const x of rooms) for (const k of [str(x.id), str(x.room_id)]) if (k && !isFreeNow(x)) busy.add(k);
  // The named room's own rows are never listed either (freeRoomsIn's self rule), so they never lend a run (Codex, be2f171).
  const self = near?.id ?? "";
  const kept = (x: Record<string, unknown>) => !(str(x.id) && (busy.has(str(x.id)) || str(x.id) === self)) && !(str(x.room_id) && (busy.has(str(x.room_id)) || str(x.room_id) === self));
  for (const r of rooms_) {
    const row = rooms.find((x) => (str(x.id) || str(x.room_id)) === r.id && locations.has(str(x.location_id)) && isFreeNow(x) && kept(x));
    if (!row || !str(row.id)) {
      unchecked++;
      continue;
    }
    const run = runOf(row);
    if (run) r.problemRun = run;
  }
  const flagged = rooms_.filter((r) => r.problemRun).length + (nearRun ? 1 : 0);
  const { history, line: historyLine } = reliabilityLine(flagged, rooms_.length + idless.length + nearChecked + nearUnchecked - unchecked, unchecked);
  const reliability = (r: FreeRoom) => (r.problemRun ? `; ${runWords(r.problemRun)}` : "");
  const lines = [head, "", ...rooms_.map((r) => `- ${r.name}${r.name.includes("(Zoom room ") ? "" : ` (Zoom room ${cleanName(r.id)})`}: ${r.text}${reliability(r)}`), ...(historyLine ? ["", historyLine] : []), "", CALENDAR];
  if (couldNotCheck.length) lines.push("", "Could not check:", ...couldNotCheck.map((c) => `- ${c}`));
  return { ...base, near: nearOut, ...placeOut, rooms: rooms_, notLookedUp: rest.length, largestTooSmall, couldNotCheck, summary: lines.join("\n"), ...(history ? { history } : {}), ...(floorInfo ? { minSeats: floorInfo } : {}) };
};
