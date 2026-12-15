// get_rooms_needing_attention for one place (Muse assignment, 12/14), alone or with the kind filter: the attention
// list narrowed to rooms whose building and floor match, in the same worst-first order with the same first checks.
// Current problems only. A place that matches nothing names the places present now.
import type { Attention, AttentionRoom } from "./attention.ts";
import { normalize } from "./find-room.ts";

export interface PlaceFilter {
  /** What was asked, cleaned for showing. */
  asked: string;
  /** The distinct place labels that matched, in first-seen (worst-first) order. */
  matched: string[];
  /** Every place label among the problem rooms read in detail, worst place first. */
  present: string[];
  /** The attention answer narrowed to the matching rooms; notReadInDetail and couldNotCheck kept, they could be here. */
  attention: Attention;
  /** Problem rooms read in detail whose place Zoom did not report: never matched, always said. */
  noPlace: number;
}

/** A place as tokens: "building N" and "floor N" (also "Nth floor", "bldg", "level") become one token each, so word
 *  order and ordinals do not matter and "Building 1" is never "Building 10" (Sonnet review of bfc0198). */
export const placeTokens = (text: string): Set<string> => {
  let t = ` ${normalize(text)} `;
  // Only a number or a one-letter code names a building ("Building 1", "Bldg B2"); "North Building, Floor 4" keeps
  // "building" as a word (Codex review of 9fa77ac).
  t = t.replace(/ (?:building|bldg|bld) ([0-9][a-z0-9]*|[a-z][0-9]*) /g, " building:$1 ").replace(/ (?:building|bldg|bld) ([0-9][a-z0-9]*|[a-z][0-9]*) /g, " building:$1 ");
  t = t.replace(/ (\d+)(?:st|nd|rd|th)? (?:floor|fl|level|lvl) /g, " floor:$1 ").replace(/ (?:floor|fl|level|lvl) (\d+)(?:st|nd|rd|th)? /g, " floor:$1 ");
  return new Set(t.split(" ").filter(Boolean));
};

/** A place matches when every asked token is in its label: "building 1 floor 4" finds "Building 1, 4th Floor". */
const matches = (label: string, want: Set<string>) => {
  const have = placeTokens(label);
  return [...want].every((w) => have.has(w));
};

/** Where a place label sits against an asked place: "here" when it matches, "elsewhere" only when it names a different
 *  building or floor than asked, "maybe" otherwise (a building-only code may hold the asked floor; Sonnet review of
 *  84eb80f). Null when the ask names no building or floor. Used only to choose which rooms to read first. */
export const placeMatcher = (asked: string): ((label: string) => "here" | "maybe" | "elsewhere") | null => {
  const want = placeTokens(asked.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 120));
  if (!want.size) return null;
  const typed = (set: Set<string>, kind: string) => [...set].filter((t) => t.startsWith(kind));
  return (label: string) => {
    const have = placeTokens(label);
    if ([...want].every((w) => have.has(w))) return "here";
    for (const kind of ["building:", "floor:"]) {
      const w = typed(want, kind);
      const h = typed(have, kind);
      if (w.length && h.length && !w.some((x) => h.includes(x))) return "elsewhere";
    }
    return "maybe";
  };
};

export const placeFilter = (a: Attention, asked: string): PlaceFilter => {
  const shown = asked.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 120);
  const present = [...new Set(a.rooms.map((r) => r.where).filter((w): w is string => !!w))];
  const want = placeTokens(shown);
  const rooms = want.size ? a.rooms.filter((r) => r.where && matches(r.where, want)) : [];
  const matched = [...new Set(rooms.map((r) => r.where!))];
  const count = (rs: AttentionRoom[], level: "critical" | "warning") => rs.filter((r) => r.level === level).length;
  return {
    asked: shown,
    matched,
    present,
    noPlace: a.rooms.filter((r) => !r.where).length,
    attention: { ...a, rooms, needAttention: rooms.length, counts: { critical: count(rooms, "critical"), warning: count(rooms, "warning") }, allClear: false, devicesClear: false },
  };
};

/** The caveats a place answer always carries: rooms whose place is unknown could be in it. */
export const placeGaps = (f: PlaceFilter, a: Attention): string => {
  const parts: string[] = [];
  if (f.noPlace) parts.push(`${f.noPlace === 1 ? "1 problem room has" : `${f.noPlace} problem rooms have`} no place from Zoom, so ${f.noPlace === 1 ? "it" : "they"} could be here too.`);
  if (a.notReadInDetail.length) parts.push(`${a.notReadInDetail.length === 1 ? "1 more problem room was" : `${a.notReadInDetail.length} more problem rooms were`} not read in detail, so ${a.notReadInDetail.length === 1 ? "its" : "their"} place is not known.`);
  if (a.couldNotCheck.length) parts.push(`Not everything could be read (${a.couldNotCheck.length}), so a room here could be missing.`);
  return parts.join(" ");
};

const lineOf = (r: AttentionRoom, i: number) =>
  `${i + 1}. ${r.name}${r.where ? ` (${r.where})` : ""}, id ${r.id}, ${r.level}${r.inMeeting ? ", in a meeting right now (fix after it ends)" : ""}: ${r.next}`;

/** The text for a place with no kind: its problem rooms worst first, or why there are none. */
export const placeText = (f: PlaceFilter, a: Attention): string => {
  const gaps = placeGaps(f, a);
  const label = f.matched.length === 1 ? f.matched[0]! : `places matching "${f.asked}"`;
  if (!f.matched.length) return noPlaceText(f, a);
  const rooms = f.attention.rooms;
  return `${rooms.length === 1 ? "1 problem room" : `${rooms.length} problem rooms`} in ${label} right now, worst first:\n${rooms.map(lineOf).join("\n")}${gaps ? `\n${gaps}` : ""}`;
};

/** No problem room's place matches: name the places present now, so the asker can re-ask in one step. */
export const noPlaceText = (f: PlaceFilter, a: Attention): string => {
  const gaps = placeGaps(f, a);
  const listFailed = !a.total && !a.rooms.length && /^Could not read the room list/.test(a.summary);
  if (listFailed) return a.summary;
  const shown = f.present.slice(0, 15);
  const present = shown.length ? ` Places with a problem room right now: ${shown.join("; ")}${f.present.length > shown.length ? `; and ${f.present.length - shown.length} more` : ""}.` : " No problem room with a reported place was read right now.";
  if (!placeTokens(f.asked).size) return `Give a building or floor to look in, like "Building 1" or "4th Floor".${present}`;
  // A real place whose rooms are all fine reads the same as a typo, so both are said (Sonnet review of bfc0198).
  return `No problem room ${gaps ? "that could be read " : ""}is in a place matching "${f.asked}" right now: either every room there is fine, or the place is named differently.${present}${gaps ? ` ${gaps}` : ""}`;
};
