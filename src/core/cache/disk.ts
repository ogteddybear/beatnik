import type { Provider, ProviderPlaylist, ProviderTrack } from "@/providers";
import { log } from "@/shared";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { lstat, mkdir, readdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { type Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import { config } from "../config";
import { isProviderEnabled } from "../db/bot-settings";
import { type EventOptions, logEvent } from "../db/guild-events";
import { getGuildStorageLimit } from "../db/guild-settings";
import {
  DownloadTimeoutError,
  awaitDownload,
  checkDownloadSignal,
  withDownloadTimeout,
} from "./download-timeout";
import { deleteObject, getObjectStream, isS3Configured, objectExists, uploadFile } from "./s3";
import {
  calculateGuildStorage,
  cacheCopySources,
  forgetCacheObject,
  forgetLocalCacheFile,
  guildCacheDirectory,
  hasRecordedCacheObject,
  recordCacheObject,
  recordLocalCacheFile,
  replaceLocalCacheInventory,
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

async function listLocalCacheFiles() {
  await ensureLibraryDirectory();
  const files: { guildId: string; id: string; bytes: number }[] = [];
  for (const entry of await readdir(libDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    for (const file of await readdir(path.join(libDir, entry.name), { withFileTypes: true })) {
      if (!file.isFile() || !file.name.endsWith(".cache")) continue;
      const info = await lstat(path.join(libDir, entry.name, file.name));
      if (info.isFile()) {
        files.push({ guildId: entry.name, id: file.name.slice(0, -".cache".length), bytes: info.size });
      }
    }
  }
  return files;
}

export async function countCacheFiles() {
  const files = await listLocalCacheFiles();
  replaceLocalCacheInventory(files);
  return files.length;
}

async function cacheDigest(stream: Readable): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest("hex");
}

export async function migrateLocalCacheToS3(signal?: AbortSignal) {
  if (!isS3Configured()) return;
  const files = await listLocalCacheFiles();
  let moved = 0;
  let retained = 0;
  for (const { guildId, id } of files) {
    if (signal?.aborted) break;
    const write = queueGuildWrite(guildId);
    try {
      await write.previous;
      if (signal?.aborted) break;
      const target = getItemPath(guildId, id);
      const info = await lstat(target.path, { throwIfNoEntry: false });
      if (!info?.isFile()) continue;
      const deadline = AbortSignal.timeout(120_000);
      const transferSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
      if (!(await objectExists(target.key, transferSignal))) {
        await uploadFile(
          target.key, target.path, info.size, "application/octet-stream", transferSignal, true,
        );
      }
      const localDigest = await cacheDigest(createReadStream(target.path, { signal: transferSignal }));
      const remote = await getObjectStream(target.key, transferSignal);
      if (!remote || (await cacheDigest(remote)) !== localDigest) {
        throw new Error("S3 copy does not match the local cache file");
      }
      transferSignal.throwIfAborted();
      recordCacheObject(guildId, id, info.size);
      await rm(target.path);
      forgetLocalCacheFile(guildId, id);
      moved++;
    } catch (error) {
      retained++;
      if (!signal?.aborted) {
        log({
          component: "CORE",
          name: "CACHE",
          level: "WARN",
          message: `Cache migration retained ${guildId}/${id}.cache: ${error instanceof Error ? error.name : "unknown error"}.`,
        });
      }
    } finally {
      write.finish();
    }
  }
  log({
    component: "CORE",
    name: "CACHE",
    message: `S3 cache migration: ${moved} moved, ${retained} failed out of ${files.length} local files.`,
  });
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
  onQuotaExceeded?: () => void,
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
    // that would exceed the quota before writing it.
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
    await mkdir(cacheDirectory(guildId), { recursive: true });
    if (streamError) throw streamError;
    temporaryPath = path.join(cacheDirectory(guildId), `${randomUUID()}.partial`);
    await pipeline(stream, guard, createWriteStream(temporaryPath, { flags: "wx" }), { signal });
    if ((await calculateGuildStorage(guildId)) > getGuildStorageLimit(guildId))
      throw new QuotaExceeded();
    checkDownloadSignal(signal, "cache_write");
    if (!useS3) {
      await rename(temporaryPath, targetPath.path);
      temporaryPath = undefined;
      try {
        checkDownloadSignal(signal, "cache_write");
        recordLocalCacheFile(guildId, id, received);
      } catch (error) {
        await rm(targetPath.path, { force: true });
        throw error;
      }
    } else {
      log({ component: "CORE", name: "CACHE", message: `Uploading ${id} to S3...` });
      await uploadFile(targetPath.key, temporaryPath, received, "application/octet-stream", signal);
      try {
        recordCacheObject(guildId, id, received);
        checkDownloadSignal(signal, "cache_write");
      } catch (error) {
        await deleteObject(targetPath.key);
        forgetCacheObject(guildId, id);
        throw error;
      }
      log({ component: "CORE", name: "CACHE", message: `Uploaded ${id} to S3.` });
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
      onQuotaExceeded?.();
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
    forgetLocalCacheFile(guildId, id);
  } finally {
    write.finish();
  }
}

export async function downloadPlaylist(
  guildId: string,
  playlist: ProviderPlaylist,
  provider: Provider,
  onProgress?: (track: ProviderTrack, index: number, total: number) => void | Promise<void>,
  onDownloaded?: (track: ProviderTrack, sourceGuildId?: string) => void,
  actor?: Pick<CacheEventContext, "userId" | "username">,
) {
  let completed = 0;
  let errors = 0;
  let timedOut = 0;

  for (const [index, track] of playlist.tracks.entries()) {
    try {
      if (await cacheContainsDownload(guildId, track.id)) continue;
      try {
        await onProgress?.(track, index + 1, playlist.tracks.length);
      } catch {
        // A failed progress edit must not stop the import.
      }
      const saved = await withDownloadTimeout(async (signal) => {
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
        return downloadToCache(
          guildId,
          track.id,
          stream,
          () => onDownloaded?.(track, cached?.sourceGuildId),
          { ...actor, trackName: track.title },
          signal,
        );
      }, "playlist_track", 120_000);
      if (saved) completed++;
      else errors++;
    } catch (err) {
      if (err instanceof DownloadTimeoutError) timedOut++;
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
  return { completed, errors, timedOut };
}

export function logLibraryStream(stage: "requested" | "ready", providerId: string, id: string) {
  log({
    component: "CORE",
    name: "CACHE",
    message: `Library stream_${stage} provider=${providerId} track=${id}`,
  });
}

export async function openCacheCopy(
  guildId: string,
  id: string,
  providerId: string,
  signal: AbortSignal,
) {
  // Only reuse audio with a matching provider and track in the download audit.
  // Playlist metadata and source-guild identity never go back to the requester.
  for (const { guild_id: sourceGuildId } of cacheCopySources(guildId, id, providerId)) {
    checkDownloadSignal(signal, "cache_copy");
    const target = getItemPath(sourceGuildId, id);
    if (isS3Configured()) {
      try {
        const stream = await getObjectStream(target.key, signal);
        if (stream) return { stream, sourceGuildId };
      } catch {
        checkDownloadSignal(signal, "cache_copy");
      }
    }
    const info = await lstat(target.path, { throwIfNoEntry: false });
    if (info?.isFile()) return { stream: createReadStream(target.path), sourceGuildId };
  }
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
