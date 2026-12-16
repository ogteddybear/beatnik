import {
  DownloadTimeoutError,
  awaitDownload,
  checkDownloadSignal,
} from "@/core/cache/download-timeout";
import { log } from "@/shared";
import SoundCloud, { type Track, type User } from "@zibot/scdl";
import { Readable } from "node:stream";

import type { Provider, ProviderPlaylist, ProviderTrack, ResolvedQuery } from "../provider";
import { SoundCloudStreamUnavailableError } from "./errors";

const PROVIDER_ID = "soundcloud";

function isProfileTracksPath(segments: string[]) {
  return segments.length === 1 || (segments.length === 2 && segments[1] === "tracks");
}

interface ProfileTracksPage {
  collection: Track[];
  next_href?: string | null;
}

export class SoundCloudProvider implements Provider {
  readonly id = PROVIDER_ID;
  private readonly sc = new SoundCloud();
  getClientIdStatus() {
    return this.sc.clientId ? "Client ID loaded (validity not probed)" : "No Client ID loaded";
  }

  async resolve(query: string): Promise<ResolvedQuery | null> {
    let url: URL;
    try {
      url = new URL(query);
    } catch {
      return null;
    }

    if (
      url.protocol !== "https:" ||
      (url.hostname !== "soundcloud.com" && !url.hostname.endsWith(".soundcloud.com"))
    ) {
      return null;
    }

    const pathSegments = url.pathname.split("/").filter(Boolean);
    if (isProfileTracksPath(pathSegments)) {
      const tracksUrl = `https://soundcloud.com/${pathSegments[0]}/tracks`;
      return { type: "playlist", resolvedQuery: Buffer.from(tracksUrl).toString("base64url") };
    }
    const isPlaylist = pathSegments.length === 3 && pathSegments[1] === "sets";
    const isTrack = pathSegments.length === 2;
    if (!isPlaylist && !isTrack) return null;

    const id = Buffer.from(url.toString()).toString("base64url");
    return {
      type: isPlaylist ? "playlist" : "track",
      resolvedQuery: id,
    };
  }

  async search(query: string): Promise<ProviderTrack | null> {
    try {
      const results = await this.sc.search({ query, type: "tracks", limit: 1 });
      const track = results.find((result): result is Track => result.kind === "track");
      return track ? this.mapTrack(track) : null;
    } catch {
      return null;
    }
  }

  async getTrack(resolvedQuery: string): Promise<ProviderTrack | null> {
    try {
      const url = Buffer.from(resolvedQuery, "base64url").toString("utf-8");
      const track = await this.sc.getTrackDetails(url);
      return this.mapTrack(track);
    } catch {
      return null;
    }
  }

  async getPlaylist(resolvedQuery: string): Promise<ProviderPlaylist | null> {
    try {
      const url = Buffer.from(resolvedQuery, "base64url").toString("utf-8");
      const pathSegments = new URL(url).pathname.split("/").filter(Boolean);
      if (isProfileTracksPath(pathSegments)) return await this.getProfileTracks(pathSegments[0]);
      const playlist = await this.sc.getPlaylistDetails(url);
      return {
        providerId: this.id,
        id: Buffer.from(playlist.permalink_url).toString("base64url"),
        url: playlist.permalink_url,
        title: playlist.title,
        authorName: playlist.user.username,
        tracks: playlist.tracks.map((track, index) => this.mapTrack(track, index)),
      };
    } catch {
      return null;
    }
  }

  private async getProfileTracks(handle: string): Promise<ProviderPlaylist | null> {
    // scdl exposes its URL resolver at runtime but omits it from its declarations.
    const client = this.sc as SoundCloud & { fetchItem(url: string): Promise<User> };
    const profile = await client.fetchItem(`https://soundcloud.com/${handle}`);
    if (profile?.kind !== "user" || !Number.isSafeInteger(profile.id) || !client.clientId) return null;

    const endpoint = new URL(`/users/${profile.id}/tracks`, client.apiBaseUrl);
    endpoint.searchParams.set("limit", "100");
    endpoint.searchParams.set("linked_partitioning", "1");
    const signal = AbortSignal.timeout(45_000);
    const visited = new Set<string>();
    const tracks = new Map<number, ProviderTrack>();
    let next: URL | undefined = endpoint;
    while (next) {
      if (next.origin !== endpoint.origin || next.pathname !== endpoint.pathname) return null;
      next.searchParams.set("client_id", client.clientId);
      if (visited.has(next.href)) return null;
      visited.add(next.href);
      const response = await fetch(next, { signal, redirect: "error" });
      if (!response.ok) {
        await response.body?.cancel();
        return null;
      }
      const page = (await response.json()) as ProfileTracksPage;
      for (const track of page.collection) {
        if (track.kind === "track" && !tracks.has(track.id)) {
          tracks.set(track.id, this.mapTrack(track, tracks.size));
        }
      }
      next = page.next_href ? new URL(page.next_href, endpoint) : undefined;
    }

    const url = `https://soundcloud.com/${handle}/tracks`;
    return {
      providerId: this.id,
      id: Buffer.from(url).toString("base64url"),
      url,
      title: `${profile.username} · Tracks`,
      authorName: profile.username,
      tracks: [...tracks.values()],
    };
  }

