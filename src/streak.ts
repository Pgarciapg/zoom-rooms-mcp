// A room's problem streak in the checks what_changed saved (12/10 rule, shared with get_rooms_needing_attention 12/11):
// saved checks in a row, newest first, whose room list showed the room with a problem. Every saved check counts, and one
// that does not show the room ends the streak; it is never bridged. Kept apart so attention.ts and diagnose-rooms.ts
// do not import each other.
import { ago } from "./ago.ts";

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

/** Saved checks what_changed keeps (HISTORY_KEEP in changes.ts; repeated here so the card's bundle never pulls in changes.ts). */
export const KEPT_CHECKS = 5;

/** A room's streak in words: "a problem in each of the last 3 saved checks (first seen about 3 h ago)". A streak through
 *  every kept check says the problem may be older (Codex review of ea2b124). `held` is how many saved checks there are. */
export const streakWords = (room: { streak?: number; streakSince?: string }, now: number, held: number): string => {
  if (!room.streak) return "";
  const since = room.streakSince ? ago(room.streakSince, now) : null;
  const all = room.streak >= held && held >= KEPT_CHECKS;
  return `${room.streak === 1 ? "a problem in the last saved check only" : `a problem in each of the last ${room.streak} saved checks`}${since ? ` (first seen ${since} ago${all ? ` or earlier; only the last ${KEPT_CHECKS} saved checks are kept` : ""})` : ""}`;
};

/** The room's streak by its room-list id, or null when the newest saved check does not show it (or the id is blank). */
// Each check's problem ids as a Set, made once per list of checks, so a large account is not scanned per room
// (Codex review of 6d75a3e).
const problemSets = new WeakMap<object, Set<string>>();
const hasProblem = (check: { problems: string[] }, id: string) => {
  let set = problemSets.get(check);
  if (!set) problemSets.set(check, (set = new Set(check.problems)));
  return set.has(id);
};

export const streakOf = (checks: { at: string; problems: string[]; kinds?: Record<string, string> }[], id: string): Streak | null => {
  if (!id) return null;
  let n = 0;
  for (let i = checks.length - 1; i >= 0 && hasProblem(checks[i]!, id); i--) n++;
  if (!n) return null;
  const run = checks.slice(checks.length - n);
  // An unknown kind word (a later version, a hand edit) is no kind recorded, never a reason to drop the file.
  const kinds = run.map((c) => (c.kinds && Object.hasOwn(c.kinds, id) ? c.kinds[id] : undefined));
  const kind = kinds.every((k) => k && Object.hasOwn(PROBLEM_KIND_WORDS, k)) ? (new Set(kinds).size === 1 ? kinds[0]! : "varied") : undefined;
  return { streak: n, since: run[0]!.at, ...(kind ? { kind } : {}) };
};

/** The longest run of saved checks in a row that showed the room with a problem, anywhere in the kept checks (the latest
 *  run on a tie), with when its first and last checks ran; null when there is none. For "is this room flaky?" (12/11):
 *  a run that ended before the newest save still counts. */
export const longestRun = (checks: { at: string; problems: string[] }[], id: string): { checks: number; from: string; to: string; end: number } | null => {
  if (!id) return null;
  let best: { checks: number; from: string; to: string; end: number } | null = null;
  let n = 0;
  checks.forEach((c, i) => {
    n = hasProblem(c, id) ? n + 1 : 0;
    // `end` is the run's last check's index, so "ongoing" never depends on two checks having different times.
    if (n && (!best || n >= best.checks)) best = { checks: n, from: checks[i - n + 1]!.at, to: c.at, end: i };
  });
  return best;
};

/** How many of the saved checks from index `from` on showed the room with a problem. */
export const problemCount = (checks: { problems: string[] }[], id: string, from = 0) => (id ? checks.slice(from).filter((c) => hasProblem(c, id)).length : 0);
