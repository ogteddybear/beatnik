import { runPlayerControl } from "@/core/player-controls";
import type { CommandExecuter } from "@/discord/commands";
import { requireDjOrSameVoiceChannel } from "@/discord/messaging";
import { getPlayerControlSession } from "@/discord/player-buttons";
import { type ChatInputCommandInteraction, MessageFlags, inlineCode } from "discord.js";

export async function removeQueueWithInteraction(
  interaction: ChatInputCommandInteraction,
  position: number,
  lookup = getPlayerControlSession,
) {
  if (!interaction.guildId) {
    await interaction.reply({ content: "Use /remove in a server.", flags: MessageFlags.Ephemeral });
    return;
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const session = lookup(interaction.guildId);
  const voice = session?.voice;
  if (!(await requireDjOrSameVoiceChannel(interaction, "remove tracks", voice?.channelId))) return;
  if (!session || !voice) {
    await interaction.editReply("There is no active queue.");
    return;
  }
  const result = await runPlayerControl(
    session,
    { userId: interaction.user.id, username: interaction.user.username },
    { action: "remove", position },
  );
  if (result.status !== "ok") {
    await interaction.editReply(result.message);
    return;
  }
  await interaction.editReply(
    result.removed
      ? `Removed ${inlineCode(result.removed.title.slice(0, 200))} from position ${position}.`
      : `Choose a queue position between 1 and ${session.player.queue.tracks.length}.`,
  );
}

export const execute: CommandExecuter = async (interaction) => {
  await removeQueueWithInteraction(interaction, interaction.options.getInteger("position", true));
};
