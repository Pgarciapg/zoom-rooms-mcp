# zoom-rooms-mcp

An [MCP](https://modelcontextprotocol.io) server for **Zoom Rooms**. Ask Claude, Cursor, or any MCP client "which rooms have problems right now?" and get an answer from your Zoom account: room status, health, open issues and the devices in each room.

- **Read-only toward Zoom.** Nothing changes in Zoom. Nine of the 10 tools are annotated `readOnlyHint: true`; `what_changed` is not, only because it writes its own snapshot file on this computer.
- **Runs without an account.** `--demo` serves a fictional 32-room campus, so you can try it before you have credentials. With no credentials set it starts in demo mode on its own.
- **Local and simple.** One stdio server you run yourself. No website, no hosted service, no sign-in.
- **Per-account token cache.** Server-to-Server OAuth tokens are cached per account and client, never shared across credentials.

## Try it (no Zoom account)

```bash
git clone https://github.com/Pgarciapg/zoom-rooms-mcp && cd zoom-rooms-mcp
npm install && npm run build
node dist/cli.js --demo
```

## Add it to Claude

**Claude Code**

```bash
claude mcp add zoom-rooms \
  -e ZOOM_ACCOUNT_ID=... -e ZOOM_CLIENT_ID=... -e ZOOM_CLIENT_SECRET=... \
  -- node /path/to/zoom-rooms-mcp/dist/cli.js
```

**Claude Desktop** (`claude_desktop_config.json`)

```json
{
  "mcpServers": {
    "zoom-rooms": {
      "command": "node",
      "args": ["/path/to/zoom-rooms-mcp/dist/cli.js"],
      "env": {
        "ZOOM_ACCOUNT_ID": "...",
        "ZOOM_CLIENT_ID": "...",
        "ZOOM_CLIENT_SECRET": "..."
      }
    }
  }
}
```

Leave out `env` to run on demo data.

## Zoom credentials

Create a **Server-to-Server OAuth** app at [marketplace.zoom.us](https://marketplace.zoom.us) and add the Zoom Rooms **read** scopes for listing rooms, room details and room devices (the app's Scopes page lists them). Add the scope for listing Zoom Rooms locations too, so places show as "Building 1, 4th Floor" instead of Zoom's location codes; without it everything still works and the reply says why places show codes. Then set:

| Variable | What it is |
|---|---|
| `ZOOM_ACCOUNT_ID` | Account ID from the app's credentials page |
| `ZOOM_CLIENT_ID` | Client ID |
| `ZOOM_CLIENT_SECRET` | Client secret |
| `ZOOM_CREDENTIALS_FILE` | Optional. A dotenv file holding the three values above. Environment variables win. |
| `ZOOM_API_BASE_URL` | Optional. Defaults to `https://api.zoom.us/v2`. |
| `ZOOM_ROOMS_STATE` | Optional. Where `what_changed` keeps its last check. |

If only some of the three are set, the server refuses to start and names what is missing, so a typo never quietly drops you into demo mode.

## Tools

| Tool | Zoom API | Returns |
|---|---|---|
| `get_rooms_needing_attention` | `GET /rooms`, then `GET /rooms/{roomId}` and `/devices` for each problem room (plus `GET /rooms/locations` for place names) | Start here: problem rooms worst first, with open issues, devices not online, whether a meeting is running now (with a free, healthy room in the same Zoom location to move it to; two meetings are never sent to the same room, worst room first), and a plain next step. Never an all-clear while something could not be read. Pass `kind` (offline, camera, audio, display, controller, performance, firmware, network, other; everyday words like "mic" work) for only the rooms with that kind of problem now, worst first, each with its place and first check, or `"all"` for a count of each kind present. A word that is no kind, or a kind no room has, names the kinds present now. Current problems only. Pass `place` (a building and/or floor, any order, like "Building 1 Floor 4"; "Building 1" is never "Building 10") for only that place's problem rooms, in the same order with the same first checks, alone or with `kind`; a place that matches nothing names the places with a problem room now |
| `what_changed` | `GET /rooms`, then `GET /rooms/{roomId}` and `/devices` for rooms that look unhappy now or did last time (up to 25) | What changed since the last run: rooms offline or back, health worse or better, issues opened or closed, devices down or recovered, rooms added or removed, worst first. Saves one private file per account (`~/.zoom-rooms-mcp/last-check-<account fingerprint>.json`, mode 600; `ZOOM_ROOMS_STATE` moves it). First run says there is nothing to compare. Anything not read now or last time is "not compared", never fixed. Rooms are only called added or removed between two full room lists. Each save also keeps which rooms had a problem in the last 5 checks, for repeat problems in `diagnose_rooms`; a room that had a problem in 3 or more of them in a row and now reads up and Healthy is called recovered, with that streak. Demo compares against a built-in day-earlier campus in memory. Pass `place` (building and/or floor, any order) for only that place's changes, placed by the room list read for this check; a place view never saves (even with `save: true`), so the next full check still sees the rest of the account's changes. With no earlier saved check it says nothing there can be called changed yet; a place that matches nothing names the places with rooms now |
| `diagnose_rooms` | `GET /rooms`, then `diagnose_room` for each problem room (one `GET /rooms/locations` shared by all) | Shared causes across problem rooms: room computers offline on the same floor, one device model or firmware failing in several rooms, the same problem in several rooms. Worst first, one check each, then a per-room list grouped worst first (something offline, then other faults, then rooms that could not be read), each with its building and floor (or "location not reported") and what to check first, and the other rooms as a count. A room with a problem in each of the last 3 checks `what_changed` saved is marked a repeat problem, with the count (it reads that file, never writes it; fewer saved checks is said too short). Never an all-clear while something could not be read |
| `diagnose_room` | `GET /rooms/{roomId}` and `/devices` (plus `GET /rooms` if the detail lacks status or health or the room has a problem, and `GET /rooms/locations` for the place name) | Why one room is unhappy and what to check first: the room computer, each open issue and each device not online, an issue and its failing device joined into one finding, worst first, one check each. For a room with a problem, up to three other rooms in the same Zoom location that are Available and Healthy right now, so a meeting has somewhere to go (same location code only; a code can be a whole building). Never an all-clear while something could not be read. For a room with a problem it also reads the account the way `get_rooms_needing_attention` does and says which other rooms have the same kind of problem right now (camera, audio, offline, ...), up to five named with their places, or that none of the rooms Zoom lists with a problem do, so a one-off reads as a one-off. Current problems only |
| `find_room` | `GET /rooms`, then `diagnose_room` for a single match | Find a room from part of its name, from the start of any word (case, accents and punctuation ignored; a room id works too). One match: its id, its status, whether it needs attention and the first thing to check. Several: every one listed with its status and id, none picked. None: the closest room names, so a typo is fixed in one step. Says when the room list was not read in full |
| `find_free_room` | `GET /rooms`, then `GET /rooms/{roomId}` for up to 10 free rooms (their seats), plus `GET /rooms/locations` when `near` is not a room or to name the place of a too-small fallback | Rooms that are Available and Healthy right now, each with its seats; `near` (a room name or id, or a place by its Zoom location name: a floor, or a whole building; a floor name two buildings share asks which) keeps that location only, `attendees` puts rooms that fit first, smallest first; when none fits, it names the largest free room with its seats and place, said to be too small. No seats in Zoom means "capacity not compared", never a fit. Books nothing, and says to check the room calendar (the room list shows no later bookings) |
| `rooms_by_location` | `GET /rooms`, then `GET /rooms/{roomId}` for free rooms (their seats; up to 10 per place, 40 in all), plus `GET /rooms/locations` for place names | Per Zoom location (building, floor): rooms, in a meeting, available, offline, status unknown, the problem rooms (offline, Critical or Warning), and the largest room free now with its seats (unknown seats said as unknown, none free said as none), worst place first. Rooms with no Zoom location are grouped apart. `place` (a building, floor or campus by its Zoom location name or code) shows only the floors under it; a name two places share asks which. Never says "no problems" while part of the list was not read or Zoom gives no health. `every_room` also names every room under its place with its status, health and seats (seats looked up for up to 40 rooms; past that, seats not looked up; rooms of one name told apart) |
| `list_zoom_rooms` | `GET /rooms` (every page) | Every room with status and health. Reads all pages, up to 15,000 rooms; a page that fails fails the call, and past the cap the result keeps Zoom's `next_page_token` so it never passes as the whole list |
| `get_zoom_room` | `GET /rooms/{roomId}` | One room's details and open issues |
| `get_zoom_room_devices` | `GET /rooms/{roomId}/devices` | Cameras, mics, speakers, controllers, displays |

In hosts that support MCP Apps (Claude, ChatGPT), `get_rooms_needing_attention` also shows a card: each problem room worst first with its issues, the devices not online, an "in a meeting" flag and the next step. The card copies the tool result and loads nothing from the network. Other hosts get the same text and JSON as before.

![Rooms needing attention card on the demo campus](docs/card-attention.png)

**Place names.** Zoom gives each room only a location code. The diagnosis tools read Zoom's location tree (every page, once per call, and only when a problem room needs a name) and show the two closest levels, such as "Building 1, 4th Floor". Rooms are still grouped by the code, so two "2nd Floor"s in different buildings never merge, and two places that would read the same get their location code added. A floor whose building is missing from the list shows its partial name plus the code. If the location list cannot be read, places keep their codes, a `placeNote` line says why, and nothing else changes: it is never a could-not-check and never affects an all-clear.

Each result has the raw JSON as text plus `structuredContent: { source: "zoom" | "demo", data }`. Unknown rooms come back as a clean tool error.

## Ready-made prompts

Fourteen prompts show up in the client's prompt menu (in Claude, the + menu or `/`). They only steer the tools above and read nothing on their own.

| Prompt | What it asks |
| --- | --- |
| `morning_room_check` | Rooms needing attention worst first, then every change since the last check (this moves the `what_changed` starting point), then the one thing to do first |
| `room_ready_check` | `room` (name or id) and optional `attendees`: is that room ready: online, healthy, free now, no open issues or offline devices and, with `attendees`, enough seats. If not, the best free room near it that fits (no seats in Zoom means capacity not compared). A name that matches no room or several rooms makes Claude ask which. Says the room calendar was not checked |
| `shift_handoff` | End of a shift: a short note for the next person: rooms still needing attention worst first (repeat problems marked), what changed since the last saved check, what could not be checked, and the first thing to do. Compares with `save` false, so it does not move the `what_changed` starting point: the next check that saves still compares with it. It compares two moments, so a room that went down and came back in between is not seen |
| `support_ticket_draft` | `room` (name or id): a ready-to-paste ticket for a helpdesk or hardware vendor about one problem room: subject, room and place, what is wrong, each failing device with its firmware as Zoom lists it (never a guessed model), whether other rooms have the same problem now, the suggested checks (as to try, not done), and what could not be read. A healthy room gets no ticket. Drafts text only; sends or files nothing |
| `manager_status_report` | A short, plain-language update for a manager or facilities (no device models, firmware or ids): rooms needing attention by building and floor, shared causes, repeat problems as the saved checks support them, the 3 rooms that need attention first with the suggested first check (never called work under way), and what could not be checked. Reads only: never runs `what_changed`, so no saved starting point moves. Drafts text only; sends nothing |
| `room_setup_check` | `room` (name or id): after an install, is the room listed with a place, online, free of open problems, every device online with its firmware read and the same across same-model units, and seats set. PASS only when every item was read and fine; otherwise a to-do list, with anything not read marked could not be checked, never passed. Reads only |
| `event_rooms_check` | `rooms` (up to 10 names or ids, separated by commas): before an all-hands or training day, each room marked Ready, Not ready (with the reason and the first free room nearby) or Could not check, in one table. A name that only partly matches a room is marked could not check, naming the room it matched, so it is never checked as the wrong room. Ready only when the room reads all clear with nothing unread; a room in a meeting now is not counted against it. Books nothing; says calendars were not checked |
| `room_out_of_order_notice` | `room` (name or id): a short, plain-language notice for the people who booked one problem room: what is wrong, a free room in the same Zoom location to use instead (free right now; calendar not checked), and since when, only from a time Zoom gives (the room computer's last online time, or an open issue's since time, copied as given), otherwise said as could not be checked. A room found by part of its name is confirmed first. A room with no problem, or one that could not be read, gets no notice. Drafts text only; sends and books nothing |
| `room_back_in_service_notice` | `room` (name or id): the follow-up to the out-of-order notice: a short, plain-language notice that one room works again. Written only when the room reads all clear now with nothing unread; a room still in trouble, or one that could not be read, gets no notice. Says the room is back only when `what_changed` (run with `save` false, so no saved starting point moves) shows it recovering from a problem; otherwise it is said as working now, never as fixed. Gives no fix time, only "as of this check". Drafts text only; sends and books nothing |
| `room_handback_summary` | `room` (name or id): after work on one room, a short plain-language summary for the ticket or the room's owner from `diagnose_room`: what reads fine now (only devices it lists as online, and health and the room computer only when it reads all clear), what still has a problem (each finding with its next check, never called work done) and what could not be read. Says fixed only when the room reads all clear with nothing unread. Reads only; sends nothing |
| `room_swap_note` | `room` (name or id) and `attendees`: for a meeting in a problem room, a short note naming one free room in the same Zoom location that seats the meeting. A room counts as a fit only when Zoom gives its seats and they are enough (`find_free_room` with `min_seats`); a room with no seats read is could not check, never a fit. The pick is read fresh with `diagnose_room` (all clear, nothing unread, not in a meeting, fits the size) before it is named. Says calendars were not checked. Drafts text only; books and sends nothing |
| `room_health_digest` | `place` (a building or floor): a short, plain-language digest since the last saved check: rooms that recovered, rooms still needing attention (worst first, from `get_rooms_needing_attention`), and repeat problems only as `what_changed` reports them between the two checks it compares (no problem streaks, no history of its own). Names the span exactly as `what_changed` gives it, never as a week. Anything not compared is said as not compared. Both `what_changed` calls use `save` false, so no saved starting point moves. Reads only; sends nothing |
| `building_room_guide` | `place` (a building or floor): a short guide for visitors or new staff to every room there, by floor, with its seats (from its Zoom profile, or not known) and whether it is working right now (only when Zoom reports it available or in a meeting with healthy health; no health given means not checked). Uses `rooms_by_location` with `every_room`. Says when rooms or seats could not be read. Drafts text only; sends nothing |
| `firmware_update_plan` | The shared firmware problems `diagnose_rooms` finds (one model on one firmware failing in several rooms, one firmware failing across models, or failing units on firmware the working units do not run) as a plain plan: device, rooms, firmware each runs now exactly as Zoom lists it, and the first step to try. Never proposes a version: the only other version named is what the working units run, for comparison, and a Check line's "newer or older version" wording is not repeated; a device it does not group is not called due for an update; anything not read is listed as could not check. Reads only; changes and sends nothing |

## Development

```bash
npm run typecheck
npm test          # builds, then unit tests plus an end-to-end stdio run of the CLI
```

## About

Built by [Downriver Labs](https://downriverlabs.com), which builds MCP connectors that connect a business's own systems to AI assistants. Sister project: [qsys-reflect-mcp](https://github.com/Pgarciapg/qsys-reflect-mcp) for Q-SYS Reflect.

MIT license.
