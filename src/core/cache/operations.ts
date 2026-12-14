import type { Provider, ProviderPlaylist, ProviderTrack } from "@/providers";
import { SoundCloudStreamUnavailableError } from "@/providers/soundcloud/errors";
import { log } from "@/shared";

import { isProviderEnabled } from "../db/bot-settings";
import { logEvent } from "../db/guild-events";
import { playlists } from "../db/playlist";
import { tracks } from "../db/track";
import { providers } from "../manager";
import { resolveQuery } from "../resolvers";
import {
  cacheContainsDownload,
  countCacheFiles,
  downloadPlaylist,
  downloadToCache,
  logLibraryStream,
  migrateCacheNames,
  openCacheCopy,
  removeDownload,
} from "./disk";
import {
  DownloadTimeoutError,
  awaitDownload,
  checkDownloadSignal,
  withDownloadTimeout,
} from "./download-timeout";

export interface LibraryOperationResult {
  added: boolean;
  updated?: boolean;
  error?: "EXISTS";
  completed: number;
  completedTracks: ProviderTrack[];
  errors: number;
  timedOut?: number;
}
export interface LibraryActor {
  userId: string;
  username: string;
}
function recordDownload(guildId: string, actor?: LibraryActor) {
  return (track: ProviderTrack, sourceGuildId?: string) =>
    logEvent({
      guildId,
      ...actor,
      eventType: "library",
      action: sourceGuildId ? "cache_copy" : "download",
      trackId: track.id,
      trackName: track.title,
      metadata: { providerId: track.providerId, sourceGuildId },
    });
}

export async function testLibraryConnection() {
  try {
    const migratedCacheCount = await migrateCacheNames();
    if (migratedCacheCount) {
      log({
        component: "CORE",
        name: "CACHE",
        message: `Migrated ${migratedCacheCount} files to new cache format`,
      });
    }
    const cacheCount = await countCacheFiles();
    log({
      component: "CORE",
      name: "CACHE",
      message: `Found ${cacheCount} cache files.`,
    });
    const playlistCount = playlists.count();
    const trackCount = tracks.count();
    log({
      component: "CORE",
      name: "DB",
      message: `Connected to library database! (${playlistCount} playlists, ${trackCount} tracks)`,
    });
  } catch (err) {
    console.error(err);
    process.exit();
  }
}

export async function addTrackToLibrary(
  guildId: string,
  track: ProviderTrack,
  provider: Provider,
  actor?: LibraryActor,
): Promise<LibraryOperationResult> {
  return withDownloadTimeout(async (signal) => {
    // add track to db and save file
    const existingTrack = tracks.get(track.id);
    try {
      if (existingTrack && (await cacheContainsDownload(guildId, track.id, signal))) {
        return {
          added: false,
          updated: false,
          error: "EXISTS",
          completed: 0,
          completedTracks: [],
          errors: 0,
        };
      }
      if (!isProviderEnabled(provider.id))
        throw new Error("This provider is disabled by the bot owner.");
      const cached = await openCacheCopy(guildId, track.id, provider.id, signal);
      if (!cached) logLibraryStream("requested", provider.id, track.id);
      const stream = await awaitDownload(
        cached ? Promise.resolve(cached.stream) : provider.getStream(track.id, signal),
        signal,
        "stream_acquisition",
        (late) => late.destroy(),
      );
      if (!cached) logLibraryStream("ready", provider.id, track.id);
      if (
        !(await downloadToCache(
          guildId,
          track.id,
          stream,
          () => recordDownload(guildId, actor)(track, cached?.sourceGuildId),
          { ...actor, trackName: track.title },
          signal,
        ))
      ) {
        return { added: false, completed: 0, completedTracks: [], errors: 1 };
      }
      // only create track in db if download succeeds
      checkDownloadSignal(signal, "database_write");
      if (!existingTrack) tracks.create({ ...track, playlistId: null, playlistIdx: null });
      log({
        component: "CORE",
        name: "CACHE",
        message: `Library db_saved provider=${provider.id} track=${track.id}`,
      });
      return {
        added: !existingTrack,
        updated: !!existingTrack,
        completed: 1,
        completedTracks: [track],
        errors: 0,
      };
    } catch (_err) {
      if (_err instanceof DownloadTimeoutError || _err instanceof SoundCloudStreamUnavailableError)
        throw _err;
      return {
        added: false,
        updated: false,
        completed: 0,
        completedTracks: [],
        errors: 1,
      };
    }
  });
}

