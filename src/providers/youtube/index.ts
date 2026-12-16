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
export const YTDLP_STARTUP_TIMEOUT_MS = 15_000;

const DEFAULT_OPTIONS: SabrPlaybackOptions = {
  enabledTrackTypes: EnabledTrackTypes.AUDIO_ONLY,
  stallDetectionMs: 5000,
};

interface YtDlpStreamOptions {
  signal?: AbortSignal;
  startupTimeoutMs?: number;
  spawnProcess?: typeof spawn;
}

export interface YoutubeStreamDeps {
  startupTimeoutMs?: number;
  spawnProcess?: typeof spawn;
  sabrStream?: typeof createSabrStream;
}

function createAbortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) return signal.reason;
  return Object.assign(new Error("YouTube stream aborted"), { name: "AbortError" });
}

class YtDlpStreamError extends Error {}

function createYtDlpStream(id: string, options: YtDlpStreamOptions = {}): Promise<Stream.Readable> {
  const { signal, startupTimeoutMs = YTDLP_STARTUP_TIMEOUT_MS, spawnProcess = spawn } = options;
  if (signal?.aborted) return Promise.reject(createAbortError(signal));

  return new Promise((resolve, reject) => {
    const child = spawnProcess(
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
    let startupTimer: ReturnType<typeof setTimeout> | undefined;

    const killChild = () => {
      if (child.exitCode === null && !child.killed) child.kill();
    };
    const clearStartupTimer = () => {
      if (startupTimer) {
        clearTimeout(startupTimer);
        startupTimer = undefined;
      }
    };
    const cleanupAbort = () => {
      signal?.removeEventListener("abort", onAbort);
    };
    const fail = (error: Error) => {
      if (failed) return;
      failed = true;
      clearStartupTimer();
      cleanupAbort();
      if (started) stream.destroy(error);
      else {
        stream.destroy();
        reject(error);
      }
    };
    const onAbort = () => {
      killChild();
      fail(createAbortError(signal));
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    if (Number.isFinite(startupTimeoutMs) && startupTimeoutMs > 0) {
      startupTimer = setTimeout(() => {
        if (started || failed) return;
        logYouTubeStream(id, "[youtube] yt-dlp startup timeout", "WARN");
        killChild();
        fail(new YtDlpStreamError("yt-dlp startup timed out"));
      }, startupTimeoutMs);
      startupTimer.unref?.();
    }

    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-4_096);
    });
    // Wait for the process exit code before ending the stream, so a late failure
    // cannot turn a truncated download into a successful end-of-stream.
    child.stdout.pipe(stream, { end: false });
    child.stdout.once("data", () => {
      if (failed) return;
      started = true;
      clearStartupTimer();
      resolve(stream);
    });

    child.on("error", (error) => {
      const code = "code" in error ? error.code : undefined;
      const detail = code === "ENOENT" || code === "EACCES" ? ` (${code})` : "";
      fail(new YtDlpStreamError(`Failed to start yt-dlp${detail}`));
    });
    child.on("close", (code, signalCode) => {
      clearStartupTimer();
      if (failed || child.killed) {
        cleanupAbort();
        return;
      }
      if (code !== 0) {
        fail(
          new YtDlpStreamError(
            `yt-dlp exited with code ${code ?? signalCode}: ${ytDlpErrorDetail(stderr)}`,
          ),
        );
      } else if (!started) {
        fail(new YtDlpStreamError("yt-dlp exited without producing an audio stream"));
      } else {
        cleanupAbort();
        stream.end();
      }
    });
    stream.on("close", () => {
      clearStartupTimer();
      cleanupAbort();
      killChild();
    });
  });
}

export class YoutubeProvider implements Provider {
  readonly id = PROVIDER_ID;
  private constructor(
    private client: Innertube,
    private deps: YoutubeStreamDeps = {},
  ) {}

  // use this instead of new YoutubeProvider() to init/share client
  static async create(config: YoutubeClientConfig = {}): Promise<YoutubeProvider> {
    const client = await createInnertubeClient(config);
    return new YoutubeProvider(client);
  }

  static fromClient(client: Innertube, deps: YoutubeStreamDeps = {}): YoutubeProvider {
    return new YoutubeProvider(client, deps);
  }

  resolve = (query: string) => resolve(this.client, query);
  getTrack = (id: string) => getTrackInfo(this.client, id);
  getPlaylist = (id: string) => getPlaylistInfo(this.client, id);
  search = (query: string) => search(this.client, query);
  getRelatedTrack = (last: ProviderTrack, excludedIds: string[]) =>
    search(this.client, `${last.title} ${last.channelName} related music`, excludedIds);
  getStream = async (id: string, signal?: AbortSignal) => {
    if (signal?.aborted) throw createAbortError(signal);
    const sabrStream = this.deps.sabrStream ?? createSabrStream;
    try {
      const audio = await createYtDlpStream(id, {
        signal,
        startupTimeoutMs: this.deps.startupTimeoutMs,
        spawnProcess: this.deps.spawnProcess,
      });
      if (signal?.aborted) {
        audio.destroy();
        throw createAbortError(signal);
      }
      audio.on("error", (error: Error) => {
        if (!signal?.aborted) {
          logYouTubeStream(id, `yt-dlp stream mid-playback error: ${error.message}`, "WARN");
        }
      });
      logYouTubeStream(id, "stream via yt-dlp");
      return audio;
    } catch (err) {
      if (signal?.aborted) throw err;
      const ytDlp = err instanceof YtDlpStreamError ? err.message : "Unable to launch yt-dlp";
      logYouTubeStream(id, `[youtube] sabr-fallback triggered reason=${ytDlp}`, "WARN");
      try {
        const audio = await sabrStream(this.client, id, DEFAULT_OPTIONS);
        logYouTubeStream(id, "stream via SABR (fallback)");
        return audio;
      } catch (fallbackError) {
        const sabr =
          fallbackError instanceof Error ? fallbackError.message : "Unknown SABR startup error";
        logYouTubeStream(id, `SABR fallback failed: ${sabr}`, "WARN");
        throw new Error(`No compatible streams found for ${id}. yt-dlp: ${ytDlp}; SABR: ${sabr}`);
      }
    }
  };
}
