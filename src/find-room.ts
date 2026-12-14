// "Is that the room I mean, and is it okay?" (Muse assignment, 12/14). Takes part of a room's name and finds it in the
// room list: one match gets that room's diagnosis (status, whether it needs attention, the first thing to check);
// several are all listed with their status, never one picked silently; none names the closest room names so a typo is
// fixable in one step. Read-only: listRooms, then diagnose_room's reads for a single match.
import { listIsPartial, type ZoomRoomsClient } from "./client.ts";
import { diagnoseRoom, type RoomDiagnosis } from "./diagnose.ts";
import { levelOf } from "./attention.ts";
import { cleanName } from "./move-to.ts";

/** Rooms listed by name when a query matches several; the rest are counted. */
export const MATCH_LIST_LIMIT = 10;
/** Closest names offered when nothing matches. */
export const CLOSEST_LIMIT = 3;
/** Longest query read; a longer one is cut, never an error. */
export const QUERY_MAX = 100;

export interface RoomMatch {
  id: string;
  name: string;
  status: string;
  health: string;
  needsAttention: boolean;
}

export interface FindRoomAnswer {
  summary: string;
  view: "find-room";
  query: string;
  /** "one": exactly one room (diagnosis given); "several": all listed; "none": closest names given. */
  outcome: "one" | "several" | "none" | "error";
  /** Every room that matched, best first (exact name, then name start, then anywhere), capped at MATCH_LIST_LIMIT. */
  matches: RoomMatch[];
  /** Matches beyond the list cap. */
  more: number;
  /** For "none": the closest room names that exist. */
  closest: string[];
  /** For "one": diagnose_room's answer for that room. */
  diagnosis: RoomDiagnosis | null;
  couldNotCheck: string[];
}

const str = (v: unknown): string => (typeof v === "string" ? v : v == null || typeof v === "object" ? "" : String(v));
const rowId = (r: any): string => str(r.id).trim() || str(r.room_id).trim();
const roomsOf = (data: unknown): any[] => (Array.isArray(data) ? data : Array.isArray((data as any)?.rooms) ? (data as any).rooms : []);

/** Name as people type it: case, accents, invisible characters, punctuation and extra spaces do not matter. */
export const normalize = (s: string): string =>
  s
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    // Zero-width characters join; tabs and other control characters part words, like a space.
    .replace(/[\u200b-\u200f\u2060\ufeff]/g, "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

/** Edit distance (insert, delete, change one character), stopping early past `cap`. */
const distance = (a: string, b: string, cap: number): number => {
  if (Math.abs(a.length - b.length) > cap) return cap + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      best = Math.min(best, cur[j]!);
    }
    if (best > cap) return cap + 1;
    prev = cur;
  }
  return prev[b.length]!;
};

/** How close a name is to the query: the best of the whole name and each run of words as long as the query. */
const closeness = (q: string, name: string, cap: number): number => {
  let best = distance(q, name, cap);
  const words = name.split(" ");
  const qWords = q.split(" ").length;
  for (let i = 0; i + qWords <= words.length; i++) best = Math.min(best, distance(q, words.slice(i, i + qWords).join(" "), cap));
  return best;
};

const statusWords = (m: RoomMatch) => [m.status || "status not given", m.health || "health not given"].join(", ");