export async function deleteTrackFromLibrary(guildId: string, int_id: number) {
  const trackRecord = tracks.getInternal(int_id);
  if (!trackRecord || trackRecord.playlistId !== null) return;
  await removeDownload(guildId, trackRecord.id);
  await removeDownload("global", trackRecord.id);
  tracks.delete(int_id);
  return trackRecord;
}

export async function addPlaylistToLibrary(
  guildId: string,
  playlistData: ProviderPlaylist,
  provider: Provider,
  onProgress?: (track: ProviderTrack, index: number, total: number) => void | Promise<void>,
  actor?: LibraryActor,
): Promise<LibraryOperationResult> {
  const playlistExists = !!playlists.getOwned(guildId, playlistData.id, playlistData.providerId);
  if (playlistExists) {
    playlists.update(guildId, playlistData);
  } else {
    playlists.create(guildId, playlistData);
  }
  const downloaded = new Set<ProviderTrack>();
  const { completed, errors, timedOut } = await downloadPlaylist(
    guildId,
    playlistData,
    provider,
    onProgress,
    (track, sourceGuildId) => {
      downloaded.add(track);
      recordDownload(guildId, actor)(track, sourceGuildId);
    },
    actor,
  );
  return {
    added: !playlistExists,
    updated: playlistExists,
    completed,
    completedTracks: playlistData.tracks.filter((track) => downloaded.delete(track)),
    errors,
    timedOut,
  };
}

export async function updatePlaylistInLibrary(
  guildId: string,
  playlistIntId: number,
  onProgress?: (track: ProviderTrack, index: number, total: number) => void | Promise<void>,
  actor?: LibraryActor,
) {
  const existingPlaylistData = playlists.getInfo(guildId, playlistIntId);
  if (existingPlaylistData?.guild_id !== guildId) return;
  if (!existingPlaylistData.url.trim()) {
    throw new Error("This playlist has no source URL to refresh.");
  }

  const provider = providers.find((p) => p.id === existingPlaylistData.providerId);
  if (!provider) throw new Error(`No provider found for ${existingPlaylistData.providerId}`);

  // don't resolve metadata through resolver (would use DB)
  const query = await resolveQuery(existingPlaylistData.url, false);
  if (!query) throw new Error(`${existingPlaylistData.url} metadata was not found from provider.`);

  if (query.type !== "playlist")
    throw new Error(`Query ${existingPlaylistData.url} is not a playlist!`);

  const freshMetadata = await provider.getPlaylist(query.resolvedQuery);
  log({
    message: `Fresh playlist metadata found for ${freshMetadata?.id}: ${freshMetadata?.tracks.length} tracks. `,
    component: "CORE",
    name: "CACHE",
  });
  if (!freshMetadata)
    throw new Error(`${query.resolvedQuery} metadata was not found from provider.`);

  if (freshMetadata.tracks.length < 1) {
    throw new Error(`No tracks found for playlist ${freshMetadata?.title}`);
  }

  return {
    operation: await addPlaylistToLibrary(guildId, freshMetadata, provider, onProgress, actor),
    playlistData: freshMetadata,
  };
}

export async function deletePlaylistFromLibrary(guildId: string, playlist_int_id: number) {
  const playlist = playlists.getInfo(guildId, playlist_int_id);
  if (playlist?.guild_id !== guildId) return;
  const trackRecords = tracks.inPlaylist(playlist_int_id);
  const rmPromises = trackRecords.map((t) => removeDownload(guildId, t.id));
  await Promise.all(rmPromises);
  playlists.delete(guildId, playlist_int_id);

  return {
    title: playlist.title,
    providerId: playlist.providerId,
    url: playlist.url,
    tracks: trackRecords,
  };
}
