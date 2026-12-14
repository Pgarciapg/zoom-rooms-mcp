// Rooms by the kind of problem they have right now (Muse assignment, 12/14): camera, audio, display, offline and so on,
// read from the same open issues and device rows get_rooms_needing_attention already reads. Current problems only; no
// saved-history claims. With no kind it counts every kind present; a kind that matches nothing names the kinds that do.
import type { Attention, AttentionRoom } from "./attention.ts";

/** Kinds in the order they are counted and listed. Each issue or device line gets the first kind whose words it uses. */
export const KINDS = ["offline", "camera", "audio", "display", "controller", "performance", "firmware", "network", "other"] as const;
export type Kind = (typeof KINDS)[number];

const KIND_WORDS: Record<Kind, string> = {
  offline: "room computer offline",
  camera: "camera",
  audio: "audio (microphone or speaker)",
  display: "display",
  controller: "controller or touch panel",
  performance: "slow or overloaded (CPU or memory)",
  firmware: "firmware or update",
  network: "network",
  other: "other problem (no camera, audio, display or other known kind in the alert)",
};

// A line gets every kind whose words it uses ("Camera firmware out of date" is camera and firmware), except that a load
// problem on a controller is a load problem, not a broken controller (Sonnet review of 669146e).
const LINE_RULES: [Exclude<Kind, "offline" | "other">, RegExp][] = [
  ["performance", /\b(cpu|memory|ram|overload\w*|high load|running slow\w*)\b/i],
  ["firmware", /\b(firmware|update|upgrade|out of date|outdated)\b/i],
  ["camera", /\b(camera\w*|cam|webcam\w*)\b/i],
  ["audio", /\b(mic|mics|microphone\w*|speaker\w*|audio|soundbar|sound|echo)\b/i],
  ["display", /\b(display\w*|hdmi|screen\w*|monitor\w*|tv|projector\w*)\b/i],
  ["controller", /\b(controller\w*|touch|tablet|scheduler|tap)\b/i],
  ["network", /\b(network|wi-?fi|ethernet|lan|packet loss|bandwidth|dns|poe)\b/i],
];

/** Words people use for each kind, so "mic" or "cameras" asks for the right one. */
const ALIASES: Record<string, Kind> = {
  offline: "offline", down: "offline", unreachable: "offline", computer: "offline", pc: "offline",
  camera: "camera", cam: "camera", cameras: "camera", video: "camera", webcam: "camera",
  audio: "audio", mic: "audio", mics: "audio", microphone: "audio", microphones: "audio", speaker: "audio", speakers: "audio", sound: "audio",
  display: "display", displays: "display", screen: "display", screens: "display", tv: "display", monitor: "display", hdmi: "display",
  controller: "controller", controllers: "controller", touch: "controller", tablet: "controller", panel: "controller",
  performance: "performance", cpu: "performance", memory: "performance", slow: "performance", load: "performance",
  firmware: "firmware", update: "firmware", updates: "firmware",
  network: "network", wifi: "network", "wi-fi": "network", ethernet: "network",
  other: "other",
};

/** The kind a person asked for, or null when the word is not a kind. */
export const kindOf = (asked: string): Kind | null => {
  const w = asked.normalize("NFKC").toLowerCase().replace(/[^a-z0-9-]+/g, " ").trim();
  if (!w) return null;
  if (Object.hasOwn(ALIASES, w)) return ALIASES[w]!;
  // "camera problem", "audio issues": the first word that is a kind.
  for (const part of w.split(" ")) if (Object.hasOwn(ALIASES, part)) return ALIASES[part]!;
  return null;
};

/** The kinds of problem one room has right now, in KINDS order; "other" only when nothing else names it. */
export const roomKinds = (room: Pick<AttentionRoom, "status" | "issues" | "devices">): Kind[] => {
  const found = new Set<Kind>();
  if (/^offline$/i.test(room.status.trim())) found.add("offline");
  // With the room computer offline, its devices read offline as a side effect: only open issues add kinds then, so a
  // camera listed down with the computer is no camera problem (Sonnet review of 669146e).
  const offline = found.has("offline");
  for (const line of [...room.issues.map((i) => i.issue), ...(offline ? [] : room.devices)]) {
    const kinds = LINE_RULES.filter(([, re]) => re.test(line))
      .map(([k]) => k)
      .filter((k, _, all) => !(k === "controller" && all.includes("performance")));
    if (!kinds.length) found.add("other");
    for (const k of kinds) found.add(k);
  }
  // A problem room with no issue, no device line and an up computer: its health said Warning or Critical, nothing more.
  if (!found.size) found.add("other");
  // "other" is dropped when a known kind explains the room too: it then only meant one unclassified line among others.
  if (found.size > 1) found.delete("other");
  return KINDS.filter((k) => found.has(k));
};

