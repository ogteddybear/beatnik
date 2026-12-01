import type { Provider, ProviderPlaylist, ProviderTrack } from "@/providers";
import { SoundCloudStreamUnavailableError } from "@/providers/soundcloud/errors";
import { log } from "@/shared";
import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { mkdir, readdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { type Readable, Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";

import { config } from "../config";
import { isProviderEnabled } from "../db/bot-settings";
import { type EventOptions, logEvent } from "../db/guild-events";
import { getGuildStorageLimit } from "../db/guild-settings";
import { DownloadTimeoutError, awaitDownload, checkDownloadSignal } from "./download-timeout";
import { deleteObject, getObjectStream, isS3Configured, objectExists, uploadBuffer } from "./s3";
import {
  calculateGuildStorage,
  forgetCacheObject,
  guildCacheDirectory,
  hasRecordedCacheObject,
  recordCacheObject,
} from "./storage";

const libDir = config.libraryPath;
const globalCache = "global";

async function ensureLibraryDirectory() {
  await mkdir(libDir, { recursive: true });
}

const cacheDirectory = guildCacheDirectory;
type CacheEventContext = Pick<EventOptions, "userId" | "username" | "trackName">;
const guildWrites = new Map<string, Promise<void>>();
class QuotaExceeded extends Error {}

function getItemPath(guildId: string, id: string) {
  if (!id || id === "." || id === ".." || /[\\/:]/.test(id)) {
    throw new Error("Invalid track ID for cache");
  }
  const itemPath = path.join(cacheDirectory(guildId), id + ".cache");
  const exists = existsSync(itemPath);
  return { path: itemPath, exists, key: `${guildId}/${id}.cache` };
}

export function hasDownload(guildId: string, id: string): boolean {
  return getItemPath(guildId, id).exists || hasRecordedCacheObject(guildId, id);
}

export async function cacheContainsDownload(guildId: string, id: string, signal?: AbortSignal) {
  const target = getItemPath(guildId, id);
  return target.exists || (isS3Configured() && (await objectExists(target.key, signal)));
}

export async function migrateCacheNames() {
  await ensureLibraryDirectory();
  const globalDir = cacheDirectory(globalCache);
  await mkdir(globalDir, { recursive: true });
  let moved = 0;
  for (const entry of await readdir(libDir, { withFileTypes: true })) {
    if (!entry.isFile() || (!entry.name.endsWith(".opus") && !entry.name.endsWith(".cache")))
      continue;
    const target = path.join(globalDir, entry.name.replace(/\.opus$/, ".cache"));
    if (existsSync(target)) {
      throw new Error(`Cannot migrate ${entry.name}: destination already exists in global cache`);
    }
    await rename(path.join(libDir, entry.name), target);
    moved++;
  }
  return moved;
}

export async function countCacheFiles() {
  await ensureLibraryDirectory();
  let count = 0;
  for (const entry of await readdir(libDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    for (const file of await readdir(path.join(libDir, entry.name), { withFileTypes: true })) {
      if (file.isFile() && file.name.endsWith(".cache")) count++;
    }
  }
  return count;
}

// Serialize cache mutations within each guild to keep quota checks and updates together.
function queueGuildWrite(guildId: string) {
  const previous = guildWrites.get(guildId) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const pending = previous.then(() => gate);
  guildWrites.set(guildId, pending);
  return {
    previous,
    finish() {
      release();
      // A cancelled waiter must stay queued until its predecessor settles.
      void pending.then(() => {
        if (guildWrites.get(guildId) === pending) guildWrites.delete(guildId);
      });
    },
  };
}

export async function downloadToCache(
  guildId: string,
  id: string,
  stream: Readable,
  onDownloaded?: () => void,
  eventContext?: CacheEventContext,
  signal?: AbortSignal,
) {
  // Keep late provider errors handled until pipeline takes ownership.
  let streamError: Error | undefined;
  const rememberError = (error: Error) => {
    streamError = error;
  };
  stream.on("error", rememberError);
  const write = queueGuildWrite(guildId);
  let temporaryPath: string | undefined;
  try {
    await awaitDownload(write.previous, signal, "cache_lock");
    checkDownloadSignal(signal, "cache_write");
    if (streamError) throw streamError;
    const targetPath = getItemPath(guildId, id);
    const useS3 = isS3Configured();
    if (targetPath.exists || (useS3 && (await objectExists(targetPath.key, signal)))) {
      stream.destroy();
      return false;
    }
    if (useS3) forgetCacheObject(guildId, id);
    const used = await calculateGuildStorage(guildId);
    if (used >= getGuildStorageLimit(guildId)) throw new QuotaExceeded();
    log({ component: "CORE", name: "CACHE", message: "Downloading " + id + "..." });

    // Providers don't expose the final encoded size. Reject the first chunk
    // that would exceed the quota before buffering or writing it.
    let received = 0;
    const guard = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        try {
          if (used + received + chunk.length > getGuildStorageLimit(guildId)) {
            callback(new QuotaExceeded());
            return;
          }
          received += chunk.length;
          callback(null, chunk);
        } catch (error) {
          callback(error as Error);
        }
      },
    });
    if (!useS3) {
      await mkdir(cacheDirectory(guildId), { recursive: true });
      temporaryPath = path.join(cacheDirectory(guildId), `${randomUUID()}.partial`);
    }
    if (streamError) throw streamError;
    const chunks: Buffer[] = [];
    const destination = temporaryPath
      ? createWriteStream(temporaryPath, { flags: "wx" })
      : new Writable({
          write(chunk: Buffer, _encoding, callback) {
            chunks.push(chunk);
            callback();
          },
        });
    await pipeline(stream, guard, destination, { signal });
    // Disk accounting already includes the partial file; S3 accounting doesn't.
    const finalUsage = (await calculateGuildStorage(guildId)) + (useS3 ? received : 0);
    if (finalUsage > getGuildStorageLimit(guildId)) throw new QuotaExceeded();
    checkDownloadSignal(signal, "cache_write");
    if (temporaryPath) {
      await rename(temporaryPath, targetPath.path);
      temporaryPath = undefined;
      if (signal?.aborted) {
        await rm(targetPath.path, { force: true });
        throw new DownloadTimeoutError("cache_write");
      }
    } else {
      await uploadBuffer(targetPath.key, Buffer.concat(chunks, received), "audio/ogg", signal);
      try {
        recordCacheObject(guildId, id, received);
        checkDownloadSignal(signal, "cache_write");
      } catch (error) {
        await deleteObject(targetPath.key);
        forgetCacheObject(guildId, id);
        throw error;
      }
    }
    try {
      onDownloaded?.();
    } catch (error) {
      console.error("Unable to record download event:", error);
    }

    log({ component: "CORE", name: "CACHE", message: "Finished downloading " + id });
    return true;
  } catch (err) {
    stream.destroy();
    if (signal?.aborted || err instanceof DownloadTimeoutError)
      throw new DownloadTimeoutError("cache_write");
    if (err instanceof QuotaExceeded) {
      console.warn(`Storage quota exceeded for guild ${guildId}; skipping cache write for ${id}.`);
      try {
        logEvent({
          guildId,
          ...eventContext,
          eventType: "library",
          action: "quota_exceeded",
          trackId: id,
        });
      } catch (error) {
        console.error("Unable to record quota event:", error);
      }
    } else console.error(err);
    return false;
  } finally {
    try {
      if (temporaryPath) await rm(temporaryPath, { force: true });
    } finally {
      stream.off("error", rememberError);
      write.finish();
    }
  }
}

