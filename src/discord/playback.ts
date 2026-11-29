import { getOrCreateSession } from "@/core/manager";
import { createDebouncedProgress } from "@/discord/download-progress";
import { getOrCreateVoiceSession } from "@/discord/manager";
import { getAddedToQueueMessage, requireVoiceChannel } from "@/discord/messaging";
import type { ProviderTrack } from "@/providers";
import type { ChatInputCommandInteraction } from "discord.js";

export async function enqueueAndPlay(
  interaction: ChatInputCommandInteraction,
  queries: string[],
  options: { shuffle?: boolean; playNext?: boolean } = {},
) {
  const guildId = interaction.guildId;
  if (!guildId) return;

  const voiceChannel = await requireVoiceChannel(interaction);
  if (!voiceChannel) return;

  const { shuffle = false, playNext = false } = options;
  const { player } = getOrCreateSession(guildId);
  getOrCreateVoiceSession(voiceChannel, interaction.channel, player, {
    userId: interaction.user.id,
    username: interaction.user.username,
  });

  const allTracksQueued = [];

  for (const query of queries) {
    const tracks = await player.enqueue(
      query,
      interaction.user.id,
      shuffle,
      playNext,
      interaction.user.username,
    );
    allTracksQueued.push(...tracks);
  }

  if (options.shuffle) {
    player.queue.shuffle();
  }

  // interaction is already deferred
  await interaction.editReply({
    content: getAddedToQueueMessage(allTracksQueued, player.isPlaying, playNext, shuffle),
  });

  if (!player.isPlaying) {
    await player.play();
  }
}

export function createDownloadProgressHandler(interaction: ChatInputCommandInteraction) {
  const progress = createDebouncedProgress(interaction);
  return async function (_track: ProviderTrack, index: number, total: number) {
    if (index % 5 === 0 || index === total)
      await progress(`Downloaded ${index}/${total} tracks...`);
  };
}

export async function enqueueTracksAndPlay(
  interaction: ChatInputCommandInteraction,
  tracks: ProviderTrack[],
  options: { shuffle?: boolean; playNext?: boolean } = {},
) {
  if (!interaction.guildId) return;
  const voiceChannel = await requireVoiceChannel(interaction);
  if (!voiceChannel) return;
  const { player } = getOrCreateSession(interaction.guildId);
  getOrCreateVoiceSession(voiceChannel, interaction.channel, player, {
    userId: interaction.user.id,
    username: interaction.user.username,
  });
  const queued = player.enqueueTracks(
    tracks,
    interaction.user.id,
    options.shuffle,
    options.playNext,
    interaction.user.username,
  );
  await interaction.editReply({
    content: getAddedToQueueMessage(
      queued,
      player.isPlaying,
      options.playNext ?? false,
      options.shuffle ?? false,
    ),
  });
  if (!player.isPlaying) await player.play();
}
