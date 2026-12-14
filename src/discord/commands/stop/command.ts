import { getSession } from "@/core/manager";
import { noQueueReply, requireSameVoiceChannel } from "@/discord/messaging";

import type { CommandExecuter } from "..";

export const execute: CommandExecuter = async (interaction) => {
  const guildId = interaction.guildId;
  if (!guildId) return;

  const session = getSession(guildId);
  if (!session) {
    await interaction.reply(noQueueReply);
    return;
  }
  if (!(await requireSameVoiceChannel(interaction, "stop playback"))) return;

  await session.player.stop(interaction.user.id, interaction.user.username, "user", {
    source: "command",
    command: interaction.commandName,
  });
  await interaction.reply("Stopping and removing queue.");
};
