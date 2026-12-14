import { getSession } from "@/core/manager";
import { requireDjOrSameVoiceChannel } from "@/discord/messaging";

import type { CommandExecuter } from "..";

export const execute: CommandExecuter = async (interaction) => {
  if (!interaction.guildId) return;
  await interaction.deferReply();
  if (!(await requireDjOrSameVoiceChannel(interaction, "clear upcoming tracks"))) return;
  const session = getSession(interaction.guildId);
  if (!session) {
    await interaction.editReply("There is no active queue.");
    return;
  }
  const removed = session.player.clear(interaction.user.id, interaction.user.username);
  await interaction.editReply(
    `Removed ${removed} upcoming tracks. The current track will keep playing.`,
  );
};
