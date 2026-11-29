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

export const autocomplete: AutocompleteHandler = async (interaction) => {
  const focusedValue = interaction.options.getFocused(true);
  if (focusedValue.name === "name") {
    await interaction.respond(
      userPlaylists
        .list(interaction.user.id)
        .filter((playlist) =>
          playlist.name.toLowerCase().includes(String(focusedValue.value).toLowerCase()),
        )
        .slice(0, 25)
        .map((playlist) => ({ name: playlist.name, value: playlist.name })),
    );
    return;
  }
  if (focusedValue.name === "playlist") {
    const savedPlaylists = playlists.all();
    const choices = savedPlaylists.map((sp) => ({
      name: sp.title,
      value: sp.int_id,
    }));
    await interaction.respond(
      choices
        .filter((c) => c.name.toLocaleUpperCase().includes(focusedValue.value.toLocaleUpperCase()))
        .slice(0, 25),
    );
  } else if (focusedValue.name === "track") {
    const allTracks = tracks.all();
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
  await startChannelReply(interaction, "Loading from the library...");

  const subcommand = interaction.options.getSubcommand();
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
    const allPlaylistIds = playlists.all().map((pl) => pl.int_id);
    allPlaylistIds.forEach((int_id) => {
      const playlist = playlists.getInfo(int_id);
      if (playlist?.url) queryUrls.push(playlist.url);
    });
    isShuffle = true;
  }

  if (subcommand === "playlist") {
    const playlistIntId = interaction.options.getInteger("playlist", true);
    const playlist = playlists.getInfo(playlistIntId);
    if (!playlist) {
      await editCommandReply(interaction, "No playlist found.");
      return;
    }
    queryUrls.push(playlist.url);
    providerId = playlist.providerId;
    source = libraryPlaylistSource(playlist.url);
  }

  if (subcommand === "track") {
    const trackIntId = interaction.options.getInteger("track", true);
    const track = tracks.getInternal(trackIntId);
    if (!track) {
      await editCommandReply(interaction, "No track found.");
      return;
    }
    queryUrls.push(track.url);
    providerId = track.providerId;
  }

  await enqueueAndPlay(interaction, queryUrls, { shuffle: isShuffle, playNext, onQueued });
};
