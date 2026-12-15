// what_changed by kind of problem (Muse assignment, 12/15): the same kind words as get_rooms_needing_attention. A change
// is classed from its own line: online and offline lines are "offline", an opened or closed issue by the issue's words,
// a device or firmware line by its device's name, type and words; a line naming no kind is unknown. A change about the whole room (health, a rename, a room
// added or removed, a repeat problem, a recovery) has no kind that can be told: it is always shown, marked kind unknown,
// never dropped. Changes of another known kind are left out and counted.
import type { Change } from "./changes.ts";
import { type Kind, KINDS, kindOf, kindWords, lineKinds } from "./problem-kinds.ts";

/** The kinds a change is about, or null when its kind cannot be told. */
export const changeKinds = (c: Change): Kind[] | null => {
  const t = c.text;
  if (c.kind === "repeat" || /^(Now a repeat problem|Recovered:|Health |Renamed |New room |No longer in the account)/.test(t)) return null;
  if (/^(Went offline|Back online|Status now reads)/.test(t)) return ["offline"];
  const issue = /^(?:New issue|Issue closed): (.*)$/s.exec(t);
  // A line that names no kind (a device called "Rally Bar", an alert with no kind word) could be any kind: unknown, so
  // it is shown in every kind view, never filed as "other" and left out (Sonnet review of a959e52).
  const kinds = lineKinds(issue ? issue[1]! : t);
  return kinds.length ? kinds : null;
};

export interface KindChanges {
  /** The kind asked for, or null when the word is not a kind. */
  kind: Kind | null;
  /** Shown: changes of that kind, and changes whose kind cannot be told, in the report's order. */
  changes: Change[];
  /** How many shown changes are of unknown kind. */
  unknown: number;
  /** Changes of another known kind, left out. */
  leftOut: number;
  text: string;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** `changes`: the changes to filter (the whole report's, or one place's); `where`: " in <place>" or "". */
export const changesOfKind = (changes: Change[], asked: string, where = ""): KindChanges => {
  const cleaned = asked.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 60);
  const kind = kindOf(cleaned);
  if (!kind) return { kind: null, changes: [], unknown: 0, leftOut: 0, text: `"${cleaned}" is not a kind of problem. Kinds: ${KINDS.join(", ")} (everyday words like "mic" or "screen" work). Ask without a kind for every change.` };
  const shown: Change[] = [];
  let unknown = 0;
  let leftOut = 0;
  for (const c of changes) {
    const k = changeKinds(c);
    if (k === null) {
      shown.push(c);
      unknown++;
    } else if (k.includes(kind)) shown.push(c);
    else leftOut++;
  }
  const known = shown.length - unknown;
  const filtered = `Filtered to ${kindWords(kind)} changes${where}: ${plural(known, "change")} of that kind${unknown ? `, plus ${plural(unknown, "change")} whose kind cannot be told (shown, marked kind unknown)` : ""}; ${plural(leftOut, "change")} of other kinds left out. Ask without a kind for every change.`;
  const lines = shown.map((c) => `- ${c.room}: [${c.direction}]${changeKinds(c) === null ? " [kind unknown]" : ""} ${c.text}`);
  return { kind, changes: shown, unknown, leftOut, text: lines.length ? `${filtered}\n${lines.join("\n")}` : filtered };
};
