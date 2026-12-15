// what_changed for one place (Muse assignment, 12/14): the change list narrowed to rooms whose building and floor match,
// by the same place rules as get_rooms_needing_attention's place filter. Places come from the room list read for this
// check; a removed room has no place now and is never guessed into one. With no earlier saved check, nothing is called
// changed, never against an invented baseline.
import type { Change, ChangeReport, Reading } from "./changes.ts";
import { placeTokens } from "./place-filter.ts";

export interface ChangesPlace {
  text: string;
  /** Changes in the place, in the report's order. */
  changes: Change[];
  /** Place labels that matched. */
  matched: string[];
  /** Every place label among the rooms read now. */
  present: string[];
  /** The place's caveats (unplaced changes, rooms with no place, notes not compared), or "" (12/15, for the kind view). */
  tail?: string;
}

const wantedBy = (label: string, want: Set<string>) => {
  const have = placeTokens(label);
  return [...want].every((w) => have.has(w));
};

/** `placeOf`: each room id read now and its place label (null when Zoom gave no place). */
export const changesInPlace = (report: ChangeReport, reading: Reading, placeOf: Map<string, string | null>, asked: string, placeNote: string | null = null, saved = true): ChangesPlace => {
  const shown = asked.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 120);
  const want = placeTokens(shown);
  const present = [...new Set([...placeOf.values()].filter((p): p is string => !!p))].sort((a, b) => a.localeCompare(b));
  const list = present.length > 15 ? `${present.slice(0, 15).join("; ")}; and ${present.length - 15} more` : present.join("; ");
  const presentLine = present.length ? ` Places with rooms right now: ${list}.` : " Zoom gave no place for any room read now.";
  const noPlace = [...placeOf.values()].filter((p) => !p).length;
  // Places come from Zoom's room list only (no extra reads), and a location name that could not be read is said, so a
  // code shown instead of a name never reads as "no such place" (Sonnet review of 8db1e55).
  const noPlaceNote = `${noPlace ? ` ${noPlace === 1 ? "1 room has" : `${noPlace} rooms have`} no place in Zoom's room list, so ${noPlace === 1 ? "it" : "they"} could be there too.` : ""}${placeNote ? ` ${placeNote}` : ""}`;
  if (!want.size) return { text: `Give a building or floor to look in, like "Building 1" or "4th Floor".${presentLine}`, changes: [], matched: [], present };

  const ids = new Set([...placeOf].filter(([, p]) => p && wantedBy(p, want)).map(([id]) => id));
  const matched = [...new Set([...ids].map((id) => placeOf.get(id)!))];
  if (!ids.size) return { text: `No room is in a place matching "${shown}" right now.${presentLine}${noPlaceNote}`, changes: [], matched, present };

  const label = matched.length === 1 ? matched[0]! : `places matching "${shown}"`;
  const rooms = ids.size === 1 ? "1 room" : `${ids.size} rooms`;
  if (report.firstRun) {
    // Without a saved check a place view saves nothing by default, so the way to get a starting point is said (Sonnet
    // review of 8db1e55); gaps in this first reading are counted too.
    const how = saved ? "" : " Run what_changed without a place to save a starting point.";
    const gapNote = report.notCompared.length ? ` Not everything could be read this time (${report.notCompared.length}).` : "";
    return { text: `${label}: no earlier saved check to compare against, so nothing there can be called changed yet. ${rooms} there ${ids.size === 1 ? "was" : "were"} read this time.${gapNote}${noPlaceNote}${how}`, changes: [], matched, present };
  }

  const changes = report.changes.filter((c) => c.roomId && ids.has(c.roomId));
  // A change with no id (two rooms sharing one label) or for a removed room cannot be placed: said, never guessed.
  const unplaced = report.changes.filter((c) => !c.roomId || !reading.rooms.has(c.roomId)).length;
  // A not-compared note counts here when it names a room in the place, or names no room at all (an account-wide note
  // such as a partial list or rooms compared with an older reading); one naming only other rooms does not (Sonnet review).
  const nameOf = (id: string) => reading.rooms.get(id)?.name.toLowerCase() ?? "";
  const here = [...ids].map(nameOf).filter(Boolean);
  const all = [...reading.rooms.keys()].map(nameOf).filter(Boolean);
  const mentions = (n: string, nm: string) => new RegExp(`(^|[^\\p{L}\\p{N}])${nm.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^\\p{L}\\p{N}])`, "iu").test(n);
  // A note naming "Lab East" also contains "Lab": it belongs to the longest room name it mentions.
  const owner = (n: string) => all.filter((nm) => mentions(n, nm)).sort((x, y) => y.length - x.length)[0];
  const hereSet = new Set(here);
  const gaps = report.notCompared.filter((n) => {
    const o = owner(n);
    return o === undefined || hereSet.has(o);
  });
  const tail = [
    unplaced ? `${unplaced === 1 ? "1 change" : `${unplaced} changes`} elsewhere could not be placed (a removed room, or two rooms of one name), so ${unplaced === 1 ? "it is" : "they are"} not shown here.` : "",
    noPlaceNote.trim(),
    gaps.length ? `Not compared here: ${gaps.join("; ")}.` : "",
  ].filter(Boolean);
  const head = changes.length
    ? `${changes.length === 1 ? "1 change" : `${changes.length} changes`} in ${label} since the last check (${rooms} there):\n${changes.map((c) => `- ${c.room}: [${c.direction}] ${c.text}`).join("\n")}`
    : `Nothing changed in ${label} since the last check${gaps.length || noPlace ? " in what could be compared" : ""} (${rooms} there).`;
  return { text: `${head}${tail.length ? `\n${tail.join(" ")}` : ""}`, changes, matched, present, tail: tail.join(" ") };
};
