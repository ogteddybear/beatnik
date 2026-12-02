import { deletePlaylistFromLibrary, deleteTrackFromLibrary } from "@/core/cache/operations";
import { logEvent } from "@/core/db/guild-events";
import { playlists } from "@/core/db/playlist";
import { tracks } from "@/core/db/track";
import { libraryPlaylistSource, libraryTrackMetadata } from "@/core/event-metadata";
import type { AutocompleteHandler, CommandExecuter } from "@/discord/commands";
import { removeQueueWithInteraction } from "@/discord/commands/remove/command";
import { inlineCode } from "discord.js";

export const autocomplete: AutocompleteHandler = async (interaction) => {
  const focusedValue = interaction.options.getFocused(true);
  if (focusedValue.name === "playlist-name") {
    const savedPlaylists = interaction.guildId
      ? playlists.all(interaction.guildId).filter((playlist) => playlist.guild_id === interaction.guildId)
      : [];
    const choices = savedPlaylists.map((sp) => ({
      name: sp.title,
      value: sp.int_id,
    }));
    await interaction.respond(
      choices.filter((c) => c.name.startsWith(focusedValue.value)).slice(0, 25),
    );
  } else if (focusedValue.name === "track-name") {
    const isolatedTracks = tracks.isolated();
    const choices = isolatedTracks.map((t) => ({ name: t.title, value: t.int_id }));
    await interaction.respond(
      choices.filter((c) => c.name.startsWith(focusedValue.value)).slice(0, 25),
    );
  }
};

export const execute: CommandExecuter = async (interaction) => {
  const guildId = interaction.guildId;
  if (!guildId) return;
  const subcommand = interaction.options.getSubcommand();
  if (subcommand === "queue") {
    const trackNumber = interaction.options.getInteger("track", true);
    await removeQueueWithInteraction(interaction, trackNumber);
    return;
  } else if (subcommand === "playlist") {
    const int_id = interaction.options.getInteger("playlist-name", true);
    const operation = await deletePlaylistFromLibrary(guildId, int_id);
    if (operation) {
      try {
        logEvent({
          guildId,
          userId: interaction.user.id,
          username: interaction.user.username,
          eventType: "library",
          action: "remove",
          metadata: {
            libraryRecordId: int_id,
            ...libraryTrackMetadata(
              operation.tracks,
              libraryPlaylistSource(operation.url),
              operation.providerId,
            ),
          },
        });
      } catch (error) {
        console.error("Unable to record library event:", error);
      }
      await interaction.reply({
        content: `${inlineCode(operation.title)} was removed.`,
      });
    } else {
      await interaction.reply("Something went wrong.");
    }

    return;
  } else if (subcommand === "saved-track") {
    const int_id = interaction.options.getInteger("track-name", true);
    const removedTrack = await deleteTrackFromLibrary(guildId, int_id);
    if (removedTrack) {
      try {
        logEvent({
          guildId,
          userId: interaction.user.id,
          username: interaction.user.username,
          trackName: removedTrack.title,
          eventType: "library",
          action: "remove",
          metadata: {
            libraryRecordId: int_id,
            ...libraryTrackMetadata([removedTrack], "single_track"),
          },
        });
      } catch (error) {
        console.error("Unable to record library event:", error);
      }
    }
    await interaction.reply({
      content: removedTrack
        ? `${inlineCode(removedTrack.title)} was removed.`
        : "No saved track found.",
    });
  } else {
    throw new Error("Unknown subcommand");
  }
};
