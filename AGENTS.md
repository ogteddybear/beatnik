# Sashimi (`beatnik`) — Agent Context

Discord music bot (`sashimi` v5.0.4) with an Express/EJS web dashboard, built on Node.js >=24.17.0, TypeScript (ESM), `discord.js` v14, `@discordjs/voice`, and SQLite (`better-sqlite3`), deployed on Fly.io (`fly.toml`, distroless Node 24 container).

## 1. Entry Points & Boot Sequence

- **Main entry**: `src/index.ts` (bundled by `tsdown` to `dist/index.mjs`; dev uses `tsx watch src/index.ts`).
- **Boot order** (`src/index.ts`):
  1. Loads `.env` via `import "dotenv/config"`.
  2. `initProviders()` (`src/core/manager.ts`): registers `SoundCloudProvider`, optional `MockProvider` (`USE_MOCK_PROVIDER=true`, stripped to `false` in `tsdown.config.ts`), `YoutubeProvider`, and `SpotifyLinkResolver` (if configured). YouTube init failure retries every 60s without blocking boot.
  3. `testLibraryConnection()` (`src/core/cache/operations.ts`): ensures `LIBRARY_PATH`, migrates legacy `.opus` cache names to `global/*.cache`, and syncs `LocalCacheFiles`.
  4. `startDiscord()` (`src/discord/client.ts`): prints `@discordjs/voice` dependency report, runs `deployCommands()`, attaches gateway event handlers (`ClientReady`, `InteractionCreate`, `GuildCreate`, `VoiceStateUpdate`), and logs in with `TOKEN`.
  5. `restoreSessions(client)` (`src/discord/restore-sessions.ts`): rehydrates saved queues from `GuildSessionState` after `ClientReady` (15s timeout per guild; retains state on failure).
  6. `createWebServer(client)` (`src/web/server.ts`): starts Express + Passport Discord OAuth dashboard on `PORT` (default `8080`, `0.0.0.0`).
  7. Starts event archiver (`startEventArchiver()`), process error handlers (`installProcessErrorHandlers()`), and background `migrateLocalCacheToS3()`.
  8. `SIGINT`/`SIGTERM` calls `prepareSessionShutdown()` (saves active queues and sets `shuttingDown = true` so disconnect teardown preserves `GuildSessionState`), destroys voice sessions/client, and closes HTTP server (5s hard exit).

### Environment Variables

- **Required at boot** (`src/core/config.ts` & `src/web/server.ts`): `TOKEN`, `CLIENT_ID`, `OWNER_ID`, `LIBRARY_PATH`, `DATABASE_URL`, `DISCORD_CLIENT_SECRET`, `DISCORD_REDIRECT_URI`, `SESSION_SECRET`.
- **Optional Discord/Bot**: `DISCORD_CLIENT_ID` (defaults to `CLIENT_ID`), `COACH_USER_ID` (`/coach` restriction), `PORT` (`8080`), `NODE_ENV`, `PLAYER_ID` (typed in config, currently unused in `createInnertubeClient`), `USE_MOCK_PROVIDER`.
- **Optional Providers**: `SPOTIFY_CLIENT_ID`, `SPOTIFY_CLIENT_SECRET`, `SPOTIFY_REDIRECT_URI`, `SPOTIFY_MARKET`; `TIDAL_CLIENT_ID`, `TIDAL_CLIENT_SECRET`, `TIDAL_REDIRECT_URI`, `TIDAL_COUNTRY_CODE`.
- **Optional S3/Tigris Cache** (`src/core/cache/s3.ts`): `BUCKET_NAME`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_ENDPOINT_URL_S3` (defaults to `https://t3.storage.dev`).
- **Optional Fly Metrics** (`src/web/metrics.ts`): `FLY_API_TOKEN`, `FLY_ORG_SLUG`, `FLY_ALLOC_ID`, `FLY_MACHINE_ID`.

## 2. Directory Layout

