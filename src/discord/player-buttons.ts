import { getSession } from "@/core/manager";
import type { CorePlayer } from "@/core/player";
import { type PlayerControlCommand, type PlayerControlSession, runPlayerControl } from "@/core/player-controls";
import { type ButtonInteraction, MessageFlags } from "discord.js";

import { isExpiredInteraction } from "./command-reply";
import { getVoiceSession } from "./manager";

export interface VoiceControlSession extends PlayerControlSession {
  player: CorePlayer;
  voice: PlayerControlSession["voice"] & {
    channelId: string;
    isCurrentMessage(id: string): boolean;
  };
}
export function getPlayerControlSession(guildId: string): VoiceControlSession | undefined {
  const session = getSession(guildId);
  const voice = getVoiceSession(guildId);
  return session && voice ? { player: session.player, voice } : undefined;
}

export async function handlePlayerButton(
  interaction: ButtonInteraction,
  lookup = getPlayerControlSession,
): Promise<void> {
  if (!/^player:(pause|skip|loop|stop)$/.test(interaction.customId)) return;
  const session = interaction.guildId ? lookup(interaction.guildId) : undefined;
  if (
    !interaction.guild ||
    !session ||
    interaction.message.author.id !== interaction.client.user.id ||
    !session.voice.isCurrentMessage(interaction.message.id)
  ) {
    await interaction.reply({
      content: "This player control is no longer active.",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  try {
    const member = await interaction.guild.members.fetch(interaction.user.id);
    const botChannel = interaction.guild.members.me?.voice.channelId;
    if (
      member.voice.channelId !== session.voice.channelId ||
      (botChannel && member.voice.channelId !== botChannel)
    ) {
      await interaction.editReply("Join Sashimi’s voice channel to use these controls.");
      return;
    }
    const buildCommand = (): PlayerControlCommand => {
      switch (interaction.customId) {
        case "player:stop":
          return {
            action: "stop",
            reason: "user",
            origin: { source: "command", command: interaction.customId },
          };
        case "player:pause":
          return { action: session.player.isPaused ? "resume" : "pause" };
        case "player:skip":
          return {
            action: "skip",
            origin: { source: "command", command: interaction.customId },
          };
        case "player:loop":
          return { action: "loop" };
        default:
          throw new Error(`Unsupported player button: ${interaction.customId}`);
      }
    };
    const result = await runPlayerControl(
      session,
      { userId: interaction.user.id, username: interaction.user.username },
      buildCommand,
      (command) => {
        const { player, voice } = session;
        if (
          !voice.isCurrentMessage(interaction.message.id) ||
          (!player.isPlaying && !(player.isLive && command.action === "stop"))
        ) {
          return {
            status: "loading",
            message: "The player is changing tracks. Please try again.",
          };
        }
      },
    );
    if (result.status !== "ok") {
      await interaction.editReply(result.message);
      return;
    }
    switch (result.action) {
      case "stop":
        await interaction.editReply("Stopped.");
        break;
      case "pause":
      case "resume":
        await interaction.editReply(
          result.changed
            ? session.player.isPaused
              ? "Paused."
              : "Resumed."
            : "Playback could not be paused or resumed.",
        );
        break;
      case "skip":
        await interaction.editReply("Skipped.");
        break;
      case "loop":
        await interaction.editReply(`Loop: ${result.loopMode}.`);
        break;
    }
  } catch (error) {
    const actor = { userId: interaction.user.id, username: interaction.user.username };
    const origin = { source: "command", command: interaction.customId } as const;
    session.player.recordPlaybackError(
      "control",
      error,
      session.player.queue.nowPlaying,
      origin,
      actor,
    );
    if (isExpiredInteraction(error)) return;
    try {
      await interaction.editReply("The player control could not be applied. Please try again.");
    } catch (replyError) {
      session.player.recordPlaybackError(
        "control_reply",
        replyError,
        session.player.queue.nowPlaying,
        origin,
        actor,
      );
    }
  }
}
