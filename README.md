```
███╗   ███╗███████╗███████╗████████╗
████╗ ████║██╔════╝██╔════╝╚══██╔══╝
██╔████╔██║█████╗  █████╗     ██║
██║╚██╔╝██║██╔══╝  ██╔══╝     ██║
██║ ╚═╝ ██║███████╗███████╗   ██║
╚═╝     ╚═╝╚══════╝╚══════╝   ╚═╝
```

# WinLab Meet

> The lab's video meeting rooms: a member opens a room, shares the link, and everyone meets in the browser on the lab's own LiveKit server.

`nextjs` `livekit` `webrtc` `postgres` `docker` `mcp`

[![CI](https://github.com/NYCU-WinLab/meet/actions/workflows/ci.yml/badge.svg)](https://github.com/NYCU-WinLab/meet/actions) &nbsp;[![Image](https://img.shields.io/badge/image-ghcr.io%2Fnycu--winlab%2Fmeet-111111)](https://github.com/NYCU-WinLab/meet/pkgs/container/meet) &nbsp;[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](#license)

No account to make and nothing to install: lab members sign in with their lab account, and media stays on lab machines. Every member sees which rooms are open and who is in them, live.

```
> "Open a room for the Friday sync"
  ⚡ create_room { "title": "Friday sync" }
✓ { "name": "k7m-x2p-q9d", "url": "https://meet.winlab.tw/r/k7m-x2p-q9d" }
```

## What it does

- **Opens a room** with a title; the link is a short id, and any member can join it.
- **Books a room ahead** for a portal room booking: the link exists at once, opens 10 minutes before the meeting and dies an hour after it ends.
- **Carries an agenda**: a booked room gets its items from portal (the booking's lines and the epic's open issues), asked again when the room opens; a room opened on the spot takes one line per item. The summary panel shows them as a checklist the running summary ticks off, and warns once when 10 minutes are left with items open.
- **Meets in the browser**: camera, microphone and screen share, with the speaker ringed and muted members marked.
- **Shows who is where**: the room list says who is in each room and refreshes as people come and go.
- **Lets a guest in**: any member makes a link for one room that works for 1 hour, 1 day or 7 days; someone without a lab account opens it, types a name and joins that meeting only. `/guests` lists a member's own links; admins see everyone's, who made each and the names guests typed.
- **Ends a room** for everyone; an empty room closes by itself after 10 minutes.
- **Serves MCP** at `/mcp`, with meet as the OAuth 2.1 authorization server, so an agent can list and open rooms as a member.

## Deploy

The web app runs anywhere with Docker, next to a [LiveKit server](https://docs.livekit.io/transport/self-hosting/):

```sh
curl -fsSLO https://raw.githubusercontent.com/NYCU-WinLab/meet/main/compose.yaml
curl -fsSL -o .env https://raw.githubusercontent.com/NYCU-WinLab/meet/main/.env.example
# set POSTGRES_PASSWORD, BETTER_AUTH_*, KEYCLOAK_* and LIVEKIT_* in .env
docker compose up -d
```

> [!IMPORTANT]
> Put a reverse proxy with TLS in front of web, at the host in `BETTER_AUTH_URL`. Browsers need HTTPS to open a camera, and the LiveKit server needs its UDP port reachable.

Point the LiveKit server's webhook at `<BETTER_AUTH_URL>/api/livekit/webhook`, signed with the same API key, so open pages refresh when rooms change:

```yaml
webhook:
  api_key: <LIVEKIT_API_KEY>
  urls:
    - https://meet.example.com/api/livekit/webhook
```

### Configuration

| Variable | What it is | Default |
|---|---|---|
| `BETTER_AUTH_URL` | The public URL; also the MCP resource and issuer base | required |
| `BETTER_AUTH_SECRET` | Signs sessions (`openssl rand -base64 32`) | required |
| `KEYCLOAK_ISSUER` | The realm, e.g. `https://auth.example.com/realms/example` | required |
| `KEYCLOAK_CLIENT_ID`, `KEYCLOAK_CLIENT_SECRET` | Meet's Keycloak client, redirect URI `<BETTER_AUTH_URL>/api/auth/callback/keycloak` | required |
| `LIVEKIT_URL` | The LiveKit server browsers connect to (`wss://`) | required |
| `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` | The key pair that mints join tokens and signs webhooks | required |
| `POSTGRES_PASSWORD` | The compose Postgres | required |
| `MEET_VERSION` | Image tag | `main` |
| `MEET_BIND`, `MEET_PORT` | Where web listens on the host | `127.0.0.1`, `3000` |
| `MEET_ADMINS` | Usernames (comma separated) who see every member's guest links | none |
| `RECORDING_EMPTY_MINUTES` | Minutes without a member before a recording stops | `5` |
| `RECORDING_QUIET_MINUTES` | Minutes without speech, chat or a shared screen before the room is warned | `15` |
| `RECORDING_WARN_MINUTES` | Minutes between the warning and the stop | `5` |
| `RECORDING_MAX_MINUTES` | The longest one recording runs | `480` |
| `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS` | Where traces and logs go; off when empty | |

meet.winlab.tw deploys on every push to `main`. The release workflow pushes the image, then sends a Carrel app release (`winfra/meet`). On the machine, carrel-deployd runs [deploy/carrel-start.sh](deploy/carrel-start.sh), which switches to the new version without dropping a request:

1. It sets `MEET_VERSION` in `/opt/meet/.env`, runs the migrations, and starts the new image in the idle slot (`app-blue` or `app-green`; `web` is a Caddy that holds the port and sends each request to the live slot). The live slot is the one Caddy's running config names.
2. Once the new slot is healthy, `caddy reload` points `web` at it, and the script reports ready (`systemd-notify`). A version that does not start never gets that far: the old slot keeps serving and the deploy rolls back.
3. The old slot is stopped with up to 60 s (`stop_grace_period`) to finish its open requests (`/mcp` calls take up to a minute). Open pages (`/api/events`) never finish by themselves, so with any open the stop lasts the full 60 s; they reconnect on their own. A deploy less than a minute after the one before waits for the slot that is still draining.
4. Old and new run together for that minute, so a migration must keep the version before it working (add columns and tables; drop them in the next release).

Once web is ready and the old slot is gone, the script pulls `summary` and restarts it only when the image content changed (its layers or config) and no LiveKit room is open, because a restart drops the hidden participant from every running meeting for a few seconds. On SIGTERM summary first sends what each microphone buffered, waits up to 6 s for chunks already with transcribe, saves every meeting's lines and summary in meet, then disconnects (12 s in all; `stop_grace_period` is 15 s); the new container resumes each meeting from that save. It still loses chunks transcribe did not answer in time and lines not yet folded into the running summary (the final summary reads every line). The room count comes from the running summary container (it has the LiveKit env and SDK). If a room is open, or the count cannot be read, the old summary keeps running and the next deploy tries again. A release that leaves `summary/` alone normally keeps it running (a build that misses the layer cache or a moved base image can still restart it); a change to its `compose.yaml` entry or `.env` needs `docker compose up -d summary` on the machine. A failed summary update is logged and never rolls web back. The script then removes all but the 2 newest older `meet` images and follows the new slot's logs. The app unit has a drop-in with `Type=notify`, `NotifyAccess=all` and `TimeoutStartSec=300`, so the check waits for the new container.

**First cutover.** The release that introduced the slots changes `web` from meet to Caddy, so the port closes for about a second, once (0.5 s measured on the sandbox). **Rollback.** Caddy keeps the service name `web` so that a rollback to a release without slots starts meet as `web` on the same port (the same `compose.yaml` swap, the old script); the port closes for about a second then too. The two slot containers keep running unused until the next deploy with slots stops them; stop them by hand with `docker compose rm -sf app-blue app-green` if the rollback stays.

## MCP

1. Add the server to a client, for example `claude mcp add --transport http meet <BETTER_AUTH_URL>/mcp`.
2. Sign in when the client asks; the client registers itself, no setup on the server.
3. Ask it what rooms are open, or to open one.

| Tool | What it does |
|---|---|
| `whoami` | The signed-in member |
| `list_rooms` | Open rooms, who opened them, who is in them |
| `create_room` | Opens a room now and returns its link |
| `schedule_room`, `update_scheduled_room`, `cancel_scheduled_room` | A room booked ahead, by portal booking id |
| `end_room` | Closes a room for everyone |

## Agenda

`schedule_room` and `update_scheduled_room` take `agenda`, up to 30 items of `{text ≤ 200, source: "booking" | "issue", url?}`; a given list replaces the old one. Each item gets an id, the first 8 hex of `sha256(source + "\n" + (url ?? text))`, so pushing the same items again keeps their status. When the room opens, meet asks portal's `get_booking_agenda` (5 s); a cancelled booking is cancelled here too, and no answer keeps the stored list. The items ride in the room metadata; the summary service marks each `pending`, `partial` or `done` with a note of at most 40 characters, and never adds, drops or renames one. Nothing about coverage is stored: the final record's ✅/⬜ is written by winlab-helper from the full transcript.

## Recording

Every room records itself: LiveKit Egress composes the grid into an MP4 from the moment the first member is in the room until it closes or the meeting is over (see [When it stops by itself](#when-it-stops-by-itself)). The file lands on the egress machine, whose uploader moves it to Nextcloud and hands it to the lab's GitLab helper (winlab-helper). The helper never parses titles; the fields it needs ride in the file name, separated by `~`, a character no id contains:

```
meet~<room>~<time>~<group>~<opener>~<booking>~<until>~<title>.mp4
```

| Field | What it is |
|---|---|
| `room` | The room name, the id in its link |
| `time` | When the recording started, UTC, `2006-01-02T150405` |
| `group` | The portal project group's slug, spelled as portal does; empty for a personal meeting |
| `opener` | The username of the member who opened the room; empty when the account has none |
| `booking` | The portal `room-booking-…` id the room was opened for, or empty |
| `until` | When the booking ends, UTC, `2006-01-02T150405`; empty for a room opened on the spot |
| `title` | The room title, with `/ \ : * ? " < > \| ~` and control characters removed |

An id outside `[A-Za-z0-9._-]{1,64}` is written as empty, never refused. A booked room that empties closes after 10 minutes and opens again when members come back, so one booking can leave several files; the uploader holds them until an hour after `until` and joins them into one recording. The uploader maps these to the helper's trigger variables (`MEET_ROOM`, `START_TIME`, `GROUP_NAME`, `PERSON`, `BOOKING_REQUEST_ID`, `SUBJECT`); that contract is documented in winlab-helper.

### When it stops by itself

Web looks at every running recording each 30 seconds. The recorder, the summary service, Stanny and other agents are not members, and what they say is not speech.

| Rule | Stops when | The room is told |
|---|---|---|
| Empty | No member has been in the room for 5 minutes | Nobody is there |
| Quiet | Nobody has spoken, written in the chat or shared a screen for 15 minutes | 5 minutes before, with a button that keeps it going |
| Longest | It has run for 8 hours | 5 minutes before |

The limits are the `RECORDING_*_MINUTES` settings. What was recorded is kept, uploaded and transcribed as usual, and the page says that it stopped and why. After a quiet stop a new recording starts when someone speaks or shares again; after any stop, when a member joins or presses the button.

The summary service reports when it last heard someone (`report_activity`). Without a report in the last 3 minutes, or while transcribe is failing, silence is not known and the quiet rule stops nothing. The other two rules need only the LiveKit server. A call in portal's chat has no warning to show, so only the empty and longest rules apply to it.

The limits come from 39 meetings recorded between 2026-11-10 and 2026-12-16: 36 never went 15 minutes without speech, and the longest real one ran 5 hours 44 minutes.

### Calls in portal's chat

A call in portal's chat (a room named `call_…`) is recorded only when portal asks, with `record_call`. While it records, portal sets `"recording": true` in the room's metadata, and the summary service joins for that time only. The file name has no group, opener or booking, so the recording shows to nobody on meet and never reaches winlab-helper; portal reads it with `call_recordings` and shows it to the channel's members.

Meetings come first. A call is refused a recorder while the open meetings and other calls need all of them, and a meeting that finds none free ends a call's recording and takes the machine.

## Capacity

One LiveKit server (2 vCPU, 2 GB) carries every room: meet's own, portal's calls in chat and Stanny. Load test on that server, 2026-12-15, `lk load-test` with simulcast on, one join a second, 40 s a step, nobody else on it:

| Cameras | Viewers | CPU p50 | CPU max | CPU max while joining | Packet loss | Sent |
|---|---|---|---|---|---|---|
| 4 | 4 | 8% | 24% | 37% | 0% | 4.6 Mbps |
| 8 | 8 | 17% | 36% | 51% | 0% | 14.2 Mbps |
| 12 | 12 | 26% | 42% | 69% | 0% | 30.7 Mbps |
| 8 | 24 | 37% | 48% | 80% | 0.002% | 35.4 Mbps |
| 12 | 24 | stopped | stopped | 84% | not measured | not measured |
| 0 (8 microphones) | 40 | 32% | 43% | 62% | 0% | 4.7 Mbps |

People joining cost more than people talking: 24 joins at five a second reached 82% with only 8 cameras. Each step ran once, so read the numbers as a size, not a promise. LiveKit's own figures are for 16 cores ([benchmark](https://docs.livekit.io/transport/self-hosting/benchmark/)).

A call in portal's chat therefore stops at 24 people and 8 cameras (`CALL_MAX_PEOPLE` and `CALL_CAMERA_LIMIT` in portal). Meet's rooms stop at 50 people and have no camera limit, so a full one with many cameras can pass what this server holds.

Add a second machine when any of these shows up:

- CPU stays above 70%
- Packet loss goes above 2%
- A third recording has to run at once (this one is the egress machine's limit, so add an egress machine)
- More than 20 people are often on video at once, all rooms together

A room has to fit on one machine ([multi-node routing](https://docs.livekit.io/transport/self-hosting/distributed/)), so a second machine means more rooms at once, not a bigger room. For a bigger room, give the machine more cores.

A second machine takes:

1. A public address, with the media port and TCP fallback open, and its own `node_ip`.
2. The same LiveKit version, API key and webhook, and the first machine's Redis as `redis.address`. Sharing Redis is what joins the two; new rooms then go to either.
3. A proxy in front of both for `LIVEKIT_URL`. Either machine can take a client's signalling for a room on the other.
4. Its own TURN name and certificate, or TURN stays on the first machine only.

## Develop

```sh
bun install
cp .env.example .env.local   # point it at a Postgres, a Keycloak client and a LiveKit server
bun run db:migrate
bun run dev
```

`bun run typecheck && bun run lint && bun run format:check && bun run tokens:check && bun run actions:check` is what CI runs. See [CLAUDE.md](CLAUDE.md) for the conventions.

## License

[MIT](LICENSE)
