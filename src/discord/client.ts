import { config } from "@/core/config";
import { logEvent } from "@/core/db/guild-events";
import { eventText } from "@/core/event-metadata";
import { getSession } from "@/core/manager";
import { log } from "@/shared";
import { generateDependencyReport } from "@discordjs/voice";
import type { CommandInteractionOption, Interaction, VoiceState } from "discord.js";
import { Client, Events, GatewayIntentBits, MessageFlags } from "discord.js";

import { editCommandReply, isExpiredInteraction, recordCommandError } from "./command-reply";
import { commandList } from "./commands";
import { deployCommands } from "./commands/deploy-commands";
import { welcomeGuild } from "./onboarding";
import { handlePlayerButton } from "./player-buttons";
import { startPresenceLifecycle } from "./presence";

interface CommandArguments {
  [name: string]: string | number | boolean | CommandArguments;
}

function commandArguments(options: readonly CommandInteractionOption[]): CommandArguments {
  return Object.fromEntries(
    options.map(({ name, options, value }) => [
      name,
      typeof value === "string"
        ? eventText(value, 200)
        : (value ?? commandArguments(options ?? [])),
    ]),
  );
}

export async function handleInteraction(interaction: Interaction) {
  if (interaction.isButton()) {
    try {
      await handlePlayerButton(interaction);
    } catch {
      console.warn("Unable to acknowledge the player button.");
    }
    return;
  }
  if (interaction.isAutocomplete()) {
    const command = commandList[interaction.commandName];
    if (!command?.autocomplete) return;
    try {
      await command.autocomplete(interaction);
    } catch (error) {
      await recordCommandError(interaction, error, {}, "autocomplete");
    }
  }

  if (interaction.isChatInputCommand()) {
    const command = commandList[interaction.commandName];
    if (!command) return;
    log({
      component: "DISCORD",
      name: interaction.guildId ?? "No guild",
      username: interaction.user.username,
      message: `Ran ${interaction.commandName}`,
    });
    if (interaction.guildId) {
      try {
        logEvent({
          guildId: interaction.guildId,
          userId: interaction.user.id,
          username: interaction.user.username,
          eventType: "command",
          action: interaction.commandName,
          metadata: { arguments: commandArguments(interaction.options.data) },
        });
      } catch (logError) {
        console.error("Unable to record command event:", logError);
      }
    }
    try {
      await command.execute(interaction);
    } catch (err) {
      await recordCommandError(interaction, err);
      if (isExpiredInteraction(err)) return;
      const content = "Something went wrong while running this command. Please try again.";
      try {
        if (interaction.deferred || interaction.replied) {
          await editCommandReply(interaction, { content });
        } else {
          await interaction.reply({ content, flags: MessageFlags.Ephemeral });
        }
      } catch (replyError) {
        await recordCommandError(interaction, replyError);
      }
    }
  }
}

export async function handleVoiceStateUpdate(oldState: VoiceState, newState: VoiceState) {
  if (
    oldState.id === oldState.client.user.id &&
    oldState.channelId &&
    oldState.channelId !== newState.channelId
  ) {
    try {
      await getSession(oldState.guild.id)?.player.stop();
    } catch {
      console.warn("Unable to clean up a departed voice session.");
    }
    return;
  }
  if (
    oldState.channel?.members.size === 1 &&
    oldState.channel.members.has(oldState.client.user.id)
  ) {
    try {
      const session = getSession(oldState.guild.id);
      await session?.player.stop();
    } catch (err) {
      console.error(err);
    }
  }
}

export async function startDiscord() {
  log({
    component: "DISCORD",
    name: "CLIENT",
    message: "Initializing Discord client, printing dependencies:",
  });
  console.log(generateDependencyReport());
  await deployCommands();

  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
  });
  client.on(Events.Error, (error) => console.error(`Discord client error: ${error.name}`));

  client.on(Events.ClientReady, async () => {
    startPresenceLifecycle(client);
    log({ component: "DISCORD", name: "CLIENT", message: "Discord client is ready!" });
  });

  client.on(Events.InteractionCreate, handleInteraction);
  client.on(Events.GuildCreate, welcomeGuild);
  client.on(Events.VoiceStateUpdate, handleVoiceStateUpdate);

  await client.login(config.discord.token);
  return client;
}
