import type { Provider, ProviderTrack } from "@/providers";
import type { AutocompleteInteraction } from "discord.js";
import Database from "better-sqlite3";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";

test("downloads log names and actors only for successful new cache writes", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "sashimi-download-test-"));
  process.env.TOKEN = "test-token";
  process.env.CLIENT_ID = "123456789012345678";
  process.env.OWNER_ID = "test-owner-id";
  process.env.LIBRARY_PATH = directory;
  process.env.DATABASE_URL = path.join(directory, "library.db");
  const { db, archiveDb } = await import("../db/client");
  try {
    const { addTrackToLibrary, addPlaylistToLibrary } = await import("./operations");
    const { getLatestEvents } = await import("../db/guild-events");
    const track = (id: string): ProviderTrack => ({
      id,
      title: `Track ${id}`,
      url: `https://example.com/${id}`,
      providerId: "test",
      thumbnailUrl: "",
      channelName: "Test",
      length: 10,
      loudness: 0,
      playlistIdx: null,
    });
    let upstreamAvailable = true;
    const provider: Provider = {
      id: "test",
      resolve: async () => null,
      getTrack: async () => null,
      getPlaylist: async () => null,
      getStream: async (id) => {
        if (id === "failed" || !upstreamAvailable) throw new Error("test stream failure");
        return Readable.from(["audio"]);
      },
    };
    const actor = { userId: "1", username: "Downloader" };
    assert.equal((await addTrackToLibrary("a", track("one"), provider, actor)).completed, 1);
    assert.equal((await addTrackToLibrary("a", track("one"), provider, actor)).error, "EXISTS");
    assert.equal((await addTrackToLibrary("a", track("failed"), provider, actor)).errors, 1);
    const playlist = {
      id: "list",
      providerId: "test",
      url: "https://example.com/list",
      title: "List",
      authorName: "Test",
      tracks: [track("two"), track("three")],
    };
    assert.equal(
      (await addPlaylistToLibrary("a", playlist, provider, undefined, actor)).completed,
      2,
    );
    const events = getLatestEvents().filter((event) => event.action === "download");
    assert.equal(events.length, 3);
    assert(
      events.every(
        (event) =>
          event.event_type === "library" &&
          event.username === "Downloader" &&
          event.user_id === "1",
      ),
    );
    assert.deepEqual(events.map((event) => event.track_name).sort(), [
      "Track one",
      "Track three",
      "Track two",
    ]);

    const { playlists } = await import("../db/playlist");
    const { tracks } = await import("../db/track");
    const { deletePlaylistFromLibrary, updatePlaylistInLibrary } = await import("./operations");
    const owned = playlists.getOwned("a", playlist.id, playlist.providerId);
    assert(owned);
    assert.equal(playlists.getInfo("b", owned.int_id), undefined);
    assert.equal(playlists.getTracks("b", playlist.id, playlist.providerId), undefined);
    const privateTrack = tracks.inPlaylist(owned.int_id)[0];
    assert.equal(tracks.findLibrary("b", privateTrack.int_id), undefined);
    assert.equal(await deletePlaylistFromLibrary("b", owned.int_id), undefined);
    assert.equal(await updatePlaylistInLibrary("b", owned.int_id), undefined);

    playlists.create("global", { ...playlist, title: "Shared List", tracks: [track("shared")] });
    assert.equal(playlists.getTracks("b", playlist.id, playlist.providerId)?.title, "Shared List");
    assert.equal(playlists.getTracks("a", playlist.id, playlist.providerId)?.title, "List");
    upstreamAvailable = false;
    const copied = await addPlaylistToLibrary(
      "b",
      {
        ...playlist,
        title: "Other List",
        tracks: [{ ...track("two"), thumbnailUrl: "https://i.ytimg.com/other-art.jpg" }],
      },
      provider,
      undefined,
      actor,
    );
    assert.equal(copied.completed, 1);
    const copyEvent = getLatestEvents().find((event) => event.action === "cache_copy");
    assert.equal(copyEvent?.guild_id, "b");
    assert.deepEqual(JSON.parse(copyEvent?.metadata ?? "{}"), {
      providerId: "test", sourceGuildId: "a", trackId: "two",
    });
    assert.deepEqual(playlists.all("a").map(({ title }) => title), ["List", "Shared List"]);
    assert.deepEqual(playlists.all("b", 1, 1).map(({ title }) => title), ["Shared List"]);
    assert.equal(playlists.getTracks("b", playlist.id, playlist.providerId)?.title, "Other List");
    const legacy = db.prepare(`
      INSERT INTO Playlist (id, url, title, authorName, lastUpdated, providerId)
      VALUES (?, ?, 'Unassigned legacy row', ?, ?, ?)
    `).run(playlist.id, playlist.url, playlist.authorName, new Date().toISOString(), playlist.providerId);
    const legacyId = Number(legacy.lastInsertRowid);
    assert.equal(playlists.getForLoad("a", legacyId)?.int_id, owned.int_id);
    assert.equal(playlists.getForLoad("b", legacyId)?.int_id, playlists.getOwned("b", playlist.id, playlist.providerId)?.int_id);
    assert.equal(playlists.getForLoad("c", legacyId), undefined);
    assert.equal(playlists.getForLoad("b", owned.int_id), undefined);
    assert.equal(playlists.findForLoad("a", playlist.url)?.int_id, owned.int_id);
    assert.equal(playlists.findForLoad("b", "other list")?.title, "Other List");
    assert.equal(playlists.findForLoad("c", "Other List"), undefined);
    assert.equal(playlists.findForLoad("a", String(legacyId))?.int_id, owned.int_id);
    const { autocomplete } = await import("../../discord/commands/library/load/command");
    const { userPlaylists } = await import("../db/user-playlists");
    const personal = userPlaylists.create("owner", "My Dashboard Playlist", [track("personal")]);
    const suggestions = async (guildId: string, value: string, userId = "viewer") => {
      let choices: unknown;
      await autocomplete({
        guildId,
        user: { id: userId },
        options: { getFocused: () => ({ name: "playlist", value }) },
        respond: async (result: unknown) => { choices = result; },
      } as unknown as AutocompleteInteraction);
      return choices;
    };
    assert.deepEqual(await suggestions("b", "Other List"), [
      { name: "Other List", value: String(playlists.getOwned("b", playlist.id, playlist.providerId)?.int_id) },
    ]);
    assert.deepEqual(await suggestions("c", "Other List"), []);
    for (const guildId of ["a", "b"]) {
      assert.deepEqual(await suggestions(guildId, "My Dashboard Playlist", "owner"), [
        { name: "Personal · My Dashboard Playlist", value: `personal:${personal}` },
      ]);
      assert.deepEqual(await suggestions(guildId, "My Dashboard Playlist"), []);
    }
    const editable = playlists.getEditable("a", owned.int_id);
    assert(editable);
    const entryIds = editable.tracks.map(({ playlistTrackId }) => playlistTrackId);
    assert.equal(playlists.edit("b", owned.int_id, { name: "Wrong guild" }), undefined);
    assert.throws(() => playlists.edit("a", owned.int_id, { trackIds: [entryIds[0]] }));
    assert.equal(tracks.findLibrary("a", "two", "test")?.thumbnailUrl, "");
    const reordered = playlists.edit("a", owned.int_id, { trackIds: [...entryIds].reverse() });
    assert.deepEqual(reordered?.tracks.map(({ id }) => id), ["three", "two"]);
    const added = playlists.edit("a", owned.int_id, { track: track("four") });
    assert.deepEqual(added?.tracks.map(({ id }) => id), ["three", "two", "four"]);
    const removed = playlists.edit("a", owned.int_id, { removeTrackId: entryIds[0] });
    assert.deepEqual(removed?.tracks.map(({ id }) => id), ["three", "four"]);
    assert.equal(await deletePlaylistFromLibrary("a", legacyId), undefined);
    assert.equal(await updatePlaylistInLibrary("a", legacyId), undefined);
    assert.equal(tracks.findLibrary("b", "two", "test")?.thumbnailUrl, "https://i.ytimg.com/other-art.jpg");
    playlists.update("b", { ...playlist, tracks: [{ ...track("two"), thumbnailUrl: "Unknown" }] });
    assert.equal(
      playlists.getTracks("b", playlist.id, playlist.providerId)?.tracks[0].thumbnailUrl,
      "https://i.ytimg.com/other-art.jpg",
    );
    const shared = playlists.getOwned("global", playlist.id, playlist.providerId);
    assert(shared);
    assert.equal(await deletePlaylistFromLibrary("b", shared.int_id), undefined);
  } finally {
    db.close();
    archiveDb.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("legacy playlist ownership is recovered only from unambiguous import history", async () => {
  const { runMigrations } = await import("../db/migrations");
  const legacy = new Database(":memory:");
  try {
    legacy.exec(`
      CREATE TABLE Migration (name TEXT PRIMARY KEY);
      CREATE TABLE Playlist (id TEXT, providerId TEXT);
      CREATE TABLE GuildEvents (guild_id TEXT, event_type TEXT, action TEXT, metadata TEXT);
      INSERT INTO Playlist VALUES ('owned', 'test'), ('ambiguous', 'test'), ('unknown', 'test');
      INSERT INTO GuildEvents VALUES
        ('a', 'library', 'add', '{"playlistId":"owned"}'),
        ('a', 'library', 'add', '{"playlistId":"ambiguous"}'),
        ('b', 'library', 'add', '{"playlistId":"ambiguous"}'),
        ('b', 'library', 'add', 'not json');
    `);
    const existing = [
      "001_loudness_nullable_and_real", "002_provider_id", "003_guild_stats_event_counters",
      "004_guild_event_names", "005_guild_storage_quota", "006_sessions_and_user_playlists",
      "007_spotify_user_tokens", "008_guild_player_settings", "009_playlist_order",
      "010_guild_onboarding", "011_bot_settings", "012_tidal_user_tokens", "013_cache_storage_locations",
    ];
    for (const name of existing) legacy.prepare("INSERT INTO Migration VALUES (?)").run(name);
    runMigrations(legacy);
    assert.deepEqual(legacy.prepare("SELECT id, guild_id FROM Playlist ORDER BY id").all(), [
      { id: "ambiguous", guild_id: null },
      { id: "owned", guild_id: "a" },
      { id: "unknown", guild_id: null },
    ]);
  } finally {
    legacy.close();
  }
});
