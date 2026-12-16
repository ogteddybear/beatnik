import { downloadToCache, getCachedStream, openCacheCopy } from "@/core/cache/disk";
import { DownloadTimeoutError, awaitDownload } from "@/core/cache/download-timeout";
import type { LibraryActor } from "@/core/cache/operations";
import { calculateGuildStorage } from "@/core/cache/storage";
import { isProviderEnabled } from "@/core/db/bot-settings";
import { logEvent } from "@/core/db/guild-events";
import { getGuildStorageLimit } from "@/core/db/guild-settings";
import { providers } from "@/core/manager";
import { log } from "@/shared";
import { ZipArchive } from "archiver";
import type express from "express";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { PassThrough, type Readable } from "node:stream";
import { finished, pipeline } from "node:stream/promises";

export const DEFAULT_EXPORT_BITRATE = "192k";
export const EXPORT_DOWNLOAD_TIMEOUT_MS = 30_000;

export type ExportSkipReason =
  | "download failed"
  | "timeout"
  | "quota exceeded"
  | "transcode failed";

export interface ExportTrack {
  id: string;
  providerId: string;
  title: string;
  channelName?: string;
}

export interface SkippedExportTrack {
  position: number;
  title: string;
  reason: ExportSkipReason;
}

export class ExportSkipError extends Error {
  constructor(public readonly reason: ExportSkipReason) {
    super(reason);
    this.name = "ExportSkipError";
  }
}

export interface TrackAudioParams {
  guildId?: string;
  readOnly?: boolean;
  track: ExportTrack;
  actor?: LibraryActor;
  signal: AbortSignal;
  downloadTimeoutMs?: number;
  onResolvedSource?: (source: "cache" | "download") => void;
}

export type ResolveTrackAudioFn = (params: TrackAudioParams) => Promise<Readable>;
export type TranscodeToMp3Fn = (
  input: Readable,
  meta: { title?: string; artist?: string },
  signal: AbortSignal,
  bitrate?: string,
) => Readable;

export interface PlaylistExportDeps {
  resolveTrackAudio?: ResolveTrackAudioFn;
  transcodeToMp3?: TranscodeToMp3Fn;
  inFlightUsers?: Set<string>;
  bitrate?: string;
  downloadTimeoutMs?: number;
}

const MAX_FILENAME_CHARS = 200;
const INVALID_FILENAME_CHARS = new Set(["/", "\\", ":", "*", "?", '"', "<", ">", "|"]);
const requireFromHere = createRequire(import.meta.url);
const defaultInFlightUsers = new Set<string>();

function sanitizePart(raw: string, maxChars: number): string {
  const replaced = Array.from(raw, (ch) => {
    const cp = ch.codePointAt(0) ?? 0;
    return cp < 0x20 || cp === 0x7f || INVALID_FILENAME_CHARS.has(ch) ? "_" : ch;
  }).join("");
  const cleaned = replaced.replace(/^[.\s]+|[.\s]+$/g, "");
  const sliced = Array.from(cleaned).slice(0, maxChars).join("");
  return sliced.replace(/^[.\s]+|[.\s]+$/g, "");
}

/** Sanitizes playlist and track titles into safe single-component filenames. */
export function sanitizeFilename(
  rawTitle: string,
  fallbackId: string,
  maxChars = MAX_FILENAME_CHARS,
): string {
  const primary = sanitizePart(rawTitle, maxChars);
  if (primary && primary !== "." && primary !== "..") return primary;
  const fallback = sanitizePart(fallbackId, maxChars);
  if (fallback && fallback !== "." && fallback !== "..") return fallback;
  return "track";
}

/** Ensures case-insensitive uniqueness across ZIP archive entries (`Title (2).mp3`). */
export function dedupeEntryName(baseName: string, ext: string, usedNames: Set<string>): string {
  const first = `${baseName}${ext}`;
  if (!usedNames.has(first.toLowerCase())) {
    usedNames.add(first.toLowerCase());
    return first;
  }
  const baseChars = Array.from(baseName);
  for (let index = 2; ; index++) {
    const suffix = ` (${index})`;
    const maxBase = Math.max(1, MAX_FILENAME_CHARS - suffix.length);
    const trimmedBase = baseChars.slice(0, maxBase).join("").replace(/^[.\s]+|[.\s]+$/g, "") || "track";
    const candidate = `${trimmedBase}${suffix}${ext}`;
    if (!usedNames.has(candidate.toLowerCase())) {
      usedNames.add(candidate.toLowerCase());
      return candidate;
    }
  }
}

