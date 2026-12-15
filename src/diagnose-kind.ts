// diagnose_room with a kind (Muse assignment, 12/15): the attention list's kind words. The answer leads with that kind's
// findings for the room, each with its check, worst first as diagnose_room orders them; the room's other problems are
// counted by kind in one line, never hidden, and the full diagnosis follows unchanged. With no problem of that kind but
// another kind present, that is said plainly; "no problem" only off a complete read.
import type { RoomDiagnosis } from "./diagnose.ts";
import { classifyFindings } from "./find-room.ts";
import { type Kind, KINDS, kindOf, kindWords } from "./problem-kinds.ts";

export interface KindFocus {
  /** The kind asked for, or null when the word is not a kind. */
  kind: Kind | null;
  /** How many of the room's counted findings are of that kind, and how many are not. */
  matching: number;
  others: number;
  text: string;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export const kindFocus = (d: RoomDiagnosis, asked: string): KindFocus => {
  const cleaned = asked.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 60);
  const kind = kindOf(cleaned);
  if (!kind) return { kind: null, matching: 0, others: 0, text: `"${cleaned}" is not a kind of problem. Kinds: ${KINDS.join(", ")} (everyday words like "mic" or "screen" work). The full answer follows.` };
  const words = kindWords(kind);
  if (!d.room) return { kind, matching: 0, others: 0, text: `Focus on ${words}: not known; this room's details could not be read, so its problems are not known.` };
  const complete = d.couldNotCheck.length === 0;
  const { counted, side } = classifyFindings(d);
  const mine = counted.filter((c) => c.kinds.includes(kind));
  const rest = counted.filter((c) => !c.kinds.includes(kind));
  const restKinds = new Map<Kind, number>();
  for (const c of rest) for (const k of c.kinds) restKinds.set(k, (restKinds.get(k) ?? 0) + 1);
  const restBy = KINDS.filter((k) => restKinds.has(k)).map((k) => `${kindWords(k)} ${restKinds.get(k)}`).join("; ");
  const sideMine = side.filter((c) => c.kinds.includes(kind)).length;
  const sideNote = sideMine ? ` ${plural(sideMine, "device of this kind also reads", "devices of this kind also read")} offline with the room computer and ${sideMine === 1 ? "is" : "are"} not counted.` : "";
  const gap = complete ? "" : " Not everything about this room could be read, so there may be more.";
  // The health word is not a problem of its own when others are, but Zoom saying Critical is never left out (Sonnet review).
  const health = d.findings.some((f) => /^Health is /.test(f.subject)) && !counted.some((c) => /^Health is /.test(c.f.subject)) ? ` Zoom reports its health as ${d.room.health}.` : "";
  const otherLine = `${rest.length ? `Other problems in this room: ${rest.length} (${restBy}).` : "No other problem read in this room."}${health}`;
  let text: string;
  if (mine.length) {
    const lines = mine.map((c) => `- [${c.f.level}] ${c.f.subject}: ${c.f.detail} Check: ${c.f.check}`);
    text = `Focus on ${words}: ${plural(mine.length, "finding")} for this room right now, worst first:\n${lines.join("\n")}${sideNote ? `\n${sideNote.trim()}` : ""}\n${otherLine}${gap}`;
  } else if (rest.length) text = `Focus on ${words}: no problem of this kind read for this room right now, but it has ${plural(rest.length, "other problem")}: ${restBy}.${health}${sideNote}${gap}`;
  else if (complete) text = `Focus on ${words}: no problem of this kind read, and no other problem either; its details, alerts and devices read clean.`;
  else text = `Focus on ${words}: no problem of this kind found, but not everything about this room could be read (see below), so one could be missed.`;
  return { kind, matching: mine.length, others: rest.length, text };
};
