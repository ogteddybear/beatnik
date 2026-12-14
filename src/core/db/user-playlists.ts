import type { ProviderTrack } from "@/providers";

import { db } from "./client";

interface Playlist {
  id: number;
  owner_id: string;
  name: string;
  created_at: number;
}
interface TrackRow {
  id: number;
  provider_id: string;
  track_id: string;
  title: string;
  url: string;
  duration: number;
  channel_name: string;
  thumbnail_url: string;
}
export interface CustomPlaylist extends Playlist {
  tracks: (ProviderTrack & { playlistTrackId: number })[];
}
const MAX_TRACKS = 1000;
const get = (owner: string, id: number) =>
  db
    .prepare<[string, number], Playlist>("SELECT * FROM UserPlaylist WHERE owner_id = ? AND id = ?")
    .get(owner, id);
function tracks(id: number): CustomPlaylist["tracks"] {
  return db
    .prepare<[number], TrackRow>(
      "SELECT * FROM UserPlaylistTrack WHERE playlist_id = ? ORDER BY position, id",
    )
    .all(id)
    .map((row) => ({
      playlistTrackId: row.id,
      id: row.track_id,
      providerId: row.provider_id,
      title: row.title,
      url: row.url,
      length: row.duration,
      channelName: row.channel_name,
      thumbnailUrl: row.thumbnail_url,
      loudness: null,
      playlistIdx: null,
    }));
}
function insertTrack(id: number, track: ProviderTrack) {
  db.prepare(
    `INSERT INTO UserPlaylistTrack (playlist_id, provider_id, track_id, title, url, duration, channel_name, thumbnail_url, position)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, (SELECT coalesce(max(position),0)+1 FROM UserPlaylistTrack WHERE playlist_id = ?))`,
  ).run(
    id,
    track.providerId,
    track.id,
    track.title,
    track.url,
    track.length,
    track.channelName,
    track.thumbnailUrl,
    id,
  );
}
export const userPlaylists = {
  rename(owner: string, id: number, name: string) {
    if (!name.trim() || name.trim().length > 100) throw new Error("Invalid name");
    return (
      db
        .prepare("UPDATE UserPlaylist SET name = ? WHERE id = ? AND owner_id = ?")
        .run(name.trim(), id, owner).changes === 1
    );
  },
  removeTrack(owner: string, id: number, entryId: number) {
    if (!get(owner, id)) return false;
    return (
      db.prepare("DELETE FROM UserPlaylistTrack WHERE playlist_id = ? AND id = ?").run(id, entryId)
        .changes === 1
    );
  },
  reorder: db.transaction((owner: string, id: number, ids: number[]) => {
    if (!get(owner, id)) return false;
    const existing = tracks(id);
    if (
      ids.length !== existing.length ||
      new Set(ids).size !== ids.length ||
      existing.some((track) => !ids.includes(track.playlistTrackId))
    )
      throw new Error("Playlist changed. Refresh and try again.");
    const update = db.prepare(
      "UPDATE UserPlaylistTrack SET position = ? WHERE playlist_id = ? AND id = ?",
    );
    ids.forEach((entryId, index) => update.run(index, id, entryId));
    return true;
  }),
  append: db.transaction((owner: string, id: number, items: ProviderTrack[]) => {
    if (!get(owner, id)) return false;
    if (tracks(id).length + items.length > MAX_TRACKS) throw new Error("Track limit reached");
    for (const track of items) insertTrack(id, track);
    return true;
  }),
  get(owner: string, id: number): CustomPlaylist | undefined {
    const playlist = get(owner, id);
    return playlist ? { ...playlist, tracks: tracks(id) } : undefined;
  },
  byName(owner: string, name: string): CustomPlaylist | undefined {
    const row = db
      .prepare<[string, string], Playlist>(
        "SELECT * FROM UserPlaylist WHERE owner_id = ? AND name = ?",
      )
      .get(owner, name);
    return row ? { ...row, tracks: tracks(row.id) } : undefined;
  },
  listSummaries(owner: string, limit = -1, offset = 0): Playlist[] {
    return db.prepare<[string, number, number], Playlist>(`
      SELECT * FROM UserPlaylist WHERE owner_id = ? ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?
    `).all(owner, limit, offset);
  },
  list(owner: string): CustomPlaylist[] {
    return db
      .prepare<[string], Playlist>(
        "SELECT * FROM UserPlaylist WHERE owner_id = ? ORDER BY created_at DESC, id DESC",
      )
      .all(owner)
      .map((row) => ({ ...row, tracks: tracks(row.id) }));
  },
  create: db.transaction((owner: string, name: string, items: ProviderTrack[] = []) => {
    if (!name.trim() || name.trim().length > 100 || items.length > MAX_TRACKS)
      throw new Error("Invalid playlist");
    const count =
      db
        .prepare<[string], { count: number }>(
          "SELECT count(*) AS count FROM UserPlaylist WHERE owner_id = ?",
        )
        .get(owner)?.count ?? 0;
    if (count >= 100) throw new Error("Playlist limit reached");
    const result = db
      .prepare("INSERT INTO UserPlaylist (owner_id, name, created_at) VALUES (?, ?, ?)")
      .run(owner, name.trim(), Date.now());
    const id = Number(result.lastInsertRowid);
    for (const track of items) insertTrack(id, track);
    return id;
  }),
  add: db.transaction((owner: string, id: number, track: ProviderTrack) => {
    if (!get(owner, id)) return false;
    const count =
      db
        .prepare<[number], { count: number }>(
          "SELECT count(*) AS count FROM UserPlaylistTrack WHERE playlist_id = ?",
        )
        .get(id)?.count ?? 0;
    if (count >= MAX_TRACKS) throw new Error("Track limit reached");
    insertTrack(id, track);
    return true;
  }),
  delete(owner: string, id: number) {
    return (
      db.prepare("DELETE FROM UserPlaylist WHERE owner_id = ? AND id = ?").run(owner, id).changes >
      0
    );
  },
};
