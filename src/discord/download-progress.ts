import type { ChatInputCommandInteraction } from "discord.js";

import { editCommandReply } from "./command-reply";

/** Throttle milestones, serialize edits, and always attempt the terminal reply. */
export function createDebouncedProgress(
  interaction: ChatInputCommandInteraction,
  now = Date.now,
  lastEdit = -Infinity,
) {
  let finished = false;
  let pending = Promise.resolve();
  return (text: string, terminal = false): Promise<void> => {
    if (finished || (!terminal && now() - lastEdit < 3000)) return Promise.resolve();
    lastEdit = now();
    if (terminal) finished = true;
    pending = pending.then(async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.resolve()
            .then(() =>
              editCommandReply(interaction, {
                content: text,
                allowedMentions: { parse: [] },
              }),
            )
            .catch(() => {
              /* Expired webhooks and rate limits must not fail the import. */
            }),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 2000);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    });
    return pending;
  };
}
