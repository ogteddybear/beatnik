import { lstat, readdir } from "node:fs/promises";
import path from "node:path";

import { config } from "../config";
import { db } from "../db/client";
import { EVENT_HISTORY } from "../db/guild-events";
import { getGuildStorageLimit } from "../db/guild-settings";
import { bucketName, isS3Configured } from "./s3";

export function guildCacheDirectory(guildId: string): string {
  if (!guildId || guildId === "." || guildId === ".." || /[\\/:]/.test(guildId))
    throw new Error("Invalid guild ID for cache");
  return path.join(config.libraryPath, guildId);
}

export function hasRecordedCacheObject(guildId: string, id: string): boolean {
  return isS3Configured() && !!db
    .prepare("SELECT 1 FROM CacheObjects WHERE bucket_name = ? AND guild_id = ? AND track_id = ?")
    .get(bucketName, guildId, id);
}

export function recordCacheObject(guildId: string, id: string, bytes: number): void {
  db.prepare(`
    INSERT INTO CacheObjects (bucket_name, guild_id, track_id, bytes) VALUES (?, ?, ?, ?)
    ON CONFLICT (bucket_name, guild_id, track_id) DO UPDATE SET bytes = excluded.bytes
  `).run(bucketName, guildId, id, bytes);
}

export function forgetCacheObject(guildId: string, id: string): void {
  db.prepare("DELETE FROM CacheObjects WHERE bucket_name = ? AND guild_id = ? AND track_id = ?")
    .run(bucketName, guildId, id);
}

export function recordLocalCacheFile(guildId: string, id: string, bytes: number): void {
  db.prepare(`
    INSERT INTO LocalCacheFiles (guild_id, track_id, bytes) VALUES (?, ?, ?)
    ON CONFLICT (guild_id, track_id) DO UPDATE SET bytes = excluded.bytes
  `).run(guildId, id, bytes);
}

export function forgetLocalCacheFile(guildId: string, id: string): void {
  db.prepare("DELETE FROM LocalCacheFiles WHERE guild_id = ? AND track_id = ?").run(guildId, id);
}

export function cacheCopySources(guildId: string, id: string, providerId: string) {
  return db.prepare<[string, string, string, string, string], { guild_id: string }>(`
    SELECT DISTINCT copy.guild_id FROM CacheStorageLocations copy
    WHERE copy.track_id = ? AND copy.guild_id <> ?
      AND (copy.backend = 'local' OR copy.bucket_name = ?)
      AND ? = (
        SELECT json_extract(CASE WHEN json_valid(metadata) THEN metadata END, '$.providerId')
        FROM ${EVENT_HISTORY}
        WHERE guild_id = copy.guild_id AND event_type = 'library' AND action IN ('download', 'cache_copy')
          AND json_extract(CASE WHEN json_valid(metadata) THEN metadata END, '$.trackId') = ?
        ORDER BY id DESC LIMIT 1
      )
    ORDER BY copy.guild_id <> 'global', copy.guild_id
  `).all(id, guildId, isS3Configured() ? bucketName : "", providerId, id);
}

export function replaceLocalCacheInventory(files: { guildId: string; id: string; bytes: number }[]) {
  db.transaction(() => {
    db.exec("DELETE FROM LocalCacheFiles");
    for (const { guildId, id, bytes } of files) recordLocalCacheFile(guildId, id, bytes);
  })();
}

export async function calculateGuildStorage(guildId: string): Promise<number> {
  const directory = guildCacheDirectory(guildId);
  const objectBytes = isS3Configured()
    ? db.prepare<[string, string], { bytes: number }>(`
        SELECT coalesce(sum(bytes), 0) AS bytes FROM CacheObjects WHERE bucket_name = ? AND guild_id = ?
      `).get(bucketName, guildId)!.bytes
    : 0;

  // Count only regular files directly in the guild's directory, including in-flight files.
  let files;
  try {
    files = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return objectBytes;
    throw error;
  }
  let bytes = objectBytes;
  for (const file of files) {
    if (!file.isFile()) continue;
    try {
      const info = await lstat(path.join(directory, file.name));
      if (info.isFile()) bytes += info.size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return bytes;
}

export function storagePercentage(used: number, max: number): number {
  return max === 0 ? (used > 0 ? 100 : 0) : (used / max) * 100;
}

export async function guildStorageSummary(guildId: string) {
  const storageBytes = await calculateGuildStorage(guildId);
  const maxStorageBytes = getGuildStorageLimit(guildId);
  return {
    storageBytes,
    maxStorageBytes,
    storagePercentage: storagePercentage(storageBytes, maxStorageBytes),
    storageOverQuota: storageBytes > maxStorageBytes,
  };
}