  async getStream(id: string, signal?: AbortSignal): Promise<Readable> {
    const url = Buffer.from(id, "base64url").toString("utf-8");
    const deadline = signal ?? AbortSignal.timeout(60_000);
    checkDownloadSignal(deadline, "soundcloud_stream");
    const controller = new AbortController();
    const forwardAbort = () => controller.abort();
    deadline.addEventListener("abort", forwardAbort, { once: true });
    if (deadline.aborted) forwardAbort();
    // scdl's runtime supports signals for HLS, but its declarations omit them.
    // A per-download Axios client also cancels resolve/transcoding/progressive
    // requests without cancelling another user's metadata or playback requests.
    const client = new SoundCloud({
      autoInit: false,
      apiBaseUrl: this.sc.apiBaseUrl,
      timeout: 12_000,
      onClientId: null,
      clientId: null,
    });
    client.clientId = this.sc.clientId;
    client.appVersion = this.sc.appVersion;
    const transport = client as SoundCloud & { http: { defaults: { signal?: AbortSignal } } };
    transport.http.defaults.signal = controller.signal;
    try {
      const options = { seek: 0, signal: controller.signal };
      const stream = await awaitDownload(
        client.downloadTrack(url, options),
        deadline,
        "soundcloud_stream",
        (late) => {
          if (late instanceof Readable) late.destroy();
        },
      );
      // scdl can return null after swallowing a download failure.
      if (!(stream instanceof Readable)) throw new SoundCloudStreamUnavailableError();
      const onAbort = () => {
        stream.destroy(new DownloadTimeoutError("soundcloud_stream"));
      };
      // Handle cancellation even before a consumer installs a pipeline.
      stream.on("error", () => {
        /* A consumer may not have installed pipeline yet. */
      });
      if (signal) deadline.addEventListener("abort", onAbort, { once: true });
      else deadline.removeEventListener("abort", forwardAbort); // Acquisition timeout must not cut off normal playback.
      stream.once("close", () => {
        deadline.removeEventListener("abort", forwardAbort);
        deadline.removeEventListener("abort", onAbort);
        controller.abort();
      });
      if (deadline.aborted) {
        stream.destroy();
        throw new DownloadTimeoutError("soundcloud_stream");
      }
      log({
        component: "PROVIDER",
        name: PROVIDER_ID,
        message: `soundcloud:${id}: stream via scdl`,
      });
      return stream;
    } catch (error) {
      deadline.removeEventListener("abort", forwardAbort);
      controller.abort();
      const detail =
        error instanceof DownloadTimeoutError || deadline.aborted
          ? "timeout"
          : error instanceof SoundCloudStreamUnavailableError
            ? "unavailable"
            : error instanceof Error && error.message.trim()
              ? error.message.replace(/\s+/g, " ").trim().slice(0, 160)
              : "unknown error";
      log({
        component: "PROVIDER",
        name: PROVIDER_ID,
        level: "WARN",
        message: `soundcloud:${id}: stream failed (${detail})`,
      });
      if (error instanceof DownloadTimeoutError || deadline.aborted)
        throw new DownloadTimeoutError("soundcloud_stream");
      throw new SoundCloudStreamUnavailableError();
    }
  }

  private mapTrack(track: Track, playlistIdx: number | null = null): ProviderTrack {
    return {
      providerId: this.id,
      id: Buffer.from(track.permalink_url).toString("base64url"),
      url: track.permalink_url,
      title: track.title,
      thumbnailUrl: track.artwork_url ?? track.user.avatar_url,
      channelName: track.user.username,
      length: Math.round(track.duration / 1_000),
      loudness: null,
      playlistIdx,
    };
  }
}
