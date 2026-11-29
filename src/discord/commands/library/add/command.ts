import { DownloadTimeoutError, withDownloadTimeout } from "@/core/cache/download-timeout";
import type { LibraryOperationResult } from "@/core/cache/operations";
import { addPlaylistToLibrary, addTrackToLibrary } from "@/core/cache/operations";
import { logEvent } from "@/core/db/guild-events";
import { resolveQuery } from "@/core/resolvers";
import type { CommandExecuter } from "@/discord/commands";
import { createDebouncedProgress } from "@/discord/download-progress";
import { SoundCloudStreamUnavailableError } from "@/providers/soundcloud/errors";
import { log } from "@/shared";

export const execute: CommandExecuter = async (interaction) => {
  const guildId = interaction.guildId;
  if (!guildId) return;
  const query = interaction.options.getString("query", true);
  await interaction.deferReply();
  const progress = createDebouncedProgress(interaction);
  const actor = { userId: interaction.user.id, username: interaction.user.username };
  let soundcloud = false;
  try {
    const url = new URL(query);
    soundcloud = url.hostname === "soundcloud.com" || url.hostname.endsWith(".soundcloud.com");
  } catch {
    /* Search queries are handled by the resolver. */
  }
  const record = (action: string, metadata: object, trackName?: string) => {
    try {
      logEvent({ guildId, ...actor, eventType: "library", action, trackName, metadata });
    } catch {
      console.error("Unable to record library event.");
    }
  };
  try {
    await progress(
      soundcloud ? "Downloading from SoundCloud..." : "Finding metadata for your query...",
    );
    log({
      component: "DISCORD",
      name: "LIBRARY",
      message: `Library metadata_requested guild=${guildId}`,
    });
    const { type, metadata, provider } = await withDownloadTimeout(
      1,
      () => resolveQuery(query, true, { requestingUserId: actor.userId }),
      "metadata",
    );
    soundcloud = provider.id === "soundcloud";
    log({
      component: "DISCORD",
      name: "LIBRARY",
      message: `Library metadata_ready guild=${guildId} provider=${provider.id}`,
    });
    if (!metadata) {
      await progress("Failed to download: no track or playlist metadata was found.", true);
      return;
    }
    const count = type === "playlist" ? metadata.tracks.length : 1;
    await progress(
      soundcloud ? "Downloading from SoundCloud..." : `Adding and downloading ${count} track(s)...`,
    );
    let operation: LibraryOperationResult;
    if (type === "playlist") {
      operation = await addPlaylistToLibrary(
        guildId,
        metadata,
        provider,
        async (_track, completed, total) => {
          if (completed % 5 === 0) await progress(`Downloaded ${completed}/${total} tracks...`);
        },
        actor,
      );
    } else {
      operation = await addTrackToLibrary(guildId, metadata, provider, actor);
    }
    if (operation.error === "EXISTS") {
      await progress("This track was already added.", true);
      return;
    }
    if (operation.completed === 0 && operation.errors > 0) {
      await progress(
        "Failed to download: the audio could not be saved. Check availability and library storage.",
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
        },
        type === "playlist" ? undefined : metadata.title,
      );
    }
    await progress(
      `${operation.updated ? "Updated" : "Added"} ${operation.completed} tracks to the library.${operation.errors ? ` ${operation.errors} tracks failed.` : ""}`,
      true,
    );
  } catch (error) {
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
