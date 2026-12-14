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

/** A place matches when the asked words appear in its label as whole words: "building 1" is never "Building 10". */
const matches = (label: string, q: string) => ` ${normalize(label)} `.includes(` ${q} `);

export const placeFilter = (a: Attention, asked: string): PlaceFilter => {
  const shown = asked.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 80);
  const q = normalize(shown);
  const present = [...new Set(a.rooms.map((r) => r.where).filter((w): w is string => !!w))];
  const rooms = q ? a.rooms.filter((r) => r.where && matches(r.where, q)) : [];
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
  return `No problem room ${gaps ? "that could be read " : ""}is in a place matching "${f.asked}" right now.${present}${gaps ? ` ${gaps}` : ""}`;
};
