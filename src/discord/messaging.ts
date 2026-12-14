import { getGuildPlayerSettings } from "@/core/db/guild-settings";
import type { QueuedTrack } from "@/core/queue";
import type { ChatInputCommandInteraction, InteractionReplyOptions } from "discord.js";
import { MessageFlags, bold, italic, userMention } from "discord.js";
import { EmbedBuilder } from "discord.js";

import { proxyImageUrl } from "../utils/image-proxy";
import { editCommandReply } from "./command-reply";
import { getVoiceSession } from "./manager";

async function sendControlError(interaction: ChatInputCommandInteraction, content: string) {
  if (interaction.deferred || interaction.replied || typeof interaction.reply !== "function") {
    await editCommandReply(interaction, content);
  } else {
    await interaction.reply({ content, flags: MessageFlags.Ephemeral });
  }
}

function memberHasRole(interaction: ChatInputCommandInteraction, roleId: string): boolean {
  const cached = interaction.guild?.members.cache.get(interaction.user.id);
  if (cached?.roles?.cache) return cached.roles.cache.has(roleId);
  const member = interaction.member;
  if (!member || !("roles" in member)) return false;
  return Array.isArray(member.roles)
    ? member.roles.includes(roleId)
    : member.roles.cache.has(roleId);
}

export async function requireVoiceChannel(interaction: ChatInputCommandInteraction) {
  const requestingUserId = interaction.user.id;
  const requestingMember = interaction.guild?.members.cache.get(requestingUserId);
  if (!requestingMember) throw new Error("No guild member found for this user.");
  const voiceChannel = requestingMember.voice.channel;
  if (!voiceChannel) {
    await sendControlError(interaction, "Please join a voice channel first!");
    return null;
  }
  return voiceChannel;
}

export async function requireSameVoiceChannel(
  interaction: ChatInputCommandInteraction,
  action: string,
  expectedChannelId?: string,
) {
  const channel = await requireVoiceChannel(interaction);
  if (!channel) return null;
  const botChannel =
    interaction.guild?.members.me?.voice.channelId ??
    (interaction.guildId ? getVoiceSession(interaction.guildId)?.channelId : undefined);
  if (
    (expectedChannelId && channel.id !== expectedChannelId) ||
    (botChannel && botChannel !== channel.id)
  ) {
    await sendControlError(interaction, `Join Sashimi’s voice channel to ${action}.`);
    return null;
  }
  return channel;
}

export async function requireDjOrSameVoiceChannel(
  interaction: ChatInputCommandInteraction,
  action: string,
  expectedChannelId?: string,
): Promise<boolean> {
  if (!interaction.guildId) return false;
  const { dj_role_id: djRoleId } = getGuildPlayerSettings(interaction.guildId);
  if (djRoleId) {
    if (memberHasRole(interaction, djRoleId)) return true;
    await sendControlError(interaction, `The configured DJ role is required to ${action}.`);
    return false;
  }
  return Boolean(await requireSameVoiceChannel(interaction, action, expectedChannelId));
}

function getDurationString(seconds: number | null) {
  if (seconds) {
    const hours = Math.floor(seconds / 60 / 60);
    const minutes = Math.floor(seconds / 60) - hours * 60;
    const sec = Math.floor(seconds % 60);
    return `${hours > 0 ? `${hours}:` : ""}${
      minutes > 10 || !hours ? minutes : `0${minutes}`
    }:${sec < 10 ? `0${sec}` : sec}`;
  }
  return "unknown";
}

const baseEmbed = () =>
  new EmbedBuilder().setColor("#0a203b").setTimestamp().setFooter({ text: "sent by Sashimi" });

export function getNowPlayingEmbed(
  track: QueuedTrack,
  currentIndex: number,
  totalQueued: number,
  fromCache: boolean | null = false,
) {
  return baseEmbed()
    .setAuthor({
      name: `Now playing on Sashimi`,
    })
    .setTitle(track.title)
    .setThumbnail(track.thumbnailUrl ? proxyImageUrl(track.thumbnailUrl) : null)
    .setDescription(
      `:cinema: ${italic(track.channelName ?? "unknown")} :hourglass: ${getDurationString(
        track.length,
      )} \n:technologist: ${userMention(track.addedBy)} :cd: ${currentIndex} of ${totalQueued} ${
        fromCache ? ":floppy_disk:" : ":globe_with_meridians:"
      }`,
    )
    .setURL(track.url);
}

export function getQueueListEmbed(
  tracks: QueuedTrack[],
  pageNumber: number,
  totalPages: number,
  currentIndex: number,
) {
  const trackStrings = tracks.map((t, relativeIndex) => {
    const indexOffset = 1 + 10 * (pageNumber - 1);
    const shortTitle: string = t.title.length > 50 ? `${t.title.substring(0, 45)}...` : t.title;
    const absoluteIndex = relativeIndex + indexOffset;
    const isNowPlaying = currentIndex + 1 === absoluteIndex;
    return `${isNowPlaying ? ":sound: " : ""}[${absoluteIndex}]: ${
      isNowPlaying ? bold(shortTitle) : shortTitle
    }
      :cinema: ${italic(
        t.channelName ?? "unknown author",
      )}  :hourglass: ${getDurationString(t.length)}`;
  });
  const fieldText =
    trackStrings.length > 0 ? trackStrings.join("\n\n") : "Nothing is after this track.";
  return baseEmbed()
    .setAuthor({ name: "Current queue for Sashimi" })
    .addFields({
      name: `(Page ${pageNumber} of ${totalPages})`,
      value: fieldText,
    });
}

export function getAddedToQueueMessage(
  tracksAddedToQueue: QueuedTrack[],
  isPlaying: boolean,
  playNext: boolean,
  isShuffle: boolean,
) {
  const count = tracksAddedToQueue.length;
  const location = playNext ? "next in the queue" : "at the end of the queue";
  const action = isShuffle ? "Shuffled" : "Added";
  const startPlaying = !isPlaying ? "Starting playback!" : "";
  const trackInfo =
    count === 1
      ? `${bold(tracksAddedToQueue[0].title)}`
      : `${count} track${count !== 1 ? "s" : ""}`;

  return `${action} ${trackInfo} ${location}. ${startPlaying}`;
}
function ephemeral(content: string): InteractionReplyOptions {
  return { content, flags: MessageFlags.Ephemeral };
}

export const noQueueReply: InteractionReplyOptions = ephemeral(
  "No queue currently exists. Start playing something!",
);

export function drawProgressBar(total: number, current: number, width = 50) {
  const clamped = current >= total ? total : current;
  const EMPTY_CHAR = "░";
  const FILL_CHAR = "█";
  const SPINNER_CHARS = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";

  const spinner = SPINNER_CHARS[current % SPINNER_CHARS.length];

  const fillLength = Math.floor((clamped / total) * width);
  const emptyLength = width - fillLength;
  const fill = FILL_CHAR.repeat(fillLength);
  const empty = EMPTY_CHAR.repeat(emptyLength);

  const bar = [...fill, ...empty];
  const counter = `[${current}/${total} ${spinner}]`.split("");
  const center = Math.floor(width / 2);
  const start = center - Math.floor(counter.length / 2) - 1;

  bar.splice(start, counter.length, counter.join(""));

  return `\`${bar.join("")}\``;
}
