// Ready-made prompts: one-click questions in the MCP client's menu. They only steer the existing read-only tools
// (plus what_changed, which saves its own local file); a prompt never reads Zoom itself.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { MAX_ATTENDEES } from "./move-to.ts";
import { QUERY_MAX } from "./find-room.ts";

export const PROMPT_NAMES = ["morning_room_check", "room_ready_check", "shift_handoff", "support_ticket_draft", "manager_status_report", "room_setup_check", "event_rooms_check", "room_out_of_order_notice", "room_back_in_service_notice", "room_handback_summary", "room_swap_note", "room_health_digest", "building_room_guide", "firmware_update_plan"] as const;

const MAX_EVENT_ROOMS = 10;

const MAX_ROOM = 200;

// One line; the room is then written JSON-quoted, so its real quotes and backslashes survive and it stays one value.
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

const user = (text: string) => ({ messages: [{ role: "user" as const, content: { type: "text" as const, text } }] });

export const registerPrompts = (server: McpServer, demo: boolean): void => {
  const note = demo ? " (demo data: a fictional campus, not a real Zoom account)" : "";
  const demoLine = demo ? "\n\nThis server is in demo mode: the rooms are a fictional campus, not a real Zoom account. Say so in the answer." : "";
  const honest =
    "Only report what the tools return. If a tool says something could not be read, say that plainly and do not call those rooms fine. Never say all clear unless the tools say so.";

  server.registerPrompt(
    "morning_room_check",
    {
      title: "Morning room check",
      description: `Start-of-day check: repeat problems and recovered rooms first, then which Zoom Rooms need attention now, worst first, and what changed since the last check${note}.`,
    },
    () =>
      user(
        [
          "Give me a morning check of our Zoom Rooms.",
          "First call get_rooms_needing_attention, then call what_changed (this saves today's check as the new starting point on this computer). Write the answer only after both have returned.",
          // Repeat problems and recoveries lead (Muse assignment, 12/11), by the exact words the tools use for them.
          // Unreadable or partial history is said, so silence never reads as "none" (Sonnet review of 1569b21).
          `0. Start the answer with repeat problems and recovered rooms, from the checks these tools saved before: every room what_changed calls "Now a repeat problem", every room get_rooms_needing_attention gives a "Problem streak" of 3 or more saved checks, and every room what_changed calls "Recovered". Name each room once, with how long the tools say; match the two tools' rooms by name, and where both give a room's Zoom room id (what_changed as " (Zoom room <id>)" after the name, get_rooms_needing_attention as "Zoom room <id>" in its brackets), by that id; never match a room what_changed names with an id to a listed room shown without one; if one room shows up as both, use what_changed, which read it later. If neither tool reports any, leave this part out and say nothing about it. But if get_rooms_needing_attention says its problem streaks could not be read, or what_changed failed or lists rooms it could not compare, say the repeat and recovery history was not fully checked, so none reported does not mean none happened.`,
          "1. Lead the rest with how many rooms need attention (from get_rooms_needing_attention) and name the worst ones first, each with its next step. Use its own count of rooms that need attention, never a count of your own; a room already named in step 0 is not described again: give only its next step, and none for a room what_changed calls \"Recovered\" (it read the room later). For problem rooms it lists as not read in detail, name them and say they were not read in detail rather than giving a next step. If it says \"Could not read the room list\", or the tool failed, say the account was not checked and give no count. If it says Zoom has \"more pages of rooms than were read\", the list was only partly read: say the count covers only the rooms read.",
          "2. Then list every change what_changed reports, except the repeat and recovered lines already given: what got worse first, then what recovered, then what came back but is not fixed or not confirmed fixed (every \"Back online (now \" or \"Health better: \" line that goes on \"; not fixed: \" or \"; not confirmed fixed: \": never among what recovered; say what came back and that the room is not fixed, or not confirmed fixed, with its reason), then every other change it reports (renamed, added or removed rooms and the rest), then anything it could not compare. If this is the first check, there is nothing to compare yet; say so rather than saying nothing changed.",
          "3. End with one line: the single most useful thing to do first.",
          honest,
        ].join("\n") + demoLine,
      ),
  );

  // End-of-shift handoff (12/21): a note for the next person on shift. what_changed runs with save false, so the
  // saved starting point stays where the last saved check left it and the next morning check still covers the day.
  server.registerPrompt(
    "shift_handoff",
    {
      title: "End-of-shift handoff",
      description: `End of a shift: a note for the next person on which Zoom Rooms still need attention, what changed since the last saved check, and what could not be checked, without moving that saved starting point${note}.`,
    },
    () =>
      user(
        [
          "Write an end-of-shift handoff note about our Zoom Rooms for the next person on shift.",
          "First call get_rooms_needing_attention, then call what_changed with save set to false (this compares with the last saved check and does not move the saved starting point, so the next check that saves still compares with that same starting point; it compares two moments, so a room that went down and came back between them is not seen). Write the note only after both have returned.",
          "Write it as a short note under these headings, in this order:",
          `1. Still open: how many rooms need attention, from get_rooms_needing_attention's own count of rooms that need attention, never a count of your own, then the worst ones first, each with its next step, said as what get_rooms_needing_attention read at the start of this handoff. Mark every room what_changed calls "Now a repeat problem" or that get_rooms_needing_attention gives a "Problem streak" of 3 or more saved checks as a repeat problem. For problem rooms it lists as not read in detail, name them and say they were not read in detail rather than giving a next step. If it says "Could not read the room list", or the tool failed, say the open rooms were not checked and give no count. If it says Zoom has "more pages of rooms than were read", say the count covers only the rooms read. what_changed read the rooms a moment later: if it calls a room listed here "Recovered", keep the room here, keep it in the count, and mark it "recovered at the second read" (what_changed's later reading wins), so it is not given as both open and fixed; the not-fixed rule below does not apply to it. If it says a room listed here is "Back online", keep the room here and follow the "Back online" rule under the next heading. If what_changed says a room get_rooms_needing_attention does not list came back but is not fixed or not confirmed fixed (a "Back online (now " or "Health better: " line that goes on "; not fixed: " or "; not confirmed fixed: "; the room list can read it Available and Healthy while a device is still down), add it here after the listed rooms, marked "not fixed" or "not confirmed fixed" with what_changed's reason, and leave it out of the count, which stays get_rooms_needing_attention's own. If what_changed gives a room get_rooms_needing_attention does not list a "[worse]" line, add it here after the listed rooms, marked "not in the attention list; what_changed reads it worse" with what_changed's worse lines, and leave it out of the count (what_changed compares with the last saved check, so never say when it went wrong). If get_rooms_needing_attention could not read the room list or failed, still name each such room here, with no count, marked only "what_changed reads it worse" (whether it is in the attention list could not be checked). A room both of these rules add is named once here, with both marks. Under the next heading say only what changed for each added room. Match what_changed's rooms to the listed rooms by name. When two rooms share a name, both tools add the room's Zoom id (what_changed as " (Zoom room <id>)" after the name, get_rooms_needing_attention as "Zoom room <id>" in its brackets). Where both tools give a room's Zoom room id, match by that id; never match a room what_changed names with an id to a listed room shown without one.`,
          `2. Changed since the last saved check: what got worse first, then what recovered (every room what_changed calls "Recovered", or "Back online" on a line with nothing after its closing bracket but the full stop; "Back online" means only that the room computer is up again, and a device line saying "back online" means only that device is, so if what_changed does not call the room "Recovered" and the room still has an open issue, a device not online or a health problem, say which came back (the room computer, or the named device) and that the room is not fixed), then what came back but is not fixed or not confirmed fixed (every "Back online (now " or "Health better: " line that goes on "; not fixed: " or "; not confirmed fixed: ": never among what recovered; say which came back and that the room is not fixed, or not confirmed fixed, with its reason), then every other change it reports. Say how long ago that saved check was, as what_changed says it. If this is the first check, there is nothing to compare yet; say so rather than saying nothing changed, and say no starting point was saved, so the next check will also be a first check unless a check in between saves one (any what_changed call that saves, such as the morning check). If what_changed failed, say the changes were not checked.`,
          "3. Not checked: every room or reading either tool says could not be read or compared, in a short list. If there are none, leave this heading out.",
          "4. First thing for the next shift: one line, the single most useful thing to do first.",
          "Keep the note short enough to paste into a team chat. Do not add anything the tools did not return.",
          honest,
        ].join("\n") + demoLine,
      ),
  );

  // Support ticket draft (Muse confirmed, 12/21): one problem room as ready-to-paste ticket text for a helpdesk or
  // hardware vendor, from diagnose_room's own sections. Drafts only; nothing is sent, filed or posted.
  server.registerPrompt(
    "support_ticket_draft",
    {
      title: "Support ticket draft",
      description: `Draft a ready-to-paste support ticket for one problem Zoom Room: what is wrong, each failing device with its firmware, whether other rooms share the problem, what was checked and what could not be read. Drafts text only; sends or files nothing${note}.`,
      argsSchema: {
        room: z
          .string()
          .transform(oneLine)
          .pipe(z.string().min(1).max(MAX_ROOM))
          .describe("The problem room's name or id, like \"Conference 4B\""),
      },
    },
    ({ room }) => {
      const q = JSON.stringify(room);
      return user(
        [
          `Draft a support ticket for the Zoom Room ${q}, for our helpdesk or the hardware vendor.`,
          `1. Call list_zoom_rooms and find the room whose id or name is ${q}, ignoring capitals and extra spaces. If it fails or returns an error (such as "Zoom returned 503"), say the room list could not be read and draft nothing. The list is only partly read when its answer has a "next_page_token" that is not empty, or a "total_records" larger than the rooms it lists. If the list was read in full and no room or more than one room matches, ask me which room I mean and draft nothing. If it was only partly read, say so and never say the room does not exist; then: if ${q} matches a room's id, use that room; if ${q} looks like a room id (such as rm-042) and is not in the part read, use it as the id for step 2 anyway, since the room may be on the unread part; otherwise (a name), another room on the unread part could share it, so ask me for its id and draft nothing. If the room it lists has no \"id\", or an empty one, say the room cannot be checked without its Zoom id and draft nothing.`,
          "2. Call diagnose_room with that room's id. If it says \"Could not check room \" (it could not check the room at all), says \"Zoom was too slow\", returns any other error or fails, draft nothing and say why. If it reports no findings and lists nothing under \"Could not check:\", say the room has no problem to report and draft nothing. If it reports no findings but lists something under \"Could not check:\", draft no fault: say the room's state could not be fully read, list what could not be read, and offer a ticket with the Subject \"<room>: status could not be read\" that claims no fault.",
          "3. Otherwise write the ticket as plain text under these headings, in this order, using only what diagnose_room returned:",
          "Subject: one line: the room name and the worst finding.",
          "Room: the room name and id, and its place as diagnose_room gives it.",
          'What is wrong: each finding from its "Findings, worst first:" list, worst first, with any open issue and the time it gives.',
          `Failing devices: each device in its "Devices:" list whose status is not one diagnose_room counts as working (Online, Connected, Available or In use, ignoring capitals and spaces, so InUse is working too), with its type, status and firmware (the text after ", firmware "). A device shown with "no status" or an unknown status counts as not online, said as status unknown. If a device has no firmware there, or a placeholder such as Unknown or N/A, write firmware not listed. Name each device as Zoom lists it; never guess a model or firmware that is not there.`,
          'Other rooms: what its "Same problem elsewhere" line says, in plain words. If it gives no such line, write not compared with other rooms.',
          'If it has a "Firmware mismatch in this room:" section, add it as one line under Failing devices, as a notice, not a fault.',
          'Already checked: the checks diagnose_room suggested (its "Check:" lines), written as to try, not as done: you did not do them. Add that the status came from what Zoom returned at the time of this draft, and name any part it could not read.',
          'Not read: everything under its "Could not check:" heading. Also add any note it gives at the end about place names (a Zoom location code shown instead of a name). If there is nothing, write nothing could not be read.',
          "4. Keep it short enough to paste into a ticket form. Do not send, file or post it anywhere: show me the text only.",
          "The room name is JSON-quoted; use the unescaped name when you call a tool or compare names.",
          honest,
        ].join("\n") + demoLine,
      );
    },
  );

  // Manager status report (Muse confirmed, 12/21): a short plain-language update for a boss or facilities. Reads only
  // (rooms_by_location, diagnose_rooms); never what_changed, so no saved starting point moves. Repeat problems only as
  // the tools give them: no per-room history is built here (that is the parked track-record item).
  server.registerPrompt(
    "manager_status_report",
    {
      title: "Manager status report",
      description: `A short, plain-language update on the Zoom Rooms for a manager or facilities: how each building and floor is doing, shared causes, repeat problems and the top things being fixed. Drafts text only and sends nothing; moves no saved starting point${note}.`,
    },
    () =>
      user(
        [
          "Write a short status update on our Zoom Rooms for my manager or the facilities team, who are not AV specialists.",
          "First call rooms_by_location, then call diagnose_rooms. Write the update only after both have returned. Do not call what_changed.",
          "Use plain words: no device model names, firmware numbers, room ids or error codes. Say \"a camera\", \"the room computer\", \"the network on that floor\". Room and place names are fine.",
          "Write it under these headings, in this order:",
          `Overall: one or two sentences: how many rooms there are and how many need attention, using diagnose_rooms' own count, never a count of your own. The two tools read the rooms a moment apart: if rooms_by_location's numbers differ, say so. A tool that says "Could not read the room list", says "Zoom was too slow", returns an error or fails counts as not reading the room list here, and so does rooms_by_location when it says Zoom's reply "had no list of rooms", and diagnose_rooms when it says the account "has no rooms to diagnose" (say no room was diagnosed, never that none needs attention). But if rooms_by_location says "No rooms are in Zoom's room list." and diagnose_rooms says the account "has no rooms to diagnose", and neither says "more pages of rooms than were read" or "not every room was read", the list was read and is empty: say Zoom lists no rooms for this account, so there is nothing to report on, never that the rooms are fine, and write no other heading. Otherwise, if both tools did not read it, say the rooms were not checked and give no count. If only diagnose_rooms did not, give rooms_by_location's count of rooms and say how many need attention could not be told, since the rooms could not be diagnosed; leave out Shared causes, Repeat problems and Needs attention first, and say under Not checked that the diagnosis could not read the room list. If only rooms_by_location did not, use diagnose_rooms' count and say the places could not be summed up, so leave out By building. If diagnose_rooms says Zoom has "more pages of rooms than were read", its count of rooms needing attention covers only the rooms it read: give it as at least that many, never as that many of a whole total; when rooms_by_location read the whole list (it does not say "not every room was read" and lists nothing about the room list under "Could not check:"), keep its total as the number of rooms. If only rooms_by_location says "not every room was read", its place counts cover only the rooms it read, and diagnose_rooms' counts stand as it gives them. Whichever of these applies, if either tool says "more pages of rooms than were read" or "not every room was read", or lists the room list under "Could not check:", end Overall by saying some rooms may be missing from these counts.`,
          `By building: from rooms_by_location, one line per building or floor that has a problem room, naming the rooms in plain words; for a room whose line says "the kind of problem is not known", say it needs attention and the kind of problem is not known, never guess one. Then one line saying how many other places report "No problems.", counting only places whose line has "No problems." in it. A place whose line says "not an all-clear" is never in that count: say how many such places found no problem but could not be confirmed, with the reason its line gives ("some rooms here may be missing", or rooms "with status or health unknown, not counted as fine"), never that they have no problem.`,
          `Shared causes: from diagnose_rooms' "Shared causes, worst first:" section, each cause in plain words. If it says "each problem looks local", say each problem looks like a one-off. If it says no shared cause was found "in what could be read", say none was found in the rooms that could be read, not that they are one-offs.`,
          `Repeat problems: what diagnose_rooms' "Repeat problems:" line says, in plain words. If it says repeat problems were not checked ("Repeat problems: not checked"), give its reason in plain words: too few saved checks ("3 are needed") means there is not yet enough history to tell; saved checks that "could not be read" means the history could not be read, never that there is too little of it. Do not build a history of your own from these readings.`,
          "Needs attention first: the 3 most urgent problem rooms from diagnose_rooms, worst first, each with the first check it suggests (its \"check first\"), as a suggested next step, never as work already under way. A room with no check first gets none. Fewer if fewer need attention.",
          `Not checked: everything either tool lists under "Could not check:", every room under diagnose_rooms' "Could not be read:" heading (said as could not be read, never as fine), and any problem rooms diagnose_rooms says were "not diagnosed in this call", in plain words. Name each room once, even when it shows up in more than one of these lists. If there are many, group them (for example, 12 rooms whose health could not be read) rather than listing each one. If there is nothing, leave this heading out.`,
          "Leave out any heading the tools printed nothing for; never write \"no shared causes\" or \"no repeat problems\" unless a tool says so. Keep it under 200 words. Do not send, post or email it: show me the text only.",
          honest,
        ].join("\n") + demoLine,
      ),
  );

  // Setup check harness (12/31): a refused name or a slow Zoom adds nothing under "Could not check:", so step 1 called
  // the room not listed; a failed room list read as "the part that was read". Errors now stop first, at both steps.
  // Sonnet review of 8b9ef06: a part-name or partial-list match is confirmed first, as in the hand-back summary.
  // New room setup check (Muse confirmed, 12/21): after an install, a pass or a to-do list for one room. A pass is an
  // all-clear, so it is given only when every item was read and fine; anything not read is a to-do, never passed.
  server.registerPrompt(
    "room_setup_check",
    {
      title: "New room setup check",
      description: `After installing a Zoom Room: check it is listed with a place, online, every device online, firmware consistent and seats set, then give a pass or a to-do list. Reads only; changes nothing${note}.`,
      argsSchema: {
        room: z
          .string()
          .transform(oneLine)
          .pipe(z.string().min(1).max(QUERY_MAX))
          .describe("The new room's name or id, like \"Huddle A\""),
      },
    },
    ({ room }) => {
      const q = JSON.stringify(room);
      return user(
        [
          `Check that the newly installed Zoom Room ${q} is set up right.`,
          `1. Call find_room with name ${q}. If it says \"Zoom was too slow\", says \"Give part of a room's name\", says \"Could not read the room list\", returns any other error or fails, say why as it says it and stop: the room was not checked, so never say it is not listed or missing. If a line of its answer starts \"Found \", use that room, even if it also names other matching rooms. If it found the room \"by its id\", or \"by its exact name\" and does not say the room list \"was not read in full\", go on. Otherwise (only part of a name matched, or that partial list) tell me the room it found and ask me to confirm before checking it. If it lists several rooms without finding one, ask me which one and stop. If it finds none and adds nothing under \"Could not check:\", say the room is not listed in Zoom (it may not be added or named yet), give the closest names it offers, and stop. If it finds none and adds anything under \"Could not check:\" (more pages, or rooms that could not be read), say the room could not be found in the part that was read, not that it is missing, and stop.`,
          "2. Call diagnose_room with the room's id (find_room gives it as \"(id ...)\" after the name) and attendees 1 (the meeting size of 1 only makes it say the room's own seats). If it says \"Could not check room \" (it could not check the room at all), says \"Zoom was too slow\", returns any other error or fails, give no result and say why: the room was not checked, never passed.",
          "3. Check these items in this order, each from what diagnose_room returned. If it lists \"Room details\" under \"Could not check:\", every item below that comes from the room's details (place, online, open problems, seats) could not be checked; never turn them into to-dos.",
          "- Listed with a place: its first line names a place in brackets after the room name. No place there: to-do, set the room's location in Zoom. A place that says \"not reported\" (a building or floor missing) is a to-do too. If it adds a note about place names (a Zoom location code shown instead of a name), the place could not be checked.",
          "- Online: the room computer is up and the room is not offline. If it says the status \"could not be classed as up\", this could not be checked.",
          "- No open problems: its first line says \"all clear\" (\"all clear for health and devices\" counts). Otherwise each finding in its \"Findings, worst first:\" list is a to-do, open issues and Warning or Critical health included, except a finding for a device with \"no status\", which is could not be checked (see the next item).",
          "- Every device online: every device in its \"Devices:\" list is Online (or Connected, Available or In use), and the list is not empty. Name any that are not. A device with \"no status\" or an unknown status could not be checked, not a failed device.",
          "- Firmware consistent: read each device's firmware in the \"Devices:\" list (the text after \", firmware \"). A device with no firmware there, or a placeholder such as Unknown, means firmware could not be checked for it. A \"Firmware mismatch in this room:\" section is a to-do: update those units to the same firmware. Two devices of the same type on different firmware with no mismatch section (Zoom may not name their models) means consistency could not be checked. Consistent only when every device shows a firmware, there is no mismatch section and no such difference.",
          "- Seats set: it says the room seats a number. If it says \"No seats were read for\" the room, to-do: set the room's capacity in Zoom.",
          "Ignore any free rooms, \"too small\" or meeting-size wording in its answer: the meeting size of 1 is only there to read the seats.",
          "4. Then give the result: PASS only if every item above was read and is fine, and nothing is listed under \"Could not check:\". Otherwise list the to-dos, then every item that could not be read, under its item, as could not be checked, never as passed.",
          "Change nothing in Zoom: this only reads.",
          "The room name is JSON-quoted; use the unescaped name when you call a tool or compare names.",
          honest,
        ].join("\n") + demoLine,
      );
    },
  );

  // Event rooms check (Muse confirmed, 12/21): several named rooms for an all-hands or training day, each ready, not
  // ready (reason and a free room nearby) or could not be checked, in one table. Ready only when fully read and fine.
  server.registerPrompt(
    "event_rooms_check",
    {
      title: "Event rooms check",
      description: `Before an all-hands or training day: check several Zoom Rooms at once and mark each ready, not ready (with the reason and a free room nearby) or could not be checked, in one table. Reads only; books nothing${note}.`,
      argsSchema: {
        rooms: z
          .string()
          .max(MAX_EVENT_ROOMS * (QUERY_MAX + 2))
          .transform((v) => {
            // One entry per name, blanks and repeats (any case or spacing) dropped, first spelling kept.
            const seen = new Set<string>();
            const out: string[] = [];
            for (const raw of v.split(",")) {
              const n = oneLine(raw);
              const k = n.toLowerCase();
              if (n && !seen.has(k)) {
                seen.add(k);
                out.push(n);
              }
            }
            return out;
          })
          .pipe(z.array(z.string().max(QUERY_MAX)).min(1).max(MAX_EVENT_ROOMS))
          .describe(`Room names or ids, separated by commas (up to ${MAX_EVENT_ROOMS}), like "Huddle A, Conference 4B". A room whose name has a comma: give its id`),
      },
    },
    ({ rooms }) => {
      const list = rooms.map((r) => JSON.stringify(r)).join(", ");
      return user(
        [
          `We have an event. Check whether each of these ${rooms.length} rooms is ready: ${list}.`,
          "For each room, in the order given:",
          // Muse assignment 12/22: find_room "Found"s a lone part-name match ("Lab" finds "Lab 2"), so only an id, exact
          // name or the same name is checked; any other match is could not check, naming the room it matched.
          `1. Call find_room with its name. If it says "Found" a room "by its id", use that room's id (shown as "(id ...)"). If it says "Found" a room "by its exact name", use its id too, unless it also says the room list "was not read in full" (another room could match): then mark the room could not check: another room may share the name, give its id. If it says "Found" a room with neither phrase (only part of a name matched), mark the room could not check: matched <the room it found>, confirm or give its exact name or id. If it lists several rooms without finding one, or says "No room matches", mark the room could not be checked and say why (several matches, or not found in the rooms read); do not guess. If it says "Could not read the room list", mark the room could not check: the room list could not be read. If it says "Give part of a room's name", returns any other error or fails, mark the room could not check and give its reason as it says it. Do not diagnose a room you marked could not check. If two names lead to the same id, check the room once and say both names point to it. A "(Zoom now names it ...)" note means the room was renamed: it is the same room; use the name diagnose_room gives.`,
          `2. Call diagnose_room with that id. Ready only if its first line is the room's name (with its place in brackets, when Zoom gives one) followed by ": all clear" (not "This is not an all-clear") and nothing is listed under "Could not check:". The room being in a meeting right now does not make it not ready: the event may be later; say it is in a meeting now. If it lists findings under "Findings, worst first:", the room is not ready: the reason is its first finding in plain words. If anything is listed under "Could not check:" and nothing is wrong, mark it could not be checked, never as ready.`,
          `3. For each room that is not ready, call find_free_room with near set to its id. Ignore any sentence it writes about the not-ready room itself ("itself is free"): diagnose_room's answer wins. If it lists free rooms, give the first room it lists (named with "(Zoom room ...)"), passing on any problem-history note it gives for that room, as the free room nearby; a "Could not check:" line about seats does not stop you using a listed room. Write none free nearby only if it lists no rooms and says nothing could not be read; if it lists no rooms and failed, could not find the room, matched several rooms, says the room "has no Zoom location", says it "matches more than one place", or lists anything under "Could not check:", write could not check nearby rooms and why.`,
          "Then give one table with a row per room, in the order given:",
          "| Room | Result | Why | Free room nearby |",
          "Result is Ready, Not ready or Could not check. After the table, one line: how many are ready, of how many.",
          "Book nothing and change nothing. Say that room calendars were not checked: Zoom's room list does not show later bookings.",
          "The room names are JSON-quoted; use the unescaped names when you call a tool.",
          honest,
        ].join("\n") + demoLine,
      );
    },
  );

  // Out-of-order notice (Claude pick, Muse confirmed 12/22): one problem room as a short paste-ready notice for the
  // people who booked it. The last-worked line is said only from a time diagnose_room prints (its "last online" or an
  // open issue's "since"); a time is never worked out from saved checks (Muse condition). Reads only; sends nothing.
  server.registerPrompt(
    "room_out_of_order_notice",
    {
      title: "Out-of-order notice",
      description: `Write a short, plain-language notice for the people who booked one problem Zoom Room: what is wrong, a free room nearby to use instead, and when it last worked when Zoom gives that time. Drafts text only; sends and books nothing${note}.`,
      argsSchema: {
        room: z
          .string()
          .transform(oneLine)
          .pipe(z.string().min(1).max(QUERY_MAX))
          .describe("The problem room's name or id, like \"Conference 4B\""),
      },
    },
    ({ room }) => {
      const q = JSON.stringify(room);
      return user(
        [
          `Write a short out-of-order notice about the Zoom Room ${q} for the people who booked it.`,
          // Sonnet review of 03bac07: a part-name match is confirmed first, so a notice never goes out about the wrong room.
          `1. Call find_room with name ${q}. If it says "Zoom was too slow", says "Give part of a room's name", returns any other error or fails, write no notice and say why as it says it; never call that no room matching. If it lists several rooms without finding one, ask me which one and write no notice. If it finds none: when its answer says "that were read", "could not be read" or "Could not read the room list", say the room could not be checked in the room list, not that it is missing; otherwise say no room matches. Write no notice either way. If it says "Found" a room, use that room's id (shown as "(id ...)"). Before writing, confirm it is the room I meant: if it says it found the room "by its id", go on. If it says "by its exact name", go on, unless it also says the room list "was not read in full" (another room could match). Otherwise (only part of a name matched, or that partial list) tell me the room it found and ask me to confirm before writing a notice.`,
          `2. Call diagnose_room with that id, and use the room name diagnose_room gives in the notice. If it says "Could not check room " (it could not check the room at all), says "Zoom was too slow", returns any other error or fails, write no notice and say why. If its first line is the room's name (with its place in brackets, when Zoom gives one) followed by ": all clear" and nothing is listed under "Could not check:", say the room shows no problem, so no notice is needed. If it lists no findings but lists something under "Could not check:", write no notice: say the room's state could not be fully read and list what could not be read, and never say the room is fine.`,
          `3. Otherwise the room has a problem. Call find_free_room with near set to that id. Ignore any sentence it writes about the problem room itself ("itself is free"): diagnose_room's findings win. Then follow exactly one of these:`,
          `3a. If it lists free rooms (each named with "(Zoom room ...)"), use the first one with no problem-history note and no "(Zoom gives no health)"; if every listed room has one, use the first and say its caveat in plain words (it has had problems before, or Zoom gives no health for it, so test it first), without the times in the note. A "Could not check:" line about seats does not stop you using a listed room.`,
          `3b. If it lists no free rooms: write no free room in the same Zoom location only if it read the room list, found the room and its place, and lists nothing under "Could not check:". If it failed, could not find the room, says the room "has no Zoom location", says it "matches more than one place", or lists anything under "Could not check:", write could not check for a free room.`,
          "4. Write the notice in plain words for people who are not AV specialists: no device model names, firmware numbers, room ids or error codes. Say \"the camera\", \"the room computer\", \"the screen\". Room and place names are fine. Use these short parts, in this order:",
          'What is wrong: the first finding in its "Findings, worst first:" list, in one plain sentence, and one more if a second finding affects the meeting. Skip a "Health is ..." finding when there is a device or open issue finding; if it is the only finding, say Zoom reports a problem with the room but gives no cause. If the first finding is the room computer offline, add that nothing else in the room can be checked until it is back.',
          'Use instead: the room from step 3, as free in Zoom right now in the same Zoom location (calendar not checked, so confirm it is free before moving), or what step 3 says when there is none or it could not be checked.',
          // Muse condition (12/22): when the room last worked is said only from a time diagnose_room prints; a "since" is
          // when the problem was reported, and "last online" is the room computer only, so neither is called "last worked".
          'Since when: only from a time diagnose_room gives in the finding used under What is wrong. For the room computer offline, its "(last online ...)" time, written as: Zoom last saw the room computer online at <time>. For an open issue, its "since ..." time, written as: Zoom shows this problem open since <time>. Copy the time exactly as diagnose_room gives it; never change its time zone or reword it as a date. Never write "last worked at", "working until" or "fine until", and never work out a time from saved checks, problem streaks or reliability notes. If that finding gives no such time, write that when the room last worked could not be checked.',
          'Not checked: if anything is listed under "Could not check:", one short line saying part of the room could not be read, so there may be more wrong than this notice says. Leave this part out if nothing is listed.',
          "5. Keep it under 90 words, short enough to paste into a calendar invite or a team chat. Say to me (not in the notice) that room calendars were not checked: Zoom's room list does not show bookings, so I need to find who booked the room. Do not send, post or email it, and book nothing: show me the text only.",
          "The room name is JSON-quoted; use the unescaped name when you call a tool or compare names.",
          honest,
        ].join("\n") + demoLine,
      );
    },
  );

  // Back-in-service notice (Claude pick, Muse confirmed 12/23): the follow-up to the out-of-order notice. A notice only
  // on a current all-clear read with nothing unread; "works again" only when what_changed, run with save false, shows
  // that room recovering from a problem (Muse condition: a room never out gets no back-in-service wording). No fix time
  // is ever given: Zoom prints none. Reads only; sends nothing; moves no saved starting point.
  server.registerPrompt(
    "room_back_in_service_notice",
    {
      title: "Back-in-service notice",
      description: `Write a short, plain-language notice that one Zoom Room works again, for the people who were told it was out. Only when Zoom reads the room as all clear now, and says it is back only when the saved checks show it had a problem. Drafts text only; sends nothing and moves no saved check${note}.`,
      argsSchema: {
        room: z
          .string()
          .transform(oneLine)
          .pipe(z.string().min(1).max(QUERY_MAX))
          .describe("The room's name or id, like \"Conference 4B\""),
      },
    },
    ({ room }) => {
      const q = JSON.stringify(room);
      return user(
        [
          `Write a short back-in-service notice about the Zoom Room ${q} for the people who were told it was out of order.`,
          `1. Call find_room with name ${q}. If it says "Zoom was too slow", says "Give part of a room's name", returns any other error or fails, write no notice and say why as it says it; never call that no room matching. If it lists several rooms without finding one, ask me which one and write no notice. If it finds none: when its answer says "that were read", "could not be read" or "Could not read the room list", say the room could not be checked in the room list, not that it is missing; otherwise say no room matches. Write no notice either way. If it says "Found" a room, use that room's id (shown as "(id ...)"). Before writing, confirm it is the room I meant: if it says it found the room "by its id", go on. If it says "by its exact name", go on, unless it also says the room list "was not read in full" (another room could match). Otherwise (only part of a name matched, or that partial list) tell me the room it found and ask me to confirm before writing a notice.`,
          `2. Call diagnose_room with that id, and use the room name diagnose_room gives in the notice. If it says "Could not check room " (it could not check the room at all), says "Zoom was too slow", returns any other error or fails, write no notice and say why. If it lists anything under "Findings, worst first:", the room still has a problem: write no back-in-service notice, tell me what is still wrong in one plain sentence, and say room_out_of_order_notice can draft a notice for it. If it lists no findings but lists something under "Could not check:", the room could not be fully read, so write no notice: list what could not be read, and never say the room is fine. Go on only if its first line is the room's name (with its place in brackets, when Zoom gives one) followed by ": all clear" and nothing is listed under "Could not check:".`,
          // Sonnet review of db62b8d: health getting better counts as a recovery; any unread or older-reading line that
          // could cover the room (named or counted) is case C; a first run is C, never "no problem on record".
          `3. Then call what_changed with save set to false (it compares with the last saved check on this computer and does not move the saved starting point). Its changes come under one heading per room: the room's name from the room list followed by ":", or that name with "(Zoom room <its id>)" when two rooms share the name. It never adds the place in brackets, so match the heading by the room's name and id, without diagnose_room's bracketed place. If you cannot tell which heading, if any, is this room (the names differ, or two rooms share it and no id is shown), treat it as case C. Only lines under that room's own heading count; lines under any other room's heading never do. Then check these in order and follow the first that fits:`,
          `W. The room's own heading has a "[worse]" line, or a "Health better: " line whose new health is anything but Healthy (any capitals), or any "Health better: " or "Back online (now " line that goes on "; not fixed: " (what_changed read the room still faulty): the two reads disagree. Write no notice, and tell me to run diagnose_room again in a few minutes.`,
          `C. Whether it had a problem before could not be checked when any of these is true: what_changed failed, returned an error, said Zoom was too slow, or said it could not compare; it says "No previous check to compare against." (there is no earlier saved check, so tell me that); a line under "Not compared:" or "Not read in this first check:" names the room in any form (its name, with "(Zoom room ...)", "Open issues for" it, or in a list of rooms with ages), unless that line is only about firmware ("not compared as a firmware change"); or a "Not compared:" line counts rooms without naming them ("Open issues for <n> rooms", "<n> rooms were compared with an older reading", or a list ending "and <n> more" that does not show the room), since the room may be one of them; or a "Health better: " or "Back online (now " line under the room's heading goes on "; not confirmed fixed: " (what_changed could not confirm it: its health was not given, its details or issues could not be read, or a device that was down is not listed); or the room's heading has a line saying "not counted as back online" (it had a problem, but what_changed does not confirm it is back), or a "[changed]" line starting "Health now reads" (the earlier health could not be told). Write the notice as working now, not as back, and tell me why it could not be checked.`,
          `A. A "[better]" line under the room's heading that starts "Recovered: " or "Issue closed: ", or starts "Back online (now " or "Health better: Healthy" (any capitals) with nothing after its closing bracket but the full stop, or that ends a device name with ": back online (was ": the saved checks show the room had a problem and it now shows none. Use the "works again" wording only in case A. No "[changed]" line counts for case A.`,
          `B. Otherwise (what_changed compared, and the room has no such line): what_changed shows no recovery for this room, so there is no problem on record for it to come back from. Write the notice as working now, not as back, and tell me (not in the notice) that what_changed shows no recovery for this room, so the notice does not say it is back.`,
          `Never write "back in service", "fixed", "working again", "works again" or "repaired" in case B or C. Tell me also (not in the notice) that what_changed compares two moments only, so a room that went down and came back between saved checks is not seen.`,
          "4. Write the notice in plain words for people who are not AV specialists: no device model names, firmware numbers, room ids or error codes. Say \"the camera\", \"the room computer\", \"the screen\". Room and place names are fine. Use these short parts, in this order:",
          `Status: in case A, that the room works again and can be booked as usual; in case B or C, that Zoom reads the room as working with no problems found. In case A you may add what came back in one plain phrase, from the line found in step 3 (for example "the camera is back online" or "the reported problem is closed").`,
          'When: say "as of this check" only. Never give a time it was fixed, how long it was down, or a date, and never work one out from the saved checks: Zoom gives no time for it.',
          "Tip: one short line asking people to report it if something still does not work.",
          "5. Keep it under 70 words, short enough to paste into a calendar invite or a team chat. Say to me (not in the notice) that room calendars were not checked: Zoom's room list does not show bookings, so I need to find who was told the room was out. Do not send, post or email it, and book nothing: show me the text only.",
          "The room name is JSON-quoted; use the unescaped name when you call a tool or compare names.",
          honest,
        ].join("\n") + demoLine,
      );
    },
  );

  // Fix hand-back summary (Claude pick, Muse confirmed 12/23): when an AV tech finishes work on one room, diagnose_room's
  // read of it as a plain summary: what reads fine now, what still has a problem, what could not be read. "Fine" only
  // from what diagnose_room lists as online or all clear; no "fixed" claim unless it reads all clear with nothing
  // unread (Muse condition). Reads only; sends nothing.
  server.registerPrompt(
    "room_handback_summary",
    {
      title: "Fix hand-back summary",
      description: `After work on one Zoom Room, a short plain-language summary for the ticket or the room's owner: what reads fine now, what still has a problem, and what could not be read. Never says fixed unless the room reads all clear with nothing unread. Reads only; sends nothing${note}.`,
      argsSchema: {
        room: z
          .string()
          .transform(oneLine)
          .pipe(z.string().min(1).max(QUERY_MAX))
          .describe("The room that was worked on, by name or id, like \"Conference 4B\""),
      },
    },
    ({ room }) => {
      const q = JSON.stringify(room);
      return user(
        [
          `Write a short hand-back summary for the Zoom Room ${q}: work on it has just finished, and I need what reads fine now, what still has a problem and what could not be read.`,
          `1. Call find_room with name ${q}. If it lists several rooms without finding one, ask me which one and write no summary. If it finds none: when its answer says "that were read", "could not be read" or "Could not read the room list", say the room could not be checked in the room list, not that it is missing; otherwise say no room matches. Write no summary either way. If it says "Found" a room, use that room's id (shown as "(id ...)"). Before writing, confirm it is the room I meant: if it says it found the room "by its id", go on. If it says "by its exact name", go on, unless it also says the room list "was not read in full" (another room could match). Otherwise (only part of a name matched, or that partial list) tell me the room it found and ask me to confirm before writing a summary.`,
          `If find_room returns an error or says Zoom was too slow, say the room lookup failed, never that no room matches, and write no summary.`,
          `2. Call diagnose_room with that id, and use the room name diagnose_room gives. If it says it could not check the room at all, returns an error, or says Zoom was too slow, write no summary and say why: the room was not checked, never that it is fine.`,
          `3. Open with one result line, from diagnose_room's first line only:`,
          `- If its first line is the room's name (with its place in brackets, when Zoom gives one) followed by ": all clear" and nothing is listed under "Could not check:": the room reads all clear now, so the work can be handed back as fixed.`,
          `- If it says "no problems found in what could be read": no problem was found, but not everything could be read. This is not an all-clear: the room is not confirmed fixed.`,
          `- If it lists anything under "Findings, worst first:": the room still has a problem, so it is not fixed.`,
          `Never write "fixed", "resolved", "all good" or "ready to close" unless the first case applies, and never say all clear for a room in the other two.`,
          `4. Then these short parts, in this order, each only from diagnose_room's own lines; leave a part out when it has nothing in it:`,
          // Codex review of 691f893: InUse is online too; a finding naming one device hides only that one; "no status" is
          // said as not confirmed working (Sonnet re-review: it is a finding); a diagnose_room error writes no summary; a find_room error is a failed lookup.
          // Handback harness (12/31): diagnose_room says "Controller high CPU (92%)" with the controller still Online, so a
          // kind is matched by its type word; the meeting line quotes diagnose_room's own words. Sonnet review of de66d41:
          // plain words (audio, mic, video, HDMI, touch panel) and longer Zoom types count too; unsure means not fine.
          // Codex review of 4014e3e: a microphone finding no longer hides a working speaker.
          // Sonnet review of 49605c4: an offline room computer leaves nothing fine; a device a finding names is never fine;
          // Connected, Available and In use are online too; same-named devices are told apart by type.
          `Reads fine now: only devices its "Devices:" list gives as Online, Connected, Available, In use or InUse (any capitals), each written as its name and type the way the list gives them, "<name> (<type>)", and, only in the all-clear case, the health and the room computer as its first line gives them ("Health is ..., the room computer is ..."). Leave a device out if any finding names that device; when a finding names a kind of device in general, leave out every device of that kind, even if it also names a device; a kind is named by the type word in a device's brackets or a plain word for it, any capitals, singular or plural: "Controller", "touch panel", "tablet" or "scheduler" for (Controller); "Display", "screen", "TV", "projector", "HDMI" or "no signal" for (Display); "video", "webcam" or "camera" for (Camera); "mic" or "microphone" for (Microphone); "speaker" for (Speaker); "audio" or "sound" for both (Microphone) and (Speaker). A type counts when the kind word is anywhere in its brackets, so "Display" also covers (Scheduling Display), and "Controller high CPU" leaves out every (Controller). If you cannot tell whether a finding covers a device, leave that device out. If two devices share a name and type, call neither fine unless both are listed online. If the first finding is "Room computer offline", leave this whole part out: nothing else in the room can be checked until it is back. Never call a device or part fine that diagnose_room does not list as online, and never call the room's health or room computer fine outside the all-clear case.`,
          `Still a problem: each finding under "Findings, worst first:", worst first, in one plain sentence each, with its "Check:" line as the next step to try, never as work done. Also any device in its "Devices:" list with another status, if no finding covers it. A device with "no status" stays here, said as: Zoom gave no status for it, so it is not confirmed working.`,
          `Could not read: everything under "Could not check:", in plain words, as not checked, never as fine.`,
          `If its first line says "A meeting is running in it right now", add one line that the room is in use, so test it after the meeting; in the all-clear case it is still handed back as fixed. Ignore its free rooms nearby and anything it says about other rooms with the same problem: this summary is about this room only.`,
          `If it shows "Firmware mismatch in this room:", add one line that the room has mixed firmware on some devices, to line up later; it does not change the result line.`,
          "5. Write it in plain words for someone who is not an AV specialist: device names as diagnose_room lists them are fine, but no firmware numbers, room ids or error codes. Aim for under 120 words, short enough to paste into a ticket or a team chat. If it runs long, give the result line, the three worst findings with their next steps, then how many more findings there are, and, when Reads fine now applies, the number of devices that read fine instead of their names; never drop anything under Could not read, even if that runs past 120 words. Do not send, post or email it: show me the text only.",
          "The room name is JSON-quoted; use the unescaped name when you call a tool or compare names.",
          honest,
        ].join("\n") + demoLine,
      );
    },
  );

  // Meeting-day room swap note (Claude pick, Muse confirmed 12/23): one problem room and a meeting size as a short note
  // naming one free room nearby that fits. A room fits only when find_free_room read its seats and they meet the size
  // (Muse condition: seats not read is could not check, never a fit); the pick is read fresh with diagnose_room before
  // it is named. Reads only; books nothing.
  // Swap note harness (12/31): a refused name stops step 1 and says why; "Found" is read from its own line. Sonnet
  // review of 7429853: step 4 quotes the none-free sentence as the tool words it, and could-not-check is every other case.
  // Codex review of 6f02b6d: "was not read in full" alone is a partial list; the none-free form is not "none seats".
  // Sonnet review of e7d4181: the none-fits and none-free forms as the tool words them; the all-clear line needs its
  // period, so a room too small for the meeting never passes.
  server.registerPrompt(
    "room_swap_note",
    {
      title: "Meeting-day room swap",
      description: `For a meeting in a problem Zoom Room: a short note naming one free room nearby that seats the meeting, read fresh. A room is called a fit only when Zoom gives its seats and they are enough. Drafts text only; books and sends nothing${note}.`,
      argsSchema: {
        room: z
          .string()
          .transform(oneLine)
          .pipe(z.string().min(1).max(QUERY_MAX))
          .describe("The problem room's name or id, like \"Conference 4B\""),
        attendees: z
          .string()
          .transform((v) => v.trim())
          .refine((v) => /^[1-9][0-9]*$/.test(v) && Number(v) <= MAX_ATTENDEES, {
            message: `attendees must be a whole number from 1 to ${MAX_ATTENDEES}`,
          })
          .describe("How many people are coming"),
      },
    },
    ({ room, attendees }) => {
      const q = JSON.stringify(room);
      const n = attendees;
      return user(
        [
          `A meeting of ${n} people booked in the Zoom Room ${q} needs to move. Write a short note moving it to one free room nearby that seats ${n}.`,
          `1. Call find_room with name ${q}. If it says "Zoom was too slow", says "Give part of a room's name", returns any other error or fails, say the room lookup failed and why as it says it, never that no room matches, and write no note. If it lists several rooms without finding one, ask me which one and write no note. If it finds none: when its answer says "that were read", "was not read in full", "could not be read" or "Could not read the room list", say the room could not be checked in the room list, not that it is missing; otherwise say no room matches. Write no note either way. If a line of its answer starts "Found ", use that room's id (shown as "(id ...)"). Before writing, confirm it is the room I meant: if it says it found the room "by its id", go on. If it says "by its exact name", go on, unless it also says the room list "was not read in full" (another room could match). Otherwise (only part of a name matched, or that partial list) tell me the room it found and ask me to confirm before writing a note. Look for these words only outside the room names it writes (the quoted search term, the name after "Found ", and names after "Closest names:" or "Also matching"), so a name that holds them is not read as the tool's words.`,
          `2. Call find_free_room with near set to that id and min_seats set to ${n}. Ignore any sentence it writes about the problem room itself ("itself is free"). Its rooms are listed as "- <name> (Zoom room <id>): <text>". Only a line whose text starts "seats " is a room that fits. A line whose text starts "capacity unknown, not counted as seating " had no seats read: never present it as a fit; name it only as could not check.`,
          `3. Take the fitting rooms in its order, the ones with no problem-history note (a "; " note after the seats) first. For each, call diagnose_room with that room's id and attendees ${n}. Use the room only if its first line is the room's name (with its place in brackets, when Zoom gives one) followed by ": all clear." with that period (": all clear for health and devices, but not for this meeting size" does not pass), it lists nothing under "Could not check:", it does not say "A meeting is running in it right now", and it says "seats <n>, fits a meeting of ${n}". Otherwise try the next fitting room, at most 3 in all; if you stop at 3, tell me how many fitting rooms were not read fresh. If the room you use has a problem-history note, say in the note to test it first.`,
          `4. If no room passes, see whether find_free_room's answer is clean: it says "No free room" ... "that was read seats at least ${n} " (then "people" or "person"), or it says "No room is free and healthy in the same Zoom location" or "No other room is free and healthy in the same Zoom location", without "Not everything could be read" and without " with a Zoom id"; and it says nothing about rooms with "no known capacity", and lists nothing under "Could not check:". If clean, pick the form by how that none sentence starts (after any sentence about the problem room itself), one form only: starting "No free room", write that no room nearby that is free and healthy in Zoom right now seats ${n}: a room that seats ${n} may be free with a problem; starting "No room is free and healthy", write that no room nearby is free and healthy in Zoom right now, never that none seats ${n}: a room that fits may be free with a problem; starting "No other room", write that no other room nearby is free and healthy in Zoom right now, keeping "other", never that none seats ${n}. When its answer also has a sentence about the problem room itself ("itself is free"), say "no other room" in place of "no room" in any of these forms. In every other case, write could not check for a free room that fits, and name the rooms whose seats were not read: that is when it failed, says the room "has no Zoom location", says it "matches more than one place", names rooms with no known capacity, lists anything under "Could not check:", or the fitting rooms you read did not pass.`,
          `5. Write the note in plain words for the people coming: no device model names, firmware numbers, room ids or error codes. Room and place names are fine; if two rooms in find_free_room's list share the picked room's name, add its place from diagnose_room's first line so people can tell it apart; if they share the place too, tell me (not in the note) that two rooms share that name and place, so I can say which. Say the meeting moves from the first room to the room from step 3, with its seats (give no reason for the move unless I gave one: this note does not check the first room), as free in Zoom right now in the same Zoom location (calendar not checked, so confirm it is free before moving). Or, with no room, say what step 4 says. Keep it under 60 words. Do not send, post or email it, and book nothing: show me the text only, and tell me (not in the note) that room calendars were not checked.`,
          "The room name is JSON-quoted; use the unescaped name when you call a tool or compare names.",
          honest,
        ].join("\n") + demoLine,
      );
    },
  );

  // Room health digest (Claude pick, Muse confirmed 12/23): one place since the last saved check: what recovered, what is
  // still out, repeat problems. Repeats only as what_changed itself reports them between the two compared checks (Muse
  // condition: no streaks, no new history); the window named as what_changed gives it, never called a week; anything not
  // compared said as not compared. Both what_changed calls use save false, so no saved starting point moves.
  // Sonnet review of 2fc2e13: Still out from the place view's own count line and its can-not-tell and gap words; a room
  // both better and still out is never recovered; the span is a second reading's, said as about that long.
  // Codex review of 5051533: an attention failure is could not read; device or issue lines are better, not recovered.
  server.registerPrompt(
    "room_health_digest",
    {
      title: "Room health digest",
      description: `A short, plain-language digest for one building or floor since the last saved check: rooms that recovered, rooms still needing attention, and repeat problems as what_changed reports them, with the time span it compares. Anything not compared is said as not compared. Reads only; moves no saved check and sends nothing${note}.`,
      argsSchema: {
        place: z
          .string()
          .transform(oneLine)
          .pipe(z.string().min(1).max(120))
          .describe("A building or floor, like \"Building 1\" or \"Building 1 Floor 4\""),
      },
    },
    ({ place }) => {
      const q = JSON.stringify(place);
      return user(
        [
          `Write a short room health digest for the place ${q}.`,
          `1. Call what_changed with save set to false and place ${q}. If it says "Give a building or floor to look in", say so and write no digest. If it says "No room is in a place matching", note the places it lists, skip step 2 and go on to step 3: the attention check can place rooms the room list could not. If it fails, returns an error or says Zoom was too slow, say the changes could not be read and write no digest. If it says there is "no earlier saved check to compare against", say nothing can be compared yet, so recovered rooms and repeat problems were not checked, and go on to step 3.`,
          `2. To name the window, call what_changed again with save set to false and no place, and use only its first line: if it says "since the last check (" a time ")", the digest covers that span. Copy the time exactly as it gives it, and never call it a week, a day or any span it does not give. This is a second reading made just after the first, so say the span is about that long. If that call fails or is too slow, if its bracket holds no time, or if it says "No previous check to compare against." while step 1 compared (or the other way round), say the span could not be told.`,
          `3. Call get_rooms_needing_attention with place ${q}, even if step 1 found no room there (it can place rooms the room list could not). If it fails, returns an error, says Zoom was too slow or says "Could not read the room list", say under Still out that the rooms needing attention could not be read now, never that none do.`,
          `If step 1 matched no room: leave out Covers and Recovered, say under Repeat problems that they were not checked, and say under Not compared that the room list placed no room there, so nothing was compared; give the places what_changed lists. Still out then comes only from step 3: if it lists problem rooms there, write Still out from it as below. If it says "either every room there is fine, or the place is named differently", say under Still out that nothing could be told for ${q}, never that no room is there or that none needs attention. If it failed, returned an error, said Zoom was too slow, or says "Could not read the room list", say under Still out that the rooms needing attention could not be read now, never that none do. In every case repeat any step 3 line saying rooms "could be here too", were "not read in detail", or "Not everything could be read", as not checked.`,
          "Then write the digest in these short parts, in this order, each only from these tools' own lines; leave a part out when it has nothing in it, except Repeat problems:",
          `Covers: the span from step 2, and how many rooms what_changed says are there.`,
          `Recovered: each room under what_changed's place view with a "[better]" line that starts "Recovered: ", "Back online (now ", "Issue closed: " or "Health better: ", or ends a device name with ": back online (was ", with what came back in one plain phrase. Say a room recovered only from "Recovered: " or "Back online (now " (and "Back online" means only that the room computer is up again), never from a line that goes on "; not fixed: " or "; not confirmed fixed: "; for an "Issue closed: ", "Health better: " or device line, say what got better (the camera is back online, an issue closed), never that the room recovered. Check every such room against Still out: a room in both is better but still needs attention, never recovered. A "Health better: " or "Back online (now " line that goes on "; not fixed: " (such as "; not fixed: its details still show " or "; not fixed: its health reads ") is never better: put that room under Still out with what that line still shows, as what_changed read it, even when get_rooms_needing_attention does not list it. If get_rooms_needing_attention lists it, keep it there once; if it failed, add it and say the attention check could not be read; if it gave no count for that place, add it and give no count; otherwise add it and say it is not in that check's count. A "Health better: " line that goes on "; not confirmed fixed: " is said as better health not confirmed as fixed, and a "Back online (now " line that does as the room computer up again but not confirmed fixed, each with its reason, never as recovered or fixed. If nothing qualifies and anything is listed under Not compared, say none reported among the rooms compared.`,
          `Still out: from get_rooms_needing_attention's first line, "<n> problem rooms in <place> right now, worst first:" (or "1 problem room"), its own count, never a count of your own, then its rooms in its order, each with its next step as a step to try, never as work done; keep its "in a meeting right now (fix after it ends)" note. If it says "either every room there is fine, or the place is named differently", say it could not tell whether any room there needs attention, never that none do. Repeat any line it gives saying rooms "could be here too", were "not read in detail", or "Not everything could be read", as not checked.`,
          `Repeat problems: only every room what_changed calls "Now a repeat problem", with the number of checks it gives. Do not use get_rooms_needing_attention's "Problem streak" lines, and add no history of your own. It names a room only on the check its problem first reaches 3 in a row, so this is not a list of every room with a long-running problem: say so. If what_changed compared and calls no room that, say none reported between the two checks; if it could not compare (step 1), say repeat problems were not checked.`,
          `Not compared: what_changed's "Not compared here:" line, any changes it says "could not be placed", any rooms it says have "no place" in Zoom's room list and "could be there too", and a first check's "Not everything could be read this time", in plain words, as not compared, never as fine or fixed. Leave this out only if there is nothing in it.`,
          "Write it in plain words for a manager or facilities, not AV specialists: no device model names, firmware numbers, room ids or error codes. Room and place names are fine. Aim for under 150 words: with many rooms still out, give its count and the 5 worst with their next steps, then how many more; never drop anything under Not compared to meet it. Do not send, post or email it: show me the text only.",
          "The place is JSON-quoted; use the unescaped name when you call a tool.",
          honest,
        ].join("\n") + demoLine,
      );
    },
  );

  // Building room guide (Muse assignment 12/22): a paste-ready guide for visitors or new staff to the rooms in one
  // building or floor, from rooms_by_location's every_room view. Working now only from a read status and health; seats
  // only from the room's profile; anything not read is said as not known, never as fine. Reads only.
  server.registerPrompt(
    "building_room_guide",
    {
      title: "Building room guide",
      description: `A short, paste-ready guide for visitors or new staff to the Zoom Rooms in one building or floor: each room with its seats and whether it is working right now, as Zoom reports it. Drafts text only; sends nothing${note}.`,
      argsSchema: {
        place: z
          .string()
          .transform(oneLine)
          .pipe(z.string().min(1).max(MAX_ROOM))
          .describe("The building or floor, by its Zoom location name or code, like \"Building 1\""),
      },
    },
    ({ place }) => {
      const q = JSON.stringify(place);
      return user(
        [
          `Write a short guide to the Zoom Rooms in the place ${q}, for visitors or new staff.`,
          `1. Call rooms_by_location with place ${q} and every_room true. If its answer starts with a quoted name followed by " matches more than one place (", ask me which one and write no guide. If it says "Could not read the room list" or "Zoom's location list could not be read", say the rooms could not be read and why, as it says it, and write no guide. If it starts "No place called", "No rooms in" or "No room is counted in", write no guide: say no rooms were found there, as it says it, unless it also says "the part of Zoom's room list that could be read", says rooms "could be anywhere", or lists anything under "Could not check:": then say rooms there could not be checked, as it says why, never that there are none. With "No room is counted in", say each room it names there is counted in another place, and name any room it lists under "Could not check:" as not checked. If it gives any other answer with no floor lines (lines like "- <floor>: <n> rooms"), say what it says and write no guide.`,
          "2. Group the rooms by the floors it lists, in its order, and under each floor list each room line it gives under that floor (the lines starting with \"  - \" right under the floor), by name, in its order. For each room give:",
          "Seats: the number after \"seats\" in its line. If its line says \"seats unknown\", \"seats could not be read\" or \"seats not looked up\", write seats as not known; never guess a size.",
          'Working now: only for a room the tool calls available or in a meeting with healthy health and no "needs attention", say working now (and in a meeting now, if it says so). If it says needs attention, offline, warning or critical, say not working right now and, if the line gives it in brackets, what kind of problem in plain words. If it says "no health from Zoom", "status unknown" or another health word, say not checked; never call a room working when its health is not given.',
          'Two rooms with one name: the tool adds "(Zoom room ...)" or "(no Zoom id, #...)" after the name; keep that note so the two are told apart, and never merge them into one room.',
          'Rooms in two places: if a line under "Could not check:" says "Zoom lists it in" more than one place, name that room in the guide as not checked (Zoom lists it in more than one place), even if no floor lists it; this wins over its floor line, so never say it is working now.',
          'Not checked: if its answer lists anything under "Could not check:", or says "some rooms here may be missing", add one short line at the end saying part of the place could not be read, so say the guide may be missing rooms or seats. Leave it out if nothing is listed.',
          "3. Use plain words: no room ids (except the note that tells two rooms of one name apart), error codes, firmware or device models. Room, floor and building names are fine. Keep it short enough to paste into a welcome email or a team chat. Add one line at the end: working now means as of this check; room calendars were not checked, so a room may be booked later.",
          "Do not send, post or email it: show me the text only.",
          "The place is JSON-quoted; use the unescaped name when you call the tool.",
          honest,
        ].join("\n") + demoLine,
      );
    },
  );

  // Firmware update plan (Claude pick, Muse confirmed 12/22): diagnose_rooms' firmware groups as a plain plan. Firmware
  // only as Zoom lists it; no target version beyond the one diagnose_rooms itself names; nothing unread filled in.
  server.registerPrompt(
    "firmware_update_plan",
    {
      title: "Firmware update plan",
      description: `Turn the shared firmware problems diagnose_rooms finds into a plain update plan: which rooms, which device, and which firmware each runs now, as Zoom lists it, with the step to try first. Never suggests a version of its own. Reads only; changes and sends nothing${note}.`,
    },
    () =>
      user(
        [
          "Make a firmware update plan for our Zoom Rooms from what diagnose_rooms finds.",
          'First call diagnose_rooms. If it says "Could not read the room list", say no plan can be made and why, as it says it. Give the count on its "Diagnosed: " line as it gives it, with its brackets, like "3 rooms (2 warning, 1 could not be read)": a room it says "could not be read" or "partly read" was looked at but not fully diagnosed, so never call it diagnosed in full. If its answer has no "Diagnosed: " line or no "Shared causes, worst first:" list, or it returns an error, say what it says and that there is no firmware pattern to plan; never give a count or a plan it does not state.',
          // Sonnet review of bffeb6d: each group shape is handled on its own words, so a room's firmware is never said as
          // missing when the title gives it, and no Check line's "newer or older version" or "Move to" becomes a target.
          'Then read its "Shared causes, worst first:" list. Use only the numbered groups whose title matches one of these three shapes, and write one plan item per group, in its order, with Device (the model and type, or the type, as the title gives them), Rooms, Firmware now and First step:',
          'A. "<model> (<type>) failing in <n> rooms, all on firmware <version>": Rooms: each room from its "   - " lines, with its status. Firmware now: the title\'s version, for every room. First step: look for a known issue or recent change for that firmware with the vendor, in one room first.',
          'B. "<n> failing <type> on firmware <version> across <n> rooms": its "   - " lines give no firmware, so every room in it runs the title\'s version. Rooms: each room with its device and status. Firmware now: the title\'s version, for every room. First step: check that firmware\'s release notes with the vendor, in one room first. Do not repeat its Check line\'s "newer or older version" wording: no version is proposed.',
          'C. "<model> (<type>): the <n> failing units run firmware <version>; the <n> working units run <version>" (with one unit: "the 1 failing unit runs firmware <version>", "the 1 working unit runs <version>"): its "   - " lines list the failing units first, then the working ones; tell them apart by their status. Rooms: the failing rooms only, with status and firmware as each line gives it. Then one line: working, for comparison only, with each working room and its firmware. First step: compare one failing unit with a working one and confirm with the vendor before changing anything; the version the working units run is said only as what they run (it may be older, and "or" means more than one), never as a target or a newer version.',
          'Write each firmware exactly as diagnose_rooms gives it; never round, shorten or reword a version. A line in shape C with no firmware: write firmware not listed.',
          'A "<model> (<type>) failing in <n> rooms" title without ", all on firmware " is a model group, not a firmware pattern. After the plan items, under the heading "Same model failing, firmware not shared", name each such group and its rooms with the firmware each line gives (firmware not listed for a line with none); say the firmware differs only when two lines show different versions. It is not an update item: do not repeat its Check line as an update step.',
          "Never name a target, newer or recommended firmware version: no version is proposed by this plan, and only shape C's working version is named, as what the working units run. Never say a device needs updating unless diagnose_rooms groups it; a failing device that no firmware or model group above names (shapes A, B, C or \"Same model failing, firmware not shared\") is not part of this plan, even if another shared cause names it, and a room's line in the per-room list may show only its first finding, so a room in a plan item may have other failing devices: say to use diagnose_room for that room.",
          'If no group names firmware, say no firmware pattern was found in what could be read, and never say the firmware is fine or up to date.',
          'Not checked: everything under its "Could not check:" heading, every room under its "Could not be read:" heading, and any problem rooms it says were "not diagnosed in this call", in a short list, as could not check, never as fine and never filled in. Say also that rooms whose room computer is offline are not compared for firmware, since their devices cannot be read. Leave this list out only if there is nothing in it.',
          "Keep it short enough to paste into a ticket or an email to the AV vendor. Change nothing and send nothing: show me the text only.",
          honest,
        ].join("\n") + demoLine,
      ),
  );

  server.registerPrompt(
    "room_ready_check",
    {
      title: "Is my room ready?",
      description: `Before a meeting: is one Zoom Room healthy and free, and if not, which nearby room is${note}.`,
      argsSchema: {
        room: z
          .string()
          .transform(oneLine)
          .pipe(z.string().min(1).max(MAX_ROOM))
          .describe("The room's name or id, like \"Huddle A\""),
        // .optional() last: zod 4 reports a field as required when optional sits inside a transform.
        attendees: z
          .string()
          .transform((v) => v.trim())
          .refine((v) => v === "" || (/^[1-9][0-9]*$/.test(v) && Number(v) <= MAX_ATTENDEES), {
            message: `attendees must be a whole number from 1 to ${MAX_ATTENDEES}, or left empty`,
          })
          .optional()
          .describe("How many people are coming, if known"),
      },
    },
    ({ room, attendees }) => {
      const q = JSON.stringify(room);
      const size = attendees ? `, attendees ${attendees}` : "";
      const fits = attendees
        ? ` The room's own seats are at least ${attendees}. diagnose_room says the room's seats for this meeting size. If no seats were read, say capacity not compared and that the room is not confirmed ready for ${attendees}.`
        : "";
      return user(
        [
          `Is the Zoom Room ${q} ready for a meeting${attendees ? ` of ${attendees} people` : ""}?`,
          `1. Call list_zoom_rooms and find the room whose id or name is ${q}, ignoring capitals and extra spaces. If no room or more than one room matches, ask me which room I mean. If the room list was only partly read (its answer has a "next_page_token" that is not empty), say so and do not say the room does not exist. If it fails or returns an error (such as "Zoom returned 503"), say the room list could not be read, so the room's readiness was not checked, and stop. If the room it lists has no "id", or an empty one, say the room cannot be checked without its Zoom id, and stop: never call a tool with an empty id.`,
          `2. Call diagnose_room with that room's id${size}. Say first whether the room is ready. Ready means all of these: online, healthy, not in a meeting right now, and no open issues or devices that are not online.${fits} If diagnose_room lists anything it could not read, say the room is not confirmed ready.`,
          // Reliability (Muse assignment, 12/11), by find_free_room's own words for the named room and its history line.
          `2b. If the room is ready, call find_free_room with near set to that room's id from step 1 (not its name, which another room could share) to read its reliability. Its first line names the room as find_free_room writes it, followed by "itself is free" (the room you found in step 1, whatever spelling I used). If that line has a "reliability:" note, say it plainly: the room is ready now but has had problems before, so test it before the meeting. If a "Reliability: not checked" line says the saved checks could not be read, say reliability could not be checked because the saved history could not be read. If it says only some saved checks exist ("3 are needed"), say there is too little saved history to judge how reliable the room is. If it gives no "itself is free" line for the room (an error, more than one match, or the room is no longer free), say its reliability was not checked, and if it is no longer free, say it is not ready after all. Otherwise say nothing about reliability.`,
          `3. If the room is not ready or not confirmed ready, call find_free_room with near set to that room's id from step 1 (not its name, which another room or a place could share)${size}. Then follow exactly one of these:`,
          `3a. If it lists no rooms because it could not search (the room list could not be read, the room was not found or its id matched more than one room or place, or the room has no Zoom location): say why, name any rooms it lists as could not be checked, and say nothing about whether another room is ready.`,
          `3b. Otherwise take its rooms in its order. For each one, call diagnose_room with that room's id${size}. A room passes when its diagnosis passes the same ready test as step 2: online, healthy, not in a meeting right now, no open issues or devices that are not online, nothing it could not read${attendees ? `, and known seats of at least ${attendees}. A room with no seats read is capacity not compared, never a fit` : ""}. Recommend one room only: the first passing room with no "reliability:" note in find_free_room's list, or, if every passing room has one, the first passing room with its note said. If find_free_room's "Reliability: not checked" line says the saved checks could not be read or are too few, say the recommended room's reliability was not checked; say the same if its "Reliability:" line says that room was not checked. Also name any rooms it lists as could not be checked.`,
          `3c. If no room passes: give each room it found or listed as could not be checked a reason: ${attendees ? "too small (known seats below " + attendees + "), " : ""}a problem, or not confirmed (${attendees ? "no seats read, " : ""}no room id, anything not read, or rooms it did not look up). Then say no free room near ${q} was confirmed ready. You may say no free room near ${q} is ready only if find_free_room read the whole room list, lists nothing it could not check or did not look up, and every room it found was fully read${attendees ? " (its seats included)" : ""} and failed (or it found no free room at all). If part of the room list was not read, say so. Rooms elsewhere were not searched.`,
          attendees ? "" : "No meeting size was given, so say capacity not compared rather than guessing whether rooms fit.",
          "The room names are JSON-quoted; use the unescaped name when you call a tool or compare names.",
          "Say that the room calendar was not checked: Zoom's room list does not show later bookings.",
          honest,
        ]
          .filter(Boolean)
          .join("\n") + demoLine,
      );
    },
  );
};
