export class DownloadTimeoutError extends Error {
  constructor(public readonly stage = "download") {
    super(`Download timed out during ${stage}`);
    this.name = "DownloadTimeoutError";
  }
}

export function checkDownloadSignal(signal?: AbortSignal, stage = "download") {
  if (signal?.aborted) throw new DownloadTimeoutError(stage);
}

/** Race non-cooperative libraries too; dispose streams that arrive after cancellation. */
export async function awaitDownload<T>(
  task: Promise<T>,
  signal?: AbortSignal,
  stage = "download",
  disposeLate?: (value: T) => void,
): Promise<T> {
  if (!signal) return task;
  const observed = task.then((value) => {
    if (signal.aborted) {
      disposeLate?.(value);
      throw new DownloadTimeoutError(stage);
    }
    return value;
  });
  let onAbort!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new DownloadTimeoutError(stage));
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
  try {
    return await Promise.race([observed, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

export async function withDownloadTimeout<T>(
  trackCount: number,
  task: (signal: AbortSignal) => Promise<T>,
  stage = "download",
) {
  const controller = new AbortController();
  const signal = AbortSignal.any([
    AbortSignal.timeout(trackCount > 1 ? 120_000 : 60_000),
    controller.signal,
  ]);
  try {
    return await awaitDownload(
      Promise.resolve().then(() => {
        checkDownloadSignal(signal, stage);
        return task(signal);
      }),
      signal,
      stage,
    );
  } finally {
    // Stop sibling playlist workers on any terminal failure as well as timeout.
    controller.abort();
  }
}