export interface KindCount {
  kind: Kind;
  words: string;
  rooms: number;
}

export interface KindView {
  /** The kind asked for, or null for the count of every kind. */
  kind: Kind | null;
  /** What was asked, as given (cleaned), when it named no kind. */
  unknown: string | null;
  /** Rooms read in detail that have each kind present right now, most rooms first. */
  counts: KindCount[];
  /** For a kind: its rooms, worst first (the attention order). */
  rooms: AttentionRoom[];
  text: string;
}

const where = (r: AttentionRoom) => (r.where ? ` (${r.where})` : "");
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The attention answer seen by kind of problem: counts of every kind, or one kind's rooms worst first. */
export const kindView = (a: Attention, asked?: string | null): KindView => {
  const tagged = a.rooms.map((r) => ({ room: r, kinds: roomKinds(r) }));
  const counts = KINDS.map((kind) => ({ kind, words: KIND_WORDS[kind], rooms: tagged.filter((t) => t.kinds.includes(kind)).length }))
    .filter((c) => c.rooms > 0)
    .sort((x, y) => y.rooms - x.rooms || KINDS.indexOf(x.kind) - KINDS.indexOf(y.kind));
  // Problem rooms past the detail limit were never read, so their kind is unknown: always said, never guessed.
  const unread = a.notReadInDetail.length
    ? ` ${plural(a.notReadInDetail.length, "more problem room was", "more problem rooms were")} not read in detail, so ${a.notReadInDetail.length === 1 ? "its" : "their"} kind is not known.`
    : "";
  const gaps = a.couldNotCheck.length ? ` Not everything could be read (${a.couldNotCheck.length}), so a room's kind could be missing.` : "";
  const present = counts.length ? counts.map((c) => `${c.kind} ${c.rooms}`).join(", ") : "";

  // The room list itself could not be read: that error is the answer, never "no room has" (Sonnet review of 669146e).
  if (!a.total && !a.rooms.length && a.couldNotCheck.some((c) => c.startsWith("Room list: ")) && /^Could not read the room list/.test(a.summary))
    return { kind: asked ? kindOf(asked) : null, unknown: null, counts: [], rooms: [], text: a.summary };

  const cleaned = asked == null ? "" : asked.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 40);
  if (!cleaned) {
    const text = a.rooms.length
      ? `Problem rooms by kind right now: ${counts.map((c) => `${c.words} ${c.rooms}`).join("; ")}. A room with two kinds counts in each.${unread}${gaps}`
      : `No problem room was read in detail right now, so there are no kinds to count.${unread}${gaps}`;
    return { kind: null, unknown: null, counts, rooms: [], text };
  }

  const kind = kindOf(cleaned);
  if (!kind) {
    const text = `"${cleaned}" is not a kind of problem this tool knows.${present ? ` Kinds present right now: ${present}.` : " No problem room was read in detail right now."} Known kinds: ${KINDS.join(", ")}.${unread}${gaps}`;
    return { kind: null, unknown: cleaned, counts, rooms: [], text };
  }

  const rooms = tagged.filter((t) => t.kinds.includes(kind)).map((t) => t.room);
  if (!rooms.length) {
    const text = `No room has a ${KIND_WORDS[kind]} problem right now.${present ? ` Kinds present right now: ${present}.` : " No problem room was read in detail right now."}${unread}${gaps}`;
    return { kind, unknown: null, counts, rooms, text };
  }
  const lines = rooms.map((r, i) => `${i + 1}. ${r.name}${where(r)}, ${r.level}: ${r.next}`);
  const text = `${plural(rooms.length, "room")} with a ${KIND_WORDS[kind]} problem right now, worst first:\n${lines.join("\n")}${unread || gaps ? `\n${(unread + gaps).trim()}` : ""}`;
  return { kind, unknown: null, counts, rooms, text };
};
