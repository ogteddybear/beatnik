import type { ChatInputCommandInteraction } from "discord.js";
import assert from "node:assert/strict";
import { test } from "node:test";

import { createDebouncedProgress } from "./download-progress";

test("download progress throttles to three seconds, serializes edits and always attempts a final reply", async () => {
  let now = 0;
  const messages: string[] = [];
  let active = 0;
  let peak = 0;
  const progress = createDebouncedProgress(
    {
      editReply: async ({ content }: { content: string }) => {
        active++;
        peak = Math.max(peak, active);
        await Promise.resolve();
        messages.push(content);
        active--;
        if (content.includes("10/")) throw new Error("Discord 429");
      },
    } as unknown as ChatInputCommandInteraction,
    () => now,
  );
  await progress("Downloading from SoundCloud...");
  now = 2999;
  await progress("Downloaded 5/20 tracks...");
  now = 3000;
  const milestone = progress("Downloaded 10/20 tracks...");
  const terminal = progress("Added 20 tracks to the library.", true);
  await Promise.all([milestone, terminal]);
  now = 10_000;
  await progress("Late progress must not replace the final reply");
  assert.deepEqual(messages, [
    "Downloading from SoundCloud...",
    "Downloaded 10/20 tracks...",
    "Added 20 tracks to the library.",
  ]);
  assert.equal(peak, 1);
});

test("a stuck Discord edit cannot prevent attempting the terminal reply", async () => {
  let calls = 0;
  const progress = createDebouncedProgress({
    editReply: () => {
      calls++;
      return calls === 1
        ? new Promise(() => {
            /* Simulate a stuck Discord request. */
          })
        : Promise.resolve();
    },
  } as unknown as ChatInputCommandInteraction);
  await progress("Downloading...");
  await progress("Failed to download: timed out.", true);
  assert.equal(calls, 2);
});
