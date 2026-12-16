import type { Provider, ProviderTrack } from "@/providers";
import express from "express";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import { after, test } from "node:test";
import zlib from "node:zlib";

const directory = await mkdtemp(path.join(os.tmpdir(), "sashimi-export-"));
Object.assign(process.env, {
  TOKEN: "test",
  CLIENT_ID: "123",
  OWNER_ID: "test-owner-id",
  LIBRARY_PATH: directory,
  DATABASE_URL: path.join(directory, "library.db"),
});

after(async () => {
  const { db, archiveDb } = await import("../core/db/client");
  db.close();
  archiveDb.close();
  await rm(directory, { recursive: true, force: true });
});

function parseZipEntries(buf: Buffer) {
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  assert.notEqual(eocdOffset, -1, "Missing ZIP EOCD record");
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  const entries: { name: string; method: number; data: Buffer }[] = [];
  let cursor = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    assert.equal(buf.readUInt32LE(cursor), 0x02014b50, "Expected ZIP CD header");
    const method = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localOffset = buf.readUInt32LE(cursor + 42);
    const name = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");

    assert.equal(buf.readUInt32LE(localOffset), 0x04034b50, "Expected ZIP local header");
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const raw = buf.subarray(dataStart, dataStart + compressedSize);
    const data = method === 8 ? zlib.inflateRawSync(raw) : Buffer.from(raw);
    entries.push({ name, method, data });

    cursor += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

test("filename sanitization handles traversal, invalid chars, dots, emoji truncation, duplicates, and Content-Disposition", async () => {
  const { contentDisposition, dedupeEntryName, sanitizeFilename } = await import(
    "./playlist-export"
  );

  assert.equal(sanitizeFilename('a/b\\c:d*e?f"g<h>i|j', "id1"), "a_b_c_d_e_f_g_h_i_j");
  assert.equal(sanitizeFilename(" ..hello.. ", "id1"), "hello");
  assert.equal(sanitizeFilename("...   ", "safe-id"), "safe-id");
  assert.equal(sanitizeFilename("..", "../fallback"), "_fallback");
  assert.equal(sanitizeFilename("..", ".."), "track");
  assert.equal(sanitizeFilename("../secret/../../passwd", "id2"), "_secret_.._.._passwd");
  assert.equal(sanitizeFilename("日本語🎵Track", "id3"), "日本語🎵Track");

  const longEmoji = "🎵".repeat(205);
  const truncated = sanitizeFilename(longEmoji, "id4");
  assert.equal(Array.from(truncated).length, 200);
  assert.equal(Buffer.from(truncated, "utf8").toString("utf8"), truncated);

  const used = new Set<string>();
  assert.equal(dedupeEntryName("Track", ".mp3", used), "Track.mp3");
  assert.equal(dedupeEntryName("track", ".mp3", used), "track (2).mp3");
  assert.equal(dedupeEntryName("Track", ".mp3", used), "Track (3).mp3");

  const header = contentDisposition("Mix 🎵.zip");
  assert.match(
    header,
    /^attachment; filename="Mix _\.zip"; filename\*=UTF-8''Mix%20%F0%9F%8E%B5\.zip$/,
  );
});

test("export routes enforce auth/concurrency/400 empty, stream MP3s cleanly, and append missing.txt only when tracks skip", async () => {
  const { db } = await import("../core/db/client");
  const { playlists } = await import("../core/db/playlist");
  const { userPlaylists } = await import("../core/db/user-playlists");
  const { mountGuildPlaylistEditor, mountPlaylistEditor } = await import("./playlist-editor");
  const { ExportSkipError } = await import("./playlist-export");

  const makeTrack = (id: string, title: string, channelName = "Artist"): ProviderTrack => ({
    id,
    providerId: "youtube",
    title,
    url: `https://youtu.be/${id}`,
    length: 120,
    channelName,
    thumbnailUrl: "",
    loudness: null,
    playlistIdx: null,
  });

  const personalCleanId = userPlaylists.create("userA", "Clean Mix 🎵", [
    makeTrack("t1", "Alpha"),
    makeTrack("t2", "alpha"),
  ]);
  const personalMixedId = userPlaylists.create("userA", "Mixed", [
    makeTrack("fail1", "First Fails"),
    makeTrack("t1", "Second Works"),
    makeTrack("quota1", "Third Quota"),
    makeTrack("timeout1", "Fourth Timeout"),
    makeTrack("txfail1", "Fifth TranscodeFail"),
  ]);
  const personalAllFailId = userPlaylists.create("userA", "All Bad", [makeTrack("fail1", "Nope")]);
  const personalEmptyId = userPlaylists.create("userA", "Empty", []);

  const guildId = "guild-1";
  const guildPlaylist = playlists.createEmpty(guildId, "Server List", "Tester");
  const guildEdited = playlists.edit(guildId, guildPlaylist.id, {
    track: makeTrack("g1", "Guild Song"),
  });
  assert(guildEdited?.tracks[0]);
  const guildTrackRowId = guildEdited.tracks[0].playlistTrackId;

  db.prepare(
    `INSERT INTO Playlist (id, url, title, authorName, lastUpdated, providerId, guild_id)
     VALUES ('glob-pl', '', 'Global Hits', 'Admin', '2026-01-01', 'custom', 'global')`,
  ).run();
  const globPl = db
    .prepare<[], { int_id: number }>("SELECT int_id FROM Playlist WHERE id = 'glob-pl'")
    .get();
  assert(globPl);
  db.prepare(
    `INSERT INTO Track (id, url, title, thumbnailUrl, length, channelName, loudness, playlistId, playlistIdx, providerId)
     VALUES ('glob1', 'https://youtu.be/glob1', 'Global Track', '', 90, 'GlobArtist', NULL, ?, 0, 'youtube')`,
  ).run(globPl.int_id);
  const globTrackRow = db
    .prepare<[number], { int_id: number }>("SELECT int_id FROM Track WHERE playlistId = ?")
    .get(globPl.int_id);
  assert(globTrackRow);
  const globTrackRowId = globTrackRow.int_id;

  const inFlightUsers = new Set<string>();
  let releaseSlow!: () => void;
  const slowGate = new Promise<void>((r) => {
    releaseSlow = r;
  });

  const deps = {
    inFlightUsers,
    resolveTrackAudio: async ({ track }: { track: { id: string } }) => {
      if (track.id === "fail1") throw new ExportSkipError("download failed");
      if (track.id === "quota1") throw new ExportSkipError("quota exceeded");
      if (track.id === "timeout1") throw new ExportSkipError("timeout");
      if (track.id === "slow1") await slowGate;
      return Readable.from([Buffer.from(`raw:${track.id}`)]);
    },
    transcodeToMp3: (input: Readable, meta: { title?: string; artist?: string }) => {
      const out = new PassThrough();
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const ch of input) chunks.push(Buffer.from(ch));
        const raw = Buffer.concat(chunks).toString("utf8");
        if (raw.includes("txfail1")) {
          out.destroy(new ExportSkipError("transcode failed"));
          return;
        }
        // Emit multiple chunks to verify awaitFirstChunk keeps chunk 1 intact before piping the rest.
        out.write(Buffer.from("mp3:"));
        await new Promise((r) => setTimeout(r, 5));
        out.write(Buffer.from(`${raw}:`));
        await new Promise((r) => setTimeout(r, 5));
        out.end(Buffer.from(`${meta.title ?? ""}:${meta.artist ?? ""}`));
      })();
      return out;
    },
  };

  const personalSlowId = userPlaylists.create("userB", "Slow", [makeTrack("slow1", "Slow Song")]);

  const app = express();
  mountPlaylistEditor(
    app,
    (req, res, next) => {
      if (!req.get("X-User")) return res.sendStatus(401);
      next();
    },
    (req) => req.get("X-User") ?? null,
    undefined,
    deps,
  );
  mountGuildPlaylistEditor(
    app,
    (req, res, next) => {
      const user = req.get("X-User");
      if (!user) return res.sendStatus(401);
      if (user === "forbidden") return res.sendStatus(403);
      res.locals.playlistViewer = { userId: user, username: `Name-${user}`, isAdmin: false };
      next();
    },
    deps,
  );

  const server = app.listen(0, "127.0.0.1");
  try {
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const addr = server.address();
    assert(addr && typeof addr !== "string");
    const base = `http://127.0.0.1:${addr.port}`;

    // 1. Auth + 404 checks
    const unauth = await fetch(`${base}/api/playlists/${personalCleanId}/export`);
    assert.equal(unauth.status, 401);
    const wrongOwner = await fetch(`${base}/api/playlists/${personalCleanId}/export`, {
      headers: { "X-User": "userB" },
    });
    assert.equal(wrongOwner.status, 404);
    const forbiddenGuild = await fetch(
      `${base}/api/dashboard/guilds/${guildId}/playlists/${guildPlaylist.id}/export`,
      { headers: { "X-User": "forbidden" } },
    );
    assert.equal(forbiddenGuild.status, 403);

    // 2. Empty & all-fail -> 400 plain-text "Nothing to export.", plus HEAD preflight checks
    const headEmpty = await fetch(`${base}/api/playlists/${personalEmptyId}/export`, {
      method: "HEAD",
      headers: { "X-User": "userA" },
    });
    assert.equal(headEmpty.status, 400);
    const headReady = await fetch(`${base}/api/playlists/${personalCleanId}/export`, {
      method: "HEAD",
      headers: { "X-User": "userA" },
    });
    assert.equal(headReady.status, 200);
    assert.equal(inFlightUsers.has("userA"), false);
    const headGuild = await fetch(
      `${base}/api/dashboard/guilds/${guildId}/playlists/${guildPlaylist.id}/tracks/${guildTrackRowId}/download`,
      { method: "HEAD", headers: { "X-User": "userA" } },
    );
    assert.equal(headGuild.status, 200);

    const emptyRes = await fetch(`${base}/api/playlists/${personalEmptyId}/export`, {
      headers: { "X-User": "userA" },
    });
    assert.equal(emptyRes.status, 400);
    assert.match(emptyRes.headers.get("content-type") ?? "", /^text\/plain/);
    assert.equal(await emptyRes.text(), "Nothing to export.");

    const allFailRes = await fetch(`${base}/api/playlists/${personalAllFailId}/export`, {
      headers: { "X-User": "userA" },
    });
    assert.equal(allFailRes.status, 400);
    assert.equal(await allFailRes.text(), "Nothing to export.");

    // 3. Clean ZIP export: store:true MP3s, duplicate titles renamed, no missing.txt
    const cleanRes = await fetch(`${base}/api/playlists/${personalCleanId}/export`, {
      headers: { "X-User": "userA" },
    });
    assert.equal(cleanRes.status, 200);
    assert.equal(cleanRes.headers.get("content-type"), "application/zip");
    assert.match(
      cleanRes.headers.get("content-disposition") ?? "",
      /filename="Clean Mix _\.zip"; filename\*=UTF-8''Clean%20Mix%20%F0%9F%8E%B5\.zip/,
    );
    const cleanZip = parseZipEntries(Buffer.from(await cleanRes.arrayBuffer()));
    assert.deepEqual(
      cleanZip.map((e) => ({ name: e.name, method: e.method, text: e.data.toString("utf8") })),
      [
        { name: "Alpha.mp3", method: 0, text: "mp3:raw:t1:Alpha:Artist" },
        { name: "alpha (2).mp3", method: 0, text: "mp3:raw:t2:alpha:Artist" },
      ],
    );

    // 4. Skipped tracks manifest (missing.txt added last, deflated)
    const mixedRes = await fetch(`${base}/api/playlists/${personalMixedId}/export`, {
      headers: { "X-User": "userA" },
    });
    assert.equal(mixedRes.status, 200);
    const mixedZip = parseZipEntries(Buffer.from(await mixedRes.arrayBuffer()));
    assert.equal(mixedZip.length, 2);
    assert.equal(mixedZip[0].name, "Second Works.mp3");
    assert.equal(mixedZip[1].name, "missing.txt");
    const manifest = mixedZip[1].data.toString("utf8");
    assert.match(manifest, /#1 First Fails — download failed/);
    assert.match(manifest, /#3 Third Quota — quota exceeded/);
    assert.match(manifest, /#4 Fourth Timeout — timeout/);
    assert.match(manifest, /#5 Fifth TranscodeFail — transcode failed/);

    // 5. Single-track MP3 download (personal + guild + global read-only)
    const cleanPlaylist = userPlaylists.get("userA", personalCleanId);
    assert(cleanPlaylist);
    const cleanTracks = cleanPlaylist.tracks;
    const singleRes = await fetch(
      `${base}/api/playlists/${personalCleanId}/tracks/${cleanTracks[0].playlistTrackId}/download`,
      { headers: { "X-User": "userA" } },
    );
    assert.equal(singleRes.status, 200);
    assert.equal(singleRes.headers.get("content-type"), "audio/mpeg");
    assert.match(singleRes.headers.get("content-disposition") ?? "", /Alpha\.mp3/);
    assert.equal(await singleRes.text(), "mp3:raw:t1:Alpha:Artist");

    const guildSingle = await fetch(
      `${base}/api/dashboard/guilds/${guildId}/playlists/${guildPlaylist.id}/tracks/${guildTrackRowId}/download`,
      { headers: { "X-User": "userA" } },
    );
    assert.equal(guildSingle.status, 200);
    assert.equal(await guildSingle.text(), "mp3:raw:g1:Guild Song:Artist");

    const globalExport = await fetch(
      `${base}/api/dashboard/guilds/${guildId}/playlists/${globPl.int_id}/export`,
      { headers: { "X-User": "userA" } },
    );
    assert.equal(globalExport.status, 200);
    const globalZip = parseZipEntries(Buffer.from(await globalExport.arrayBuffer()));
    assert.equal(globalZip[0].name, "Global Track.mp3");

    const globalSingle = await fetch(
      `${base}/api/dashboard/guilds/${guildId}/playlists/${globPl.int_id}/tracks/${globTrackRowId}/download`,
      { headers: { "X-User": "userA" } },
    );
    assert.equal(globalSingle.status, 200);
    assert.equal(await globalSingle.text(), "mp3:raw:glob1:Global Track:GlobArtist");

    // 6. Per-user concurrency guard (shared across ZIP & single-track download) -> 409
    const slowPromise = fetch(`${base}/api/playlists/${personalSlowId}/export`, {
      headers: { "X-User": "userB" },
    });
    await new Promise((r) => setTimeout(r, 40));
    const slowPlaylist = userPlaylists.get("userB", personalSlowId);
    assert(slowPlaylist);
    const slowTracks = slowPlaylist.tracks;
    const conflictSingle = await fetch(
      `${base}/api/playlists/${personalSlowId}/tracks/${slowTracks[0].playlistTrackId}/download`,
      { headers: { "X-User": "userB" } },
    );
    assert.equal(conflictSingle.status, 409);
    const conflictHead = await fetch(`${base}/api/playlists/${personalSlowId}/export`, {
      method: "HEAD",
      headers: { "X-User": "userB" },
    });
    assert.equal(conflictHead.status, 409);
    const conflictGuild = await fetch(
      `${base}/api/dashboard/guilds/${guildId}/playlists/${guildPlaylist.id}/export`,
      { headers: { "X-User": "userB" } },
    );
    assert.equal(conflictGuild.status, 409);

    // Different user succeeds concurrently
    const otherUserRes = await fetch(
      `${base}/api/dashboard/guilds/${guildId}/playlists/${guildPlaylist.id}/tracks/${guildTrackRowId}/download`,
      { headers: { "X-User": "userA" } },
    );
    assert.equal(otherUserRes.status, 200);

    releaseSlow();
    const slowFinished = await slowPromise;
    assert.equal(slowFinished.status, 200);
    await slowFinished.arrayBuffer();
    assert.equal(inFlightUsers.has("userB"), false);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("export routes emit GuildEvents summary only for completed guild/global exports, never personal or aborted", async () => {
  const { db } = await import("../core/db/client");
  const { playlists } = await import("../core/db/playlist");
  const { userPlaylists } = await import("../core/db/user-playlists");
  const { mountGuildPlaylistEditor, mountPlaylistEditor } = await import("./playlist-editor");
  const { ExportSkipError } = await import("./playlist-export");

  const makeTrack = (id: string, title: string, providerId = "soundcloud"): ProviderTrack => ({
    id,
    providerId,
    title,
    url: `https://soundcloud.com/artist/${id}`,
    length: 120,
    channelName: "Artist",
    thumbnailUrl: "",
    loudness: null,
    playlistIdx: null,
  });

  const guildId = "guild-evt";
  const emptyGuild = playlists.createEmpty(guildId, "Server Export", "Tester");
  playlists.edit(guildId, emptyGuild.id, { track: makeTrack("g-ok", "Guild Ok") });
  const guildWithBad = playlists.edit(guildId, emptyGuild.id, {
    track: makeTrack("g-fail", "Guild Fail"),
  });
  assert(guildWithBad?.tracks[0]);
  const guildTrackId = guildWithBad.tracks[0].playlistTrackId;

  const guildFailOnly = playlists.createEmpty(guildId, "Fail Only", "Tester");
  playlists.edit(guildId, guildFailOnly.id, { track: makeTrack("g-fail", "All Fail") });

  db.prepare(
    `INSERT INTO Playlist (id, url, title, authorName, lastUpdated, providerId, guild_id)
     VALUES ('glob-evt-pl', '', 'Global Export', 'Admin', '2026-01-01', 'custom', 'global')`,
  ).run();
  const globPl = db
    .prepare<[], { int_id: number }>("SELECT int_id FROM Playlist WHERE id = 'glob-evt-pl'")
    .get();
  assert(globPl);
  db.prepare(
    `INSERT INTO Track (id, url, title, thumbnailUrl, length, channelName, loudness, playlistId, playlistIdx, providerId)
     VALUES ('glob-ok', 'https://soundcloud.com/artist/glob-ok', 'Global Ok', '', 90, 'GlobArtist', NULL, ?, 0, 'soundcloud')`,
  ).run(globPl.int_id);
  const globTrackRow = db
    .prepare<[number], { int_id: number }>("SELECT int_id FROM Track WHERE playlistId = ?")
    .get(globPl.int_id);
  assert(globTrackRow);

  const personalId = userPlaylists.create("userE", "Personal Mix", [
    makeTrack("p-ok", "Personal Ok"),
  ]);
  const personalPl = userPlaylists.get("userE", personalId);
  assert(personalPl?.tracks[0]);

  let releaseAbortWait!: () => void;
  let abortStarted!: () => void;
  const abortWaitGate = new Promise<void>((r) => {
    releaseAbortWait = r;
  });
  const abortStartedPromise = new Promise<void>((r) => {
    abortStarted = r;
  });

  const deps = {
    inFlightUsers: new Set<string>(),
    resolveTrackAudio: async ({ track, signal }: { track: { id: string }; signal: AbortSignal }) => {
      if (track.id === "g-fail") throw new ExportSkipError("download failed");
      if (track.id === "hang-abort") {
        abortStarted();
        await new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => resolve(), { once: true });
          void abortWaitGate.then(resolve);
        });
        throw new ExportSkipError("timeout");
      }
      return Readable.from([Buffer.from(`raw:${track.id}`)]);
    },
    transcodeToMp3: (input: Readable) => input,
  };

  const guildAbortPl = playlists.createEmpty(guildId, "Abort Pl", "Tester");
  playlists.edit(guildId, guildAbortPl.id, { track: makeTrack("hang-abort", "Aborted Song") });

  const app = express();
  mountPlaylistEditor(
    app,
    (_req, _res, next) => next(),
    (req) => req.get("X-User") ?? "userE",
    undefined,
    deps,
  );
  mountGuildPlaylistEditor(
    app,
    (req, res, next) => {
      const user = req.get("X-User") ?? "userE";
      res.locals.playlistViewer = { userId: user, username: `Name-${user}`, isAdmin: false };
      next();
    },
    deps,
  );

  interface ExportRow {
    id: number;
    guild_id: string | null;
    user_id: string | null;
    username: string | null;
    track_name: string | null;
    metadata: string | null;
  }
  const latestId = () =>
    db.prepare<[], { id: number | null }>("SELECT max(id) AS id FROM GuildEvents").get()?.id ?? 0;
  const exportEventsSince = (afterId: number) =>
    db
      .prepare<[number], ExportRow>(
        "SELECT id, guild_id, user_id, username, track_name, metadata FROM GuildEvents WHERE id > ? AND event_type = 'library' AND action = 'export' ORDER BY id",
      )
      .all(afterId);

  const server = app.listen(0, "127.0.0.1");
  try {
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const addr = server.address();
    assert(addr && typeof addr !== "string");
    const base = `http://127.0.0.1:${addr.port}`;

    // 1. Guild ZIP export (1 ok, 1 skipped) -> 1 summary row
    const mark1 = latestId();
    const guildZip = await fetch(`${base}/api/dashboard/guilds/${guildId}/playlists/${emptyGuild.id}/export`, {
      headers: { "X-User": "userE" },
    });
    assert.equal(guildZip.status, 200);
    await guildZip.arrayBuffer();
    const events1 = exportEventsSince(mark1);
    assert.equal(events1.length, 1);
    assert.equal(events1[0].guild_id, guildId);
    assert.equal(events1[0].user_id, "userE");
    assert.equal(events1[0].username, "Name-userE");
    assert.equal(events1[0].track_name, null);
    assert.deepEqual(JSON.parse(events1[0].metadata ?? "{}"), {
      playlistId: emptyGuild.id,
      playlistName: "Server Export",
      scope: "guild",
      format: "mp3",
      mode: "zip",
      tracks: 2,
      exported: 1,
      skipped: 1,
    });

    // 2. Guild single-track download -> 1 row with trackId + trackName
    const mark2 = latestId();
    const guildSingle = await fetch(
      `${base}/api/dashboard/guilds/${guildId}/playlists/${emptyGuild.id}/tracks/${guildTrackId}/download`,
      { headers: { "X-User": "userE" } },
    );
    assert.equal(guildSingle.status, 200);
    await guildSingle.arrayBuffer();
    const events2 = exportEventsSince(mark2);
    assert.equal(events2.length, 1);
    assert.equal(events2[0].track_name, "Guild Ok");
    assert.deepEqual(JSON.parse(events2[0].metadata ?? "{}"), {
      playlistId: emptyGuild.id,
      playlistName: "Server Export",
      scope: "guild",
      format: "mp3",
      mode: "single",
      trackId: "g-ok",
    });

    // 3. Global read-only ZIP + single-track via viewing guild -> logged under viewing guild with scope: "global"
    const mark3 = latestId();
    const globalZip = await fetch(`${base}/api/dashboard/guilds/${guildId}/playlists/${globPl.int_id}/export`, {
      headers: { "X-User": "userE" },
    });
    assert.equal(globalZip.status, 200);
    await globalZip.arrayBuffer();
    const globalSingle = await fetch(
      `${base}/api/dashboard/guilds/${guildId}/playlists/${globPl.int_id}/tracks/${globTrackRow.int_id}/download`,
      { headers: { "X-User": "userE" } },
    );
    assert.equal(globalSingle.status, 200);
    await globalSingle.arrayBuffer();
    const events3 = exportEventsSince(mark3);
    assert.equal(events3.length, 2);
    assert.deepEqual(JSON.parse(events3[0].metadata ?? "{}"), {
      playlistId: globPl.int_id,
      playlistName: "Global Export",
      scope: "global",
      format: "mp3",
      mode: "zip",
      tracks: 1,
      exported: 1,
      skipped: 0,
    });
    assert.equal(events3[1].track_name, "Global Ok");
    assert.deepEqual(JSON.parse(events3[1].metadata ?? "{}"), {
      playlistId: globPl.int_id,
      playlistName: "Global Export",
      scope: "global",
      format: "mp3",
      mode: "single",
      trackId: "glob-ok",
    });

    // 4. Personal ZIP + single-track -> operational log only, zero GuildEvents rows
    const mark4 = latestId();
    const personalZip = await fetch(`${base}/api/playlists/${personalId}/export`, {
      headers: { "X-User": "userE" },
    });
    assert.equal(personalZip.status, 200);
    await personalZip.arrayBuffer();
    const personalSingle = await fetch(
      `${base}/api/playlists/${personalId}/tracks/${personalPl.tracks[0].playlistTrackId}/download`,
      { headers: { "X-User": "userE" } },
    );
    assert.equal(personalSingle.status, 200);
    await personalSingle.arrayBuffer();
    assert.equal(exportEventsSince(mark4).length, 0);

    // 5. Failed (400) & client-aborted guild exports -> zero GuildEvents rows
    const mark5 = latestId();
    const failedGuild = await fetch(
      `${base}/api/dashboard/guilds/${guildId}/playlists/${guildFailOnly.id}/export`,
      { headers: { "X-User": "userE" } },
    );
    assert.equal(failedGuild.status, 400);

    const abortController = new AbortController();
    const abortedPromise = fetch(
      `${base}/api/dashboard/guilds/${guildId}/playlists/${guildAbortPl.id}/export`,
      { headers: { "X-User": "userE" }, signal: abortController.signal },
    ).catch(() => null);
    await abortStartedPromise;
    abortController.abort();
    await abortedPromise;
    releaseAbortWait();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(exportEventsSince(mark5).length, 0);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("defaultResolveTrackAudio handles guild quota, guild caching, read-only global pass-through, personal pass-through, and timeouts", async () => {
  const { setGuildStorageLimit } = await import("../core/db/guild-settings");
  const { providers } = await import("../core/manager");
  const { defaultResolveTrackAudio, ExportSkipError } = await import("./playlist-export");

  let hangResolve = false;
  const youtubeStub: Provider = {
    id: "youtube",
    resolve: async () => null,
    getTrack: async () => null,
    getPlaylist: async () => null,
    getStream: async (id: string) => {
      if (hangResolve) return new Promise<Readable>(() => undefined);
      return Readable.from([Buffer.from(`stream:${id}`)]);
    },
  };
  providers.push(youtubeStub);

  try {
    // 1. Guild-owned with quota room -> downloads and writes to guild cache
    setGuildStorageLimit("guild-ok", 1024 * 1024);
    const s1 = await defaultResolveTrackAudio({
      guildId: "guild-ok",
      readOnly: false,
      track: { id: "yt1", providerId: "youtube", title: "One" },
      actor: { userId: "u1", username: "User1" },
      signal: new AbortController().signal,
    });
    const b1: Buffer[] = [];
    for await (const c of s1) b1.push(Buffer.from(c));
    assert.equal(Buffer.concat(b1).toString("utf8"), "stream:yt1");
    assert.equal(existsSync(path.join(directory, "guild-ok", "yt1.cache")), true);

    // 2. Guild-owned with 0 quota -> skips with quota exceeded without downloading
    setGuildStorageLimit("guild-full", 0);
    await assert.rejects(
      () =>
        defaultResolveTrackAudio({
          guildId: "guild-full",
          readOnly: false,
          track: { id: "yt2", providerId: "youtube", title: "Two" },
          signal: new AbortController().signal,
        }),
      (err: unknown) => err instanceof ExportSkipError && err.reason === "quota exceeded",
    );
    assert.equal(existsSync(path.join(directory, "guild-full", "yt2.cache")), false);

    // 3. Global read-only on same 0-quota guild -> streams uncached directly without caching or charging quota
    const sGlobal = await defaultResolveTrackAudio({
      guildId: "guild-full",
      readOnly: true,
      track: { id: "yt3", providerId: "youtube", title: "Three" },
      signal: new AbortController().signal,
    });
    const b3: Buffer[] = [];
    for await (const c of sGlobal) b3.push(Buffer.from(c));
    assert.equal(Buffer.concat(b3).toString("utf8"), "stream:yt3");
    assert.equal(existsSync(path.join(directory, "guild-full", "yt3.cache")), false);
    assert.equal(existsSync(path.join(directory, "global", "yt3.cache")), false);

    // 4. Personal playlist -> streams uncached directly without writing cache
    const sPersonal = await defaultResolveTrackAudio({
      track: { id: "yt4", providerId: "youtube", title: "Four" },
      signal: new AbortController().signal,
    });
    const b4: Buffer[] = [];
    for await (const c of sPersonal) b4.push(Buffer.from(c));
    assert.equal(Buffer.concat(b4).toString("utf8"), "stream:yt4");
    assert.equal(existsSync(path.join(directory, "global", "yt4.cache")), false);

    // 5. Hung provider stream hits per-track timeout
    hangResolve = true;
    await assert.rejects(
      () =>
        defaultResolveTrackAudio({
          track: { id: "yt5", providerId: "youtube", title: "Five" },
          signal: new AbortController().signal,
          downloadTimeoutMs: 50,
        }),
      (err: unknown) => err instanceof ExportSkipError && err.reason === "timeout",
    );

    // 6. Real timeout inside handlePlaylistZipExport writes #1 to missing.txt and still exports #2
    const { userPlaylists } = await import("../core/db/user-playlists");
    const { mountPlaylistEditor } = await import("./playlist-editor");
    const timeoutPlId = userPlaylists.create("userT", "Timeout Mix", [
      {
        id: "hang",
        providerId: "youtube",
        title: "Hangs Forever",
        url: "https://youtu.be/hang",
        length: 60,
        channelName: "Artist",
        thumbnailUrl: "",
        loudness: null,
        playlistIdx: null,
      },
      {
        id: "ok",
        providerId: "youtube",
        title: "Quick Song",
        url: "https://youtu.be/ok",
        length: 60,
        channelName: "Artist",
        thumbnailUrl: "",
        loudness: null,
        playlistIdx: null,
      },
    ]);
    let timedOutFirst = true;
    const timeoutStubProvider: Provider = {
      ...youtubeStub,
      getStream: async (id: string) => {
        if (id === "hang" && timedOutFirst) {
          timedOutFirst = false;
          return new Promise<Readable>(() => undefined);
        }
        return Readable.from([Buffer.from(`stream:${id}`)]);
      },
    };
    providers.splice(0, providers.length, timeoutStubProvider);

    const app = express();
    mountPlaylistEditor(
      app,
      (_req, _res, next) => next(),
      () => "userT",
      undefined,
      {
        downloadTimeoutMs: 50,
        inFlightUsers: new Set<string>(),
        transcodeToMp3: (input) => input,
      },
    );
    const server = app.listen(0, "127.0.0.1");
    try {
      await new Promise<void>((resolve) => server.once("listening", resolve));
      const addr = server.address();
      assert(addr && typeof addr !== "string");
      const zipRes = await fetch(`http://127.0.0.1:${addr.port}/api/playlists/${timeoutPlId}/export`);
      assert.equal(zipRes.status, 200);
      const entries = parseZipEntries(Buffer.from(await zipRes.arrayBuffer()));
      assert.equal(entries.length, 2);
      assert.equal(entries[0].name, "Quick Song.mp3");
      assert.equal(entries[0].data.toString("utf8"), "stream:ok");
      assert.equal(entries[1].name, "missing.txt");
      assert.match(entries[1].data.toString("utf8"), /#1 Hangs Forever — timeout/);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    providers.length = 0;
  }
});
