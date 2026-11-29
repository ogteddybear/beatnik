import { spotifyUsers } from "@/core/db/spotify-users";
import { editCommandReply, startChannelReply } from "@/discord/command-reply";
import type { CommandExecuter } from "@/discord/commands";
import { enqueueAndPlay } from "@/discord/playback";
import { SpotifyPlaylistUnavailableError } from "@/providers/spotify/errors";

export const execute: CommandExecuter = async (interaction) => {
  await startChannelReply(interaction, "Finding tracks...");
  const query = interaction.options.getString("query", true);
  try {
    await enqueueAndPlay(interaction, [query], {
      shuffle: interaction.options.getBoolean("shuffle") ?? false,
      playNext: interaction.options.getBoolean("next") ?? false,
    });
  } catch (error) {
    if (
      error instanceof SpotifyPlaylistUnavailableError &&
      !spotifyUsers.summary(interaction.user.id).linked
    ) {
      await editCommandReply(
        interaction,
        "This Spotify playlist may be private. Run /spotify link to authorize your account, then try again.",
      );
      return;
    }
    throw error;
  }
};
