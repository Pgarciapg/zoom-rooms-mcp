// "Is that the room I mean, and is it okay?" (Muse assignment, 12/14). Takes part of a room's name and finds it in the
// room list: one match gets that room's diagnosis (status, whether it needs attention, the first thing to check);
// several are all listed with their status, never one picked silently; none names the closest room names so a typo is
// fixable in one step. Read-only: listRooms, then diagnose_room's reads for a single match.
import { listIsPartial, type ZoomRoomsClient } from "./client.ts";
import { diagnoseRoom, diagnosisText, type RoomDiagnosis, type RoomFinding } from "./diagnose.ts";
import { type Kind, KINDS, kindWords, lineKinds } from "./problem-kinds.ts";
import { levelOf } from "./attention.ts";
import { cleanName } from "./move-to.ts";

/** Rooms listed by name when a query matches several; the rest are counted. */
export const MATCH_LIST_LIMIT = 25;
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
  /** For "one": the finder's own lines before and after the diagnosis. */
  intro?: string;
  tail?: string;
  /** For "one": diagnose_room's answer for that room. */
  diagnosis: RoomDiagnosis | null;
  /** For "one" (12/15): the room's problems read right now, by kind (a finding with two kinds counts in each), whether
   *  the read was complete, and the line the answer opens with. */
  standing?: { problems: number; kinds: { kind: Kind; findings: number }[]; complete: boolean; text: string };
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
  let prevprev = prev;
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      // Two letters swapped ("Lba" for "Lab") is one slip, not two (Codex review of 609e07f).
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) cur[j] = Math.min(cur[j]!, prevprev[j - 2]! + 1);
      best = Math.min(best, cur[j]!);
    }
    if (best > cap) return cap + 1;
    prevprev = prev;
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
  type Room = { row: any; id: string; name: string; keys: string[] };
  const rooms: Room[] = [];
  let bad = 0;
  for (const r of rows) {
    if (!r || typeof r !== "object" || Array.isArray(r) || !rowId(r)) {
      bad++;
      continue;
    }
    const id = rowId(r);
    // Matched on the whole name; only the shown name is cut to 60 characters (Sonnet review of 4a6013d).
    const key = normalize(str(r.name)) || normalize(id);
    // A room listed twice keeps its worse row, like get_rooms_needing_attention (Sonnet review of 4a6013d), and is
    // found by either name it was listed under (Codex review of 609e07f).
    const at = seen.get(id);
    if (at !== undefined) {
      const room = rooms[at]!;
      if (!room.keys.includes(key)) room.keys.push(key);
      if (rank(r) > rank(room.row)) {
        room.row = r;
        room.name = cleanName(str(r.name)) || room.name;
      }
      continue;
    }
    seen.set(id, rooms.length);
    rooms.push({ row: r, id, name: cleanName(str(r.name)) || cleanName(id), keys: [key] });
  }
  if (bad) couldNotCheck.push(`Room list: ${bad === 1 ? "1 row" : `${bad} rows`} could not be read and ${bad === 1 ? "was" : "were"} skipped.`);

  const asMatch = (x: Room): RoomMatch => ({
    id: x.id,
    name: x.name,
    status: cleanName(str(x.row.status)),
    health: cleanName(str(x.row.health)),
    needsAttention: levelOf(x.row) !== null,
  });

  // An exact id (either Zoom id) is that room; the same id in any case counts only when no id matches exactly, and two
  // that differ only in case are both listed, never one picked (Codex review of 609e07f).
  const raw = str(query).trim();
  const ids = (x: Room) => [str(x.row.id).trim(), str(x.row.room_id).trim()].filter(Boolean);
  const exactId = rooms.filter((x) => ids(x).includes(raw));
  const caseId = rooms.filter((x) => ids(x).some((i) => i.toLowerCase() === raw.toLowerCase()));
  const byId = exactId.length ? exactId : caseId;
  // Exact name first, then names that start with the query, then names containing it; ties by name. Spaces count both
  // ways for a whole name or its start, so "boardroom" finds "Board-room" and "board room" finds "Boardroom" (Codex review of 609e07f).
  const tight = (s: string) => s.replace(/ /g, "");
  const qt = tight(q);
  // Spaces removed counts only for a whole name or its start, never in the middle: "g h" must not find "Big Huddle"
  // (Sonnet review of fa2d172). A match inside a name starts at a word, so "lab" never finds "Collaboration".
  const fitKey = (k: string) => (k === q || tight(k) === qt ? 0 : k.startsWith(q) || tight(k).startsWith(qt) ? 1 : ` ${k}`.includes(` ${q}`) ? 2 : 3);
  const fit = (x: Room) => Math.min(...x.keys.map(fitKey));
  const byName = rooms.filter((x) => fit(x) < 3);
  const hits = [...new Set([...byId, ...byName])].sort(
    (a, b) => (byId.includes(a) ? -1 : 0) - (byId.includes(b) ? -1 : 0) || fit(a) - fit(b) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
  );
  const exact = byName.filter((x) => fit(x) === 0);

  // More pages than were read: another room there could match too, so every answer says so (Sonnet review of 4a6013d).
  const partial = couldNotCheck.some((c) => c.startsWith("Room list: Zoom has more pages"));
  // Skipped rows (no id, or not a room) could be another room of this name, like rooms on pages not read: either one
  // makes a name answer uncertain, said in the words the prompts stop on, "was not read in full" (Muse confirmed 12/23).
  // Both are named when both apply, for every outcome (Codex review of 7d05b00).
  const skippedWords = bad === 1 ? "1 row could not be read and was skipped" : `${bad} rows could not be read and were skipped`;
  const gaps = (end: string) =>
    partial && bad ? ` Zoom's room list was not read in full: it has more pages than were read, and ${skippedWords}, so ${end}.`
    : partial ? ` Zoom's room list was not read in full: it has more pages than were read, so ${end}.`
    : bad ? ` Zoom's room list was not read in full: ${skippedWords}, so ${end}.`
    : "";
  const partialNote = partial ? " Zoom's room list was not read in full, so another room could match too." : "";
  const matchNote = gaps("another room could match too");
  const pick = byId.length === 1 ? byId[0]! : byId.length > 1 ? null : exact.length === 1 ? exact[0]! : hits.length === 1 ? hits[0]! : null;
  const line = (m: RoomMatch) => `${m.name} (${statusWords(m)}${m.needsAttention ? ", needs attention" : ""}, id ${m.id})`;
  if (pick) {
    const others = hits.filter((x) => x.id !== pick.id);
    const diagnosis = await diagnoseRoom(client, pick.id, now, pick.row);
    // The picked room as the diagnosis read it: its detail can be newer than the list row (Codex review of 609e07f).
    const d = diagnosis.room;
    const own: RoomMatch = {
      ...asMatch(pick),
      ...(d ? { status: cleanName(d.status), health: cleanName(d.health) } : {}),
      needsAttention: diagnosis.findings.length > 0 || levelOf(d ?? pick.row) !== null,
    };
    const otherMatches = others.map(asMatch);
    const room = 1 + otherMatches.length;
    const shownOthers = otherMatches.slice(0, MATCH_LIST_LIMIT - 1);
    const also = others.length
      ? ` Also matching "${shown}": ${shownOthers.map(line).join("; ")}${otherMatches.length > shownOthers.length ? `; and ${otherMatches.length - shownOthers.length} more` : ""}.`
      : "";
    // Said for every exact name, even with no other match, so a prompt can tell an exact name from a lone part-name match
    // ("Lab" finding "Lab 2" says neither; Sonnet review of ce6260b).
    const why = byId.length === 1 ? "by its id" : exact.length === 1 && pick === exact[0] ? "by its exact name" : "";
    const renamed = d && !pick.keys.includes(normalize(d.name)) ? ` (Zoom now names it ${cleanName(d.name)})` : "";
    // The id is said, so the next tool call (diagnose_room, find_free_room near it) can use it (12/21, setup check).
    const intro = `Found ${pick.name}${why ? ` ${why}` : ""}${renamed}${own.id ? ` (id ${own.id})` : ""}: ${statusWords(own)}${own.needsAttention ? ", needs attention" : ""}.`;
    // An id match is certain whatever was skipped; only pages not read are said for it.
    const tail = `${also}${byId.length === 1 ? partialNote : matchNote}`;
    const standing = roomStanding(diagnosis);
    return {
      ...base,
      outcome: "one",
      summary: `${standing.text} ${intro} ${diagnosis.summary}${tail}`,
      standing,
      intro,
      tail,
      matches: [own, ...shownOthers],
      more: Math.max(0, room - MATCH_LIST_LIMIT),
      diagnosis,
      couldNotCheck: [...couldNotCheck, ...diagnosis.couldNotCheck],
    };
  }

  if (hits.length) {
    const matches = hits.map(asMatch);
    const listed = matches.slice(0, MATCH_LIST_LIMIT);
    const problems = matches.filter((m) => m.needsAttention).length;
    return {
      ...base,
      outcome: "several",
      summary: `${matches.length} rooms match "${shown}"${problems ? `, ${problems} needing attention` : ""}: ${listed.map(line).join("; ")}${matches.length > MATCH_LIST_LIMIT ? `; and ${matches.length - MATCH_LIST_LIMIT} more` : ""}. Say which one (a fuller name or its id) to check it.${matchNote}`,
      matches: listed,
      more: Math.max(0, matches.length - MATCH_LIST_LIMIT),
      couldNotCheck,
    };
  }

  // Nothing matched: the closest names within a few typed characters, closest first.
  const cap = Math.max(1, Math.min(3, Math.floor(q.length / 3)));
  const closest = rooms
    .map((x) => ({ x, d: Math.min(...x.keys.map((k) => closeness(q, k, cap))) }))
    .filter((c) => c.d <= cap)
    .sort((a, b) => a.d - b.d || a.x.name.localeCompare(b.x.name))
    .slice(0, CLOSEST_LIMIT)
    .map((c) => c.x.name);
  // "Zoom listed no rooms" only when the list was whole and every row was read (Codex review of 609e07f).
  const empty = partial || bad ? " No room could be read from the part of Zoom's room list that came back." : " Zoom listed no rooms.";
  return {
    ...base,
    outcome: "none",
    summary: `No room matches "${shown}"${rooms.length ? ` among ${rooms.length} rooms` : ""}${(partial || bad) && rooms.length ? " that were read" : ""}.${rooms.length ? gaps("the room could be there") : ""}${closest.length ? ` Closest names: ${closest.join(", ")}.` : rooms.length ? " No room name is close to it either." : empty}`,
    closest,
    couldNotCheck,
  };
};

