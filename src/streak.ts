// A room's problem streak in the checks what_changed saved (12/10 rule, shared with get_rooms_needing_attention 12/11):
// saved checks in a row, newest first, whose room list showed the room with a problem. Every saved check counts, and one
// that does not show the room ends the streak; it is never bridged. Kept apart so attention.ts and diagnose-rooms.ts
// do not import each other.

/** What a tool is given about saved checks: the checks (oldest first), or why they could not be read. */
export type SavedChecks = { checks: { at: string; problems: string[]; full?: boolean; kinds?: Record<string, string> }[] } | { error: string };

export const PROBLEM_KIND_WORDS: Record<string, string> = { offline: "offline", critical: "Critical health", warning: "Warning health" };

export interface Streak {
  /** Saved checks in a row, newest first, that showed the room with a problem (1 or more). */
  streak: number;
  /** When the first check of the streak ran. */
  since: string;
  /** One kind when every check in the streak recorded the same, "varied" when they differ; absent when any recorded none. */
  kind?: string;
}

/** The room's streak by its room-list id, or null when the newest saved check does not show it (or the id is blank). */
export const streakOf = (checks: { at: string; problems: string[]; kinds?: Record<string, string> }[], id: string): Streak | null => {
  if (!id) return null;
  let n = 0;
  for (let i = checks.length - 1; i >= 0 && checks[i]!.problems.includes(id); i--) n++;
  if (!n) return null;
  const run = checks.slice(checks.length - n);
  // An unknown kind word (a later version, a hand edit) is no kind recorded, never a reason to drop the file.
  const kinds = run.map((c) => (c.kinds && Object.hasOwn(c.kinds, id) ? c.kinds[id] : undefined));
  const kind = kinds.every((k) => k && Object.hasOwn(PROBLEM_KIND_WORDS, k)) ? (new Set(kinds).size === 1 ? kinds[0]! : "varied") : undefined;
  return { streak: n, since: run[0]!.at, ...(kind ? { kind } : {}) };
};
