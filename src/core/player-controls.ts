import { logEvent } from "./db/guild-events";
import { type PlaybackOrigin, libraryTrackMetadata } from "./event-metadata";
import type { CorePlayer } from "./player";
import type { LoopMode, QueuedTrack } from "./queue";

export interface PlayerControlSession {
  player: CorePlayer;
  voice: {
    runControl(action: () => Promise<void>): Promise<boolean>;
  };
}

export interface PlayerControlActor {
  userId: string;
  username?: string;
}

export type PlayerControlCommand =
  | { action: "pause" }
  | { action: "resume" }
  | { action: "loop" }
  | { action: "skip"; index?: number; origin?: PlaybackOrigin }
  | { action: "stop"; reason?: string; origin?: PlaybackOrigin }
  | { action: "clear" }
  | { action: "shuffle"; origin?: PlaybackOrigin }
  | { action: "remove"; position: number }
  | { action: "reorder"; from: number; to: number };

export type PlayerControlResult =
  | {
      status: "ok";
      action: PlayerControlCommand["action"];
      changed: boolean;
      loopMode?: LoopMode;
      removed?: QueuedTrack;
      count?: number;
    }
  | { status: "busy"; message: string }
  | { status: "loading"; message: string }
  | { status: "invalid"; message: string }
  | { status: "stale"; message: string };

export type PlayerControlGuard = (command: PlayerControlCommand) =>
  | {
      status: "busy" | "loading" | "invalid" | "stale";
      message: string;
    }
  | undefined;

export async function runPlayerControl(
  session: PlayerControlSession,
  actor: PlayerControlActor,
  command: PlayerControlCommand | (() => PlayerControlCommand),
  guard?: PlayerControlGuard,
): Promise<PlayerControlResult> {
  let result: PlayerControlResult = {
    status: "busy",
    message: "Another player action is in progress. Please try again.",
  };

  const accepted = await session.voice.runControl(async () => {
    const resolved = typeof command === "function" ? command() : command;
    const failure = guard?.(resolved);
    if (failure) {
      result = failure;
      return;
    }
    const { player } = session;
    if (player.isLoading && resolved.action !== "stop") {
      result = {
        status: "loading",
        message: "The player is changing tracks. Please try again.",
      };
      return;
    }

    switch (resolved.action) {
      case "pause": {
        if (player.isLive) {
          result = { status: "invalid", message: "Cannot pause a live stream." };
          return;
        }
        const changed = player.pause(actor.userId, actor.username);
        result = { status: "ok", action: "pause", changed };
        return;
      }
      case "resume": {
        if (player.isLive) {
          result = { status: "invalid", message: "Cannot resume a live stream." };
          return;
        }
        const changed = player.resume(actor.userId, actor.username);
        result = { status: "ok", action: "resume", changed };
        return;
      }
      case "loop": {
        if (player.isLive) {
          result = { status: "invalid", message: "Cannot loop a live stream." };
          return;
        }
        const loopMode = player.toggleLoop(actor.userId, actor.username);
        result = { status: "ok", action: "loop", changed: true, loopMode };
        return;
      }
      case "skip": {
        if (player.isLive) {
          result = { status: "invalid", message: "Cannot skip a live stream." };
          return;
        }
        if (
          resolved.index !== undefined &&
          (!Number.isInteger(resolved.index) ||
            resolved.index < 0 ||
            resolved.index >= player.queue.tracks.length)
        ) {
          result = { status: "invalid", message: "Invalid track number." };
          return;
        }
        await player.skip(actor.userId, resolved.index, actor.username, resolved.origin);
        result = { status: "ok", action: "skip", changed: true };
        return;
      }
      case "stop": {
        await player.stop(actor.userId, actor.username, resolved.reason ?? "user", resolved.origin);
        result = { status: "ok", action: "stop", changed: true };
        return;
      }
      case "clear": {
        if (player.isLive) {
          result = { status: "invalid", message: "Cannot clear tracks during a live stream." };
          return;
        }
        const count = player.clear(actor.userId, actor.username);
        result = { status: "ok", action: "clear", changed: count > 0, count };
        return;
      }
      case "shuffle": {
        if (player.isLive) {
          result = { status: "invalid", message: "Cannot shuffle a live stream." };
          return;
        }
        const count = player.shuffle(actor.userId, actor.username, resolved.origin);
        result = { status: "ok", action: "shuffle", changed: count > 1, count };
        return;
      }
      case "remove": {
        if (
          !Number.isInteger(resolved.position) ||
          resolved.position < 1 ||
          resolved.position > player.queue.tracks.length
        ) {
          result = {
            status: "invalid",
            message: `Choose a queue position between 1 and ${player.queue.tracks.length}.`,
          };
          return;
        }
        const removed = await player.remove(resolved.position, actor.userId, actor.username);
        if (removed) {
          try {
            logEvent({
              guildId: player.guildId,
              userId: actor.userId,
              username: actor.username,
              eventType: "library",
              action: "remove",
              trackId: removed.id,
              trackName: removed.title,
              metadata: {
                ...libraryTrackMetadata([removed], "single_track"),
                position: resolved.position,
                target: "queue",
              },
            });
          } catch {
            console.error("Unable to record library removal event.");
          }
        }
        result = { status: "ok", action: "remove", changed: Boolean(removed), removed };
        return;
      }
      case "reorder": {
        const len = player.queue.tracks.length;
        if (
          !Number.isInteger(resolved.from) ||
          !Number.isInteger(resolved.to) ||
          resolved.from < 1 ||
          resolved.to < 1 ||
          resolved.from > len ||
          resolved.to > len
        ) {
          result = { status: "invalid", message: "Invalid queue position." };
          return;
        }
        player.reorder(resolved.from, resolved.to, actor.userId, actor.username);
        result = { status: "ok", action: "reorder", changed: true };
        return;
      }
    }
  });

  if (!accepted) {
    return {
      status: "busy",
      message: "Another player action is in progress. Please try again.",
    };
  }
  return result;
}
