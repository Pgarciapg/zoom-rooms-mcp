import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { roomsNeedingAttention } from "./attention.ts";
import { attentionCard } from "./card-model.ts";
import { diagnoseRoom, diagnosisText } from "./diagnose.ts";
import { MAX_ATTENDEES } from "./move-to.ts";
import { diagnoseRooms, type CheckHistoryInput } from "./diagnose-rooms.ts";
import { KINDS, kindOf, kindView, roomKinds } from "./problem-kinds.ts";
import { changesOfKind } from "./changes-kind.ts";
import { kindFocus } from "./diagnose-kind.ts";
import { sameElsewhere } from "./same-elsewhere.ts";
import { noPlaceText, placeFilter, placeMatcher, placeText } from "./place-filter.ts";
import { changesInPlace } from "./changes-place.ts";
import { PlaceNamer } from "./locations.ts";
import { findRoom, findRoomText, MATCH_LIST_LIMIT, QUERY_MAX } from "./find-room.ts";
import { findFreeRoom } from "./free-room.ts";
import { locationSummary } from "./location-summary.ts";
import { CARD_HTML } from "./generated/card.ts";
import { EarlierDemoZoomRoomsClient, ZoomApiError, type ZoomRoomsClient } from "./client.ts";
import { compare, DETAIL_BUDGET_MS, defaultSnapshotPath, FileSnapshotStore, MemorySnapshotStore, nextSnapshot, readAccount, type Snapshot, type SnapshotStore } from "./changes.ts";
import { CARD_URI, SERVER_NAME, SERVER_VERSION } from "./version.ts";
import { registerPrompts } from "./prompts.ts";

export type Source = "zoom" | "demo";

export interface ServerOptions {
  client: ZoomRoomsClient;
  source: Source;
  /** Built attention card HTML. Defaults to the bundled card; pass null to serve the tools without it. */
  cardHtml?: string | null;
  /** Where what_changed keeps the last check. Default: demo keeps a seeded copy in memory; live a private file on this computer. */
  snapshots?: SnapshotStore;
  /** Fingerprint of the Zoom account (accountFingerprint), so two accounts are never compared. Required for live what_changed. */
  account?: string;
  now?: () => number;
  /** Longest any tool takes before it answers anyway (default ANSWER_BUDGET_MS). For tests. */
  answerBudgetMs?: number;
}

/**
 * Every tool answers within this, waits and Zoom paging included, so a default MCP client (60 s) always gets a reply
 * (Codex review, 11/25). Past it the tool answers with a clear "Zoom was too slow" error, and what_changed saves nothing.
 */
export const ANSWER_BUDGET_MS = 50_000;

const tooSlow = (ms: number) =>
  fail(new Error(`Zoom was too slow to answer within ${Math.round(ms / 1000)} s, so this call stopped before the chat app gives up. Nothing was saved or changed. Try again in a minute.`));

/** Runs a tool handler, but answers with tooSlow once the budget is spent. `late()` tells the handler it was cut off. */
const inTime =
  <A, R>(ms: number, run: (args: A, late: () => boolean, startedAt: number) => Promise<R>) =>
  async (args: A) => {
    const startedAt = Date.now();
    let cut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"late">((resolve) => {
      timer = setTimeout(() => resolve("late"), ms);
    });
    const work = Promise.resolve().then(() => run(args, () => cut, startedAt));
    work.catch(() => undefined);
    try {
      const got = await Promise.race([work, late]);
      if (got === "late") {
        cut = true;
        return tooSlow(ms);
      }
      return got as R;
    } finally {
      clearTimeout(timer);
    }
  };

/** Demo mode's saved previous check: the campus a day earlier. Never touches the real file. */
export const demoBaseline = async (now: number): Promise<Snapshot> => {
  const earlier = new EarlierDemoZoomRoomsClient();
  return nextSnapshot(await readAccount(earlier, null), null, "demo", now - 86_400_000);
};

/** Every tool only reads from Zoom. */
export const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;

const roomId = z.string().min(1).describe("Zoom Room id (the `id` from list_zoom_rooms)");

const json = (data: unknown, source: Source) => ({
  content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
  structuredContent: { source, data } as Record<string, unknown>,
});

const fail = (error: unknown) => ({
  content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }],
  isError: true,
});

