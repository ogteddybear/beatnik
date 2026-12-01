import type { ChatInputCommandInteraction } from "discord.js";

import { editCommandReply } from "./command-reply";

/** Throttle progress, retain the latest update, and always attempt the terminal reply. */
export function createDebouncedProgress(
  interaction: ChatInputCommandInteraction,
  now = Date.now,
  lastEdit = -Infinity,
) {
  let finished = false;
  let pending = Promise.resolve();
  let trailing: ReturnType<typeof setTimeout> | undefined;
  function progress(text: string, terminal = false): Promise<void> {
    if (finished) return Promise.resolve();
    clearTimeout(trailing);
    const wait = 3000 - (now() - lastEdit);
    if (!terminal && wait > 0) {
      trailing = setTimeout(() => void progress(text), wait).unref();
      return Promise.resolve();
    }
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
  }
  return progress;
}