export const findRoom = async (client: ZoomRoomsClient, query: string, now = Date.now()): Promise<FindRoomAnswer> => {
  const shown = cleanName(str(query).slice(0, QUERY_MAX));
  const q = normalize(str(query).slice(0, QUERY_MAX));
  const base = { view: "find-room" as const, query: shown, matches: [], more: 0, closest: [], diagnosis: null };
  if (!q) return { ...base, outcome: "error", summary: "Give part of a room's name to look for.", couldNotCheck: [] };

  const couldNotCheck: string[] = [];
  let rows: any[];
  try {
    const list = await client.listRooms();
    rows = roomsOf(list);
    if (listIsPartial(list)) couldNotCheck.push("Room list: Zoom has more pages of rooms than were read, so a room on them could be missed.");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { ...base, outcome: "error", summary: `Could not read the room list: ${reason}`, couldNotCheck: [`Room list: ${reason}`] };
  }

  // One room listed twice (two pages) is one room; rows that are not objects or have no id are skipped and counted.
  const seen = new Map<string, number>();
  const rank = (r: any) => (levelOf(r) === "critical" ? 2 : levelOf(r) === "warning" ? 1 : 0);
  const rooms: { row: any; id: string; name: string; key: string }[] = [];
  let bad = 0;
  for (const r of rows) {
    if (!r || typeof r !== "object" || Array.isArray(r) || !rowId(r)) {
      bad++;
      continue;
    }
    const id = rowId(r);
    // A room listed twice keeps its worse row, like get_rooms_needing_attention (Sonnet review of 4a6013d).
    const at = seen.get(id);
    if (at !== undefined) {
      if (rank(r) > rank(rooms[at]!.row)) rooms[at]!.row = r;
      continue;
    }
    seen.set(id, rooms.length);
    // Matched on the whole name; only the shown name is cut to 60 characters (Sonnet review of 4a6013d).
    const name = cleanName(str(r.name)) || cleanName(id);
    rooms.push({ row: r, id, name, key: normalize(str(r.name)) || normalize(id) });
  }
  if (bad) couldNotCheck.push(`Room list: ${bad === 1 ? "1 row" : `${bad} rows`} could not be read and ${bad === 1 ? "was" : "were"} skipped.`);

  const asMatch = (x: (typeof rooms)[number]): RoomMatch => ({
    id: x.id,
    name: x.name,
    status: cleanName(str(x.row.status)),
    health: cleanName(str(x.row.health)),
    needsAttention: levelOf(x.row) !== null,
  });

  // An exact id (either Zoom id, case ignored) is that room.
  const idQ = str(query).trim().toLowerCase();
  const byId = rooms.filter((x) => str(x.row.id).trim().toLowerCase() === idQ || str(x.row.room_id).trim().toLowerCase() === idQ);
  // Exact name first, then names that start with the query, then names containing it; ties by name.
  const fit = (x: (typeof rooms)[number]) => (x.key === q ? 0 : x.key.startsWith(q) ? 1 : x.key.includes(q) ? 2 : 3);
  const hits = rooms
    .filter((x) => fit(x) < 3)
    .sort((a, b) => fit(a) - fit(b) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  const exact = hits.filter((x) => fit(x) === 0);

  // More pages than were read: another room there could match too, so every answer says so (Sonnet review of 4a6013d).
  const partial = couldNotCheck.some((c) => c.startsWith("Room list: Zoom has more pages"));
  const partialNote = partial ? " Zoom's room list was not read in full, so another room could match too." : "";
  const pick = byId.length === 1 ? byId[0]! : exact.length === 1 ? exact[0]! : hits.length === 1 ? hits[0]! : null;
  if (pick) {
    const others = hits.filter((x) => x.id !== pick.id);
    const diagnosis = await diagnoseRoom(client, pick.id, now, pick.row);
    const also = others.length
      ? ` Also matching "${shown}": ${others.slice(0, MATCH_LIST_LIMIT).map((x) => `${x.name} (${statusWords(asMatch(x))})`).join("; ")}${others.length > MATCH_LIST_LIMIT ? `; and ${others.length - MATCH_LIST_LIMIT} more` : ""}.`
      : "";
    const why = byId.length === 1 ? "by its id" : exact.length === 1 && others.length ? "by its exact name" : "";
    const lead = `Found ${pick.name}${why ? ` ${why}` : ""}${!diagnosis.room || normalize(diagnosis.room.name) === pick.key ? "" : ` (Zoom now names it ${cleanName(diagnosis.room.name)})`}.`;
    const matches = [pick, ...others].map(asMatch);
    return {
      ...base,
      outcome: "one",
      summary: `${lead} ${diagnosis.summary}${also}${partialNote}`,
      matches: matches.slice(0, MATCH_LIST_LIMIT),
      more: Math.max(0, matches.length - MATCH_LIST_LIMIT),
      diagnosis,
      couldNotCheck: [...couldNotCheck, ...diagnosis.couldNotCheck],
    };
  }

  if (hits.length) {
    const matches = hits.map(asMatch);
    const listed = matches.slice(0, MATCH_LIST_LIMIT);
    const problems = matches.filter((m) => m.needsAttention).length;
    const lines = listed.map((m) => `${m.name} (${statusWords(m)}${m.needsAttention ? ", needs attention" : ""}, id ${m.id})`);
    return {
      ...base,
      outcome: "several",
      summary: `${matches.length} rooms match "${shown}"${problems ? `, ${problems} needing attention` : ""}: ${lines.join("; ")}${matches.length > MATCH_LIST_LIMIT ? `; and ${matches.length - MATCH_LIST_LIMIT} more` : ""}. Say which one (a fuller name or its id) to check it.${partialNote}`,
      matches: listed,
      more: Math.max(0, matches.length - MATCH_LIST_LIMIT),
      couldNotCheck,
    };
  }

  // Nothing matched: the closest names within a few typed characters, closest first.
  const cap = Math.max(1, Math.min(3, Math.floor(q.length / 3)));
  const closest = rooms
    .map((x) => ({ x, d: closeness(q, x.key, cap) }))
    .filter((c) => c.d <= cap)
    .sort((a, b) => a.d - b.d || a.x.name.localeCompare(b.x.name))
    .slice(0, CLOSEST_LIMIT)
    .map((c) => c.x.name);
  return {
    ...base,
    outcome: "none",
    summary: `No room matches "${shown}"${rooms.length ? ` among ${rooms.length} rooms` : ""}${partial ? " that were read" : ""}.${closest.length ? ` Closest names: ${closest.join(", ")}.` : rooms.length ? " No room name is close to it either." : " Zoom listed no rooms."}`,
    closest,
    couldNotCheck,
  };
};
