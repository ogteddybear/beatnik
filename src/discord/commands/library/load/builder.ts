import { SlashCommandBuilder } from "discord.js";

export const builder = new SlashCommandBuilder()
  .setName("load")
  .setDescription("Load music from your library.")
  .addSubcommand((sc) =>
    sc.setName("browse").setDescription("Browse this server's saved and global playlists.")
      .addIntegerOption((option) =>
        option.setName("page").setDescription("Page number.").setMinValue(1).setMaxValue(100_000),
      ),
  )
  .addSubcommand((sc) =>
    sc
      .setName("custom")
      .setDescription("Load one of your web playlists.")
      .addStringOption((option) =>
        option
          .setName("name")
          .setDescription("Your custom playlist name.")
          .setRequired(true)
          .setAutocomplete(true),
      )
      .addBooleanOption((option) =>
        option.setName("next").setDescription("Insert after the current track."),
      )
      .addBooleanOption((option) =>
        option.setName("shuffle").setDescription("Shuffle before queuing."),
      ),
  )
  .addSubcommand((sc) =>
    sc
      .setName("playlist")
      .setDescription("Load a saved playlist.")
      .addStringOption((option) =>
        option
          .setName("playlist")
          .setDescription("Select a saved playlist, or enter its title or URL.")
          .setRequired(true)
          .setAutocomplete(true),
      )
      .addBooleanOption((option) =>
        option
          .setName("next")
          .setDescription("Play this playlist next, instead of adding it to the end of the queue.")
          .setRequired(false),
      )
      .addBooleanOption((option) =>
        option
          .setName("shuffle")
          .setDescription("Shuffle the playlist before adding to the queue.")
          .setRequired(false),
      ),
  )
  .addSubcommand((sc) =>
    sc
      .setName("track")
      .setDescription("Load a saved track.")
      .addIntegerOption((option) =>
        option
          .setName("track")
          .setDescription("The saved track.")
          .setRequired(true)
          .setAutocomplete(true),
      ),
  )
  .addSubcommand((sc) => sc.setName("all").setDescription("Load and shuffle all playlists."));
