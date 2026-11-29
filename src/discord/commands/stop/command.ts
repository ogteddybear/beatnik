import { getSession } from "@/core/manager";
import { noQueueReply } from "@/discord/messaging";

import type { CommandExecuter } from "..";

export const execute: CommandExecuter = async (interaction) => {
  const guildId = interaction.guildId;
  if (!guildId) return;

  const session = getSession(guildId);
  if (!session) {
    await interaction.reply(noQueueReply);
    return;
  }

  await session.player.stop(interaction.user.id, interaction.user.username, "user", {
    source: "command",
    command: interaction.commandName,
  });
  await interaction.reply("Stopping and removing queue.");
};
