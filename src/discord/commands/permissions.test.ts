import type { ChatInputCommandInteraction } from "discord.js";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

test("playback and queue commands enforce same-VC and dj_role_id rules", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "sashimi-permissions-"));
  Object.assign(process.env, {
    TOKEN: "test-token",
    CLIENT_ID: "123456789012345678",
    OWNER_ID: "test-owner-id",
    LIBRARY_PATH: directory,
    DATABASE_URL: path.join(directory, "library.db"),
  });
  const { db, archiveDb } = await import("../../core/db/client");
  try {
    const { updateGuildPlayerSettings } = await import("../../core/db/guild-settings");
    const { deleteSession, getOrCreateSession } = await import("../../core/manager");
    const { execute: skip, skipWithInteraction } = await import("./skip/command");
    const { execute: stop, stopWithInteraction } = await import("./stop/command");
    const { execute: shuffle, shuffleWithInteraction } = await import("./shuffle/command");
    const { execute: clear, clearWithInteraction } = await import("./clear/command");
    const { execute: volume } = await import("./volume/command");
    const { execute: remove, removeQueueWithInteraction } = await import("./remove/command");
    const { execute: libraryRemove } = await import("./library/remove/command");
    const { execute: autoplay } = await import("./autoplay/command");

    const guildId = "perm-guild";
    const djRoleId = "123456789012345678";

    const makeTracks = (ids: string[]) =>
      ids.map((id) => ({
        id,
        providerId: "test",
        title: id,
        channelName: "Artist",
        thumbnailUrl: "",
        length: 60,
        url: `https://example.com/${id}`,
        loudness: 0,
        playlistIdx: null,
        addedBy: "listener",
      }));

    interface MockOptions {
      userChannel?: string | null;
      botChannel?: string | null;
      roles?: string[];
      integers?: Record<string, number>;
      subcommand?: string;
    }

    const makeInteraction = (opts: MockOptions = {}) => {
      const replies: unknown[] = [];
      const userId = "listener";
      const roles = new Map((opts.roles ?? []).map((id) => [id, {}]));
      const member = {
        voice: {
          channel: opts.userChannel ? { id: opts.userChannel } : null,
        },
        roles: { cache: roles },
      };
      const interaction = {
        guildId,
        commandName: "test",
        user: { id: userId, username: "Listener" },
        memberPermissions: { has: () => false },
        guild: {
          members: {
            cache: new Map([[userId, member]]),
            me: opts.botChannel ? { voice: { channelId: opts.botChannel } } : undefined,
          },
        },
        options: {
          getInteger: (name: string) => opts.integers?.[name] ?? null,
          getBoolean: () => null,
          getSubcommand: () => opts.subcommand ?? "",
        },
        deferred: false,
        replied: false,
        deferReply: async () => {
          interaction.deferred = true;
        },
        reply: async (payload: unknown) => {
          interaction.replied = true;
          replies.push(payload);
        },
        editReply: async (payload: unknown) => {
          replies.push(payload);
        },
      };
      return {
        interaction: interaction as unknown as ChatInputCommandInteraction,
        lastReply: () => {
          const last = replies.at(-1);
          return typeof last === "string" ? last : JSON.stringify(last ?? "");
        },
      };
    };

    const resetSession = () => {
      deleteSession(guildId);
      const session = getOrCreateSession(guildId);
      session.queue.tracks = makeTracks(["t1", "t2", "t3", "t4", "t5"]);
      session.queue.currentIndex = 0;
      return session;
    };

    const controlFor = (session: ReturnType<typeof resetSession>) => {
      let locks = 0;
      return {
        control: {
          player: session.player,
          voice: {
            channelId: "bot-vc",
            isCurrentMessage: () => true,
            runControl: async (action: () => Promise<void>) => {
              locks++;
              await action();
              return true;
            },
          },
        },
        getLocks: () => locks,
      };
    };

    // 1. skip / stop / shuffle: require same VC as bot.
    {
      const session = resetSession();
      const { control, getLocks } = controlFor(session);
      let skips = 0;
      session.player.skip = async () => {
        skips++;
      };

      const noVc = makeInteraction({ userChannel: null, botChannel: "bot-vc" });
      await skipWithInteraction(noVc.interaction, null, () => control);
      assert.equal(skips, 0);
      assert.equal(getLocks(), 0);
      assert.match(noVc.lastReply(), /join a voice channel/i);

      const wrongVc = makeInteraction({ userChannel: "other-vc", botChannel: "bot-vc" });
      await skip(wrongVc.interaction);
      assert.equal(skips, 0);
      assert.match(wrongVc.lastReply(), /voice channel/i);

      const sameVc = makeInteraction({ userChannel: "bot-vc", botChannel: "bot-vc" });
      await skipWithInteraction(sameVc.interaction, null, () => control);
      assert.equal(skips, 1);
      assert.equal(getLocks(), 1);
    }

    {
      const session = resetSession();
      const { control, getLocks } = controlFor(session);
      const origShuffle = session.queue.shuffle.bind(session.queue);
      let shuffles = 0;
      session.queue.shuffle = () => {
        shuffles++;
        origShuffle();
      };

      const wrongVc = makeInteraction({ userChannel: "other-vc", botChannel: "bot-vc" });
      await shuffle(wrongVc.interaction);
      assert.equal(shuffles, 0);
      assert.match(wrongVc.lastReply(), /voice channel/i);

      const sameVc = makeInteraction({ userChannel: "bot-vc", botChannel: "bot-vc" });
      await shuffleWithInteraction(sameVc.interaction, () => control);
      assert.equal(shuffles, 1);
      assert.equal(getLocks(), 1);
    }

    {
      const session = resetSession();
      const { control, getLocks } = controlFor(session);
      let stops = 0;
      session.player.stop = async () => {
        stops++;
      };

      const wrongVc = makeInteraction({ userChannel: "other-vc", botChannel: "bot-vc" });
      await stop(wrongVc.interaction);
      assert.equal(stops, 0);
      assert.match(wrongVc.lastReply(), /voice channel/i);

      const sameVc = makeInteraction({ userChannel: "bot-vc", botChannel: "bot-vc" });
      await stopWithInteraction(sameVc.interaction, () => control);
      assert.equal(stops, 1);
      assert.equal(getLocks(), 1);
    }

    // 2. clear / volume / remove / library-remove queue:
    //    when guild has NO dj_role_id, require same VC as bot.
    updateGuildPlayerSettings(guildId, { dj_role_id: null, volume: 100 });

    {
      const session = resetSession();
      const { control, getLocks } = controlFor(session);
      const wrongVc = makeInteraction({ userChannel: "other-vc", botChannel: "bot-vc" });
      await clear(wrongVc.interaction);
      assert.equal(session.queue.tracks.length, 5);
      assert.match(wrongVc.lastReply(), /voice channel/i);

      const sameVc = makeInteraction({ userChannel: "bot-vc", botChannel: "bot-vc" });
      await clearWithInteraction(sameVc.interaction, () => control);
      assert.equal(session.queue.tracks.length, 1);
      assert.equal(getLocks(), 1);
    }

    {
      const session = resetSession();
      const wrongVc = makeInteraction({
        userChannel: "other-vc",
        botChannel: "bot-vc",
        integers: { percent: 50 },
      });
      await volume(wrongVc.interaction);
      assert.equal(session.player.volume, 100);
      assert.match(wrongVc.lastReply(), /voice channel/i);

      const sameVc = makeInteraction({
        userChannel: "bot-vc",
        botChannel: "bot-vc",
        integers: { percent: 50 },
      });
      await volume(sameVc.interaction);
      assert.equal(session.player.volume, 50);
    }

    {
      const session = resetSession();
      const controlSession = {
        player: session.player,
        voice: {
          channelId: "bot-vc",
          isCurrentMessage: () => true,
          runControl: async (action: () => Promise<void>) => {
            await action();
            return true;
          },
        },
      };

      const wrongVc = makeInteraction({ userChannel: "other-vc", botChannel: "bot-vc" });
      await removeQueueWithInteraction(wrongVc.interaction, 2, () => controlSession);
      assert.equal(session.queue.tracks.length, 5);
      assert.match(wrongVc.lastReply(), /voice channel/i);

      const sameVc = makeInteraction({ userChannel: "bot-vc", botChannel: "bot-vc" });
      await removeQueueWithInteraction(sameVc.interaction, 2, () => controlSession);
      assert.equal(session.queue.tracks.length, 4);

      const libWrongVc = makeInteraction({
        userChannel: "other-vc",
        botChannel: "bot-vc",
        subcommand: "queue",
        integers: { track: 2 },
      });
      await libraryRemove(libWrongVc.interaction);
      assert.equal(session.queue.tracks.length, 4);
      assert.match(libWrongVc.lastReply(), /voice channel/i);
    }

    // 3. When guild HAS dj_role_id set:
    //    - user in bot's VC WITHOUT dj_role_id is rejected
    //    - user WITH dj_role_id is allowed (even outside bot's VC)
    updateGuildPlayerSettings(guildId, { dj_role_id: djRoleId, volume: 100 });

    {
      const session = resetSession();
      const { control, getLocks } = controlFor(session);
      const noDj = makeInteraction({ userChannel: "bot-vc", botChannel: "bot-vc", roles: [] });
      await clear(noDj.interaction);
      assert.equal(session.queue.tracks.length, 5);
      assert.match(noDj.lastReply(), /DJ role/i);

      const withDj = makeInteraction({ userChannel: null, botChannel: "bot-vc", roles: [djRoleId] });
      await clearWithInteraction(withDj.interaction, () => control);
      assert.equal(session.queue.tracks.length, 1);
      assert.equal(getLocks(), 1);
    }

    {
      const session = resetSession();
      const noDj = makeInteraction({
        userChannel: "bot-vc",
        botChannel: "bot-vc",
        roles: [],
        integers: { percent: 80 },
      });
      await volume(noDj.interaction);
      assert.equal(session.player.volume, 100);
      assert.match(noDj.lastReply(), /DJ role/i);

      const withDj = makeInteraction({
        userChannel: null,
        botChannel: "bot-vc",
        roles: [djRoleId],
        integers: { percent: 80 },
      });
      await volume(withDj.interaction);
      assert.equal(session.player.volume, 80);
    }

    {
      const session = resetSession();
      const controlSession = {
        player: session.player,
        voice: {
          channelId: "bot-vc",
          isCurrentMessage: () => true,
          runControl: async (action: () => Promise<void>) => {
            await action();
            return true;
          },
        },
      };

      const noDjRemove = makeInteraction({
        userChannel: "bot-vc",
        botChannel: "bot-vc",
        roles: [],
        integers: { position: 2 },
      });
      await remove(noDjRemove.interaction);
      assert.equal(session.queue.tracks.length, 5);
      assert.match(noDjRemove.lastReply(), /DJ role/i);

      const noDjLibRemove = makeInteraction({
        userChannel: "bot-vc",
        botChannel: "bot-vc",
        roles: [],
        subcommand: "queue",
        integers: { track: 2 },
      });
      await libraryRemove(noDjLibRemove.interaction);
      assert.equal(session.queue.tracks.length, 5);
      assert.match(noDjLibRemove.lastReply(), /DJ role/i);

      const withDj = makeInteraction({ userChannel: null, botChannel: "bot-vc", roles: [djRoleId] });
      await removeQueueWithInteraction(withDj.interaction, 2, () => controlSession);
      assert.equal(session.queue.tracks.length, 4);
    }

    // 4. autoplay remains unchanged: requires OWNER_ID, ManageGuild, or dj_role_id even when none is set.
    {
      updateGuildPlayerSettings(guildId, { dj_role_id: null, autoplay_enabled: false });
      const sameVcMember = makeInteraction({ userChannel: "bot-vc", botChannel: "bot-vc" });
      await autoplay(sameVcMember.interaction);
      assert.match(sameVcMember.lastReply(), /Manage Server permission or the configured DJ role/i);
    }
  } finally {
    db.close();
    archiveDb.close();
    await rm(directory, { recursive: true, force: true });
  }
});
