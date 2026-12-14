# Sashimi - a music bot for Discord

[![GitHub release (latest by semver)](https://img.shields.io/github/v/release/vphoebe/beatnik)](https://github.com/vphoebe/beatnik/releases)
[![Node.js v22](https://img.shields.io/badge/node-v22.x-brightgreen)](https://nodejs.org/en/blog/release/v22.0.0)
[![License](https://img.shields.io/github/license/vphoebe/beatnik)](https://github.com/vphoebe/beatnik/blob/main/LICENSE)
[![Docker Latest](https://img.shields.io/docker/image-size/nickseman/beatnik/latest?label=docker%20size)](https://hub.docker.com/r/nickseman/beatnik/tags?name=latest)
[![Docker Pulls](https://img.shields.io/docker/pulls/nickseman/beatnik)](https://hub.docker.com/r/nickseman/beatnik)
[![Last Commit](https://img.shields.io/github/last-commit/vphoebe/beatnik)](https://github.com/vphoebe/beatnik/commits)

A modern music bot for your Discord server that you can host yourself! No subscription fees, service API keys, or advanced knowledge required.

## 🥁 Features
- Use easy to understand slash commands to play audio from YouTube videos in your server's voice channels
- Save YouTube playlists and videos to your library for fast, local playback
  - Adding to your library downloads the audio and metadata locally, so future plays don't require the API
- Get up and running using Docker in minutes
- No fees, service tokens, or privacy concerns - everything is operated by you locally

## 🚀 Get started

### Discord application setup
1. Sign into the [Discord developer portal](https://discord.com/developers/applications "Discord developer portal") and create a new application. You can call it whatever you'd like and set a profile picture for it. You'll return here later to grab your token and client ID.
2. Once created, navigate to **OAuth2** on the left sidebar. Scroll down to **OAuth2 URL Generator** and make the following changes:
	- Under *Scopes*, check `applications.commands` and `bot`.
	- Under *Bot Permissions*, check `Send Messages`, `Connect`, and `Speak`.
3. Copy the generated URL, paste into your web browser, and select a Discord server to add Sashimi to.

### Docker

You can use this example Docker compose file to get Sashimi up and running.

```yaml
services:
  sashimi:
    container_name: "sashimi"
    image: "nickseman/beatnik:latest"
    ports:
      - "8080:8080"
    volumes:
      - "/path/on/your/computer/library.db:/app/library.db"
      - "/path/on/your/computer/library:/app/library"
    environment:
      - TOKEN=xxxxxxxxxx
      - CLIENT_ID=00000000
      - DISCORD_CLIENT_ID=00000000
      - DISCORD_CLIENT_SECRET=your-discord-oauth-client-secret
      - DISCORD_REDIRECT_URI=http://localhost:8080/auth/callback
      - SESSION_SECRET=replace-with-a-long-random-secret
    restart: always
```

Change `/path/on/your/computer` to a directory where Sashimi's files can live, such as `/Users/me/Documents/Sashimi`. Create a new folder called `library` inside there, as well as an empty file called `library.db`. Then, set the environment variables in your Docker compose file:

| Variable  |  Where to find |
| ------------ | ------------ |
| `TOKEN`  | Discord developer portal > Applications > [your app] > Bot > Token  |
| `CLIENT_ID` | Discord developer portal > Applications > [your app] > OAuth2 > Client ID  |
| `OWNER_ID` | Bot owner Discord user ID (grants `/diagnostics` and `/admin` dashboard access). |
| `PLAYER_ID` | (Optional) Player ID override. Can be used to work around temporary issues when YouTube introduces breaking changes by forcing an older player. |
| `DISCORD_CLIENT_ID` | (Optional) Discord OAuth2 application Client ID; defaults to the bot's `CLIENT_ID`. |
| `DISCORD_CLIENT_SECRET` | Discord OAuth2 application Client Secret. Keep private. |
| `DISCORD_REDIRECT_URI` | Discord OAuth2 redirect URL; for Fly, `https://dis.sashimi.zip/auth/callback`. Register this URL in the Discord developer portal. |
| `SESSION_SECRET` | A long, random secret used to sign dashboard session cookies. Keep private. |
| `FLY_API_TOKEN` | Required for Fly platform metrics in the owner Infrastructure Health panel. Supply a read-scoped token with access to the organization's Prometheus endpoint. Keep this server-only, preferably as a Fly secret; never put it in client JavaScript or HTML. |
| `FLY_ORG_SLUG` | Required for Fly platform metrics. Organization slug used by `https://api.fly.io/prometheus/<org-slug>/api/v1/query`; configure as a Fly secret alongside the token. |

Generate the read-only dashboard metrics token with:

```sh
fly tokens create readonly --name "sashimi-dashboard-metrics" --expiry 8760h
```

Store the output securely as `FLY_API_TOKEN`; do not commit or share it.
Raw Macaroon tokens beginning with `fm2_` are sent with the `FlyV1` authorization
scheme. Values already beginning with `FlyV1 ` are used unchanged. Other token
formats retain legacy `Bearer` authentication.

Infrastructure Health is visible only to the configured `OWNER_ID` on `/admin`.
It displays process RSS and uptime, 1/5/15-minute OS load averages, and a rough
CPU load percentage (1-minute load divided by CPU core count, not actual CPU
utilization). CPU load is unavailable on Windows, where Node reports zero load averages.
Fly queries retrieve machine memory and the `beatnik_data` volume's total/free
space. Requests run concurrently with three-second timeouts; platform results
are cached for 15 seconds, and the visible admin page refreshes every 15 seconds.
Missing credentials, failed queries, empty results, or ambiguous machine series
do not prevent startup or dashboard loading. Individual metrics show
“Unavailable”; process RAM still shows RSS when its platform limit is unavailable.
Where available, Node's `fs.statfs('/data')` provides a clearly labeled local
filesystem fallback for volume capacity (which can differ from provisioned size).
The token, organization slug, request headers, and raw API responses are never
sent to the browser.

For bot installation to return to Sashimi, register
`https://dis.sashimi.zip/invite/callback` under **Discord Developer Portal →
Application → OAuth2 → Redirects** (in addition to the existing login redirect
`https://dis.sashimi.zip/auth/callback`). The installation callback URL is built
from the origin of `DISCORD_REDIRECT_URI`, so register `<same origin>/invite/callback`
when using a different host. Configure the application for **Guild Install**;
the invite explicitly requests `bot`, `applications.commands`, and `identify`
with the authorization code flow. The callback exchanges the one-time code,
does not display tokens, and validates a session-bound state. Registration is a
manual portal step; changing application settings is not done by this repo.
Installation confirmation uses a guild in Discord's token response, the bot's
gateway cache, or a bot-authenticated guild lookup. It does not infer membership
from the OAuth scope string (Discord can return an empty scope for a successful
bot install). The callback's `guild_id` is only a hint until membership is checked.
Missing cache entries, temporary API failures, and interrupted code exchanges
remain pending rather than prompting another invite. The result page rechecks
the session-bound receipt for up to two minutes, pauses while hidden, and offers
a manual confirmation check. REST checks are throttled and receipts expire after
ten minutes without converting an unknown installation into a failure. Explicit
Discord denial, invalid/expired callbacks, and authorization errors have distinct
messages. No codes or tokens are stored in the receipt or logged. The bot's
default standalone invite links are not changed by this flow.

The dashboard listens on `PORT` (default `8080`). On Fly, set the OAuth credentials and
`SESSION_SECRET` as secrets. Users see servers they can manage where the bot is present;
the configured admin sees all bot servers. Requests, plays, skips, stops, commands,
and raw events are tracked from this version onward (existing usage is not backfilled).
The owner-only server detail view groups recorded events into 24-hour, 7-day,
and 30-day ranges and provides a paginated, filterable activity feed. Library
add/update/remove events are recorded from this version onward; an add counts
a library operation, not the number of tracks. Historical library additions
are not inferred from queued requests.
New events snapshot the actor's username and track title when available; older
events retain null fields rather than inventing historical names. Successful new
cache writes log a separate `library/download` event. Voice joins/leaves, explicit
volume changes (`/volume percent:0..200`), and clearing upcoming tracks (`/clear`,
which leaves the current track playing) are also recorded.
While a voice session is active, one Now Playing message is edited as tracks
change and every 15 seconds. Its buttons pause/resume, skip, and cycle loop mode
Off → Track → Queue → Off. Users must be in the bot's voice channel; expired
panels cannot control a new session. Ending playback removes the buttons.
Track repeat applies only to natural completion, not explicit skips or errors.
Queue repeat wraps to the first track; an entirely failed queue stops rather
than retrying forever.

The regular and owner dashboards show Now Playing widgets for only the
guilds already visible to that user, including artist, thumbnail, progress,
loop/paused state, and up to five upcoming tracks. State refreshes every 15 seconds
while the page is visible. Queues, voice/text channel IDs, playback index, loop
mode and pause state are saved to SQLite on mutations and restored after Discord
is ready on restart. The current track restarts from its beginning; exact playback
position is not persisted. Volume is stored separately in server settings. `/stop`, queue completion and voice
departure clear the saved row. Graceful deployment shutdown preserves it.
Seeking is not offered: the current provider
contract returns non-seekable streams without a start-offset API.
Pause/resume, skip and stop buttons send authenticated remote actions. Unlike
Discord buttons, web controls do not require presence in the voice channel:
access requires the same bot-membership and MANAGE_GUILD/ADMINISTRATOR checks as
the dashboard (or the configured owner). Every request rechecks permissions,
requires JSON with `X-Sashimi-Request: control`, and uses the same voice-session
mutex as Discord controls. Buttons show pending state and errors; failed network
requests are never automatically retried, to avoid double-skipping.

`/remove position:<1-based index>` removes a queue entry while preserving the
current playback cursor. Removing the current track starts the next available
track, or wraps in queue-loop mode. Users must be in the bot's voice channel.
The previous saved-library removal subcommands are preserved under
`/library-remove playlist` and `/library-remove saved-track` (the legacy `queue`
subcommand is also available there). `/history` lists the last ten recorded
playback starts for this guild, including the current track, repeats, and
archived events. History survives restarts; older events without recorded titles
show “Unknown track”. Command definitions use version `1.9.0`.

### Server settings, radio, and full queue management

External thumbnail, guild-icon and avatar images are routed through
`GET /api/image-proxy/:base64url`. The public route accepts only exact approved
CDN hostnames over HTTPS, rejects credentials/custom ports/traversal/control
characters, checks every DNS answer for public unicast addresses, and pins the
validated address in native HTTPS lookup while retaining normal TLS hostname
verification. Redirects are not followed.

Only JPEG/PNG/WebP/GIF headers and matching raster signatures are accepted.
SVG, HTML, compressed HTTP bodies and oversized images are rejected. Downloads
are limited to 5 MiB, four distinct in-flight images, five-second socket idle and
ten-second total deadlines. Same-image requests share a download; the process-local
LRU cache holds up to 250 MiB (2000 entries) for 24 hours. Buffer assembly uses
additional bounded transient memory beyond the cache. Responses include `nosniff`,
a restrictive CSP, inline disposition, and one-hour public cache headers.
This is a byte proxy: it does not decode, resize or re-encode raster images.

`/recap` is private to the signed-in user and summarizes their attributed playback
starts over the last 30 days. Artist/channel and duration snapshots are recorded
on new playback events. Historical missing metadata is not invented. “Estimated
total track playtime” sums known track durations, including skipped tracks; it is
not measured listening time or a record of everyone present in voice.

`/admin/bot` and `POST /api/admin/bot` are restricted to the configured
`OWNER_ID`. Status, activity text and provider switches persist via
migration `011_bot_settings`. POST requires JSON and `X-Sashimi-Request: bot`.
Disabling a provider blocks new resolution, playback and downloads without
interrupting current audio. Spotify playback depends on YouTube. Empty activity
text restores the automatic beat-time activity.

Unauthenticated `/stats` exposes only total servers, recorded play starts and
process uptime. Theme preferences are stored in `localStorage`. `/manifest.json`
and `/sw.js` provide a minimal installable-app shell where supported; the worker
only caches allowlisted public assets and a generic offline page. Private pages,
API data and OAuth responses are never stored for offline access.

`/servers` lists only servers the signed-in user manages (the bot owner sees
all bot servers), with all-time recorded play totals and top requested tracks.
Top-track rankings combine live and archived requests by recorded title.
The owner workspace includes a literal, case-insensitive event search across
username, track title and action: `GET /api/admin/search?q=...&before=...`.
Search is owner-only, returns at most 50 events per page with an exclusive
event-ID cursor, and does not return raw metadata. Queries are limited to 200
characters; SQL wildcard characters are treated literally.

Dashboard and full-queue views use authenticated `/api/events/stream` SSE
notifications for playback, queue, and event changes. Notifications contain no
track/user data; clients reload through the existing authorized APIs.
The stream rechecks the session and manageable guilds before notifications and
every 15 seconds (also resynchronizing progress/metrics). Bursts are coalesced;
slow clients are disconnected instead of buffering indefinitely. Connections
are limited to ten per user per process and cleaned up on disconnect.
Polling remains a fallback for missing EventSource support or stream failures,
and stops after SSE reconnects. This event bus is process-local; multiple app
instances would require a shared pub/sub transport for immediate cross-instance
updates (periodic resynchronization still reads the local instance).

Server managers can open `/onboard/:guildId` (also linked from server cards) for
a four-step setup wizard: volume, DJ role, default Now Playing text channel,
and autoplay. `POST /api/onboard/:guildId` requires JSON and
`X-Sashimi-Request: onboard`, rechecks server-management access, and verifies roles
and channel permissions before saving. Migration `010_guild_onboarding` adds
`default_text_channel_id`. Volume applies immediately; the default text channel
applies on new voice sessions, falling back to the command channel if unavailable.
The bot sends the setup link in a new server's system channel when permitted.
Onboarding does not change existing storage quotas.

Open **Queue & settings** on a dashboard server card. Only users with Manage Server
(including Discord administrators) and the bot owner can access this page or its APIs.
The form persists default volume (0–200%, also applied immediately to live playback),
autoplay, and an optional DJ role from that server. `/volume` also saves the volume;
new and restored players load it from SQLite. Storage quotas are preserved separately.

`/autoplay [enabled:true|false]` toggles radio mode and requires Manage Server, the
configured DJ role, or bot-owner access. The DJ role does not grant web access or
change permissions for other existing commands. After a successful natural queue
completion, radio searches YouTube metadata using the last track's title/artist,
excluding up to 50 recent tracks. It adds one fresh result and records an `autoplay`
event. Search timeout, no fresh results, or an unplayable result ends the queue.
Failed playback, manual skipping/removal, and stopping do not start radio.
Stopping or leaving voice cancels pending radio work.

The full queue refreshes every 15 seconds while visible. Drag handles use pinned
SortableJS from a CDN; arrow buttons work without it. Remove and reorder use one-based
positions. Reordering preserves the identity of the current track without restarting
it; moving already-played tracks beyond the current track makes them upcoming again.
The UI sends a queue revision to reject edits made against a stale snapshot.

Management APIs:

- `GET/POST /api/dashboard/guilds/:guildId/settings`
- `GET /api/dashboard/guilds/:guildId/queue`
- `DELETE /api/dashboard/guilds/:guildId/queue/:position`
- `POST /api/dashboard/guilds/:guildId/queue/reorder` with `{ from, to }`

Mutations require `X-Sashimi-Request: guild`; POSTs require JSON. Queue mutations
accept `X-Queue-Revision` (or `revision` in the POST body) for optimistic concurrency.

`/diagnostics` is restricted to the configured `OWNER_ID` and replies ephemerally.
It shows process uptime/RSS, host CPU load averages (not process CPU utilization),
database file sizes and live/archive event counts, SoundCloud Client ID presence
(never its value), configured YouTube SABR/fallback status, and a bounded Spotify
API connectivity check. Configured/present provider status is not a playback-health
probe. CPU load averages are unavailable on Windows.

### Personal Tidal accounts

Set `TIDAL_CLIENT_ID` and `TIDAL_CLIENT_SECRET` from the Tidal developer dashboard.
Register this exact redirect URI in your Tidal application:

```text
https://dis.sashimi.zip/auth/tidal/callback
```

`TIDAL_REDIRECT_URI` optionally overrides the callback; otherwise it uses the
origin of `DISCORD_REDIRECT_URI`. `TIDAL_COUNTRY_CODE` defaults to `US` and must be
an uppercase ISO two-letter country code suitable for your catalogue.
Enable the `user.read playlists.read` scopes for your application. Account linking
uses authorization code + S256 PKCE and Basic client authentication. Your app's
Tidal access tier and approved scopes must permit user profiles and private playlists.

Users must first sign into the Sashimi dashboard with Discord, then choose
**Link Tidal** or run `/tidal link`. Click Link Tidal again if Discord login
returned you to the dashboard. Each Discord user has separate tokens in the main
SQLite database; back it up securely. Tokens never appear in dashboard responses.

- `/tidal playlists page:1` lists owned playlists, ten per page, privately.
- `/tidal load playlist:...` autocompletes the invoking user's owned playlists,
  reads all track pages, searches YouTube by artist/title, and queues matches in
  playlist order. Join a server voice channel first; YouTube must be enabled.
  Unavailable tracks, videos, and searches with no result are skipped.
- `/tidal unlink` or the dashboard Unlink button deletes local tokens and cancels
  pending linking attempts; remove app consent in Tidal to revoke it there too.
- Use **Reconnect Tidal** or `/tidal link` after consent revocation. Transient
  Tidal outages do not delete stored credentials.

The current [official OpenAPI](https://tidal-music.github.io/tidal-api-reference/)
uses `/v2/users/me`, `/v2/playlists?filter[owners.id]=me`, and
`/v2/playlists/{id}/relationships/items?include=items,items.tracks:artists`,
not `/v2/users/me/playlists` or `/v2/playlists/{id}/items`. The client follows
every JSON:API `links.next` cursor (string or link object), supplies `countryCode`
on playlist/track pages, and parses ISO 8601 track durations into seconds.
Requests have deadlines and reject untrusted pagination origins and cycles.
This is metadata import via YouTube, not native Tidal audio streaming; matches
are best-effort and large playlists take longer to resolve. Existing `/play`
provider routing is unchanged.

### Personal Spotify accounts

The web playlist list links to `/playlists/:id`, a private editor with rename,
YouTube search/add, entry removal, drag ordering (SortableJS CDN), and arrow-button
ordering. Search returns the existing YouTube provider's best metadata match;
adding a result resolves its URL server-side. Spotify import appends playable
matches from a playlist URL/ID using the current user's linked account.

Editor APIs use the existing authenticated owner scope and
`X-Sashimi-Request: playlists` mutation protection:
`PUT /api/playlists/:id`, `DELETE /api/playlists/:id/tracks/:trackId`,
`POST /api/playlists/:id/reorder` with `{ trackIds: [...] }`, and
`POST /api/playlists/:id/import/spotify` with `{ playlist: "URL or ID" }`.
Here `trackId` and `trackIds` are stable **playlist-entry IDs**, not provider IDs,
so duplicate songs can be edited independently. Reordering requires every current
entry exactly once. Playlist responses expose these as `playlistTrackId`.
Migration `009_playlist_order` preserves existing entry IDs and order.
`GET /api/search/youtube?q=...` requires dashboard login.

Users can link Spotify from the dashboard's **Spotify Account** card or
`/spotify link`. Set `SPOTIFY_CLIENT_ID` and `SPOTIFY_CLIENT_SECRET`, and register
`https://dis.sashimi.zip/auth/spotify/callback` as an exact redirect URI in the
Spotify developer dashboard. `SPOTIFY_REDIRECT_URI` can override the callback;
otherwise its origin is derived from `DISCORD_REDIRECT_URI` (production defaults
to `https://dis.sashimi.zip`).

The authorization requests `playlist-read-private`, `playlist-read-collaborative`,
and `user-read-private`. Sign into the Sashimi dashboard first, then click the
Spotify link again if you were redirected through Discord login. Spotify
development-mode account eligibility and app allowlisting still apply.

All `/spotify` replies are ephemeral:

- `/spotify playlists page:1` lists the user's playlists privately.
- `/spotify load playlist:...` accepts autocomplete, a playlist ID, or a Spotify
  playlist URL and queues playable matches in the user's voice channel.
- `/spotify unlink` removes stored authorization; the dashboard also supports unlink.

`/play` automatically uses the requesting user's authorization for Spotify
playlists, falling back to public spotdl resolution when unlinked or denied
access. Private playlist metadata is not reused through the shared metadata cache.
Playlist discovery is private, but queued tracks appear in the normal shared
guild queue and playback controls.

Tokens are stored in SQLite and refreshed automatically, with refresh-token
rotation supported. Protect the database and its backups as credentials.
Unlinking deletes local tokens and cancels pending linking attempts; it does not
revoke Spotify-side consent (users can remove the app in Spotify account settings).

### Personal web playlists, lyrics and exports

`/playlists` lets signed-in users create private playlists, add supported HTTPS
YouTube/SoundCloud/Spotify track links, view tracks and delete playlists. All
queries are scoped to the signed-in owner, including autocomplete in Discord.
The dashboard's “Save Current Queue to Playlist” button copies the current track
and upcoming tracks (not the already-played prefix). Load one with
`/load custom name:"Chill Vibes"`; existing `/load playlist`, `/load track` and
`/load all` remain available. Creating playlists does not download audio.
Names are unique per owner (case-insensitive), with limits of 100 playlists per
owner and 1000 tracks per playlist. Mutation APIs require the
`X-Sashimi-Request: playlists` header and JSON for POSTs.

`/lyrics` searches `lyrics-finder` using the current track's artist and title.
Requests have an eight-second response timeout and a bounded ten-minute cache;
overlong lyrics are escaped and truncated to fit Discord's embed limit.
Lyrics lookup depends on an external search service and can be unavailable.

The owner-only `/api/admin/export/events` endpoint downloads all live and archived
events as CSV. The admin page links to it. Exports quote commas/newlines/quotes,
neutralize spreadsheet formulas, exclude events inserted after export starts,
and use bounded pages with network backpressure rather than holding a database
read lock for the whole download. New tables are installed by migration
`006_sessions_and_user_playlists`; back up the main and archive SQLite files.

Raw events older than 30 days are moved on startup and every 24 hours to
`LIBRARY_PATH/library-archive.db`. Each bounded batch copies and deletes events
atomically using an attached SQLite database with DELETE journals; IDs and
aggregate counters are preserved. Back up **both** the main and archive databases
together. Historical admin queries merge both stores in timestamp/ID order, with
cursor pagination; even short date ranges entirely before the retention boundary
include archived events. Existing 90-day maximum query windows still apply.
By default, cache files downloaded from guild library commands are stored in
`LIBRARY_PATH/<guildId>/<trackId>.cache`. On startup, flat `.cache` and `.opus`
files are moved to `LIBRARY_PATH/global/` and remain playable as a fallback.
Storage usage sums regular files directly in each guild's own directory (including
in-flight downloads); shared legacy files in `global/` are not attributed to any guild.
Each guild defaults to a 100 MB cache quota (1 MB = 1,048,576 bytes).
`/storage` shows usage, a ten-block progress bar, and the configured limit.
The owner can change quotas on the guild analytics page. A zero quota disables
new cache writes; lowering a quota never deletes existing files. Unknown-size
streams are checked chunk by chunk, and rejected or failed downloads leave no
partial audio cache. Concurrent cache writes are serialized per guild.
Quota rejections log `library/quota_exceeded`; uncached playback continues through
the normal provider streaming path. The owner settings API requires JSON and
`X-Sashimi-Request: quota` for cross-site request protection.
Dashboard sessions are stored in `LIBRARY_PATH/sessions.db` (on Fly's `/data` volume),
so sessions persist across deploys. `connect-sqlite3` requires the separate `sqlite3`
runtime driver; it does not use Sashimi's `better-sqlite3` database connection.

### Tigris (S3) cache backend

Set these on Fly to enable external caching:

- `AWS_ACCESS_KEY_ID`
- `AWS_SECRET_ACCESS_KEY`
- `AWS_ENDPOINT_URL_S3` (Fly sets this automatically for Tigris buckets; defaults to `https://t3.storage.dev`)
- `BUCKET_NAME` (the Tigris bucket name)

If the access key, secret key, or bucket name is unset, the bot falls back to
local disk caching under `LIBRARY_PATH`. Existing local files remain playable
when Tigris is enabled. At startup the bot migrates existing `.cache` files in
the background, one at a time, to the same `<guildId>/<trackId>.cache` keys.
Shared files stay under `global/`. A file is removed from disk only after its
S3 copy has been read back and verified by SHA-256. Failed or conflicting
copies remain on disk and are checked again at the next startup. Check the
`S3 cache migration` log and remaining volume usage before downsizing; the
volume still holds SQLite and other application data.

Quota usage includes local files and uploads recorded in SQLite; objects added
or removed directly in Tigris are not reconciled.

## 🎵 Usage
Use `/load browse page:1` to browse two separate lists: your personal
playlists and playlists visible to the current server. `/load playlist`
labels personal and global autocomplete choices; `/load custom` also loads
your personal playlists. Personal playlists are available to you in any server.

Server managers can open **Manage server playlists** from the dashboard's
server settings to rename or delete a saved server playlist and add, remove,
or reorder tracks. The editor changes the saved copy; `/update playlist`
refreshes the track list from its source. Removing a playlist or entry in
the dashboard does not delete audio cache files.
Existing playlists with no unambiguous server in the import history are hidden
until ownership is assigned; re-add the playlist in the intended server to
create a scoped copy.

When adding a track, the bot can reuse a global or other server's audio cache
if its download history identifies the same provider and track. The copy is
saved under the destination server's cache key, counts toward its quota, and
is logged as `library/cache_copy`. Playlist metadata and artwork stay with the
destination playlist. Displayed artwork uses the existing image cache keyed
by the artwork URL.

Sashimi uses Discord slash commands. You can type `/` in any text channel, and then click the Sashimi icon to see all the commands with descriptions.

|Command| Description | Options |
|--|--|--|
| `/play [query]` | Plays a video or playlist URL, or searches for a text query and plays the first result. | `end`: Adds to end of the queue, instead of next.<br> `shuffle`: Shuffles a playlist. |
| `/load (playlist \| track) [item]` | Loads a playlist or track from your library. | `end`: Adds to end of the queue, instead of next.<br> `shuffle`: Shuffles a playlist. |
| `/load all` | Loads all playlists into the queue and shuffles. | |
| `/load custom name:"Chill Vibes"` | Queues one of your personal web playlists. | `next`, `shuffle` |
| `/lyrics` | Finds lyrics for the currently playing track. | |
| `/add [query]` | Adds a YouTube URL to your library (playlist or track) and downloads the tracks locally. |
| `/update playlist [playlist]` | Updates a playlist in your library (eg. when new tracks are added.) | |
| `/update all` | Updates all saved playlists in your library. | |
| `/stop`  | Stops music, clears the queue, and removes Sashimi from the voice channel.  |  |
| `/skip`  | Skips the current playing track in the queue. | `track`: Skip to a specific track in queue. |
| `/shuffle` | Shuffles tracks in the queue after the currently playing song. | |
| `/queue` | Lists the current queue and currently playing track. | `page`: View another page of the queue, if necessary. |
| `/remove [position]` | Removes a track at its 1-based queue position. | |
| `/history` | Shows the last ten recorded playback starts for this server. | |
| `/library-remove (playlist \| saved-track) [item]` | Removes an item from your library. | |