```text
src/
├── index.ts                 # Boot & graceful shutdown
├── process-errors.ts        # Global unhandledRejection/uncaughtException logging
├── core/
│   ├── config.ts            # Env parsing
│   ├── manager.ts           # GuildSession registry, provider init, session persistence
│   ├── player.ts            # CorePlayer state machine (queue playback, autoplay, live radio)
│   ├── queue.ts             # Queue data structure & loop modes (off/track/queue)
│   ├── resolvers.ts         # Query/metadata/stream/loudness resolution across providers
│   ├── diagnostics.ts       # OWNER_ID & /diagnostics embed builder
│   ├── cache/               # Disk + S3/Tigris audio cache, quota tracking, playlist downloader
│   └── db/                  # better-sqlite3 client, attached archive DB, 14 migrations, repos
├── discord/
│   ├── client.ts            # Gateway client, interaction router, VoiceStateUpdate handler
│   ├── manager.ts           # VoiceSession registry (Map<guildId, VoiceSession>)
│   ├── connection.ts        # @discordjs/voice joinVoiceChannel & disconnect recovery
│   ├── voice.ts             # VoiceSession: AudioPlayer, demuxProbe, volume, NowPlayingPanels
│   ├── playback.ts          # Shared enqueueAndPlay / enqueueTracksAndPlay command helper
│   ├── live-audio.ts        # Icecast/HTTP live stream -> AudioResource bridge
│   ├── player-buttons.ts    # Now Playing button handlers (pause/skip/loop/stop)
│   ├── restore-sessions.ts  # Startup queue/voice restoration
│   └── commands/            # 21 slash commands (<name>/builder.ts + command.ts) + deploy-commands.ts
├── providers/
│   ├── youtube/             # yt-dlp (primary) + googlevideo SABR + bgutils-js/jsdom fallback
│   ├── soundcloud/          # @zibot/scdl + profile tracks paging
│   ├── spotify/             # User OAuth tokens + Spotify playlist/track API
│   ├── spotify-link-resolver/ # Maps Spotify links -> YouTube tracks (uses spotdl-api / Spotify API)
│   ├── tidal/               # User OAuth PKCE tokens + Tidal API
│   ├── live/                # Curated live radio stations + ICY metadata
│   └── mock/                # Local tone.opus mock provider for dev/testing
├── web/                     # Express 5 + Passport Discord OAuth + EJS views + public JS/CSS/PWA
├── shared/                  # Shared logger
└── utils/                   # Image URL validation/proxy helpers
```

## 3. Playback Pipeline & Voice Lifecycle

1. **Enqueue (`src/discord/playback.ts` → `CorePlayer.enqueue`)**:
   - Commands (`play`, `load`, `add`, `coach`, etc.) check `requireVoiceChannel`, create/get `GuildSession` + `VoiceSession`, and call `resolveQuery()` (`src/core/resolvers.ts`).
   - `resolveQuery()` iterates enabled `providers` in order: (`mock` if enabled) → `spotify-link-resolver` → `soundcloud` → `youtube`. Metadata prefers SQLite (`Track` / `Playlist`) before hitting provider APIs (except Spotify user-scoped playlists).
   - Tracks are appended or inserted next (`playNext`) into `Queue`, stats recorded in `GuildStats`, and `GuildSessionState` saved.
2. **Play (`CorePlayer.play` → `resolveStream` → `VoiceSession.onStream`)**:
   - Increments `generation` token to cancel stale async work on skip/stop/disconnect.
   - `resolveTrackLoudness()` reads `Track.loudness` or fetches from provider.
   - `resolveStream()` checks `getCachedStream(guildId, id)` (S3/Tigris `<guildId>/<id>.cache` then `global/<id>.cache`, then local disk `LIBRARY_PATH`) before calling `provider.getStream(id)`.
   - `VoiceSession.onStream` waits for `VoiceConnectionStatus.Ready` (10s), runs `demuxProbe(inputStream)`, creates an `AudioResource` with `inlineVolume: true`, applies `-(track.loudness ?? 0)` dB + user volume (`0..200%`), and calls `audioPlayer.play(resource)`.
   - `NowPlayingPanels` posts/edits the interactive player message on state changes and every 15s.
3. **Completion, Errors & Cleanup**:
   - `AudioPlayerStatus.Idle` triggers `CorePlayer.finish(trackFailed)` → `Queue.advance(naturalFinish)` → optional `findAutoplayTrack()` (only on natural finish when `autoplay_enabled` is on) → `CorePlayer.play()`.
   - Unplayable stream errors (`SoundCloudStreamUnavailableError` or specific YouTube unavailable messages) skip to next track; repeated errors across all queued indices stop the queue rather than looping infinitely.
   - Live radio (`CorePlayer.playLive` + `src/discord/live-audio.ts`) clears the queue, streams via `StreamType.Arbitrary` (FFmpeg stdin pipe; direct FFmpeg HTTP crashes in Fly image), and retries up to 2 times (`3s` delay) before stopping.