/** The tool's text: for one room, diagnose_room's full answer (findings, firmware notice) inside the finder's lines. */
/** A matched room's standing (Muse assignment, 12/15): its problems read right now, counted by kind, by the same word
 *  rules as the attention list ("other" when a finding names no kind). "No problems read" only off a complete read: when
 *  its details, alerts or devices could not all be read, that is said instead. */
/** A room's findings classed by kind, by the attention list's rules (Sonnet review of cba80d6): a device that reads
 *  offline only alongside the room computer, with no open issue of its own, is a side effect and not counted; the health
 *  word is a problem only when nothing else is (then it is "other"); a device is classed by its type, never its name. */
export const classifyFindings = (d: RoomDiagnosis): { counted: { f: RoomFinding; kinds: Kind[] }[]; side: { f: RoomFinding; kinds: Kind[] }[] } => {
  const isHealth = (f: RoomFinding) => /^Health is /.test(f.subject);
  const sideEffect = (f: RoomFinding) => /^No open issue names it\b/.test(f.detail) && /The room computer is offline too\b/.test(f.detail);
  const kindsOf = (f: RoomFinding): Kind[] => {
    const device = /\(([^()]*)\): [^():]*$/.exec(f.subject);
    const issue = /^Open issue: (.*?)(?: \(since [^)]*\))?\.(?: |$)/.exec(f.detail);
    // A device joined to an alert is both: the alert's kinds and the device's type (Sonnet review of 67ddc85).
    const both = (a: Kind[], b: Kind[]) => KINDS.filter((x) => a.includes(x) || b.includes(x));
    const k = isHealth(f) ? [] : f.subject === "Room computer offline" ? (["offline"] as Kind[]) : issue && device ? both(lineKinds(issue[1]!), lineKinds(device[1]!)) : issue ? lineKinds(issue[1]!) : device ? lineKinds(device[1]!) : lineKinds(f.subject);
    return k.length ? k : device && lineKinds(f.subject).length ? lineKinds(f.subject) : ["other"];
  };
  const real = d.findings.filter((f) => !isHealth(f) && !sideEffect(f));
  const counted = (real.length ? real : d.findings.filter(isHealth).slice(0, 1)).map((f) => ({ f, kinds: kindsOf(f) }));
  return { counted, side: d.findings.filter(sideEffect).map((f) => ({ f, kinds: kindsOf(f) })) };
};

