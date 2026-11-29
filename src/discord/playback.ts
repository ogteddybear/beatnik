import { getOrCreateSession } from "@/core/manager";
import { editCommandReply } from "@/discord/command-reply";
import { createDebouncedProgress } from "@/discord/download-progress";
import { getOrCreateVoiceSession } from "@/discord/manager";
import { getAddedToQueueMessage, requireVoiceChannel } from "@/discord/messaging";
import type { ProviderTrack } from "@/providers";
import type { ChatInputCommandInteraction } from "discord.js";

interface QueueOptions {
  shuffle?: boolean;
  playNext?: boolean;
  onQueued?: (tracks: ProviderTrack[]) => void;
}

export async function enqueueAndPlay(
  interaction: ChatInputCommandInteraction,
  queries: string[],
  options: QueueOptions = {},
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
      { source: "command", command: interaction.commandName },
    );
    allTracksQueued.push(...tracks);
  }

  if (options.shuffle) {
    player.queue.shuffle();
  }

  options.onQueued?.(allTracksQueued);
  await editCommandReply(interaction, {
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
  options: QueueOptions = {},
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
    { source: "command", command: interaction.commandName },
  );
  options.onQueued?.(queued);
  await editCommandReply(interaction, {
    content: getAddedToQueueMessage(
      queued,
      player.isPlaying,
      options.playNext ?? false,
      options.shuffle ?? false,
    ),
  });
  if (!player.isPlaying) await player.play();
}
