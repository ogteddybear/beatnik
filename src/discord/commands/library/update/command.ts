import { updatePlaylistInLibrary } from "@/core/cache/operations";
import { logEvent } from "@/core/db/guild-events";
import { playlists } from "@/core/db/playlist";
import { startChannelReply } from "@/discord/command-reply";
import type { AutocompleteHandler, CommandExecuter } from "@/discord/commands";
import { createDebouncedProgress } from "@/discord/download-progress";
import type { ChatInputCommandInteraction } from "discord.js";

export async function updatePlaylistWithInteraction(
  playlistIntId: number,
  interaction: ChatInputCommandInteraction,
) {
  const guildId = interaction.guildId;
  if (!guildId) return;
  const progress = createDebouncedProgress(interaction);
  const update = await updatePlaylistInLibrary(
    guildId,
    playlistIntId,
    (track, index, total) =>
      progress(`Downloading track ${index}/${total}: ${track.title.slice(0, 200)}…`),
    { userId: interaction.user.id, username: interaction.user.username },
  ).catch(async (error) => {
    await progress("Playlist update failed.", true);
    throw error;
  });
  if (!update || !update.operation) {
    await progress("Something went wrong.", true);
  } else {
    if (update.operation.completed > 0) {
      try {
        logEvent({
          guildId,
          userId: interaction.user.id,
          username: interaction.user.username,
          eventType: "library",
          action: "update",
          metadata: {
            playlistId: update.playlistData.id,
            count: update.operation.completed,
          },
        });
      } catch (error) {
        console.error("Unable to record library event:", error);
      }
    }
    await progress(
      `Updated ${update.operation.completed} tracks (${update.operation.errors} errors) in \`${update.playlistData.title}\``,
      true,
    );
  }
}

export const autocomplete: AutocompleteHandler = async (interaction) => {
  const focusedValue = interaction.options.getFocused();
  const savedPlaylists = interaction.guildId
    ? playlists.all(interaction.guildId).filter((playlist) => playlist.guild_id === interaction.guildId)
    : [];
  const choices = savedPlaylists.map((sp) => ({
    name: sp.title,
    value: sp.int_id,
  }));
  await interaction.respond(
    choices
      .filter((c) => c.name.toLocaleUpperCase().includes(focusedValue.toLocaleUpperCase()))
      .slice(0, 25),
  );
};

export const execute: CommandExecuter = async (interaction) => {
  const guildId = interaction.guildId;
  if (!guildId) return;

  const subcommand = interaction.options.getSubcommand();

  const playlistIntIds = [];

  if (subcommand === "playlist") {
    playlistIntIds.push(interaction.options.getInteger("playlist", true));
  }

  if (subcommand === "all") {
    const allPlaylists = playlists
      .all(guildId)
      .filter((playlist) => playlist.guild_id === guildId && Boolean(playlist.url.trim()));
    playlistIntIds.push(...allPlaylists.map((pl) => pl.int_id));
  }
  await startChannelReply(interaction, `Updating ${playlistIntIds.length} playlist(s)...`);

  for (const playlistIntId of playlistIntIds) {
    await updatePlaylistWithInteraction(playlistIntId, interaction);
  }
};
