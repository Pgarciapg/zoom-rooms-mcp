// Ready-made prompts: one-click questions in the MCP client's menu. They only steer the existing read-only tools
// (plus what_changed, which saves its own local file); a prompt never reads Zoom itself.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { MAX_ATTENDEES } from "./move-to.ts";

export const PROMPT_NAMES = ["morning_room_check", "room_ready_check"] as const;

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
      description: `Start-of-day check: which Zoom Rooms need attention now, worst first, and what changed since the last check${note}.`,
    },
    () =>
      user(
        [
          "Give me a morning check of our Zoom Rooms.",
          "1. Call get_rooms_needing_attention. Lead with how many rooms need attention and name the worst ones first, each with its next step. If it says the room list could not be read, say the account was not checked and give no count. If it says the list was only partly read, say the count covers only the rooms read.",
          "2. Call what_changed (this saves today's check as the new starting point on this computer). List every change it reports: what got worse first, then what recovered, then every other change it reports (renamed, added or removed rooms and the rest), then anything it could not compare. If this is the first check, there is nothing to compare yet; say so rather than saying nothing changed.",
          "3. End with one line: the single most useful thing to do first.",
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
        attendees: z
          .string()
          .optional()
          .transform((v) => (v ?? "").trim())
          .refine((v) => v === "" || (/^[1-9][0-9]*$/.test(v) && Number(v) <= MAX_ATTENDEES), {
            message: `attendees must be a whole number from 1 to ${MAX_ATTENDEES}, or left empty`,
          })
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
          `1. Call list_zoom_rooms and find the room whose id or name is ${q}, ignoring capitals and extra spaces. If no room or more than one room matches, ask me which room I mean. If the room list was only partly read, say so and do not say the room does not exist.`,
          `2. Call diagnose_room with that room's id${size}. Say first whether the room is ready. Ready means all of these: online, healthy, not in a meeting right now, and no open issues or devices that are not online.${fits} If diagnose_room lists anything it could not read, say the room is not confirmed ready.`,
          `3. If the room is not ready or not confirmed ready, call find_free_room with near ${q}${size}. Take its rooms in its order. For each one, call diagnose_room with that room's id${size} and recommend it only if that diagnosis passes the same ready test as step 2: online, healthy, not in a meeting right now, no open issues or devices that are not online, nothing it could not read${attendees ? `, and known seats of at least ${attendees}` : ""}. Otherwise try the next one.${attendees ? ` A room with known seats below ${attendees} is too small. A room with no seats read is capacity not compared, never a fit.` : ""} If find_free_room says part of the room list was not read or some free rooms were not looked up, say so rather than saying no other nearby room is ready. If find_free_room says it could not search near the room (for example the room has no Zoom location), say the nearby search could not run and do not say whether another room is ready. If no room passes, say no other room was confirmed ready and why for each: too small, a problem, or could not be checked (${attendees ? "no seats read, " : ""}no room id, or anything not read). Also name every room find_free_room lists as could not be checked. Say no other nearby room is ready only when every free room it found was checked; rooms elsewhere were not searched.`,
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
