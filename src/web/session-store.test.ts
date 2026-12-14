import Database from "better-sqlite3";
import type session from "express-session";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

import { SqliteSessionStore } from "./session-store";

test("SqliteSessionStore supports get/set/touch/destroy, TTL expiry, and connect-sqlite3 schema compatibility", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "sashimi-session-store-"));
  const dbPath = path.join(dir, "sessions.db");
  let clock = 1_000_000;

  // Seed a pre-existing connect-sqlite3 table row to verify schema compatibility.
  const seed = new Database(dbPath);
  seed.exec("CREATE TABLE sessions (sid PRIMARY KEY, expired, sess)");
  seed
    .prepare("INSERT INTO sessions (sid, expired, sess) VALUES (?, ?, ?)")
    .run(
      "legacy-sid",
      clock + 5_000,
      JSON.stringify({ cookie: { originalMaxAge: 5_000 }, user: "legacy" }),
    );
  seed
    .prepare("INSERT INTO sessions (sid, expired, sess) VALUES (?, ?, ?)")
    .run("stale-sid", clock - 1, JSON.stringify({ cookie: { originalMaxAge: 5_000 }, user: "old" }));
  seed.close();

  const store = new SqliteSessionStore({
    dbPath,
    cleanupIntervalMs: 0,
    now: () => clock,
  });

  const get = promisify(store.get.bind(store));
  const set = promisify(store.set.bind(store));
  const touch = promisify(store.touch.bind(store));
  const destroy = promisify(store.destroy.bind(store));

  try {
    // Stale row was pruned at startup; legacy row remains readable.
    assert.equal(await get("stale-sid"), null);
    assert.deepEqual(await get("legacy-sid"), {
      cookie: { originalMaxAge: 5_000 },
      user: "legacy",
    });

    // set + get
    const sess = {
      cookie: { originalMaxAge: 10_000, maxAge: 10_000, path: "/" },
      passport: { user: { id: "user-1" } },
    } as unknown as session.SessionData;
    await set("sid-1", sess);
    assert.deepEqual(await get("sid-1"), sess);

    // Advance past original TTL after touch extends expiration.
    clock += 8_000;
    const touched = {
      cookie: {
        originalMaxAge: 10_000,
        maxAge: 10_000,
        expires: new Date(clock + 10_000),
        path: "/",
      },
    } as unknown as session.SessionData;
    await touch("sid-1", touched);

    clock += 5_000; // 13s total: would be expired without touch, still alive at 18s deadline.
    assert.deepEqual(await get("sid-1"), sess);

    // Advance past touched TTL; get returns null and prune deletes expired row.
    clock += 6_000;
    assert.equal(await get("sid-1"), null);
    assert.equal(store.prune(), 2); // legacy-sid + sid-1

    // destroy removes an active session immediately.
    await set("sid-2", sess);
    assert.deepEqual(await get("sid-2"), sess);
    await destroy("sid-2");
    assert.equal(await get("sid-2"), null);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
