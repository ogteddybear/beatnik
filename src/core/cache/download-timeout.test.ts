import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { DownloadTimeoutError } from "./download-timeout";

test("cancelling a queued cache write preserves the guild lock and cleans every partial file", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "sashimi-cache-abort-"));
  Object.assign(process.env, {
    TOKEN: "test",
    CLIENT_ID: "123",
    OWNER_ID: "test-owner-id",
    LIBRARY_PATH: directory,
    DATABASE_URL: path.join(directory, "library.db"),
  });
  const { db, archiveDb } = await import("../db/client");
  const { downloadToCache } = await import("./disk");
  try {
    let started!: () => void;
    const writing = new Promise<void>((resolve) => {
      started = resolve;
    });
    const stream = new Readable({
      read() {
        started();
      },
    });
    const firstDeadline = new AbortController();
    const first = downloadToCache(
      "guild",
      "first",
      stream,
      undefined,
      undefined,
      firstDeadline.signal,
    );
    const firstRejected = assert.rejects(first, DownloadTimeoutError);
    await writing;
    const queuedDeadline = new AbortController();
    const queuedStream = Readable.from(["queued"]);
    const queued = downloadToCache(
      "guild",
      "queued",
      queuedStream,
      undefined,
      undefined,
      queuedDeadline.signal,
    );
    const queuedRejected = assert.rejects(queued, DownloadTimeoutError);
    queuedDeadline.abort();
    await queuedRejected;
    assert.equal(queuedStream.destroyed, true);
    let thirdStarted = false;
    const thirdStream = new Readable({
      read() {
        thirdStarted = true;
        this.push("third");
        this.push(null);
      },
    });
    const third = downloadToCache("guild", "third", thirdStream);
    await delay(20);
    assert.equal(
      thirdStarted,
      false,
      "Aborting the queued writer must not unlock the active writer",
    );
    firstDeadline.abort();
    await firstRejected;
    assert.equal(await third, true);
    assert.equal(stream.destroyed, true);
    assert.deepEqual(await readdir(path.join(directory, "guild")), ["third.cache"]);
  } finally {
    db.close();
    archiveDb.close();
    await rm(directory, { recursive: true, force: true });
  }
});