const guard =
  <A>(run: (args: A) => Promise<unknown>, source: Source) =>
  async (args: A) => {
    try {
      return json(await run(args), source);
    } catch (error) {
      return fail(error);
    }
  };

/** what_changed writes only its own snapshot file on this computer; it never changes anything in Zoom. */
export const SAVES_LOCALLY = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } as const;

export const TOOL_NAMES = ["get_rooms_needing_attention", "what_changed", "diagnose_rooms", "diagnose_room", "find_room", "find_free_room", "rooms_by_location", "list_zoom_rooms", "get_zoom_room", "get_zoom_room_devices"] as const;

/**
 * The client a tool call uses: every room-list read stops paging at the call's own deadline and returns what it read,
 * marked not whole, so a slow Zoom gives a partial answer instead of a bare timeout (Codex review, 11/26).
 */
const timedClient = (c: ZoomRoomsClient, deadline: number): ZoomRoomsClient => {
  // Every other read fails with a clear "ran out of time" once the deadline passes, so the tool's own "could not
  // read" paths turn it into a partial answer instead of the whole call hitting the hard cap (Sonnet review, 11/26).
  const by = <T>(what: string, read: () => Promise<T>): Promise<T> => {
    const left = deadline - Date.now();
    const outOfTime = () => new ZoomApiError(504, `Zoom was slow, so ${what} was not read in time to answer.`);
    if (left <= 0) return Promise.reject(outOfTime());
    let timer: ReturnType<typeof setTimeout> | undefined;
    const work = read();
    work.catch(() => undefined);
    return Promise.race([work, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(outOfTime()), left)))]).finally(() => clearTimeout(timer));
  };
  return {
    listRooms: (o) => c.listRooms({ deadline: Math.min(deadline, o?.deadline ?? Infinity) }),
    getRoom: (id) => by("the room's details", () => c.getRoom(id)),
    getRoomDevices: (id) => by("the room's devices", () => c.getRoomDevices(id)),
    ...(c.listLocations ? { listLocations: () => by("the location list", () => c.listLocations!()) } : {}),
  };
};

