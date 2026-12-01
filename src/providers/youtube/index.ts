import type { SabrPlaybackOptions } from "googlevideo/sabr-stream";
import { EnabledTrackTypes } from "googlevideo/utils";
import { spawn } from "node:child_process";
import Stream from "node:stream";
import type { Innertube } from "youtubei.js";

import type { Provider, ProviderTrack } from "../provider";
import type { YoutubeClientConfig } from "./client";
import { createInnertubeClient } from "./client";
import { logYouTubeStream, ytDlpErrorDetail } from "./diagnostics";
import { getPlaylistInfo, getTrackInfo, resolve, search } from "./metadata";
import { createSabrStream } from "./stream";

export const PROVIDER_ID = "youtube";

const DEFAULT_OPTIONS: SabrPlaybackOptions = {
  enabledTrackTypes: EnabledTrackTypes.AUDIO_ONLY,
  stallDetectionMs: 5000,
};

class YtDlpStreamError extends Error {}

function createYtDlpStream(id: string): Promise<Stream.Readable> {
  return new Promise((resolve, reject) => {
    const process = spawn(
      "yt-dlp",
      [
        "--ignore-config",
        `https://www.youtube.com/watch?v=${encodeURIComponent(id)}`,
        "-o",
        "-",
        "-f",
        "bestaudio",
        "--no-warnings",
        "--no-check-certificates",
        "--prefer-free-formats",
        "--js-runtimes",
        "deno",
      ],
      { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
    );

    const stream = new Stream.PassThrough();
    stream.on("error", (error: Error) => {
      if (error instanceof YtDlpStreamError)
        logYouTubeStream(
          id,
          `yt-dlp playback interrupted (default clients): ${error.message}`,
          "ERROR",
        );
    });
    let started = false;
    let failed = false;
    let stderr = "";
    process.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-4_096);
    });
    // Wait for the process exit code before ending the stream, so a late failure
    // cannot turn a truncated download into a successful end-of-stream.
    process.stdout.pipe(stream, { end: false });
    process.stdout.once("data", () => {
      started = true;
      resolve(stream);
    });

    const fail = (error: Error) => {
      if (failed) return;
      failed = true;
      if (started) stream.destroy(error);
      else {
        stream.destroy();
        reject(error);
      }
    };
    process.on("error", (error) => {
      const code = "code" in error ? error.code : undefined;
      const detail = code === "ENOENT" || code === "EACCES" ? ` (${code})` : "";
      fail(new YtDlpStreamError(`Failed to start yt-dlp${detail}`));
    });
    process.on("close", (code, signal) => {
      if (failed || process.killed) return;
      if (code !== 0) {
        fail(
          new YtDlpStreamError(
            `yt-dlp exited with code ${code ?? signal}: ${ytDlpErrorDetail(stderr)}`,
          ),
        );
      } else if (!started) {
        fail(new YtDlpStreamError("yt-dlp exited without producing an audio stream"));
      } else {
        stream.end();
      }
    });
    stream.on("close", () => {
      if (process.exitCode === null && !process.killed) process.kill();
    });
  });
}

export class YoutubeProvider implements Provider {
  readonly id = PROVIDER_ID;
  private constructor(private client: Innertube) {}

  // use this instead of new YoutubeProvider() to init/share client
  static async create(config: YoutubeClientConfig = {}): Promise<YoutubeProvider> {
    const client = await createInnertubeClient(config);
    return new YoutubeProvider(client);
  }

  resolve = (query: string) => resolve(this.client, query);
  getTrack = (id: string) => getTrackInfo(this.client, id);
  getPlaylist = (id: string) => getPlaylistInfo(this.client, id);
  search = (query: string) => search(this.client, query);
  getRelatedTrack = (last: ProviderTrack, excludedIds: string[]) =>
    search(this.client, `${last.title} ${last.channelName} related music`, excludedIds);
  getStream = async (id: string) => {
    try {
      return await createSabrStream(this.client, id, DEFAULT_OPTIONS);
    } catch (err) {
      const sabr = err instanceof Error ? err.message : "Unknown SABR startup error";
      logYouTubeStream(id, `${sabr}; trying yt-dlp with default clients before playback`, "WARN");
      try {
        const audio = await createYtDlpStream(id);
        logYouTubeStream(id, "yt-dlp fallback started (default clients): handing off audio");
        return audio;
      } catch (fallbackError) {
        const fallback =
          fallbackError instanceof YtDlpStreamError
            ? fallbackError.message
            : "Unable to launch yt-dlp";
        logYouTubeStream(id, `yt-dlp fallback failed (default clients): ${fallback}`, "WARN");
        throw new Error(`No compatible streams found for ${id}. ${sabr}; yt-dlp: ${fallback}`);
      }
    }
  };
}