4. **Voice Connection & Disconnects**:
   - `src/discord/connection.ts` handles `VoiceConnectionStatus.Disconnected`: waits 5s for `Signalling`/`Connecting` (channel move) before calling `connection.destroy()`.
   - `VoiceConnectionStatus.Destroyed` triggers `VoiceSession.destroy()`, `deleteVoiceSession(guildId)`, and `deleteSession(guildId)` (which clears `GuildSessionState` unless `shuttingDown` is true).
   - `handleVoiceStateUpdate` (`src/discord/client.ts`) stops the player if the bot is disconnected/moved by Discord or left alone in the voice channel.

## 4. Command Registration & Permission Model

- **Registration (`src/discord/commands/deploy-commands.ts`)**: Global slash commands (`Routes.applicationCommands`) registered at startup only when `COMMANDS_VERSION` (`"2.3.0"`) differs from `LIBRARY_PATH/.commands-version`. No prefix commands exist.
- **Discord Permissions (current behavior)**:
  No slash command sets `setDefaultMemberPermissions`; only `/live` sets `.setDMPermission(false)` in its builder. Runtime checks per command:

  | Command | Guild Only | Voice Channel | Role / User Gate |
  | --- | --- | --- | --- |
  | `/play` | Yes | Any VC | None |
  | `/load` (`browse`) | Yes | None | None |
  | `/load` (`custom`, `playlist`, `track`, `all`) | Yes | Any VC | `custom` / `personal:*` scoped to caller |
  | `/add` | Yes | None | None |
  | `/update` (`playlist`, `all`) | Yes | None | Owning guild only |
  | `/library-remove` (`queue`) | Yes | Same VC if no `dj_role_id` | `dj_role_id` when set, else same VC |
  | `/library-remove` (`playlist`, `saved-track`) | Yes | None | Owning guild for `playlist`; none for `saved-track` |
  | `/live` | Yes | Any VC (same VC if already active) | None |
  | `/skip`, `/stop`, `/shuffle` | Yes | Same VC as bot | None |
  | `/clear`, `/remove`, `/volume` | Yes | Same VC if no `dj_role_id` | `dj_role_id` when set, else same VC |
  | `/queue`, `/history`, `/storage`, `/lyrics` | Yes (except `/lyrics` checks active session) | None | None |
  | `/spotify` (`link`, `unlink`, `playlists`) | No (works in DMs) | None | Caller's linked Spotify tokens |
  | `/spotify` (`load`) | Yes | Any VC | Caller's linked Spotify tokens |
  | `/tidal` (`link`, `unlink`, `playlists`) | No (works in DMs) | None | Caller's linked Tidal tokens |
  | `/tidal` (`load`) | Yes | Any VC | Caller's linked Tidal tokens |
  | `/autoplay` | Yes | None | `OWNER_ID`, `ManageGuild`, or `dj_role_id` |
  | `/diagnostics` | No | None | `OWNER_ID` (`config.discord.ownerId`) |
  | `/coach` | Yes | Any VC | `COACH_USER_ID` |
  | Now Playing buttons (`pause`/`skip`/`loop`/`stop`) | Yes | Same VC as bot | Active panel message check |
  - **Commands changed from prior open/VC-only behavior**: `/skip`, `/stop`, and `/shuffle` now require being in the same voice channel as the bot (previously no VC check); `/clear`, `/remove`, `/library-remove queue`, and `/volume` now require `dj_role_id` when configured on the guild, falling back to same-VC presence when unset (previously same-VC only, ignoring `dj_role_id`). `/autoplay` (`OWNER_ID`, `ManageGuild`, or `dj_role_id`) and DM-capable `/spotify` & `/tidal` were left unchanged.
- **Web Dashboard Permissions (`src/web/server.ts`)**:
  - Authenticated via Discord OAuth (`identify`, `guilds` scopes) stored in `LIBRARY_PATH/sessions.db` (`SqliteSessionStore` backed by `better-sqlite3`).
  - Guild access requires `MANAGE_GUILD` or `ADMINISTRATOR` permission on a guild where the bot is present; `ADMIN_USER_ID` (`config.discord.ownerId`) sees all guilds and `/admin` routes.

## 5. State Management

