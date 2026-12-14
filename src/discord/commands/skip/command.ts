import { getSession } from "@/core/manager";
import { recordCommandError } from "@/discord/command-reply";
import { noQueueReply, requireSameVoiceChannel } from "@/discord/messaging";
import { MessageFlags } from "discord.js";

import type { CommandExecuter } from "..";

export const execute: CommandExecuter = async (interaction) => {
  const guildId = interaction.guildId;
  const skipIndex = interaction.options.getInteger("track", false);
  if (!guildId) return;
  const session = getSession(guildId);
  if (!session) {
    await interaction.reply(noQueueReply);
    return;
  }
  if (!(await requireSameVoiceChannel(interaction, "skip tracks"))) return;
  const { queue, player } = session;
  const currentSongTitle = queue?.nowPlaying?.title ?? "unknown";
  const origin = { source: "command", command: interaction.commandName } as const;
  const onError = (error: unknown) =>
    recordCommandError(interaction, error, { trackTitle: queue.nowPlaying?.title });

  if (skipIndex !== null) {
    if (skipIndex >= 1 && skipIndex <= queue.tracks.length) {
      void player
        .skip(interaction.user.id, skipIndex - 1, interaction.user.username, origin)
        .catch(onError);
    } else {
      await interaction.reply({
        content: "Invalid track number.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
  } else {
    void player
      .skip(interaction.user.id, undefined, interaction.user.username, origin)
      .catch(onError);
  }
  await interaction.reply({
    content: `Skipping \`${currentSongTitle}\`...`,
    flags: MessageFlags.Ephemeral,
  });
};
