import { config } from "@/core/config";
import { playlists } from "@/core/db/playlist";
import { editCommandReply } from "@/discord/command-reply";
import { requireVoiceChannel } from "@/discord/messaging";
import { enqueueAndPlay } from "@/discord/playback";
import { MessageFlags } from "discord.js";

import type { CommandExecuter } from "../..";
import { updatePlaylistWithInteraction } from "../../library/update/command";

export const execute: CommandExecuter = async (interaction) => {
  if (interaction.user.id !== config.discord.coachUserId) {
    await interaction.reply({
      flags: MessageFlags.Ephemeral,
      content: "You are not The Coach :sunglasses: - sorry bud!",
    });
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const voiceChannel = await requireVoiceChannel(interaction);
  const guildId = interaction.guildId;
  if (!voiceChannel || !guildId) return;

  // update all playlists
  const allPlaylists = playlists.all(guildId);
  const allPlaylistIds = allPlaylists.filter((pl) => pl.guild_id === guildId).map((pl) => pl.int_id);
  await editCommandReply(interaction, `Updating all playlists (${allPlaylistIds.length} total)...`);

  for (const playlistIntId of allPlaylistIds) {
    await updatePlaylistWithInteraction(playlistIntId, interaction);
  }

  // queue all playlists
  const queryUrls: string[] = [];

  allPlaylists.forEach(({ int_id }) => {
    const playlist = playlists.getInfo(guildId, int_id);
    if (playlist?.url) queryUrls.push(playlist.url);
  });

  await enqueueAndPlay(interaction, queryUrls, { shuffle: true, playNext: false });

  await editCommandReply(interaction, {
    content: `Updated, queued, and shuffled all playlists. Enjoy the tunes, Coach!`,
  });
};
