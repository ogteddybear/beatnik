import { runPlayerControl } from "@/core/player-controls";
import { editCommandReply } from "@/discord/command-reply";
import { noQueueReply, requireSameVoiceChannel } from "@/discord/messaging";
import { getPlayerControlSession } from "@/discord/player-buttons";
import type { ChatInputCommandInteraction } from "discord.js";

import type { CommandExecuter } from "..";

export async function stopWithInteraction(
  interaction: ChatInputCommandInteraction,
  lookup = getPlayerControlSession,
) {
  const guildId = interaction.guildId;
  if (!guildId) return;
  await interaction.deferReply();
  const session = lookup(guildId);
  if (!(await requireSameVoiceChannel(interaction, "stop playback", session?.voice.channelId)))
    return;
  if (!session) {
    await editCommandReply(interaction, noQueueReply.content ?? "There is no active queue.");
    return;
  }
  const result = await runPlayerControl(
    session,
    { userId: interaction.user.id, username: interaction.user.username },
    {
      action: "stop",
      reason: "user",
      origin: { source: "command", command: interaction.commandName },
    },
  );
  await editCommandReply(
    interaction,
    result.status === "ok" ? "Stopping and removing queue." : result.message,
  );
}

export const execute: CommandExecuter = async (interaction) => {
  await stopWithInteraction(interaction);
};
