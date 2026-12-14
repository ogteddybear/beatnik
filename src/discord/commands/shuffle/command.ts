import { runPlayerControl } from "@/core/player-controls";
import { editCommandReply } from "@/discord/command-reply";
import { noQueueReply, requireSameVoiceChannel } from "@/discord/messaging";
import { getPlayerControlSession } from "@/discord/player-buttons";
import { type ChatInputCommandInteraction, MessageFlags } from "discord.js";

import type { CommandExecuter } from "..";

export async function shuffleWithInteraction(
  interaction: ChatInputCommandInteraction,
  lookup = getPlayerControlSession,
) {
  const guildId = interaction.guildId;
  if (!guildId) return;
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const session = lookup(guildId);
  if (!(await requireSameVoiceChannel(interaction, "shuffle the queue", session?.voice.channelId)))
    return;
  if (!session) {
    await editCommandReply(interaction, noQueueReply.content ?? "There is no active queue.");
    return;
  }
  const result = await runPlayerControl(
    session,
    { userId: interaction.user.id, username: interaction.user.username },
    {
      action: "shuffle",
      origin: { source: "command", command: interaction.commandName },
    },
  );
  await editCommandReply(
    interaction,
    result.status === "ok" ? "Shuffled the queue!" : result.message,
  );
}

export const execute: CommandExecuter = async (interaction) => {
  await shuffleWithInteraction(interaction);
};
