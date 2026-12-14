import type { ProviderPlaylist } from "@/providers";

import { randomUUID } from "node:crypto";
import { db } from "./client";
import type { DatabasePlaylist, DatabasePlaylistWithTracks, DatabaseTrack } from "./types";

function getPlaylist(guildId: string, int_id: number) {
  return db.prepare<[number, string], DatabasePlaylist>(
    "SELECT * FROM Playlist WHERE int_id = ? AND guild_id IN (?, 'global')",
  ).get(int_id, guildId);
}

function getOwnedPlaylist(guildId: string, id: string, providerId: string) {
  return db.prepare<[string, string, string], DatabasePlaylist>(
    "SELECT * FROM Playlist WHERE guild_id = ? AND id = ? AND providerId = ? ORDER BY int_id LIMIT 1",
  ).get(guildId, id, providerId);
}

function getPlaylistForLoad(guildId: string, intId: number) {
  const visible = getPlaylist(guildId, intId);
  if (visible) return visible;

  // Old Discord selections may still refer to a row left unassigned by migration.
  // Use it only as an alias for a copy the current guild has already imported.
  const legacy = db.prepare<[number], Pick<DatabasePlaylist, "id" | "providerId">>(`
    SELECT id, providerId FROM Playlist WHERE int_id = ? AND guild_id IS NULL
  `).get(intId);
  return legacy ? getOwnedPlaylist(guildId, legacy.id, legacy.providerId) : undefined;
}

function findPlaylistForLoad(guildId: string, input: string) {
  if (/^\d+$/.test(input) && Number.isSafeInteger(Number(input))) {
    return getPlaylistForLoad(guildId, Number(input));
  }
  // Match an exact URL or title, preferring the current guild's copy.
  let url = input;
  try {
    const parsed = new URL(input);
    if (parsed.origin === "https://soundcloud.com") {
      url = parsed.origin + parsed.pathname.replace(/\/+$/, "");
    }
  } catch {
    // The input can also be a saved playlist title.
  }
  return db.prepare<[string, string, string, string], DatabasePlaylist>(`
    SELECT * FROM Playlist WHERE guild_id IN (?, 'global')
      AND (url = ? OR title = ? COLLATE NOCASE)
    ORDER BY guild_id = ? DESC, int_id LIMIT 1
  `).get(guildId, url, input, guildId);
}

function getPlaylists(guildId: string, limit = -1, offset = 0, includeGlobal = true) {
  return db
    .prepare<[string, string, number, number], Pick<DatabasePlaylist, "int_id" | "title" | "guild_id" | "url">>(`
      SELECT title, int_id, guild_id, url FROM Playlist WHERE guild_id IN (?, ?)
      ORDER BY title COLLATE NOCASE, int_id LIMIT ? OFFSET ?
    `)
    .all(guildId, includeGlobal ? "global" : guildId, limit, offset);
}

function getGlobalPlaylists() {
  return db
    .prepare<
      [],
      Pick<DatabasePlaylist, "int_id" | "title" | "guild_id" | "url" | "providerId">
    >(
      "SELECT title, int_id, guild_id, url, providerId FROM Playlist WHERE guild_id = 'global' ORDER BY title COLLATE NOCASE, int_id",
    )
    .all();
}

function getPlaylistView(guildId: string, id: number) {
  const playlist = getPlaylist(guildId, id);
  if (!playlist) return;
  const tracks = db.prepare<[number], DatabaseTrack>(
    "SELECT * FROM Track WHERE playlistId = ? ORDER BY playlistIdx, int_id",
  ).all(id);
  return {
    id,
    name: playlist.title,
    url: playlist.url,
    providerId: playlist.providerId,
    readOnly: playlist.guild_id !== guildId,
    tracks: tracks.map((track) => ({ ...track, playlistTrackId: track.int_id })),
  };
}

function getEditablePlaylist(guildId: string, id: number) {
  const view = getPlaylistView(guildId, id);
  if (!view || view.readOnly) return;
  return view;
}

function createEmptyPlaylist(guildId: string, name: string, authorName = "") {
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > 100) throw new Error("Invalid playlist name.");
  const { lastInsertRowid } = db
    .prepare<Omit<DatabasePlaylist, "int_id">>(
      `INSERT INTO Playlist (id, url, title, authorName, lastUpdated, providerId, guild_id)
       VALUES (@id, @url, @title, @authorName, @lastUpdated, @providerId, @guild_id)`,
    )
    .run({
      id: randomUUID(),
      url: "",
      title: trimmed,
      authorName,
      lastUpdated: new Date().toISOString(),
      providerId: "custom",
      guild_id: guildId,
    });
  const created = getEditablePlaylist(guildId, Number(lastInsertRowid));
  if (!created) throw new Error("Unable to load created playlist.");
  return created;
}

type PlaylistEdit =
  | { name: string }
  | { removeTrackId: number }
  | { trackIds: number[] }
  | { track: ProviderPlaylist["tracks"][number] };

