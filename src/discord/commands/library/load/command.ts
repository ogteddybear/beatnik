import { logEvent } from "@/core/db/guild-events";
import { playlists } from "@/core/db/playlist";
import { tracks } from "@/core/db/track";
import { userPlaylists } from "@/core/db/user-playlists";
import {
  type LibrarySource,
  libraryPlaylistSource,
  libraryTrackMetadata,
} from "@/core/event-metadata";
import { editCommandReply, startChannelReply } from "@/discord/command-reply";
import type { AutocompleteHandler, CommandExecuter } from "@/discord/commands";
import { enqueueAndPlay } from "@/discord/playback";
import { enqueueTracksAndPlay } from "@/discord/playback";
import type { ProviderTrack } from "@/providers";
import { log } from "@/shared";
import { escapeMarkdown, MessageFlags } from "discord.js";

export const autocomplete: AutocompleteHandler = async (interaction) => {
  const focusedValue = interaction.options.getFocused(true);
  if (focusedValue.name === "name") {
    await interaction.respond(
      userPlaylists
        .listSummaries(interaction.user.id)
        .filter((playlist) =>
          playlist.name.toLowerCase().includes(String(focusedValue.value).toLowerCase()),
        )
        .slice(0, 25)
        .map((playlist) => ({ name: playlist.name, value: playlist.name })),
    );
    return;
  }
  if (focusedValue.name === "playlist") {
    const savedPlaylists = interaction.guildId ? playlists.all(interaction.guildId) : [];
    const input = String(focusedValue.value).trim();
    const query = input.toLowerCase();
    const match = interaction.guildId && input
      ? playlists.findForLoad(interaction.guildId, input)
      : undefined;
    await interaction.respond(
      [
        ...userPlaylists.listSummaries(interaction.user.id)
          .filter((entry) => entry.name.toLowerCase().includes(query))
          .slice(0, query ? 25 : 10)
          .map((entry) => ({ name: `Personal · ${entry.name}`.slice(0, 100), value: `personal:${entry.id}` })),
        ...savedPlaylists
        .filter((entry) =>
          entry.int_id === match?.int_id || entry.title.toLowerCase().includes(query) ||
          entry.url.toLowerCase().includes(query),
        )
          .map((entry) => ({
            name: entry.guild_id === "global"
              ? `Global · ${entry.title}`.slice(0, 100)
              : entry.title.slice(0, 100),
            value: String(entry.int_id),
          })),
      ].slice(0, 25),
    );
  } else if (focusedValue.name === "track") {
    const allTracks = interaction.guildId ? tracks.all(interaction.guildId) : [];
    const choices = allTracks.map((t) => ({
      name: `${t.title} (${t.channelName})`.slice(0, 100),
      value: t.int_id,
    }));
    await interaction.respond(
      choices
        .filter((c) => c.name.toLocaleUpperCase().includes(focusedValue.value.toLocaleUpperCase()))
        .slice(0, 25),
    );
  }
};

export const execute: CommandExecuter = async (interaction) => {
  const guildId = interaction.guildId;
  if (!guildId) return;
  const subcommand = interaction.options.getSubcommand();
  if (subcommand === "browse") {
    const page = interaction.options.getInteger("page") ?? 1;
    const size = 5;
    const entries = playlists.all(guildId, size + 1, (page - 1) * size);
    const personal = userPlaylists.listSummaries(interaction.user.id, size + 1, (page - 1) * size);
    const names = entries.slice(0, size).map((entry) => {
      const label = entry.guild_id === "global" ? " (global)" : "";
      return `• ${escapeMarkdown(entry.title.slice(0, 65))}${label}`;
    });
    const personalNames = personal.slice(0, size).map((entry) => `• ${escapeMarkdown(entry.name.slice(0, 65))}`);
    const next = entries.length > size || personal.length > size
      ? ` · Next: \`/load browse page:${page + 1}\`` : "";
    await interaction.reply({
      content: `**Saved playlists · Page ${page}**${next}\n\n**Your personal playlists** (\`/load custom\`)\n${personalNames.join("\n") || "None on this page."}\n\n**Server and global playlists**\n${names.join("\n") || "None on this page."}`,
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
    return;
  }
  await startChannelReply(interaction, "Loading from the library...");

  const playNext = interaction.options.getBoolean("next") ?? false;
  let isShuffle = interaction.options.getBoolean("shuffle") ?? false;
  let providerId: string | undefined;
  let source: LibrarySource = subcommand === "track" ? "single_track" : "playlist";
  const onQueued = (queued: ProviderTrack[]) => {
    if (!queued.length) return;
    try {
      logEvent({
        guildId,
        userId: interaction.user.id,
        username: interaction.user.username,
        eventType: "library",
        action: "load",
        metadata: libraryTrackMetadata(queued, source, providerId),
      });
    } catch {
      console.error("Unable to record library load event.");
    }
  };
  if (subcommand === "custom") {
    const playlist = userPlaylists.byName(
      interaction.user.id,
      interaction.options.getString("name", true),
    );
    if (!playlist?.tracks.length) {
      await editCommandReply(interaction, "No non-empty custom playlist found with that name.");
      return;
    }
    await enqueueTracksAndPlay(interaction, playlist.tracks, {
      shuffle: isShuffle,
      playNext,
      onQueued,
    });
    return;
  }

  const queryUrls: string[] = [];

  if (subcommand === "all") {
    const allPlaylistIds = playlists.all(guildId).map((pl) => pl.int_id);
    allPlaylistIds.forEach((int_id) => {
      const playlist = playlists.getInfo(guildId, int_id);
      if (playlist?.url) queryUrls.push(playlist.url);
    });
    isShuffle = true;
  }

  if (subcommand === "playlist") {
    const input = String(interaction.options.get("playlist", true).value).trim();
    const personalId = /^personal:(\d+)$/.exec(input)?.[1];
    if (personalId) {
      const playlist = userPlaylists.get(interaction.user.id, Number(personalId));
      if (!playlist?.tracks.length) {
        await editCommandReply(interaction, "No non-empty personal playlist found.");
        return;
      }
      await enqueueTracksAndPlay(interaction, playlist.tracks, { shuffle: isShuffle, playNext, onQueued });
      return;
    }
    const playlist = playlists.findForLoad(guildId, input);
    log({
      component: "DISCORD",
      name: "LIBRARY",
      level: playlist ? "INFO" : "WARN",
      message: `Library playlist_load guild=${guildId} requested=${/^\d{1,16}$/.test(input) ? input : "title_or_url"} resolved=${playlist?.int_id ?? "none"}`,
    });
    if (!playlist) {
      await editCommandReply(
        interaction,
        "That playlist isn’t saved in this server. Select it again from `/load playlist`, or use `/load browse` to see what’s available.",
      );
      return;
    }
    providerId = playlist.providerId;
    source = libraryPlaylistSource(playlist.url);
    const savedTracks = tracks.inPlaylist(playlist.int_id);
    if (!savedTracks.length) {
      await editCommandReply(interaction, "This saved playlist has no tracks.");
      return;
    }
    await enqueueTracksAndPlay(interaction, savedTracks, { shuffle: isShuffle, playNext, onQueued });
    return;
  }

  if (subcommand === "track") {
    const trackIntId = interaction.options.getInteger("track", true);
    const track = tracks.findLibrary(guildId, trackIntId);
    if (!track) {
      await editCommandReply(interaction, "No track found.");
      return;
    }
    queryUrls.push(track.url);
    providerId = track.providerId;
  }

  await enqueueAndPlay(interaction, [...new Set(queryUrls)], { shuffle: isShuffle, playNext, onQueued });
};
