import Database from "better-sqlite3";
import session from "express-session";
import { mkdirSync } from "node:fs";
import path from "node:path";

const ONE_DAY_MS = 24 * 60 * 60 * 1_000;

export interface SqliteSessionStoreOptions {
  dbPath: string;
  cleanupIntervalMs?: number;
  now?: () => number;
}

function expirationTimestamp(sess: session.SessionData, now: number): number {
  const maxAge = sess.cookie?.maxAge;
  if (typeof maxAge === "number" && Number.isFinite(maxAge)) return now + maxAge;
  if (sess.cookie?.expires) {
    const expires = new Date(sess.cookie.expires).getTime();
    if (Number.isFinite(expires)) return expires;
  }
  return now + ONE_DAY_MS;
}

/** Express session store backed by better-sqlite3 using the connect-sqlite3 table layout. */
export class SqliteSessionStore extends session.Store {
  private readonly db: Database.Database;
  private readonly now: () => number;
  private readonly cleanupTimer?: ReturnType<typeof setInterval>;
  private readonly getStmt: Database.Statement<[string, number], { sess: string }>;
  private readonly setStmt: Database.Statement<[string, number, string]>;
  private readonly destroyStmt: Database.Statement<[string]>;
  private readonly touchStmt: Database.Statement<[number, string, number]>;
  private readonly pruneStmt: Database.Statement<[number]>;

  constructor({
    dbPath,
    cleanupIntervalMs = ONE_DAY_MS,
    now = Date.now,
  }: SqliteSessionStoreOptions) {
    super();
    this.now = now;
    if (dbPath !== ":memory:") {
      mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new Database(dbPath);
    this.db.pragma("journal_mode = DELETE");
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS sessions (sid TEXT PRIMARY KEY, expired INTEGER, sess TEXT)",
    );

    this.getStmt = this.db.prepare("SELECT sess FROM sessions WHERE sid = ? AND ? <= expired");
    this.setStmt = this.db.prepare(
      "INSERT OR REPLACE INTO sessions (sid, expired, sess) VALUES (?, ?, ?)",
    );
    this.destroyStmt = this.db.prepare("DELETE FROM sessions WHERE sid = ?");
    this.touchStmt = this.db.prepare(
      "UPDATE sessions SET expired = ? WHERE sid = ? AND ? <= expired",
    );
    this.pruneStmt = this.db.prepare("DELETE FROM sessions WHERE ? > expired");

    this.prune();
    if (cleanupIntervalMs > 0) {
      this.cleanupTimer = setInterval(() => {
        if (this.db.open) this.prune();
      }, cleanupIntervalMs);
      this.cleanupTimer.unref();
    }
  }

  override get(
    sid: string,
    callback: (err: unknown, session?: session.SessionData | null) => void,
  ): void {
    try {
      const row = this.getStmt.get(sid, this.now());
      callback(null, row ? (JSON.parse(row.sess) as session.SessionData) : null);
    } catch (error) {
      callback(error);
    }
  }

  override set(sid: string, sess: session.SessionData, callback?: (err?: unknown) => void): void {
    try {
      const now = this.now();
      this.setStmt.run(sid, expirationTimestamp(sess, now), JSON.stringify(sess));
      callback?.();
    } catch (error) {
      callback?.(error);
    }
  }

  override destroy(sid: string, callback?: (err?: unknown) => void): void {
    try {
      this.destroyStmt.run(sid);
      callback?.();
    } catch (error) {
      callback?.(error);
    }
  }

  override touch(sid: string, sess: session.SessionData, callback?: () => void): void {
    try {
      if (sess.cookie?.expires || typeof sess.cookie?.maxAge === "number") {
        const now = this.now();
        this.touchStmt.run(expirationTimestamp(sess, now), sid, now);
      }
      callback?.();
    } catch (error) {
      (callback as ((err?: unknown) => void) | undefined)?.(error);
    }
  }

  prune(at = this.now()): number {
    return this.pruneStmt.run(at).changes;
  }

  close(): void {
    if (this.cleanupTimer) clearInterval(this.cleanupTimer);
    if (this.db.open) this.db.close();
  }
}