/** Formats an attachment Content-Disposition header with ASCII fallback and UTF-8 filename*. */
export function contentDisposition(filename: string): string {
  const asciiFallback =
    Array.from(filename, (ch) => {
      const cp = ch.codePointAt(0) ?? 0;
      if (cp < 0x20 || cp > 0x7e || ch === '"' || ch === "\\" || ch === ";") return "_";
      return ch;
    }).join("") || "download";
  const encoded = encodeURIComponent(filename).replace(
    /['()*!]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

export function formatMissingManifest(skipped: SkippedExportTrack[]): string {
  const lines = [
    "Tracks omitted from this export:",
    "",
    ...skipped.map((item) => `#${item.position} ${item.title} — ${item.reason}`),
  ];
  return `${lines.join("\n")}\n`;
}

async function runWithLinkedTimeout<T>(
  parentSignal: AbortSignal,
  timeoutMs: number,
  stage: string,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combined = AbortSignal.any([parentSignal, timeoutSignal, controller.signal]);
  try {
    return await awaitDownload(
      Promise.resolve().then(() => {
        if (combined.aborted) throw new DownloadTimeoutError(stage);
        return work(combined);
      }),
      combined,
      stage,
    );
  } catch (err) {
    if (parentSignal.aborted) throw err;
    if (err instanceof DownloadTimeoutError || timeoutSignal.aborted) {
      throw new ExportSkipError("timeout");
    }
    throw err;
  } finally {
    controller.abort();
  }
}

export async function defaultResolveTrackAudio({
  guildId,
  readOnly = false,
  track,
  actor,
  signal,
  downloadTimeoutMs = EXPORT_DOWNLOAD_TIMEOUT_MS,
  onResolvedSource,
}: TrackAudioParams): Promise<Readable> {
  const lookupProvider = () => {
    const provider = providers.find((entry) => entry.id === track.providerId);
    if (!provider || !isProviderEnabled(provider.id)) {
      throw new ExportSkipError("download failed");
    }
    return provider;
  };

  if (guildId && !readOnly) {
    const cached = await getCachedStream(guildId, track.id);
    if (cached) {
      onResolvedSource?.("cache");
      return cached;
    }

    const provider = lookupProvider();
    if ((await calculateGuildStorage(guildId)) >= getGuildStorageLimit(guildId)) {
      throw new ExportSkipError("quota exceeded");
    }

    let quotaExceeded = false;
    await runWithLinkedTimeout(signal, downloadTimeoutMs, "export_download", async (dlSignal) => {
      const copied = await openCacheCopy(guildId, track.id, provider.id, dlSignal);
      let raw: Readable;
      try {
        raw = copied
          ? copied.stream
          : await awaitDownload(
              provider.getStream(track.id, dlSignal),
              dlSignal,
              "export_download",
              (late) => late.destroy(),
            );
      } catch (err) {
        if (err instanceof DownloadTimeoutError) throw err;
        throw new ExportSkipError("download failed");
      }

      const onDownloaded = () => {
        try {
          logEvent({
            guildId,
            ...actor,
            eventType: "library",
            action: copied?.sourceGuildId ? "cache_copy" : "download",
            trackId: track.id,
            trackName: track.title,
            metadata: { providerId: track.providerId, sourceGuildId: copied?.sourceGuildId },
          });
        } catch {
          console.error("Unable to record export cache download event.");
        }
      };

      await downloadToCache(
        guildId,
        track.id,
        raw,
        onDownloaded,
        { ...actor, trackName: track.title },
        dlSignal,
        () => {
          quotaExceeded = true;
        },
      );
    });

    if (quotaExceeded) throw new ExportSkipError("quota exceeded");
    const saved = await getCachedStream(guildId, track.id);
    if (!saved) throw new ExportSkipError("download failed");
    onResolvedSource?.("download");
    return saved;
  }

  // Global read-only playlists stream uncached tracks directly without caching or
  // charging the viewing guild's quota (matches personal playlists; the viewing
  // guild didn't request those tracks to be cached).
  const cached = await getCachedStream(guildId ?? "global", track.id);
  if (cached) {
    onResolvedSource?.("cache");
    return cached;
  }

  const provider = lookupProvider();
  const stream = await runWithLinkedTimeout(
    signal,
    downloadTimeoutMs,
    "export_download",
    async (dlSignal) => {
      try {
        return await awaitDownload(
          provider.getStream(track.id, dlSignal),
          dlSignal,
          "export_download",
          (late) => late.destroy(),
        );
      } catch (err) {
        if (err instanceof DownloadTimeoutError) throw err;
        throw new ExportSkipError("download failed");
      }
    },
  );
  onResolvedSource?.("download");
  return stream;
}

function resolveFfmpegPath(): string {
  const binary = requireFromHere("ffmpeg-static") as string | null;
  if (!binary) throw new Error("ffmpeg-static binary path is unavailable");
  return binary;
}

function sanitizeMetadataValue(value: string | undefined): string {
  if (!value) return "";
  return Array.from(value, (ch) => {
    const cp = ch.codePointAt(0) ?? 0;
    return cp === 0 || cp === 0x0a || cp === 0x0d ? " " : ch;
  })
    .join("")
    .trim();
}

/** Pipes any FFmpeg-readable audio stream directly into MP3 on stdout (no temp files). */
export function defaultTranscodeToMp3(
  input: Readable,
  meta: { title?: string; artist?: string },
  signal: AbortSignal,
  bitrate = DEFAULT_EXPORT_BITRATE,
): Readable {
  if (signal.aborted) {
    input.destroy();
    throw new ExportSkipError("timeout");
  }
  const binary = resolveFfmpegPath();
  const title = sanitizeMetadataValue(meta.title);
  const artist = sanitizeMetadataValue(meta.artist);
  const args = [
    "-hide_banner",
    "-loglevel",
    "error",
    "-i",
    "pipe:0",
    "-vn",
    "-codec:a",
    "libmp3lame",
    "-b:a",
    bitrate,
    ...(title ? ["-metadata", `title=${title}`] : []),
    ...(artist ? ["-metadata", `artist=${artist}`] : []),
    "-f",
    "mp3",
    "pipe:1",
  ];

  const output = new PassThrough();
  const child = spawn(binary, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  let stderr = "";
  let ended = false;

  const abortWork = () => {
    if (ended) return;
    ended = true;
    input.destroy();
    if (child.exitCode === null && !child.killed) child.kill("SIGTERM");
    output.destroy(new ExportSkipError(signal.aborted ? "timeout" : "transcode failed"));
  };

  child.stderr.on("data", (chunk: Buffer) => {
    stderr = (stderr + chunk.toString()).slice(-2_048);
  });
  child.stdin.on("error", () => {
    /* Ignore EPIPE if ffmpeg exits before stdin closes. */
  });
  input.on("error", (err) => {
    if (ended) return;
    ended = true;
    if (child.exitCode === null && !child.killed) child.kill("SIGTERM");
    output.destroy(err);
  });
  input.pipe(child.stdin);

  child.stdout.pipe(output, { end: false });
  child.on("error", () => abortWork());
  child.on("close", (code) => {
    if (ended) return;
    ended = true;
    if (code === 0 && !signal.aborted) {
      output.end();
    } else {
      input.destroy();
      const err = new ExportSkipError("transcode failed");
      if (stderr) err.message = `transcode failed: ${stderr.trim()}`;
      output.destroy(err);
    }
  });

  const onAbort = () => abortWork();
  signal.addEventListener("abort", onAbort, { once: true });
  output.once("close", () => {
    signal.removeEventListener("abort", onAbort);
    input.destroy();
    if (child.exitCode === null && !child.killed) child.kill("SIGTERM");
  });

  return output;
}

/**
 * Buffers only the first non-empty MP3 chunk so we can verify track #1 actually produces
 * audio before committing HTTP 200 ZIP/MP3 headers.
 */
function awaitFirstChunk(source: Readable, signal: AbortSignal): Promise<Readable> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let upstreamEnded = false;

    const cleanup = () => {
      source.off("data", onData);
      source.off("end", onEnd);
      source.off("error", onError);
      signal.removeEventListener("abort", onAbort);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      source.destroy();
      reject(err);
    };

    const onEnd = () => {
      upstreamEnded = true;
      fail(new ExportSkipError("transcode failed"));
    };

    const onError = (err: Error) => {
      fail(err instanceof ExportSkipError ? err : new ExportSkipError("transcode failed"));
    };

    const onAbort = () => fail(new ExportSkipError("timeout"));

    const onData = (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      if (buf.length === 0) return;
      settled = true;
      source.pause();
      cleanup();

      const out = new PassThrough();
      out.write(buf);
      source.on("error", (err) => out.destroy(err));
      out.once("close", () => {
        if (!source.destroyed) source.destroy();
      });
      if (upstreamEnded || source.readableEnded) {
        out.end();
      } else {
        source.pipe(out);
      }
      resolve(out);
    };

    if (signal.aborted) {
      onAbort();
      return;
    }
    source.on("data", onData);
    source.once("end", onEnd);
    source.once("error", onError);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function prepareTrackMp3(
  params: TrackAudioParams,
  deps: Required<
    Pick<PlaylistExportDeps, "resolveTrackAudio" | "transcodeToMp3" | "bitrate" | "downloadTimeoutMs">
  >,
): Promise<Readable> {
  const trackSignal = params.signal;
  const input = await deps.resolveTrackAudio({
    ...params,
    downloadTimeoutMs: deps.downloadTimeoutMs,
  });
  let mp3: Readable;
  try {
    mp3 = deps.transcodeToMp3(
      input,
      { title: params.track.title, artist: params.track.channelName },
      trackSignal,
      deps.bitrate,
    );
  } catch (err) {
    input.destroy();
    throw err instanceof ExportSkipError ? err : new ExportSkipError("transcode failed");
  }
  return awaitFirstChunk(mp3, trackSignal);
}

function classifySkipError(err: unknown): ExportSkipReason {
  return err instanceof ExportSkipError ? err.reason : "download failed";
}

function exportScope(guildId?: string, readOnly?: boolean): "guild" | "global" | "personal" {
  return guildId ? (readOnly ? "global" : "guild") : "personal";
}

function logExportTrack(
  playlistRef: string,
  track: ExportTrack,
  source: "cache" | "download",
  outcome: "ok" | ExportSkipReason,
): void {
  const result = outcome === "ok" ? "ok" : `skip:${outcome}`;
  log({
    component: "WEB",
    name: "EXPORT",
    level: outcome === "ok" ? undefined : "WARN",
    message: `[export] playlist=${playlistRef} track=${track.id} provider=${track.providerId} source=${source} result=${result}`,
  });
}

function recordExportEvent(opts: Parameters<typeof logEvent>[0]): void {
  try {
    logEvent(opts);
  } catch {
    console.error("Unable to record library export event.");
  }
}

function resolveDeps(deps?: PlaylistExportDeps) {
  return {
    resolveTrackAudio: deps?.resolveTrackAudio ?? defaultResolveTrackAudio,
    transcodeToMp3: deps?.transcodeToMp3 ?? defaultTranscodeToMp3,
    inFlightUsers: deps?.inFlightUsers ?? defaultInFlightUsers,
    bitrate: deps?.bitrate ?? DEFAULT_EXPORT_BITRATE,
    downloadTimeoutMs: deps?.downloadTimeoutMs ?? EXPORT_DOWNLOAD_TIMEOUT_MS,
  };
}

export async function handlePlaylistZipExport(
  req: express.Request,
  res: express.Response,
  options: {
    userId: string;
    playlistId?: number;
    playlistName: string;
    tracks: ExportTrack[];
    guildId?: string;
    readOnly?: boolean;
    actor?: LibraryActor;
    deps?: PlaylistExportDeps;
  },
) {
  const resolved = resolveDeps(options.deps);
  if (resolved.inFlightUsers.has(options.userId)) {
    return res
      .status(409)
      .type("text/plain")
      .send("An export is already in progress. Wait for it to finish or cancel it first.");
  }
  if (req.method === "HEAD") {
    if (options.tracks.length === 0) {
      return res.status(400).type("text/plain").send("Nothing to export.");
    }
    return res.sendStatus(200);
  }
  resolved.inFlightUsers.add(options.userId);
  req.setTimeout(0);
  res.setTimeout(0);

  const scope = exportScope(options.guildId, options.readOnly);
  const playlistRef = options.playlistId !== undefined ? String(options.playlistId) : "unknown";
  log({
    component: "WEB",
    name: "EXPORT",
    message: `[export] start mode=zip scope=${scope} playlist=${playlistRef} tracks=${options.tracks.length}`,
  });

  const controller = new AbortController();
  // Node emits 'close' even after a normal finish; only abort on early disconnect.
  const onClose = () => {
    if (!res.writableFinished) controller.abort();
  };
  res.once("close", onClose);

  try {
    const skipped: SkippedExportTrack[] = [];
    const usedNames = new Set<string>();
    let firstEntry: { stream: Readable; name: string; track: ExportTrack; source: "cache" | "download" } | undefined;
    let nextIndex = 0;

    for (; nextIndex < options.tracks.length; nextIndex++) {
      if (controller.signal.aborted) return;
      const track = options.tracks[nextIndex];
      let source: "cache" | "download" = "download";
      try {
        const stream = await prepareTrackMp3(
          {
            guildId: options.guildId,
            readOnly: options.readOnly,
            track,
            actor: options.actor,
            signal: controller.signal,
            onResolvedSource: (resolvedSource) => {
              source = resolvedSource;
            },
          },
          resolved,
        );
        const name = dedupeEntryName(sanitizeFilename(track.title, track.id), ".mp3", usedNames);
        firstEntry = { stream, name, track, source };
        nextIndex++;
        break;
      } catch (err) {
        if (controller.signal.aborted) return;
        const reason = classifySkipError(err);
        logExportTrack(playlistRef, track, source, reason);
        skipped.push({
          position: nextIndex + 1,
          title: track.title || track.id,
          reason,
        });
      }
    }

    if (!firstEntry) {
      if (controller.signal.aborted) {
        log({
          component: "WEB",
          name: "EXPORT",
          level: "WARN",
          message: `[export] aborted mode=zip scope=${scope} playlist=${playlistRef} tracks=${options.tracks.length} exported=0 skipped=${skipped.length}`,
        });
        return;
      }
      log({
        component: "WEB",
        name: "EXPORT",
        level: "WARN",
        message: `[export] done mode=zip scope=${scope} playlist=${playlistRef} tracks=${options.tracks.length} exported=0 skipped=${skipped.length}`,
      });
      return res.status(400).type("text/plain").send("Nothing to export.");
    }

    const zipName = `${sanitizeFilename(options.playlistName, "playlist")}.zip`;
    res.status(200);
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", contentDisposition(zipName));
    res.setHeader("X-Content-Type-Options", "nosniff");

    const archive = new ZipArchive({ zlib: { level: 6 } });
    let activeEntryStream: Readable | undefined = firstEntry.stream;
    let archiveError: Error | undefined;
    const onAbortArchive = () => {
      activeEntryStream?.destroy();
      archive.abort();
    };
    controller.signal.addEventListener("abort", onAbortArchive, { once: true });
    archive.on("error", (err) => {
      archiveError = err;
      controller.abort();
    });

    const responseDone = finished(res).catch(() => undefined);
    archive.pipe(res);

    let exportedCount = 0;
    try {
      const firstDone = finished(firstEntry.stream);
      archive.append(firstEntry.stream, { name: firstEntry.name, store: true });
      await firstDone;
      activeEntryStream = undefined;
      exportedCount++;
      logExportTrack(playlistRef, firstEntry.track, firstEntry.source, "ok");

      for (; nextIndex < options.tracks.length; nextIndex++) {
        if (controller.signal.aborted) break;
        const track = options.tracks[nextIndex];
        let source: "cache" | "download" = "download";
        let stream: Readable;
        try {
          stream = await prepareTrackMp3(
            {
              guildId: options.guildId,
              readOnly: options.readOnly,
              track,
              actor: options.actor,
              signal: controller.signal,
              onResolvedSource: (resolvedSource) => {
                source = resolvedSource;
              },
            },
            resolved,
          );
        } catch (err) {
          if (controller.signal.aborted) break;
          const reason = classifySkipError(err);
          logExportTrack(playlistRef, track, source, reason);
          skipped.push({
            position: nextIndex + 1,
            title: track.title || track.id,
            reason,
          });
          continue;
        }
        const entryName = dedupeEntryName(sanitizeFilename(track.title, track.id), ".mp3", usedNames);
        activeEntryStream = stream;
        const entryDone = finished(stream);
        archive.append(stream, { name: entryName, store: true });
        await entryDone;
        activeEntryStream = undefined;
        exportedCount++;
        logExportTrack(playlistRef, track, source, "ok");
      }

      if (!controller.signal.aborted && !archiveError) {
        if (skipped.length > 0) {
          archive.append(Buffer.from(formatMissingManifest(skipped), "utf8"), {
            name: "missing.txt",
            store: false,
          });
        }
        await archive.finalize();
        await responseDone;
      }

      if (!controller.signal.aborted && !archiveError) {
        log({
          component: "WEB",
          name: "EXPORT",
          message: `[export] done mode=zip scope=${scope} playlist=${playlistRef} tracks=${options.tracks.length} exported=${exportedCount} skipped=${skipped.length}`,
        });
        if (options.guildId) {
          recordExportEvent({
            guildId: options.guildId,
            userId: options.actor?.userId ?? options.userId,
            username: options.actor?.username,
            eventType: "library",
            action: "export",
            metadata: {
              ...(options.playlistId !== undefined ? { playlistId: options.playlistId } : {}),
              playlistName: options.playlistName,
              scope: scope === "global" ? "global" : "guild",
              format: "mp3",
              mode: "zip",
              tracks: options.tracks.length,
              exported: exportedCount,
              skipped: skipped.length,
            },
          });
        }
      } else {
        log({
          component: "WEB",
          name: "EXPORT",
          level: "WARN",
          message: `[export] aborted mode=zip scope=${scope} playlist=${playlistRef} tracks=${options.tracks.length} exported=${exportedCount} skipped=${skipped.length}`,
        });
      }
    } finally {
      controller.signal.removeEventListener("abort", onAbortArchive);
    }
  } catch {
    log({
      component: "WEB",
      name: "EXPORT",
      level: "WARN",
      message: `[export] ${controller.signal.aborted ? "aborted" : "failed"} mode=zip scope=${scope} playlist=${playlistRef}`,
    });
    if (!res.headersSent) {
      res.status(502).type("text/plain").send("Export failed.");
    } else if (!res.destroyed) {
      res.destroy();
    }
  } finally {
    res.off("close", onClose);
    resolved.inFlightUsers.delete(options.userId);
  }
}

export async function handleSingleTrackDownload(
  req: express.Request,
  res: express.Response,
  options: {
    userId: string;
    playlistId?: number;
    playlistName?: string;
    track: ExportTrack;
    guildId?: string;
    readOnly?: boolean;
    actor?: LibraryActor;
    deps?: PlaylistExportDeps;
  },
) {
  const resolved = resolveDeps(options.deps);
  if (resolved.inFlightUsers.has(options.userId)) {
    return res
      .status(409)
      .type("text/plain")
      .send("An export is already in progress. Wait for it to finish or cancel it first.");
  }
  if (req.method === "HEAD") {
    return res.sendStatus(200);
  }
  resolved.inFlightUsers.add(options.userId);
  req.setTimeout(0);
  res.setTimeout(0);

  const scope = exportScope(options.guildId, options.readOnly);
  const playlistRef = options.playlistId !== undefined ? String(options.playlistId) : "unknown";
  let source: "cache" | "download" = "download";

  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableFinished) controller.abort();
  };
  res.once("close", onClose);

  try {
    let mp3: Readable;
    try {
      mp3 = await prepareTrackMp3(
        {
          guildId: options.guildId,
          readOnly: options.readOnly,
          track: options.track,
          actor: options.actor,
          signal: controller.signal,
          onResolvedSource: (resolvedSource) => {
            source = resolvedSource;
          },
        },
        resolved,
      );
    } catch (err) {
      if (controller.signal.aborted) return;
      const reason = classifySkipError(err);
      logExportTrack(playlistRef, options.track, source, reason);
      const status = reason === "quota exceeded" ? 507 : reason === "timeout" ? 504 : 502;
      return res.status(status).type("text/plain").send(`Unable to export track (${reason}).`);
    }

    const filename = `${sanitizeFilename(options.track.title, options.track.id)}.mp3`;
    res.status(200);
    res.setHeader("Content-Type", "audio/mpeg");
    res.setHeader("Content-Disposition", contentDisposition(filename));
    res.setHeader("X-Content-Type-Options", "nosniff");

    let pipelineSucceeded = true;
    await pipeline(mp3, res, { signal: controller.signal }).catch(() => {
      pipelineSucceeded = false;
      if (!res.destroyed) res.destroy();
    });

    if (pipelineSucceeded && !controller.signal.aborted) {
      logExportTrack(playlistRef, options.track, source, "ok");
      if (options.guildId) {
        recordExportEvent({
          guildId: options.guildId,
          userId: options.actor?.userId ?? options.userId,
          username: options.actor?.username,
          eventType: "library",
          action: "export",
          trackId: options.track.id,
          trackName: options.track.title,
          metadata: {
            ...(options.playlistId !== undefined ? { playlistId: options.playlistId } : {}),
            ...(options.playlistName ? { playlistName: options.playlistName } : {}),
            scope: scope === "global" ? "global" : "guild",
            format: "mp3",
            mode: "single",
          },
        });
      }
    } else {
      log({
        component: "WEB",
        name: "EXPORT",
        level: "WARN",
        message: `[export] aborted mode=single scope=${scope} playlist=${playlistRef} track=${options.track.id}`,
      });
    }
  } finally {
    res.off("close", onClose);
    resolved.inFlightUsers.delete(options.userId);
  }
}
