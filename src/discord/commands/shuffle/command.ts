import { getSession } from "@/core/manager";
import { noQueueReply, requireSameVoiceChannel } from "@/discord/messaging";
import { MessageFlags } from "discord.js";

import type { CommandExecuter } from "..";

export const execute: CommandExecuter = async (interaction) => {
  const guildId = interaction.guildId;
  if (!guildId) return;
  const session = getSession(guildId);
  if (!session) {
    await interaction.reply(noQueueReply);
    return;
  }
  if (!(await requireSameVoiceChannel(interaction, "shuffle the queue"))) return;
  session.queue.shuffle();
  await interaction.reply({
    content: "Shuffled the queue!",
    flags: MessageFlags.Ephemeral,
  });
};