export async function removeDownload(guildId: string, id: string) {
  const write = queueGuildWrite(guildId);
  try {
    await write.previous;
    const targetPath = getItemPath(guildId, id);
    if (isS3Configured()) {
      await deleteObject(targetPath.key);
      forgetCacheObject(guildId, id);
    }

    if (targetPath.exists) {
      log({ component: "CORE", name: "CACHE", message: "Deleting " + id + " from disk." });
      await rm(targetPath.path);
    }
  } finally {
    write.finish();
  }
}

export async function downloadPlaylist(
  guildId: string,
  playlist: ProviderPlaylist,
  provider: Provider,
  onProgress?: (track: ProviderTrack, index: number, total: number) => void | Promise<void>,
  onDownloaded?: (track: ProviderTrack) => void,
  actor?: Pick<CacheEventContext, "userId" | "username">,
  signal?: AbortSignal,
) {
  const tracksToDownload = playlist.tracks.filter((t) => !getItemPath(guildId, t.id).exists);
  const concurrency = 10;
  const queue = [...tracksToDownload];
  let completed = 0;
  let errors = 0;

  async function worker() {
    while (queue.length > 0) {
      checkDownloadSignal(signal, "playlist");
      const track = queue.shift();
      if (!track) break;
      try {
        if (isS3Configured() && (await cacheContainsDownload(guildId, track.id, signal))) continue;
        if (!isProviderEnabled(provider.id))
          throw new Error("This provider is disabled by the bot owner.");
        log({
          component: "CORE",
          name: "CACHE",
          message: `Library stream_requested provider=${provider.id} track=${track.id}`,
        });
        const stream = await awaitDownload(
          provider.getStream(track.id, signal),
          signal,
          "stream_acquisition",
          (late) => late.destroy(),
        );
        log({
          component: "CORE",
          name: "CACHE",
          message: `Library stream_ready provider=${provider.id} track=${track.id}`,
        });
        if (
          await downloadToCache(
            guildId,
            track.id,
            stream,
            () => onDownloaded?.(track),
            {
              ...actor,
              trackName: track.title,
            },
            signal,
          )
        ) {
          completed++;
          // Progress is best effort; never leave rejected edit promises unhandled.
          try {
            await onProgress?.(track, completed, tracksToDownload.length);
          } catch {
            // Discord progress is advisory and must never fail a download.
          }
        } else errors++;
      } catch (err) {
        if (err instanceof DownloadTimeoutError || signal?.aborted)
          throw new DownloadTimeoutError("playlist");
        if (err instanceof SoundCloudStreamUnavailableError) throw err;
        log({
          component: "CORE",
          name: "CACHE",
          message: "Failed to download " + track.id,
          level: "ERROR",
        });
        console.error(err);
        errors++;
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, tracksToDownload.length) }, worker));
  return { completed, errors };
}

export function getDownloadedIdStream(guildId: string, id: string) {
  const guildFile = getItemPath(guildId, id);
  const globalFile = getItemPath(globalCache, id);
  const target = guildFile.exists ? guildFile : globalFile;
  if (!target.exists) {
    log({
      component: "CORE",
      name: "CACHE",
      message: "Unable to locate " + id + " in cache.",
    });
    return undefined;
  }
  return createReadStream(target.path);
}

export async function getCachedStream(guildId: string, id: string) {
  if (isS3Configured()) {
    const keys = new Set([getItemPath(guildId, id).key, getItemPath(globalCache, id).key]);
    for (const key of keys) {
      try {
        const stream = await getObjectStream(key);
        if (stream) return stream;
      } catch {
        log({
          component: "CORE",
          name: "CACHE",
          message: `Unable to read ${id} from S3 cache; trying local cache.`,
          level: "WARN",
        });
        break;
      }
    }
  }
  return getDownloadedIdStream(guildId, id);
}