- **In-memory (`src/core/manager.ts`, `src/discord/manager.ts`)**: `sessions` (`Map<guildId, GuildSession>`) holds `Queue`, `CorePlayer`, and channel IDs; `voiceSessions` (`Map<guildId, VoiceSession>`) holds `@discordjs/voice` connection/player/resource/panel state. No Redis.
- **SQLite (`src/core/db/client.ts`)**: `DATABASE_URL` (`journal_mode = DELETE`, foreign keys ON) + attached `LIBRARY_PATH/library-archive.db` (`event_archive`), with 14 inline migrations in `src/core/db/migrations.ts`:
  - **Per-guild**: `GuildSessionState` (persisted queue/index/loop/pause for restarts), `GuildSettings` (storage quota, volume, autoplay, `dj_role_id`, `default_text_channel_id`), `GuildStats`, `GuildEvents` (+ archived rows), `GuildTrackMap`, `Playlist` + `Track` (library metadata), `CacheObjects` / `LocalCacheFiles` (quota accounting).
  - **Per-user**: `UserPlaylist` / `UserPlaylistTrack`, `SpotifyUserTokens` / `SpotifyOAuthState`, `TidalUserTokens` / `TidalOAuthState`.
  - **Global**: `BotSettings` (`id = 1`, provider enable/disable flags), `global` cache namespace.
- **Audio Cache (`src/core/cache/`)**: Per-guild (`<guildId>/<trackId>.cache`) and `global/<trackId>.cache`, backed by local disk (`LIBRARY_PATH`) or S3/Tigris (`s3.ts`). Guild writes are serialized per guild via `guildWrites` promise queue to enforce storage quotas atomically.
- **What survives a restart (`src/discord/restore-sessions.ts`)**:
  On graceful `SIGINT`/`SIGTERM`, `prepareSessionShutdown()` saves active queues to `GuildSessionState` and sets `shuttingDown = true` so voice teardown does not delete saved rows. After `ClientReady`, `restoreSessions()` re-joins each saved `voice_channel_id` (15s timeout per guild; failed restores retain the DB row for a later restart) and preserves: the queued track list (`queue_json`), `current_index`, `loop_mode`, paused state (`is_paused` → pauses right after stream startup), `voice_channel_id`, and `text_channel_id`. Per-guild `volume`, `autoplay_enabled`, `dj_role_id`, `default_text_channel_id`, and `max_storage_bytes` also survive in `GuildSettings`, and dashboard OAuth sessions survive in `LIBRARY_PATH/sessions.db`. **Does not survive**: in-track playback offset (the current track restarts from `0:00`), the live `@discordjs/voice` UDP/audio stream (re-created from scratch), live radio (`isLive` clears `GuildSessionState`), in-flight library downloads/autoplay lookups, and any queue already cleared by `/stop`, natural queue end, or non-shutdown voice departure.

## 6. Load-Bearing Dependencies & Native/Binary Requirements

- **Runtime**: Node.js `>=24.17.0` (`.nvmrc`: `24`; `Dockerfile` uses `node:24-trixie` builder and `gcr.io/distroless/nodejs24-debian13` prod).
- **Audio & Native addons** (`pnpm.onlyBuiltDependencies` in `package.json`):
  - `@discordjs/voice` (`^0.19.2`) + `@discordjs/opus` (`^0.11.0`, native C++ addon; `Dockerfile` sets `CFLAGS="-Wno-error=implicit-function-declaration"` for GCC14 on arm64).
  - `ffmpeg-static` (`^5.3.0`) for transcoding/inline volume (`StreamType.Arbitrary` / `demuxProbe`).
  - `yt-dlp` (standalone binary) + `deno` (`--js-runtimes deno`) — **primary** YouTube stream path. Both are version-pinned in `Dockerfile` during `deps-builder` (`yt-dlp` release `2026.11.23` → `yt-dlp_linux` / `yt-dlp_linux_aarch64`; `deno` `v2.9.8` → `deno-x86_64-unknown-linux-gnu.zip` / `deno-aarch64-unknown-linux-gnu.zip`) and copied to `/usr/local/bin/` in the distroless `prod` stage.
  - **YouTube health check / canary**: None. Startup (`initProviders`) only calls `createInnertubeClient()` (retrying every 60s on failure); neither `yt-dlp`/`deno` streaming nor SABR fallback is probed at boot, on a schedule, or by `/diagnostics` (`src/core/diagnostics.ts`), and `fly.toml` defines no health check. Stream breakage only surfaces on an actual `YoutubeProvider.getStream()` call.
  - `youtubei.js` (`^18.3.0`) + `googlevideo` (`^4.1.1`) + `bgutils-js` (`^4.0.3`) + `jsdom` (`^26.1.0`) — SABR WebPO minting fallback for YouTube streaming and primary YouTube metadata/search. Fallback entry in `YoutubeProvider.getStream` (`src/providers/youtube/index.ts`) is instrumented with `[youtube] sabr-fallback triggered reason=<...>` via `logYouTubeStream`.
  - `icecast-metadata-js` (`1.2.10`, exact version, unbundled via `tsdown.config.ts` `neverBundle` to preserve LGPL replaceability).
  - `better-sqlite3` (`^12.11.1`) + `bufferutil` + `zlib-sync`.

