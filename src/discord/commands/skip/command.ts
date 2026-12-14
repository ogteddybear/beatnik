import { runPlayerControl } from "@/core/player-controls";
import { editCommandReply, recordCommandError } from "@/discord/command-reply";
import { noQueueReply, requireSameVoiceChannel } from "@/discord/messaging";
import { getPlayerControlSession } from "@/discord/player-buttons";
import { type ChatInputCommandInteraction, MessageFlags } from "discord.js";

import type { CommandExecuter } from "..";

export async function skipWithInteraction(
  interaction: ChatInputCommandInteraction,
  skipIndex: number | null,
  lookup = getPlayerControlSession,
) {
  const guildId = interaction.guildId;
  if (!guildId) return;
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const session = lookup(guildId);
  if (!(await requireSameVoiceChannel(interaction, "skip tracks", session?.voice.channelId))) return;
  if (!session) {
    await editCommandReply(interaction, noQueueReply.content ?? "There is no active queue.");
    return;
  }
  const currentSongTitle = session.player.queue.nowPlaying?.title ?? "unknown";
  try {
    const result = await runPlayerControl(
      session,
      { userId: interaction.user.id, username: interaction.user.username },
      {
        action: "skip",
        index: skipIndex !== null ? skipIndex - 1 : undefined,
        origin: { source: "command", command: interaction.commandName },
      },
    );
    await editCommandReply(
      interaction,
      result.status === "ok" ? `Skipping \`${currentSongTitle}\`...` : result.message,
    );
  } catch (error) {
    await recordCommandError(interaction, error, { trackTitle: session.player.queue.nowPlaying?.title });
  }
}

export const execute: CommandExecuter = async (interaction) => {
  await skipWithInteraction(interaction, interaction.options.getInteger("track", false));
};
