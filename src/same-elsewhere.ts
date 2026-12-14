// "Is this just this room, or fleet-wide?" (Muse assignment, 12/14): for a room diagnose_room found a problem in, which
// other rooms have a problem of the same kind right now, by the kind rules in problem-kinds.ts. Current problems only,
// read from get_rooms_needing_attention's answer; nothing from saved history.
import type { Attention } from "./attention.ts";
import type { RoomDiagnosis } from "./diagnose.ts";
import { roomKinds, type Kind } from "./problem-kinds.ts";

/** Other rooms named per kind; the rest are counted. */
export const ELSEWHERE_LIMIT = 5;

export interface SameElsewhere {
  /** One entry per kind of problem this room has now ("other" left out: it says nothing shared). */
  kinds: { kind: Kind; rooms: { id: string; name: string; where: string | null }[]; more: number }[];
  /** Why more rooms could share a kind than are named (unread rooms, gaps), or null. */
  note: string | null;
  text: string;
}

const KIND_NAMES: Record<Kind, string> = {
  offline: "a room computer offline",
  camera: "a camera problem",
  audio: "an audio problem",
  display: "a display problem",
  controller: "a controller problem",
  performance: "a load (CPU or memory) problem",
  firmware: "a firmware problem",
  network: "a network problem",
  other: "another problem",
};

/** This room's kinds now, from its diagnosis: each finding's subject and evidence, read like an open alert. */
export const diagnosisKinds = (d: RoomDiagnosis): Kind[] => {
  if (!d.room || !d.findings.length) return [];
  // A finding resting on an open issue reads as an issue; one resting only on a device row ("Rally (Camera): Offline")
  // reads as a device, so an offline computer's side-effect device outages add no kinds, as in the attention list
  // (Sonnet review of 6a44d4a).
  const fromIssue = (f: RoomDiagnosis["findings"][number]) => /^Open issue/i.test(f.detail) || !/\([^()]+\): /.test(f.subject);
  const issues = d.findings.filter(fromIssue).map((f) => ({ issue: `${f.subject}: ${f.detail}`, severity: f.level, since: f.since }));
  const devices = d.findings.filter((f) => !fromIssue(f)).map((f) => f.subject);
  return roomKinds({ status: d.room.status, issues, devices }).filter((k) => k !== "other");
};

/** Same kinds elsewhere, or null when this room has no problem of a known kind (nothing to compare). */
export const sameElsewhere = (d: RoomDiagnosis, a: Attention, ids: string[] = []): SameElsewhere | null => {
  const kinds = diagnosisKinds(d);
  if (!kinds.length) return null;
  const self = new Set([d.room?.id, ...ids].filter((x): x is string => !!x));
  const others = a.rooms.filter((r) => !self.has(r.id)).map((r) => ({ room: r, kinds: roomKinds(r) }));
  const entries = kinds.map((kind) => {
    const rooms = others.filter((o) => o.kinds.includes(kind)).map((o) => ({ id: o.room.id, name: o.room.name, where: o.room.where }));
    return { kind, rooms: rooms.slice(0, ELSEWHERE_LIMIT), more: Math.max(0, rooms.length - ELSEWHERE_LIMIT) };
  });

  // The other rooms' kinds come from a fresh read of the account; a part not read means more rooms could share it.
  const listFailed = !a.total && !a.rooms.length && /^Could not read the room list/.test(a.summary);
  // notReadInDetail holds names: the room itself is never one of "more problem rooms" (Sonnet review of 6a44d4a).
  const unread = a.notReadInDetail.filter((n) => !self.has(n) && n !== d.room?.name).length;
  const gaps = [
    listFailed ? "The room list could not be read, so other rooms were not compared." : "",
    !listFailed && unread ? `${unread} more problem ${unread === 1 ? "room was" : "rooms were"} not read in detail, so more rooms could share it.` : "",
    !listFailed && a.couldNotCheck.length ? "Not everything about other rooms could be read, so more rooms could share it." : "",
  ].filter(Boolean);
  const note = gaps.length ? gaps.join(" ") : null;
  if (listFailed) return { kinds: [], note, text: `Same problem elsewhere: ${note}` };

  const place = (r: { name: string; where: string | null }) => `${r.name}${r.where ? ` (${r.where})` : ""}`;
  const parts = entries.map((e) => {
    const n = e.rooms.length + e.more;
    // With anything about other rooms unread, "just this room" is never claimed (Sonnet review of 6a44d4a).
    // Only rooms Zoom's room list shows with a problem are read, so the claim is about those (Codex review of cfdeb11).
    if (!n)
      return note
        ? `no other problem room that could be read has ${KIND_NAMES[e.kind]} right now`
        : `no other room Zoom lists with a problem has ${KIND_NAMES[e.kind]} right now, so this looks like just this room`;
    const names = `${e.rooms.map(place).join(", ")}${e.more ? `, and ${e.more} more` : ""}`;
    return `${n === 1 ? "1 other room has" : `${n} other rooms have`} ${KIND_NAMES[e.kind]} right now (${names}), so this may not be just this room`;
  });
  const text = `Same problem elsewhere: ${parts.map((p, i) => (i ? p : p[0]!.toUpperCase() + p.slice(1))).join("; ")}.${note ? ` ${note}` : ""}`;
  return { kinds: entries, note, text };
};
