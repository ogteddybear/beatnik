import { errorMetadata, eventText } from "@/core/event-metadata";
import {
  type ChatInputCommandInteraction,
  DiscordAPIError,
  type Message,
  type MessageEditOptions,
} from "discord.js";

const channelReplies = new WeakMap<ChatInputCommandInteraction, Message>();
const expiredReplies = new WeakSet<ChatInputCommandInteraction>();

export function isExpiredInteraction(error: unknown): boolean {
  return error instanceof DiscordAPIError && [10015, 10062, 50027].includes(Number(error.code));
}

export async function recordCommandError(
  interaction: Pick<ChatInputCommandInteraction, "commandName" | "guildId" | "user">,
  error: unknown,
  context: { trackTitle?: string; stage?: string } = {},
  action = interaction.commandName,
) {
  const { errorClass, errorMessage: message } = errorMetadata(error);
  // Never print DiscordAPIError objects: their request URL can contain a webhook token.
  const apiError = error instanceof DiscordAPIError;
  const errorMessage =
    apiError && "message" in error.rawError ? eventText(error.rawError.message, 500) : message;
  const code = apiError ? error.code : undefined;
  console.error(
    `/${interaction.commandName}: ${errorClass}${code === undefined ? "" : ` [${code}]`}: ${errorMessage}`,
  );
  if (!interaction.guildId) return;
  try {
    const { logEvent } = await import("@/core/db/guild-events");
    logEvent({
      guildId: interaction.guildId,
      userId: interaction.user.id,
      username: interaction.user.username,
      eventType: "command_error",
      action,
      trackName: context.trackTitle,
      metadata: { command: interaction.commandName, errorClass, errorMessage, code, ...context },
    });
  } catch {
    console.error("Unable to record command error event.");
  }
}

export async function startChannelReply(interaction: ChatInputCommandInteraction, content: string) {
  await interaction.deferReply();
  const message = await interaction.editReply({ content, allowedMentions: { parse: [] } });
  channelReplies.set(interaction, message);
}

export async function editCommandReply(
  interaction: ChatInputCommandInteraction,
  options: string | MessageEditOptions,
) {
  const message = channelReplies.get(interaction);
  if (!message && expiredReplies.has(interaction)) return;
  try {
    if (message) await message.edit(options);
    else await interaction.editReply(options);
  } catch (error) {
    if (!(error instanceof DiscordAPIError)) throw error;
    if (!message && isExpiredInteraction(error)) expiredReplies.add(interaction);
    await recordCommandError(interaction, error);
  }
}