## 7. Testing & Local Development

- **Test suite**: `pnpm test` runs `tsx --test "src/**/*.test.ts"` (Node's built-in `node:test` + `assert/strict`). Tests create isolated temp directories (`os.tmpdir()`), set dummy `TOKEN`/`CLIENT_ID`/`LIBRARY_PATH`/`DATABASE_URL`, and use mock/stub providers without hitting Discord or production DBs.
- **Checks**: `pnpm typecheck` (`tsc --noEmit`), `pnpm lint` (`eslint ./src`), `pnpm knip`, `pnpm build` (`pnpm typecheck && tsdown`).
- **Running locally without hitting production**:
  - Create a separate Discord dev bot application + `.env` pointing `LIBRARY_PATH` and `DATABASE_URL` to local folders (e.g. `./docker/library` and `./docker/library.db` as in `docker-compose.dev.yml`).
  - Set `USE_MOCK_PROVIDER=true` to test playback with `src/providers/mock/tone.opus` (`mock:mock_track_0` or `https://mock.provider/...`) without hitting YouTube.
  - Ensure `yt-dlp`, `deno`, and `ffmpeg` (provided by `ffmpeg-static`) are available on `PATH` if testing real YouTube streams locally.
  - Note: Web dashboard startup requires `DISCORD_CLIENT_SECRET`, `DISCORD_REDIRECT_URI`, and `SESSION_SECRET` to be set even for local dev.

## 8. Known Rough Edges & Caveats

- **Owner ID**: Configured via required `OWNER_ID` env var (`config.discord.ownerId`, enforced by `pnpm run check:owner-id`).
- **`jsdom` global mutation (`src/providers/youtube/minter.ts`)**: `getWebPoMinter()` mutates `globalThis.window`, `document`, `location`, `origin`, and `navigator` and runs `new Function(...)` for BotGuard/YouTube player JS (`src/providers/youtube/client.ts` also uses `new Function` in `Platform.shim.eval`).
- **Unused/partially wired config**: `config.youtube.player_id` (`PLAYER_ID`) is accepted in `createInnertubeClient(_config)` but ignored. `README.md` still shows a `node-v22.x` badge while `package.json` requires `>=24.17.0`.
- **DJ / command permissions**: `dj_role_id` is enforced by `/autoplay` (with `OWNER_ID`/`ManageGuild`) and by `/clear`, `/remove`, `/library-remove queue`, and `/volume` when set (falling back to same VC when unset); `/skip`, `/stop`, and `/shuffle` require the same VC as the bot.
- **Playlist MP3 export (`src/web/playlist-export.ts`)**: Streams FFmpeg (`libmp3lame` `192k` CBR) → `archiver` ZIP (`store: true` on `.mp3`) with a per-user concurrency lock (`409`) and `30s` per-track acquisition timeout. `HEAD` preflight on export/download routes is for UX only (`409` in-flight / `400` empty-playlist detection without navigating away), and works because `playlistAuth` (`src/web/server.ts`) exempts `HEAD` alongside `GET` as read-safe — keep `HEAD` exempted if tightening `playlistAuth` later; `GET` still enforces its own auth, empty check, and concurrency lock because state can change between `HEAD` and `GET`. Completed guild and read-only global exports log a summary `library`/`export` event to `GuildEvents` (`zip`: one summary row with track/exported/skipped counts; `single`: one row with `trackId`/`trackName`). Known gap: personal playlist exports log operationally (`[export] ...`) only and are not visible in any user-facing event feed because no personal event feed exists. No hard track-count or uncached-egress cap in v1; a cap can be added later if egress becomes an issue.
- **Guild event feed (`src/web/server.ts`)**: `GET /api/dashboard/guilds/:guildId/events` powers the "Recent activity" card on `/dashboard/guilds/:guildId` (`MANAGE_GUILD | ADMINISTRATOR | OWNER_ID`), querying a 30-day window on `main.GuildEvents` with cursor pagination (`before` / `limit`) and live updates via `since`. Filters, search, CSV export, and 90-day archive union (`event_archive.GuildEvents`) are not included in v1 (follow-up).
- **Known test flake**: `src/discord/commands/library/add/command.test.ts` (`/add returns a clean timeout when scdl.downloadTrack never resolves`) races a `1000ms` timeout (`Promise.race`) while processing 11 sequential tracks and can occasionally fail (`'hung' !== 'returned'`) under heavy parallel test-runner load.
- **SortableJS drag autoscroll under AdminLTE (`src/web/public/dashboard.css`)**: `.sidebar-expand-lg.layout-fixed .app-main` is overridden to `overflow: visible` so desktop viewport scrolling isn't blocked by AdminLTE's `overflow: auto`. JSDOM verifies the computed `overflow: visible` cascade across ancestors, but live pointer-drag autoscroll with CDN `Sortable@1.15.6` on long `#full-queue` / `#editor-tracks` lists cannot be proven in JSDOM and needs a browser verification pass before the next deploy.
- **Uncommitted working tree state**: At recon time, the workspace has uncommitted edits around guild playlist ownership (`README.md`, `src/core/db/playlist.ts`, `src/web/playlist-editor.ts`, `src/web/server.ts`, etc.).

### Post-AdminLTE Migration — Real Browser Verification Checklist

Items JSDOM cannot prove and that need a quick live-browser check post-deploy:

- Sidebar collapse toggle on both desktop (`>=992px`) and mobile (`<992px`) across authenticated routes.
- SortableJS (`Sortable@1.15.6`) live pointer-drag autoscroll on long `#full-queue` (`/dashboard/guilds/:guildId`) and `#editor-tracks` (`/playlists/:id`, `/dashboard/guilds/:id/playlists/:id`) lists.
- Chart.js pixel rendering and responsive resize on `/dashboard`, `/admin/statistics`, and `/admin/guild/:id`.
- Light-mode visual contrast on sidebar (`.app-sidebar.bg-body-secondary`), Chart.js canvas/legend, and tables.
- Mobile (`<576px`) `/stats` public navbar spacing after scoping `.page-header .header-actions` and mobile `<576px` card padding on `/dashboard`, `/servers`, `/recap`, `/playlists`, and `/dashboard/guilds/:id`.
- Bootstrap 5 delete-playlist modal backdrop/focus handling on `/dashboard/guilds/:id/playlists/:id`.
- Webfont loading (`bootstrap-icons.woff2` served from `/static/vendor/bootstrap-icons/fonts/`) in the distroless Fly image.

## Open Questions / Follow-Ups

1. **YouTube SABR fallback is load-bearing (keep)**: Per user report, `yt-dlp` failed on `https://www.youtube.com/watch?v=wIlm9vBCcZI` while the SABR/Innertube path succeeded via `https://music.youtube.com/watch?v=wIlm9vBCcZI` (recent Fly logs no longer retain the original incident lines after the `v74` rollout). Keep `youtubei.js` for metadata/search **and** keep `src/providers/youtube/stream.ts` + `src/providers/youtube/minter.ts` + `googlevideo` + `bgutils-js` + `jsdom` as the fallback. Keep `[youtube] sabr-fallback triggered reason=<...>` in `src/providers/youtube/index.ts` (commit `451142c`) for observability, not as a removal gate.
2. **`music.youtube.com` retry evaluated and rejected (do not implement)**: Live probes of pinned `yt-dlp` `2026.11.23` on Fly prod showed both `www.youtube.com` and `music.youtube.com` normalize to the same unauthenticated `tv_samsung` + `visionos` pipeline (format `328`), and forcing `--extractor-args "youtube:player_client=web_music,web"` fails without a GVS PO token (`Requested format is not available`); the original manual success on `music.youtube.com` was likely transient. Instead, `src/providers/youtube/index.ts` adds a `15s` startup timeout (`[youtube] yt-dlp startup timeout`) and `AbortSignal` wiring (cancelling the `yt-dlp` child process on abort/timeout without breaking SABR fallback on timeout).
