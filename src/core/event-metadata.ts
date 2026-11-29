import type { ProviderTrack } from "@/providers";

// Keep useful public URL identifiers while excluding credentials on private links.
export function eventText(value: string, limit: number) {
  return value
    .replace(/https?:\/\/[^\s<>"'`]+/gi, (link) => {
      try {
        const url = new URL(link);
        const parameters = new URLSearchParams();
        if (
          ["youtube.com", "www.youtube.com", "music.youtube.com", "m.youtube.com"].includes(
            url.hostname,
          )
        ) {
          for (const key of ["v", "list", "t", "index"]) {
            const id = url.searchParams.get(key);
            if (id && /^[\w-]+$/.test(id)) parameters.set(key, id);
          }
        }
        const pathname = url.pathname
          .replace(/(\/webhooks\/[^/]+)\/[^/]+/gi, "$1/[redacted]")
          .replace(/\/s-[\w-]+(?=\/|$)/g, "/[redacted]");
        const query = parameters.toString();
        return `${url.origin}${pathname}${query ? `?${query}` : ""}`;
      } catch {
        return "[redacted URL]";
      }
    })
    .slice(0, limit);
}

export function errorMetadata(error: unknown) {
  return {
    errorClass: error instanceof Error ? error.constructor.name : "UnknownError",
    errorMessage: error instanceof Error ? eventText(error.message, 500) : "Unknown error.",
  };
}

export function eventProvider(providerId: string) {
  return providerId === "spotify-link-resolver" ? "spotify" : providerId;
}

type TrackSummary = Pick<ProviderTrack, "title" | "length" | "providerId">;
export type LibrarySource = "playlist" | "single_track" | "album";

export function libraryPlaylistSource(url: string): LibrarySource {
  return /^https:\/\/open\.spotify\.com\/(?:intl-[a-z]{2}\/)?album\//i.test(url)
    ? "album"
    : "playlist";
}

export function libraryTrackMetadata(
  tracks: readonly TrackSummary[],
  source: LibrarySource,
  providerId?: string,
) {
  const providers = new Set(tracks.map((track) => eventProvider(track.providerId)));
  return {
    provider: providerId
      ? eventProvider(providerId)
      : providers.size === 1
        ? [...providers][0]
        : "mixed",
    source,
    trackCount: tracks.length,
    trackTitles: tracks.slice(0, 5).map((track) => track.title),
    totalDuration: tracks.reduce((total, track) => total + track.length, 0),
  };
}

export interface PlaybackOrigin {
  source: "command" | "autoplay" | "web";
  command?: string;
}

export function playerTrackMetadata(
  track: { title?: string; providerId?: string; length?: number },
  origin: PlaybackOrigin | undefined,
  cached: boolean,
) {
  return {
    trackTitle: track.title,
    provider: track.providerId ? eventProvider(track.providerId) : undefined,
    providerId: track.providerId,
    duration: track.length,
    source: origin?.source ?? "command",
    cached,
  };
}