const editPlaylist = db.transaction((guildId: string, id: number, edit: PlaylistEdit) => {
  const playlist = getEditablePlaylist(guildId, id);
  if (!playlist) return;
  if ("name" in edit) {
    db.prepare("UPDATE Playlist SET title = ? WHERE int_id = ? AND guild_id = ?")
      .run(edit.name, id, guildId);
  } else if ("removeTrackId" in edit) {
    const result = db.prepare("DELETE FROM Track WHERE playlistId = ? AND int_id = ?")
      .run(id, edit.removeTrackId);
    if (!result.changes) return;
  } else if ("trackIds" in edit) {
    const ids = new Set(edit.trackIds);
    if (ids.size !== edit.trackIds.length || ids.size !== playlist.tracks.length ||
        playlist.tracks.some((track) => !ids.has(track.playlistTrackId))) {
      throw new Error("Playlist changed. Refresh before reordering.");
    }
    const update = db.prepare("UPDATE Track SET playlistIdx = ? WHERE playlistId = ? AND int_id = ?");
    edit.trackIds.forEach((trackId, index) => update.run(index, id, trackId));
  } else {
    db.prepare(`
      INSERT INTO Track (id, url, title, thumbnailUrl, length, channelName, loudness, playlistId, playlistIdx, providerId)
      VALUES (@id, @url, @title, @thumbnailUrl, @length, @channelName, @loudness, @playlistId,
        (SELECT coalesce(max(playlistIdx), -1) + 1 FROM Track WHERE playlistId = @playlistId), @providerId)
    `).run({ ...edit.track, playlistId: id });
  }
  return getEditablePlaylist(guildId, id);
});

function getSavedPlaylistById(guildId: string | undefined, id: string, providerId: string) {
  const playlist = db
    .prepare<[string, string, string, string], DatabasePlaylist>(`
      SELECT * FROM Playlist WHERE id = ? AND providerId = ? AND guild_id IN (?, 'global')
      ORDER BY guild_id = ? DESC, int_id LIMIT 1
    `)
    .get(id, providerId, guildId ?? "global", guildId ?? "global");

  if (!playlist) return undefined;

  const tracks = db
    .prepare<[number], DatabaseTrack>("SELECT * FROM Track WHERE playlistId = ? ORDER BY playlistIdx")
    .all(playlist.int_id);

  return { ...playlist, tracks } as DatabasePlaylistWithTracks;
}

function savePlaylist(guildId: string, playlistData: ProviderPlaylist) {
  const insertPlaylist = db.prepare<Omit<DatabasePlaylist, "int_id">>(`
    INSERT INTO playlist (id, url, title, authorName, lastUpdated, providerId, guild_id)
    VALUES (@id, @url, @title, @authorName, @lastUpdated, @providerId, @guild_id)
  `);

  const insertTrack = db.prepare<Omit<DatabaseTrack, "int_id">>(`
    INSERT INTO track (id, url, title, thumbnailUrl, length, channelName, loudness, playlistId, playlistIdx, providerId)
    VALUES (@id, @url, @title, @thumbnailUrl, @length, @channelName, @loudness, @playlistId, @playlistIdx, @providerId)
  `);

  const transaction = db.transaction((data: ProviderPlaylist) => {
    const { lastInsertRowid } = insertPlaylist.run({
      providerId: data.providerId,
      guild_id: guildId,
      id: data.id,
      url: data.url,
      title: data.title,
      authorName: data.authorName,
      lastUpdated: new Date().toISOString(),
    });

    const createdId = Number(lastInsertRowid);

    for (const track of data.tracks) {
      insertTrack.run({
        ...track,
        playlistId: createdId,
        playlistIdx: data.tracks.indexOf(track),
      });
    }
  });

  return transaction(playlistData);
}

function updateSavedPlaylist(guildId: string, playlistData: ProviderPlaylist) {
  const existingPlaylist = getOwnedPlaylist(guildId, playlistData.id, playlistData.providerId);

  if (!existingPlaylist) return null;

  const deleteTracks = db.prepare<[number]>("DELETE FROM Track WHERE playlistId = ?");

  const insertTrack = db.prepare<Omit<DatabaseTrack, "int_id">>(`
    INSERT INTO Track (id, url, title, thumbnailUrl, length, channelName, loudness, playlistId, playlistIdx, providerId)
    VALUES (@id, @url, @title, @thumbnailUrl, @length, @channelName, @loudness, @playlistId, @playlistIdx, @providerId)
  `);

  const transaction = db.transaction(() => {
    const savedArtwork = new Map(
      db.prepare<[number], Pick<DatabaseTrack, "id" | "providerId" | "thumbnailUrl">>(
        "SELECT id, providerId, thumbnailUrl FROM Track WHERE playlistId = ?",
      ).all(existingPlaylist.int_id)
        .filter(({ thumbnailUrl }) => thumbnailUrl && thumbnailUrl !== "Unknown")
        .map((track) => [JSON.stringify([track.providerId, track.id]), track.thumbnailUrl]),
    );
    deleteTracks.run(existingPlaylist.int_id);
    for (const track of playlistData.tracks) {
      insertTrack.run({
        ...track,
        thumbnailUrl: track.thumbnailUrl && track.thumbnailUrl !== "Unknown"
          ? track.thumbnailUrl
          : (savedArtwork.get(JSON.stringify([track.providerId, track.id])) ?? track.thumbnailUrl),
        playlistId: existingPlaylist.int_id,
        playlistIdx: playlistData.tracks.indexOf(track),
      });
    }
  });

  return transaction();
}

function deleteSavedPlaylist(guildId: string, int_id: number) {
  db.prepare<[number, string]>("DELETE FROM Playlist WHERE int_id = ? AND guild_id = ?")
    .run(int_id, guildId);
}

function getPlaylistCount() {
  const result = db.prepare<[], { count: number }>("SELECT COUNT(*) as count FROM playlist").get();
  return result?.count ?? 0;
}

export const playlists = {
  getInfo: getPlaylist,
  getForLoad: getPlaylistForLoad,
  findForLoad: findPlaylistForLoad,
  getTracks: getSavedPlaylistById,
  getOwned: getOwnedPlaylist,
  count: getPlaylistCount,
  update: updateSavedPlaylist,
  delete: deleteSavedPlaylist,
  all: getPlaylists,
  create: savePlaylist,
  getEditable: getEditablePlaylist,
  global: getGlobalPlaylists,
  createEmpty: createEmptyPlaylist,
  getView: getPlaylistView,
  edit: editPlaylist,
};
