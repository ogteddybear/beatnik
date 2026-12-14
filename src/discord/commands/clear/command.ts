import { runPlayerControl } from "@/core/player-controls";
import { editCommandReply } from "@/discord/command-reply";
import { requireDjOrSameVoiceChannel } from "@/discord/messaging";
import { getPlayerControlSession } from "@/discord/player-buttons";
import type { ChatInputCommandInteraction } from "discord.js";

import type { CommandExecuter } from "..";

export async function clearWithInteraction(
  interaction: ChatInputCommandInteraction,
  lookup = getPlayerControlSession,
) {
  if (!interaction.guildId) return;
  await interaction.deferReply();
  const session = lookup(interaction.guildId);
  if (
    !(await requireDjOrSameVoiceChannel(
      interaction,
      "clear upcoming tracks",
      session?.voice.channelId,
    ))
  )
    return;
  if (!session) {
    await editCommandReply(interaction, "There is no active queue.");
    return;
  }
  const result = await runPlayerControl(
    session,
    { userId: interaction.user.id, username: interaction.user.username },
    { action: "clear" },
  );
  await editCommandReply(
    interaction,
    result.status === "ok"
      ? `Removed ${result.count ?? 0} upcoming tracks. The current track will keep playing.`
      : result.message,
  );
}

export const execute: CommandExecuter = async (interaction) => {
  await clearWithInteraction(interaction);
};
