import type { Provider, ProviderPlaylist, ProviderTrack } from "@/providers";
import type { ProviderContext } from "@/providers/provider";
import { SoundCloudStreamUnavailableError } from "@/providers/soundcloud/errors";
import { log } from "@/shared";
import type { Readable } from "node:stream";

import { getCachedStream } from "./cache/disk";
import { isProviderEnabled } from "./db/bot-settings";
import { playlists } from "./db/playlist";
import { tracks } from "./db/track";
import { providers } from "./manager";

interface ResolveResultBase {
  provider: Provider;
  resolvedQuery: string;
}

type ResolveResult =
  | (ResolveResultBase & { type: "track"; metadata: ProviderTrack | null })
  | (ResolveResultBase & { type: "playlist"; metadata: ProviderPlaylist | null })
  | (ResolveResultBase & { type: "search"; metadata: ProviderTrack | null });

interface StreamResult {
  stream: Readable;
  fromCache: boolean;
}

async function resolveTrackMetadata(
  id: string,
  provider: Provider,
  guildId?: string,
): Promise<ProviderTrack | null> {
  // prefer database metadata, then provider method
  const dbTrack = tracks.findLibrary(guildId, id, provider.id);
  if (dbTrack) {
    return {
      ...dbTrack,
      providerId: provider.id,
    };
  }
  return provider.getTrack(id);
}

type ResolveContext = ProviderContext & { guildId?: string };

async function resolvePlaylistMetadata(
  id: string,
  provider: Provider,
  context?: ResolveContext,
): Promise<ProviderPlaylist | null> {
  // Spotify visibility is user-specific; bypass the shared metadata cache.
  if (provider.id === "spotify-link-resolver") return provider.getPlaylist(id, context);
  // prefer database metadata, then provider method
  const dbPlaylist = playlists.getTracks(context?.guildId, id, provider.id);
  if (dbPlaylist) {
    const tracksWithProviderId: ProviderTrack[] = dbPlaylist.tracks.map((track) => {
      if (track.providerId !== provider.id) return track;
      return { ...track, providerId: provider.id };
    });
    return { ...dbPlaylist, tracks: tracksWithProviderId };
  }
  return provider.getPlaylist(id);
}

export async function resolveStream(
  guildId: string,
  id: string,
  provider: Provider,
): Promise<StreamResult> {
  if (!isProviderEnabled(provider.id))
    throw new Error("This provider is disabled by the bot owner.");
  const cached = await getCachedStream(guildId, id);
  if (cached) {
    return { stream: cached, fromCache: true };
  }
  try {
    const stream = await provider.getStream(id);
    return { stream, fromCache: false };
  } catch (err) {
    if (isUnplayableStreamError(err, provider)) throw err;
    log({ level: "ERROR", message: `${err}`, component: "CORE", name: "PLAYER" });
    throw new Error(`${err}`);
  }
}

export function isUnplayableStreamError(err: unknown, provider: Provider): boolean {
  return (
    (provider.id === "soundcloud" && err instanceof SoundCloudStreamUnavailableError) ||
    isUnplayableYouTubeStreamError(err, provider)
  );
}

export function isUnplayableYouTubeStreamError(err: unknown, provider: Provider): boolean {
  if (provider.id !== "youtube") return false;
  const message = err instanceof Error ? err.message : String(err);
  if (!message.includes("No compatible streams found")) return false;

  // A rejection from the SABR player client alone does not establish that the
  // video is unavailable if the alternate extractor failed for another reason.
  const fallback = message.split("; yt-dlp: ")[1] ?? message;
  return (
    fallback.includes("UNPLAYABLE") ||
    fallback.includes("Video unavailable") ||
    fallback.includes("This video is unavailable") ||
    fallback.includes("Private video") ||
    fallback.includes("removed by the uploader")
  );
}

export async function resolveTrackLoudness(
  track: ProviderTrack,
  provider: Provider,
): Promise<number | null> {
  const cached = tracks.get(track.id);
  if (cached && cached.loudness !== null) return cached.loudness;

  const metadata = await provider.getTrack(track.id);
  if (metadata && metadata.loudness !== null) {
    // save the loudness info to the db, only if track exists
    tracks.update(track.id, { loudness: metadata.loudness });
    return metadata.loudness;
  }
  log({
    level: "WARN",
    component: "CORE",
    name: "PLAYER",
    message: `Unable to resolve loudness data for ${provider.id}:${track.id}.`,
  });
  return null;
}

/**
 * Resolves an arbitrary query against the first matching provider.
 * @param input - A URL or search query string.
 * @param returnMetadata - Whether to return resolved metadata against database + provider.
 * @returns The resolved query (such as a parsed ID from a URL), along with the metadata and matched {@link Provider}.
 */
export async function resolveQuery(
  input: string,
  returnMetadata = true,
  context?: ResolveContext,
): Promise<ResolveResult> {
  for (const provider of providers) {
    if (!isProviderEnabled(provider.id)) continue;
    const resolution = await provider.resolve(input, context);
    if (!resolution) continue;
    const { resolvedQuery, type } = resolution;
    switch (type) {
      case "track":
        return {
          metadata: returnMetadata
            ? await resolveTrackMetadata(resolvedQuery, provider, context?.guildId)
            : null,
          type,
          resolvedQuery,
          provider,
        };
      case "playlist":
        return {
          metadata: returnMetadata
            ? await resolvePlaylistMetadata(resolvedQuery, provider, context)
            : null,
          type,
          resolvedQuery,
          provider,
        };
      case "search":
        return {
          metadata: returnMetadata ? ((await provider.search?.(resolvedQuery)) ?? null) : null,
          type,
          resolvedQuery,
          provider,
        };
    }
  }
  throw new Error(`No source could handle: ${input}`);
}