export const roomStanding = (d: RoomDiagnosis): NonNullable<FindRoomAnswer["standing"]> => {
  const complete = d.room !== null && d.couldNotCheck.length === 0;
  const { counted: classed, side: sides } = classifyFindings(d);
  const counted = classed.map((c) => c.f);
  const side = sides.length;
  const counts = new Map<Kind, number>();
  for (const c of classed) for (const x of c.kinds) counts.set(x, (counts.get(x) ?? 0) + 1);
  const kinds = KINDS.filter((k) => counts.has(k)).map((kind) => ({ kind, findings: counts.get(kind)! }));
  const n = counted.length;
  const sideNote = side ? ` ${side === 1 ? "1 device also reads" : `${side} devices also read`} offline with the room computer and ${side === 1 ? "is" : "are"} not counted.` : "";
  const by = kinds.map((k) => `${kindWords(k.kind)} ${k.findings}`).join("; ");
  const two = kinds.reduce((s, k) => s + k.findings, 0) > n ? " (a problem with two kinds counts in each)" : "";
  let text: string;
  if (!d.room) text = "Standing: not known; this room's details could not be read, so its problems are not known.";
  else if (n) text = `Standing: ${n === 1 ? "1 problem" : `${n} problems`} read right now, by kind: ${by}${two}.${sideNote}${complete ? "" : " Not everything about this room could be read, so there may be more."}`;
  else if (complete) text = "Standing: no problems read; its details, alerts and devices read clean.";
  else text = "Standing: not known; not everything about this room could be read (see below), so no problem found is not the same as no problems.";
  return { problems: n, kinds, complete, text };
};

export const findRoomText = (a: FindRoomAnswer): string =>
  a.outcome === "one" && a.diagnosis ? `${a.standing ? `${a.standing.text}\n` : ""}${a.intro ?? ""}\n\n${diagnosisText(a.diagnosis)}${a.tail ? `\n\n${a.tail.trim()}` : ""}` : a.summary;
