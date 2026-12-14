import type { ProviderTrack } from "@/providers/provider";
import SoundCloud from "@zibot/scdl";
import { type ChatInputCommandInteraction, DiscordAPIError } from "discord.js";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

test("/add returns a clean timeout when scdl.downloadTrack never resolves", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "sashimi-add-timeout-"));
  Object.assign(process.env, {
    TOKEN: "test",
    CLIENT_ID: "123",
    OWNER_ID: "test-owner-id",
    LIBRARY_PATH: directory,
    DATABASE_URL: path.join(directory, "library.db"),
  });
  t.mock.method(SoundCloud.prototype, "init", async () => "test-client");
  const download = t.mock.method(
    SoundCloud.prototype,
    "downloadTrack",
    (): Promise<Readable | null | undefined> =>
      new Promise(() => {
        /* Simulate a hung scdl request. */
      }),
  );
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  let deadlineMs = 30;
  const deadlines: number[] = [];
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    deadlines.push(ms);
    return realTimeout(deadlineMs);
  });
  const { db, archiveDb } = await import("../../../../core/db/client");
  const { providers } = await import("../../../../core/manager");
  const { SoundCloudProvider } = await import("../../../../providers/soundcloud");
  const { execute } = await import("./command");
  const provider = new SoundCloudProvider();
  const url = "https://soundcloud.com/test/track";
  const id = Buffer.from(url).toString("base64url");
  const track = {
    providerId: "soundcloud",
    id,
    url,
    title: "Test track",
    thumbnailUrl: "",
    channelName: "Artist",
    length: 10,
    loudness: null,
    playlistIdx: null,
  };
  const metadata = t.mock.method(
    provider,
    "getTrack",
    async (): Promise<ProviderTrack | null> => track,
  );
  providers.unshift(provider);
  const replies: string[] = [];
  let deferred = false;
  let webhookAvailable = false;
  let input = url;
  let rejectChannelEdit = false;
  const interaction = {
    commandName: "add",
    guildId: "guild",
    user: { id: "user", username: "Tester" },
    options: { getString: () => input },
    deferReply: async () => {
      deferred = true;
      webhookAvailable = true;
    },
    editReply: async (value: string | { content: string }) => {
      assert(deferred);
      if (!webhookAvailable) throw new Error("DiscordAPIError[50027]: Invalid Webhook Token");
      webhookAvailable = false;
      replies.push(typeof value === "string" ? value : value.content);
      return {
        edit: async ({ content }: { content: string }) => {
          if (rejectChannelEdit)
            throw new DiscordAPIError(
              { message: "Invalid Webhook Token", code: 50027 },
              50027,
              401,
              "PATCH",
              "https://discord.com/api/webhooks/id/test-secret",
              {},
            );
          replies.push(content);
        },
      };
    },
  } as unknown as ChatInputCommandInteraction;
  try {
    const outcome = await Promise.race([
      execute(interaction).then(() => "returned"),
      delay(300).then(() => "hung"),
    ]);
    assert.equal(
      download.mock.callCount(),
      1,
      "The repro reached the real SoundCloud download wrapper",
    );
    assert.equal(outcome, "returned", "The deferred /add response must not hang on scdl");
    assert.equal(
      replies.at(-1),
      "⏱️ SoundCloud is taking too long to respond. Try again in a minute, or use a different track.",
    );
    assert.equal(
      db
        .prepare<[], { count: number }>(
          "SELECT COUNT(*) AS count FROM GuildEvents WHERE event_type = 'library' AND action = 'download_timeout'",
        )
        .get()?.count,
      1,
    );
    assert.equal(deadlines.at(-1), 60_000);
    assert.equal(replies[0], "Finding SoundCloud metadata...");

    // The whole operation also bounds a stream that opens but never produces EOF.
    const stalled = new Readable({
      read() {
        /* Never emit bytes or EOF. */
      },
    });
    download.mock.mockImplementation(async () => stalled);
    const stalledResult = await Promise.race([
      execute(interaction).then(() => "returned"),
      delay(300).then(() => "hung"),
    ]);
    assert.equal(stalledResult, "returned");
    assert.match(replies.at(-1) || "", /⏱️ SoundCloud/);
    await delay(50); // Pipeline cleanup is asynchronous after the hard command deadline.
    assert.equal(stalled.destroyed, true);
    assert.deepEqual(await readdir(path.join(directory, "guild")), []);

    // A fast track still reaches disk, DB and the terminal Discord edit.
    deadlineMs = 1000;
    download.mock.mockImplementation(async () => Readable.from(["audio"]));
    await execute(interaction);
    assert.equal(replies.at(-1), "Added 1 tracks to the library.");
    assert(db.prepare("SELECT 1 FROM Track WHERE id = ?").get(id));
    const added = db
      .prepare<[], { metadata: string }>(
        "SELECT metadata FROM GuildEvents WHERE event_type = 'library' AND action = 'add'",
      )
      .get();
    assert(added);
    assert.deepEqual(JSON.parse(added.metadata), {
      providerId: "soundcloud",
      trackId: id,
      count: 1,
      provider: "soundcloud",
      source: "single_track",
      trackCount: 1,
      trackTitles: ["Test track"],
      totalDuration: 10,
    });
    await execute(interaction);
    assert.equal(replies.at(-1), "This track was already added.");

    input = "https://soundcloud.com/test/unavailable";
    metadata.mock.mockImplementation(async () => ({ ...track, id: "unavailable" }));
    download.mock.mockImplementation(async () => undefined);
    await execute(interaction);
    assert.equal(replies.at(-1), "❌ This track is unavailable on SoundCloud right now.");
    metadata.mock.mockImplementation(async () => null);
    await execute(interaction);
    assert.match(replies.at(-1) || "", /Failed to download: no track/);
    deadlineMs = 30;
    metadata.mock.mockImplementation(
      () =>
        new Promise<never>(() => {
          /* Hung metadata request. */
        }),
    );
    assert.equal(
      await Promise.race([
        execute(interaction).then(() => "returned"),
        delay(300).then(() => "hung"),
      ]),
      "returned",
    );
    assert.match(replies.at(-1) || "", /⏱️ SoundCloud/);
    assert.equal(
      db
        .prepare<[], { metadata: string }>(
          "SELECT metadata FROM GuildEvents WHERE action = 'download_timeout' ORDER BY id DESC LIMIT 1",
        )
        .get()
        ?.metadata.includes('"stage":"metadata"'),
      true,
    );
    deadlineMs = 1000;

    // A 50-track playlist gets a fresh deadline for each track.
    input = "https://soundcloud.com/test/sets/playlist";
    let suffix = "";
    t.mock.method(provider, "getPlaylist", async () => ({
      providerId: "soundcloud",
      id: "playlist" + suffix,
      url: input,
      title: "Playlist",
      authorName: "Artist",
      tracks: Array.from({ length: suffix ? 12 : 50 }, (_, index) => ({
        ...track,
        id: `p${suffix}${index}`,
      })),
    }));
    download.mock.mockImplementation(async () => Readable.from(["audio"]));
    const firstPlaylistDeadline = deadlines.length;
    const firstPlaylistReply = replies.length;
    await execute(interaction);
    assert.deepEqual(deadlines.slice(firstPlaylistDeadline), [60_000, ...Array(50).fill(120_000)]);
    assert.equal(replies[firstPlaylistReply + 1], "Downloading track 1/50: Test track…");
    assert.equal(replies.at(-1), "Added 50 tracks to the library.");
    await execute(interaction);
    assert.match(replies.at(-1) ?? "", /Playlist saved in this server\. No new audio was needed/);
    const playlistAdd = db
      .prepare<[], { metadata: string }>(
        "SELECT metadata FROM GuildEvents WHERE event_type = 'library' AND action = 'add' ORDER BY id DESC",
      )
      .get();
    assert(playlistAdd);
    const playlistMetadata = JSON.parse(playlistAdd.metadata);
    assert.equal(playlistMetadata.trackCount, 50);
    assert.equal(playlistMetadata.totalDuration, 500);
    assert.equal(playlistMetadata.trackTitles.length, 5);
    suffix = "-hung-";
    input = "https://soundcloud.com/test/sets/hung";
    deadlineMs = 30;
    let firstTrack = true;
    download.mock.mockImplementation(async () => {
      if (!firstTrack) return Readable.from(["audio"]);
      firstTrack = false;
      deadlineMs = 1000;
      return new Promise<never>(() => {
        /* The first track stalls; later tracks must still complete. */
      });
    });
    assert.equal(
      await Promise.race([
        execute(interaction).then(() => "returned"),
        delay(1000).then(() => "hung"),
      ]),
      "returned",
    );
    assert.equal(deadlines.at(-1), 120_000);
    assert.equal(replies.at(-1), "Added 11 tracks to the library. Failed: 1. Timed out: 1.");

    // Failed Discord edits must never abort an otherwise successful operation.
    suffix = "-reply-error-";
    input = "https://soundcloud.com/test/sets/reply-error";
    deadlineMs = 1000;
    download.mock.mockImplementation(async () => Readable.from(["audio"]));
    rejectChannelEdit = true;
    await assert.doesNotReject(execute(interaction));
    const event = db
      .prepare<[], { metadata: string }>(
        "SELECT metadata FROM GuildEvents WHERE event_type = 'command_error' AND action = 'add' ORDER BY id DESC",
      )
      .get();
    assert(event);
    assert.deepEqual(JSON.parse(event.metadata), {
      command: "add",
      errorClass: "DiscordAPIError",
      errorMessage: "Invalid Webhook Token",
      code: 50027,
    });
    assert((await readdir(path.join(directory, "guild"))).includes("p-reply-error-11.cache"));
  } finally {
    providers.splice(providers.indexOf(provider), 1);
    db.close();
    archiveDb.close();
    await rm(directory, { recursive: true, force: true });
  }
});
