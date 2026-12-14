import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { test } from "node:test";

test("stage guild audio on disk, upload it to S3, and record its storage location", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "sashimi-s3-test-"));
  const audio = Buffer.from("test audio");
  let key = "/test-cache/guild/track.cache";
  let uploaded: Buffer | undefined;
  let stagedFiles: string[] = [];
  let contentLength: string | undefined;
  let rejectUpload = false;
  let conditionalPut: string | undefined;
  const server = createServer(async (request, response) => {
    if (new URL(request.url ?? "/", "http://localhost").pathname !== key) {
      response.writeHead(404).end();
      return;
    }
    switch (request.method) {
      case "HEAD":
        response.writeHead(uploaded ? 200 : 404).end();
        break;
      case "PUT": {
        stagedFiles = await readdir(path.join(directory, "guild"));
        contentLength = request.headers["content-length"];
        conditionalPut = request.headers["if-none-match"];
        const body = await buffer(request);
        if (rejectUpload) {
          response.writeHead(403).end("<Error><Code>AccessDenied</Code></Error>");
          break;
        }
        uploaded = body;
        response.end();
        break;
      }
      case "GET":
        response.writeHead(uploaded ? 200 : 404).end(uploaded);
        break;
      case "DELETE":
        uploaded = undefined;
        response.writeHead(204).end();
        break;
      default:
        response.writeHead(405).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  });
  const address = server.address();
  assert(address && typeof address !== "string");
  Object.assign(process.env, {
    TOKEN: "test-token",
    CLIENT_ID: "123456789012345678",
    OWNER_ID: "test-owner-id",
    LIBRARY_PATH: directory,
    DATABASE_URL: ":memory:",
    AWS_ACCESS_KEY_ID: "test-key",
    AWS_SECRET_ACCESS_KEY: "test-secret",
    AWS_ENDPOINT_URL_S3: `http://127.0.0.1:${address.port}`,
    BUCKET_NAME: "test-cache",
  });
  const { db, archiveDb } = await import("../db/client");
  try {
    const { countCacheFiles, downloadToCache, getCachedStream, migrateLocalCacheToS3, removeDownload } =
      await import("./disk");
    const { calculateGuildStorage } = await import("./storage");
    assert.equal(await downloadToCache("guild", "track", Readable.from([audio])), true);
    assert.match(stagedFiles[0] ?? "", /\.partial$/);
    assert.equal(contentLength, String(audio.length));
    assert.deepEqual(uploaded, audio);
    assert.deepEqual(await readdir(path.join(directory, "guild")), []);
    assert.deepEqual(db.prepare("SELECT * FROM CacheStorageLocations").all(), [
      { guild_id: "guild", track_id: "track", bytes: audio.length, backend: "s3", bucket_name: "test-cache" },
    ]);
    assert.equal(await calculateGuildStorage("guild"), audio.length);
    const stream = await getCachedStream("guild", "track");
    assert(stream);
    assert.deepEqual(await buffer(stream), audio);
    await removeDownload("guild", "track");
    assert.equal(uploaded, undefined);
    assert.equal(await calculateGuildStorage("guild"), 0);

    rejectUpload = true;
    assert.equal(await downloadToCache("guild", "track", Readable.from([audio])), false);
    assert.deepEqual(await readdir(path.join(directory, "guild")), []);
    assert.deepEqual(db.prepare("SELECT * FROM CacheStorageLocations").all(), []);

    const local = path.join(directory, "guild", "track.cache");
    await writeFile(local, audio);
    await countCacheFiles();
    await migrateLocalCacheToS3();
    assert.deepEqual(await readdir(path.join(directory, "guild")), ["track.cache"]);
    assert.deepEqual(db.prepare("SELECT backend FROM CacheStorageLocations").all(), [
      { backend: "local" },
    ]);

    rejectUpload = false;
    uploaded = Buffer.alloc(audio.length);
    await migrateLocalCacheToS3();
    assert.deepEqual(await readdir(path.join(directory, "guild")), ["track.cache"]);
    assert.deepEqual(uploaded, Buffer.alloc(audio.length));

    uploaded = undefined;
    await migrateLocalCacheToS3();
    assert.equal(conditionalPut, "*");
    assert.deepEqual(uploaded, audio);
    assert.deepEqual(await readdir(path.join(directory, "guild")), []);
    assert.deepEqual(db.prepare("SELECT backend FROM CacheStorageLocations").all(), [
      { backend: "s3" },
    ]);
    await migrateLocalCacheToS3();
    assert.equal(await calculateGuildStorage("guild"), audio.length);

    const { migrateCacheNames } = await import("./disk");
    await writeFile(path.join(directory, "legacy.opus"), audio);
    await migrateCacheNames();
    await countCacheFiles();
    key = "/test-cache/global/legacy.cache";
    uploaded = undefined;
    await migrateLocalCacheToS3();
    assert.deepEqual(await readdir(path.join(directory, "global")), []);
    const shared = await getCachedStream("another-guild", "legacy");
    assert(shared);
    assert.deepEqual(await buffer(shared), audio);
    assert.equal(await calculateGuildStorage("another-guild"), 0);
  } finally {
    db.close();
    archiveDb.close();
  }
});
