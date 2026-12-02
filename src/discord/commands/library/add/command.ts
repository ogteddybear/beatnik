import { DownloadTimeoutError, withDownloadTimeout } from "@/core/cache/download-timeout";
import type { LibraryOperationResult } from "@/core/cache/operations";
import { addPlaylistToLibrary, addTrackToLibrary } from "@/core/cache/operations";
import { logEvent } from "@/core/db/guild-events";
import { libraryPlaylistSource, libraryTrackMetadata } from "@/core/event-metadata";
import { resolveQuery } from "@/core/resolvers";
import { recordCommandError, startChannelReply } from "@/discord/command-reply";
import type { CommandExecuter } from "@/discord/commands";
import { createDebouncedProgress } from "@/discord/download-progress";
import { SoundCloudStreamUnavailableError } from "@/providers/soundcloud/errors";
import { log } from "@/shared";

export const execute: CommandExecuter = async (interaction) => {
  const guildId = interaction.guildId;
  if (!guildId) return;
  const query = interaction.options.getString("query", true);
  const actor = { userId: interaction.user.id, username: interaction.user.username };
  let soundcloud = false;
  let trackTitle: string | undefined;
  try {
    const url = new URL(query);
    soundcloud = url.hostname === "soundcloud.com" || url.hostname.endsWith(".soundcloud.com");
  } catch {
    /* Search queries are handled by the resolver. */
  }
  await startChannelReply(
    interaction,
    soundcloud ? "Finding SoundCloud metadata..." : "Finding metadata for your query...",
  );
  const progress = createDebouncedProgress(interaction);
  const record = (action: string, metadata: object, trackName?: string) => {
    try {
      logEvent({ guildId, ...actor, eventType: "library", action, trackName, metadata });
    } catch {
      console.error("Unable to record library event.");
    }
  };
  try {
    log({
      component: "DISCORD",
      name: "LIBRARY",
      message: `Library metadata_requested guild=${guildId}`,
    });
    const { type, metadata, provider } = await withDownloadTimeout(
      () => resolveQuery(query, true, { requestingUserId: actor.userId, guildId }),
      "metadata",
    );
    soundcloud = provider.id === "soundcloud";
    log({
      component: "DISCORD",
      name: "LIBRARY",
      message: `Library metadata_ready guild=${guildId} provider=${provider.id}`,
    });
    if (!metadata) {
      await recordCommandError(interaction, new Error("No track or playlist metadata was found."));
      await progress("Failed to download: no track or playlist metadata was found.", true);
      return;
    }
    if (type !== "playlist") trackTitle = metadata.title;
    let operation: LibraryOperationResult;
    if (type === "playlist") {
      operation = await addPlaylistToLibrary(
        guildId,
        metadata,
        provider,
        async (track, index, total) =>
          progress(`Downloading track ${index}/${total}: ${track.title.slice(0, 200)}…`),
        actor,
      );
    } else {
      await progress(`Downloading: ${metadata.title.slice(0, 200)}…`);
      operation = await addTrackToLibrary(guildId, metadata, provider, actor);
    }
    if (operation.error === "EXISTS") {
      await progress("This track was already added.", true);
      return;
    }
    if (operation.errors > 0) {
      await recordCommandError(
        interaction,
        new Error(`${operation.errors} track download(s) failed.`),
        { trackTitle },
      );
    }
    if (operation.completed === 0 && operation.errors > 0) {
      await progress(
        operation.timedOut
          ? `No tracks saved. ${operation.timedOut} of ${operation.errors} failed downloads timed out.`
          : "Failed to download: the audio could not be saved. Check availability and library storage.",
        true,
      );
      return;
    }
    if (type === "playlist" && operation.completed === 0) {
      await progress(
        `Playlist saved in this server. No new audio was needed. Find it with \`/load browse\` or \`/load playlist\`.`,
        true,
      );
      return;
    }
    if (operation.completed > 0) {
      record(
        "add",
        {
          providerId: provider.id,
          trackId: type === "playlist" ? undefined : metadata.id,
          playlistId: type === "playlist" ? metadata.id : undefined,
          count: operation.completed,
          ...libraryTrackMetadata(
            operation.completedTracks,
            type === "playlist" ? libraryPlaylistSource(metadata.url) : "single_track",
            provider.id,
          ),
        },
        type === "playlist" ? undefined : metadata.title,
      );
    }
    await progress(
      `${operation.updated ? "Updated" : "Added"} ${operation.completed} tracks to the library.${operation.errors ? ` Failed: ${operation.errors}.` : ""}${operation.timedOut ? ` Timed out: ${operation.timedOut}.` : ""}`,
      true,
    );
  } catch (error) {
    await recordCommandError(interaction, error, {
      trackTitle,
      stage: error instanceof DownloadTimeoutError ? error.stage : undefined,
    });
    if (error instanceof DownloadTimeoutError) {
      record("download_timeout", {
        providerId: soundcloud ? "soundcloud" : undefined,
        stage: error.stage,
      });
      log({
        component: "DISCORD",
        name: "LIBRARY",
        level: "WARN",
        message: `Library download_timeout guild=${guildId} stage=${error.stage}`,
      });
      await progress(
        soundcloud
          ? "⏱️ SoundCloud is taking too long to respond. Try again in a minute, or use a different track."
          : "⏱️ Download is taking too long. Try again in a minute, or use a different track.",
        true,
      );
    } else if (error instanceof SoundCloudStreamUnavailableError) {
      await progress("❌ This track is unavailable on SoundCloud right now.", true);
    } else {
      log({
        component: "DISCORD",
        name: "LIBRARY",
        level: "ERROR",
        message: `Library download_failed guild=${guildId}`,
      });
      await progress(
        "Failed to download: the source is unavailable or the audio could not be saved.",
        true,
      );
    }
  }
};