export const createServer = ({ client, source, cardHtml: cardOption, snapshots, account, now = Date.now, answerBudgetMs = ANSWER_BUDGET_MS }: ServerOptions): McpServer => {
  const budget = answerBudgetMs;
  // Inner reads stop a little before the hard cap, so what they read is still sent back.
  const zoomFor = (startedAt: number) => timedClient(client, startedAt + budget * 0.9);
  let store: SnapshotStore | null = snapshots ?? null;
  let changesQueue: Promise<unknown> = Promise.resolve();
  const accountKey = source === "demo" ? "demo" : account;
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
  const note = source === "demo" ? " (demo data: a fictional campus, not a real Zoom account)" : "";

  const cardHtml = cardOption === undefined ? CARD_HTML : cardOption;
  if (cardHtml) {
    // The card talks only to the host bridge; it loads nothing from the network.
    const resource = { uri: CARD_URI, mimeType: RESOURCE_MIME_TYPE, text: cardHtml, _meta: { ui: { csp: { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] } } } };
    registerAppResource(server, "Zoom Rooms attention card", CARD_URI, { description: "Rooms needing attention, worst first, with each room's next step." }, async () => ({ contents: [resource] }));
  }

  const attentionConfig = {
    title: "Rooms needing attention",
    description: `Start here. Which Zoom Rooms need attention right now: problem rooms worst first (critical, then warning; offline rooms first), each with its open issues, the devices that are not online, whether a meeting is running in it now, and a plain next step. Rooms it could not read are listed apart, and it never reports all clear while something could not be read. Pass kind (camera, audio, display, offline, ...) for only the rooms with that kind of problem now, worst first, or "all" for a count of each kind present. Pass place (a building or floor) for only that place's problem rooms, alone or with kind${note}.`,
    inputSchema: {
      kind: z.string().max(60).optional().describe(`Only rooms with this kind of problem right now: ${KINDS.join(", ")} (everyday words like "mic" or "screen" work). Pass "all" for a count of every kind present. Leave out for the full list.`),
      place: z.string().min(1).max(120).optional().describe('Only problem rooms in this place, by building or floor as the list shows it, like "Building 1", "4th Floor" or "Building 1 Floor 4" (any order; "Building 1" is never "Building 10"). Works with kind. A place that matches nothing names the places with a problem room now.'),
    },
    annotations: READ_ONLY,
  };
  const runAttention = inTime(budget, async (args: { kind?: string; place?: string }, _late, startedAt) => {
    try {
      const result = await roomsNeedingAttention(zoomFor(startedAt), undefined, now(), { history: await savedHistory(), place: args?.place !== undefined ? placeMatcher(args.place) : null });
      // By kind of problem and/or place (Muse assignments, 12/14): current problems only, the same reads as the full list.
      if (args?.kind !== undefined || args?.place !== undefined) {
        const pf = args.place !== undefined ? placeFilter(result, args.place) : null;
        const base = pf ? pf.attention : result;
        const label = pf ? (pf.matched.length === 1 ? pf.matched[0]! : `places matching "${pf.asked}"`) : "";
        let text: string;
        let rooms = base.rooms;
        let kindInfo: Record<string, unknown> | undefined;
        if (pf && !pf.matched.length) {
          text = noPlaceText(pf, result);
          rooms = [];
        } else if (args.kind !== undefined) {
          const asked = args.kind.trim();
          const view = kindView(base, /^(all|any|every|everything|\*)$/i.test(asked) ? "" : asked);
          rooms = view.kind ? view.rooms : [];
          // With a place, its own gap (rooms Zoom gave no place) is said too (Muse assignment, 12/14).
          const noPlace = pf?.noPlace ? ` ${pf.noPlace === 1 ? "1 problem room has" : `${pf.noPlace} problem rooms have`} no place from Zoom, so ${pf.noPlace === 1 ? "it" : "they"} could be here too.` : "";
          // Unread rooms' place is unknown as well as their kind, so they could be here (Sonnet review of bfc0198).
          const unreadPlace = pf && result.notReadInDetail.length ? ` Their place is not known either, so ${result.notReadInDetail.length === 1 ? "it" : "they"} could be here.` : "";
          text = pf ? `In ${label}: ${view.text}${unreadPlace}${noPlace}` : view.text;
          kindInfo = { kind: view.kind, unknown: view.unknown, counts: view.counts, rooms: view.rooms.map((r) => r.id) };
        } else {
          text = placeText(pf!, result);
        }
        // The card and the data show what the text shows: the filtered rooms under the filter's own headline, never the
        // full list's count (Sonnet review of 669146e). Never an all-clear: other rooms may still need attention.
        const shown = {
          ...result,
          summary: text,
          rooms,
          needAttention: rooms.length,
          counts: { critical: rooms.filter((r) => r.level === "critical").length, warning: rooms.filter((r) => r.level === "warning").length },
          allClear: false,
          devicesClear: false,
        };
        const placeInfo = pf ? { asked: pf.asked, matched: pf.matched, present: pf.present, noPlace: pf.noPlace } : undefined;
        return {
          content: [{ type: "text" as const, text }],
          structuredContent: { source, ...shown, ...(kindInfo ? { kindView: kindInfo } : {}), ...(placeInfo ? { placeView: placeInfo } : {}) } as Record<string, unknown>,
          _meta: { card: attentionCard(shown, source) },
        };
      }
      // Per-kind counts on the plain list (Muse assignment, 12/15): one line, the same counts as kind "all" (zero kinds
      // left out), only of rooms read in detail; rooms past the read limit are said, never counted. The headline (the
      // card's first line) is unchanged; the line goes before the closing pointer.
      // A room whose details or devices could not be read has no known kind, so it is left out, never counted as "other"
      // (Sonnet review of 081029a).
      const failed = (name: string) => result.couldNotCheck.some((c) => c.startsWith(`${name} details:`) || c.startsWith(`${name} devices:`) || c.startsWith(`${name || "A room with no name"}: no usable Zoom id`));
      const counted = result.rooms.filter((r) => !failed(r.name));
      const byKind = counted.length ? kindView({ ...result, rooms: counted, notReadInDetail: [], couldNotCheck: [] }, "") : null;
      let summary = result.summary;
      if (byKind?.counts.length) {
        const notCounted = result.notReadInDetail.length + (result.rooms.length - counted.length);
        const unread = notCounted ? ` ${notCounted === 1 ? "1 problem room is" : `${notCounted} problem rooms are`} not counted: ${notCounted === 1 ? "its" : "their"} kind is not known (not read in detail, or ${notCounted === 1 ? "its" : "their"} details could not be read).` : "";
        const two = counted.some((r) => roomKinds(r).length > 1) ? " A room with two kinds counts in each." : "";
        const line = `By kind (rooms read in detail): ${byKind.counts.map((c) => `${c.words} ${c.rooms}`).join("; ")}.${two}${unread}`;
        const lines = summary.split("\n");
        const at = lines.lastIndexOf("For one room's full answer, call diagnose_room with its id.");
        lines.splice(at >= 0 ? at : lines.length, 0, line);
        summary = lines.join("\n");
      }
      const plain = { ...result, summary, ...(byKind?.counts.length ? { kindCounts: byKind.counts.map((c) => ({ kind: c.kind, rooms: c.rooms })) } : {}) };
      // The card reads _meta.card; content and structuredContent are exactly what they are without the card.
      return { content: [{ type: "text" as const, text: summary }], structuredContent: { source, ...plain } as Record<string, unknown>, _meta: { card: attentionCard(result, source) } };
    } catch (error) {
      return fail(error);
    }
  });
  if (cardHtml) registerAppTool(server, "get_rooms_needing_attention", { ...attentionConfig, _meta: { ui: { resourceUri: CARD_URI, visibility: ["model", "app"] } } }, runAttention);
  else server.registerTool("get_rooms_needing_attention", attentionConfig, runAttention);

  server.registerTool(
    "what_changed",
    {
      title: "What changed since the last check",
      description: `Compares the Zoom Rooms account with the last time this tool ran: rooms that went offline or came back, health that got worse or better, issues opened or closed, devices that dropped or recovered, device firmware that changed, and rooms added or removed, worst first. It also says when a room recovered after 3 or more checks with a problem, and when a room becomes a repeat problem (a problem in this check and the 2 saved before it), counted apart from changes. Then saves this check as the new starting point, in a private file on this computer only (nothing is sent anywhere and nothing in Zoom changes). The first run says there is nothing to compare yet. Anything that could not be read now or last time is listed as not compared, never as fixed or cleared${note}.`,
      inputSchema: {
        save: z.boolean().optional().describe("Save this check as the new starting point (default true). Set false to compare without moving it. Ignored with place or kind: a filtered view never saves, so the rest of the account's changes are still there next time."),
        place: z.string().min(1).max(120).optional().describe('Only changes in this place, by building and/or floor in any order, like "Building 1" or "Building 1 Floor 4" ("Building 1" is never "Building 10"). A place that matches nothing names the places with rooms now.'),
        kind: z.string().min(1).max(60).optional().describe(`Only changes of this kind of problem: ${KINDS.join(", ")} (everyday words like "mic" or "screen" work). Changes whose kind cannot be told (health, a rename, a room added or removed, a repeat problem) stay shown, marked kind unknown; the rest are counted as left out. Works with place. A kind view never saves, like a place view.`),
      },
      annotations: SAVES_LOCALLY,
    },
    // One what_changed at a time (Codex review, 11/25): a slow older call finishing last would otherwise overwrite the
    // newer saved check. Each call waits for the one before it, then reads and saves on its own.
    // The wait behind an earlier call counts against this call's own budget (Codex review, 11/25).
    inTime(budget, ({ save, place, kind }: { save?: boolean; place?: string; kind?: string }, late, startedAt) => {
      // A place or kind view never moves the starting point: saving it would hide the rest of the account's changes from
      // the next full check (12/14, 12/15).
      const keep = place === undefined && kind === undefined ? (save ?? true) : false;
      // A call already answered "too slow" while it waited never reads Zoom, so retries never pile up (Sonnet review, 11/26).
      const run = changesQueue.then(() => (late() ? tooSlow(budget) : whatChanged(keep, late, startedAt + Math.min(DETAIL_BUDGET_MS, budget * 0.8), place, kind)));
      changesQueue = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    }),
  );

  // Repeat problems read the checks what_changed saved (12/10); read only, nothing is saved here.
  async function savedHistory(): Promise<CheckHistoryInput> {
    try {
      if (!accountKey) throw new Error("the Zoom account is not known");
      store ??= source === "demo" ? new MemorySnapshotStore(await demoBaseline(now())) : new FileSnapshotStore(defaultSnapshotPath(accountKey));
      const saved = store.load();
      if (saved && saved.account !== accountKey) throw new Error("the saved checks belong to a different Zoom account");
      return { checks: saved?.history ?? [] };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }

  async function whatChanged(save: boolean, late: () => boolean, deadline: number, place?: string, kind?: string) {
      try {
        const t = now();
        if (!accountKey) throw new Error("what_changed needs the Zoom account to keep its checks apart; start the server with credentials or --demo.");
        store ??= source === "demo" ? new MemorySnapshotStore(await demoBaseline(t)) : new FileSnapshotStore(defaultSnapshotPath(accountKey));
        let previous: Snapshot | null = null;
        let note2 = "";
        try {
          previous = store.load();
        } catch (error) {
          const why = error instanceof Error ? error.message : String(error);
          if (save && store instanceof FileSnapshotStore) note2 = `The earlier saved check could not be used: ${why}. It was kept as ${store.setAside(t)}, and this check starts fresh.`;
          else throw new Error(`Could not compare: ${why}.`);
        }
        if (previous && previous.account !== accountKey) throw new Error("The saved check belongs to a different Zoom account, so nothing was compared or saved. Point ZOOM_ROOMS_STATE at a file for this account.");
        const reading = await readAccount(timedClient(client, deadline), previous, { deadline });
        const report = compare(reading, previous, t);
        // One place (Muse assignment, 12/14): built before any save, so a check is never saved when the place view could
        // be missing a change (Codex review of f481078: a slow location lookup left rooms unplaced, and the save then
        // lost their changes for good).
        let view: ReturnType<typeof changesInPlace> | null = null;
        let placeBlocked = "";
        if (place !== undefined) {
          const namer = new PlaceNamer(timedClient(client, deadline));
          const placeOf = new Map<string, string | null>();
          for (const id of reading.rooms.keys()) {
            const code = reading.places?.get(id);
            placeOf.set(id, code ? await namer.name(code) : null);
          }
          const placeNote = namer.note();
          view = changesInPlace(report, reading, placeOf, place, placeNote, save);
          // A place view never saves (Codex reviews of f481078 and 52c0890): the saved check covers the whole account, so
          // saving it from an answer that shows one place would hide every change outside that answer from the next check.
          save = false;
          placeBlocked = "This check was NOT saved: a place view never saves, so no change outside this answer is lost. Run what_changed without a place to save a starting point.";
        }
        // By kind (Muse assignment, 12/15): never saves either, for the same reason as a place view.
        if (kind !== undefined) {
          save = false;
          placeBlocked = `This check was NOT saved: a ${place !== undefined ? "place or kind" : "kind"} view never saves, so no change outside this answer is lost. Run what_changed without ${place !== undefined ? "a place or kind" : "a kind"} to save a starting point.`;
        }
        let saved = placeBlocked ? placeBlocked : save ? `This check was saved as the starting point for next time, in ${store.where}.` : "This check was not saved; the starting point is unchanged.";
        // This call already answered "too slow": never save a check nobody was shown.
        if (late()) save = false;
        if (save) {
          try {
            // Another copy of this server (a second chat or app) may have saved a newer check while this one read Zoom
            // (Codex review, 11/25). Never overwrite it: save only when the starting point is still the one compared.
            // The check and the save happen under one lock, so no other process can save in between.
            const s = store;
            const guarded = () => {
              let latest: unknown = null;
              try {
                latest = s.load();
              } catch {
                latest = undefined;
              }
              if (JSON.stringify(latest) !== JSON.stringify(previous)) throw new Error("another check was saved while this one was reading Zoom, so that newer one was kept");
              s.save(nextSnapshot(reading, previous, accountKey!, t));
            };
            if (s.exclusive) s.exclusive(guarded);
            else guarded();
          } catch (error) {
            saved = `This check could NOT be saved (${error instanceof Error ? error.message : String(error)}), so next time compares against the older check.`;
          }
        }
        if (kind !== undefined) {
          // First run, or a place that matched nothing: that answer stands, with nothing to filter by kind.
          const placeLabel = view && view.matched.length ? (view.matched.length === 1 ? view.matched[0]! : `places matching "${place!.trim()}"`) : "";
          // A word that is not a kind is said first, whatever else the answer is (Sonnet review of a959e52).
          const usable = !kindOf(kind) || (!report.firstRun && (!view || view.matched.length > 0));
          const kv = usable ? changesOfKind(view ? view.changes : report.changes, kind, placeLabel ? ` in ${placeLabel}` : "") : null;
          const gaps = view ? view.tail ?? "" : report.notCompared.length ? `Not compared (a change of this kind could be among them): ${report.notCompared.join("; ")}.` : "";
          const body = kv ? [kv.text, ...(kv.kind && gaps ? [gaps] : [])].join("\n") : `${view ? view.text : report.text}${report.firstRun ? "\nNothing to filter by kind yet." : ""}`;
          const text = [body, ...(note2 ? ["", note2] : []), "", saved].join("\n");
          return {
            content: [{ type: "text" as const, text }],
            structuredContent: { source, summary: body.split("\n")[0], firstRun: report.firstRun, changes: kv ? kv.changes : [], notCompared: report.notCompared, kindView: { asked: kind, kind: kv?.kind ?? kindOf(kind), unknown: kv?.unknown ?? 0, leftOut: kv?.leftOut ?? 0 }, ...(view ? { placeView: { asked: place, matched: view.matched, present: view.present } } : {}) } as Record<string, unknown>,
          };
        }
        if (view) {
          const text = [view.text, ...(note2 ? ["", note2] : []), "", saved].join("\n");
          return { content: [{ type: "text" as const, text }], structuredContent: { source, summary: view.text.split("\n")[0], firstRun: report.firstRun, changes: view.changes, notCompared: report.notCompared, placeView: { asked: place, matched: view.matched, present: view.present } } as Record<string, unknown> };
        }
        const text = [report.text, ...(note2 ? ["", note2] : []), "", saved].join("\n");
        return { content: [{ type: "text" as const, text }], structuredContent: { source, summary: report.summary, firstRun: report.firstRun, changes: report.changes, notCompared: report.notCompared } as Record<string, unknown> };
      } catch (error) {
        return fail(error);
      }
  }

  server.registerTool(
    "diagnose_rooms",
    {
      title: "Shared causes across Zoom Rooms",
      description: `Runs diagnose_room on every problem room and looks for causes they share: room computers offline on the same floor (often one switch or power circuit), the same device model failing in several rooms, failing devices of one kind on the same firmware, firmware drift (failing units of one model, as Zoom reports it, on a firmware none of the working units run), or the same kind of problem in several rooms. A room that had a problem in each of the last 3 checks what_changed saved is marked a repeat problem (fewer saved checks: said too short). Shared causes come worst first with one check each, then a short per-room list grouped worst first (something offline, then other faults, then rooms that could not be read), each with what to check first; the other rooms are given as a count. Rooms it could not read are listed apart, and it never reports all clear while something could not be read${note}.`,
      inputSchema: {},
      annotations: READ_ONLY,
    },
    inTime(budget, async (_args: unknown, _late, startedAt) => {
      try {
        const history = await savedHistory();
        const result = await diagnoseRooms(zoomFor(startedAt), now(), undefined, { history });
        return { content: [{ type: "text" as const, text: result.summary }], structuredContent: { source, ...result } as Record<string, unknown> };
      } catch (error) {
        return fail(error);
      }
    }),
  );

  server.registerTool(
    "diagnose_room",
    {
      title: "Diagnose one Zoom Room",
      description: `Why one Zoom Room is unhappy and what to check first: the room computer, each open issue and each device that is not online, with an issue and the failing device it describes joined into one finding, worst first, each with one check. Says whether a meeting is running in it now and, for a room with a problem, names up to three other rooms in the same Zoom location that are healthy and free right now, each with its seats when Zoom gives them. Pass attendees (the meeting size) to see whether each room fits it; rooms that fit are named first. Without a meeting size, or when Zoom gives no seats for a room, it says "capacity not compared" and never guesses a fit. It also flags two or more devices of one reported model on different firmware in the room (a notice, not a fault), and for a room with a problem says which other rooms Zoom lists with a problem have the same kind of problem right now (camera, audio, offline, ...), or that none do, so a one-off reads as a one-off. Pass kind (camera, audio, ...) to lead with that kind's findings and checks, the room's other problems counted in one line. Anything it could not read is listed apart, and it never reports all clear while something could not be read${note}.`,
      inputSchema: {
        roomId,
        attendees: z.number().int().min(1).max(MAX_ATTENDEES).optional().describe("How many people are in the meeting, if known. Used only to say whether each free room's seats fit; never guessed."),
        kind: z.string().min(1).max(60).optional().describe(`Lead with one kind of problem: ${KINDS.join(", ")} (everyday words like "mic" or "screen" work). Its findings and checks come first, the room's other problems are counted in one line, and the full answer follows.`),
      },
      annotations: READ_ONLY,
    },
    inTime(budget, async ({ roomId, attendees, kind }: { roomId: string; attendees?: number; kind?: string }, _late, startedAt) => {
      try {
        const zoom = zoomFor(startedAt);
        // Same kind of problem in other rooms right now (Muse assignment, 12/14): "fleet-wide" versus "just this room".
        // The other rooms are read the way get_rooms_needing_attention reads them.
        // Read only for a room with a problem, so a healthy room's answer costs no other room's Zoom reads (Codex review of
        // cfdeb11); it waits for the diagnosis, then has what is left of the call's time.
        const result = await diagnoseRoom(zoom, roomId, undefined, undefined, undefined, { moveTo: true, attendees });
        const fleet = result.findings.length ? await roomsNeedingAttention(zoom, undefined, now()).catch(() => null) : null;
        const elsewhere = fleet ? sameElsewhere(result, fleet, [roomId]) : null;
        // A kind (Muse assignment, 12/15) leads with that kind; the full answer follows unchanged. No kind: as before.
        const focus = kind !== undefined ? kindFocus(result, kind) : null;
        const text = (focus ? `${focus.text}\n\n` : "") + diagnosisText(result) + (elsewhere ? `\n\n${elsewhere.text}` : "");
        return { content: [{ type: "text" as const, text }], structuredContent: { source, ...result, sameElsewhere: elsewhere, ...(focus ? { kindFocus: { asked: kind, kind: focus.kind, matching: focus.matching, others: focus.others } } : {}) } as Record<string, unknown> };
      } catch (error) {
        return fail(error);
      }
    }),
  );

  server.registerTool(
    "find_room",
    {
      title: "Find a Zoom Room by name",
      description: `Find a room from part of its name, from the start of any word ("is that the room I mean, and is it okay?"). Case, accents and punctuation do not matter; a room id works too. Exactly one match: that room's status, whether it needs attention and the first thing to check, as diagnose_room gives them. Several matches: up to ${MATCH_LIST_LIMIT} are listed with their status and id (the rest counted), and none is picked; an exact name or id picks that room and still names the other matches with their ids. No match: says so and names the closest room names, so a typo is fixed in one step. Anything it could not read is listed apart${note}.`,
      inputSchema: {
        name: z.string().min(1).max(QUERY_MAX).describe("Part of the room's name as the person said it, e.g. \"board east\" or \"4b\"."),
      },
      annotations: READ_ONLY,
    },
    inTime(budget, async ({ name }: { name: string }, _late, startedAt) => {
      try {
        const result = await findRoom(zoomFor(startedAt), name, now());
        const extra = result.couldNotCheck.length ? `\n\nCould not check: ${result.couldNotCheck.join(" ")}` : "";
        return { content: [{ type: "text" as const, text: findRoomText(result) + extra }], structuredContent: { source, ...result } as Record<string, unknown> };
      } catch (error) {
        return fail(error);
      }
    }),
  );

  server.registerTool(
    "find_free_room",
    {
      title: "Find a free Zoom Room",
      description: `Rooms that are free (not in a meeting) and healthy right now in Zoom's room list, each with its seats from Zoom. Pass near (a room's name or id, or a place such as a floor or building by its Zoom location name) for rooms in the same Zoom location only, and attendees (the meeting size) to put rooms that fit first, smallest first; without seats in Zoom a room says "capacity not compared", never a guessed fit. Pass min_seats for only rooms with at least that many seats (rooms with no known capacity named apart, never counted as fitting). A free room that the checks what_changed saved showed with a problem in 3 or more checks in a row says so, so a flaky room is never shown as a clean pick; with fewer than 3 saved checks no claim is made either way. It only reads and books nothing; Zoom's room list does not show later bookings, so it says to check the room's calendar${note}.`,
      inputSchema: {
        attendees: z.number().int().min(1).max(MAX_ATTENDEES).optional().describe("How many people need the room, if known. Used only to compare with each room's seats; never guessed."),
        near: z.string().min(1).max(200).optional().describe("A room's name or id (free rooms in the same Zoom location), or a place by its Zoom location name, like \"Building 1, 3rd Floor\" or \"Building 1\""),
        min_seats: z.number().int().min(1).max(MAX_ATTENDEES).optional().describe("Only rooms Zoom gives at least this many seats for. Rooms with no known capacity are named apart, never counted as fitting; when none fits it says so, never offering a smaller room."),
      },
      annotations: READ_ONLY,
    },
    inTime(budget, async ({ attendees, near, min_seats }: { attendees?: number; near?: string; min_seats?: number }, _late, startedAt) => {
      try {
        const result = await findFreeRoom(zoomFor(startedAt), { attendees, near, history: await savedHistory(), now: now(), minSeats: min_seats ?? null });
        return { content: [{ type: "text" as const, text: result.summary }], structuredContent: { source, ...result } as Record<string, unknown> };
      } catch (error) {
        return fail(error);
      }
    }),
  );

  server.registerTool(
    "rooms_by_location",
    {
      title: "Zoom Rooms by building and floor",
      description: `How the rooms in each Zoom location (building, floor) are doing, in one answer: per place, how many rooms, how many are in a meeting, available, offline or of unknown status, which rooms have problems (offline, or Critical or Warning health), how many problem rooms are repeat problems (a problem in each of the last 3 checks what_changed saved), and the largest room free right now with its seats (from each free room's Zoom profile, up to 10 per place and 40 in all, worst place first; past that a place says its seats were not looked up; unknown seats are said as unknown, and a place with nothing free says none free), worst place first. Reads Zoom's room list, location names and free rooms' profiles, never devices. Rooms with no Zoom location are grouped apart. Pass place (a building, floor or campus by its Zoom location name or code) to see only the floors under it. It never says "no problems" while part of the list could not be read or Zoom gives no health for some rooms. Each named problem room also gets its standing on its own line: needs attention, with the kind of problem from its open issues and devices (camera, audio, offline, ...), or that its detail could not be read${note}.`,
      inputSchema: {
        place: z.string().min(1).max(200).optional().describe('Only this place and the floors under it, by its Zoom location name or code, like "Building 1"'),
        problems_only: z.boolean().optional().describe("Only the rooms needing attention (and any whose status Zoom did not give), every one named, still grouped by place; a place where every room read is fine is one line, clear in what was read."),
        every_room: z.boolean().optional().describe("Also name every room read under its place, by name, with its status, health and seats from its Zoom profile (up to 40 profiles; past that, seats not looked up). Best with place. Ignored with problems_only."),
      },
      annotations: READ_ONLY,
    },
    inTime(budget, async ({ place, problems_only, every_room }: { place?: string; problems_only?: boolean; every_room?: boolean }, _late, startedAt) => {
      try {
        const result = await locationSummary(zoomFor(startedAt), { place, history: await savedHistory(), problemsOnly: problems_only === true, everyRoom: every_room === true, now: now() });
        return { content: [{ type: "text" as const, text: result.summary }], structuredContent: { source, ...result } as Record<string, unknown> };
      } catch (error) {
        return fail(error);
      }
    }),
  );

  server.registerTool(
    "list_zoom_rooms",
    {
      title: "List Zoom Rooms",
      description: `List every Zoom Room in the account with its status (Available, In Meeting, Offline) and health (Healthy, Warning, Critical)${note}.`,
      inputSchema: {},
      annotations: READ_ONLY,
    },
    inTime(budget, (args: unknown, _late, startedAt) => guard(() => zoomFor(startedAt).listRooms(), source)(args)),
  );

  server.registerTool(
    "get_zoom_room",
    {
      title: "Get Zoom Room",
      description: `Details for one Zoom Room: location, health and any open issues${note}.`,
      inputSchema: { roomId },
      annotations: READ_ONLY,
    },
    inTime(budget, guard(({ roomId }: { roomId: string }) => client.getRoom(roomId), source)),
  );

  server.registerTool(
    "get_zoom_room_devices",
    {
      title: "Get Zoom Room devices",
      description: `Devices in one Zoom Room (cameras, microphones, speakers, controllers, displays) with status and firmware${note}.`,
      inputSchema: { roomId },
      annotations: READ_ONLY,
    },
    inTime(budget, guard(({ roomId }: { roomId: string }) => client.getRoomDevices(roomId), source)),
  );

  registerPrompts(server, source === "demo");

  return server;
};
