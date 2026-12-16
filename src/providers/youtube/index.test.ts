import assert from "node:assert/strict";
import type { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { PassThrough, Readable } from "node:stream";
import { test } from "node:test";
import type { Innertube } from "youtubei.js";

import { YTDLP_STARTUP_TIMEOUT_MS, YoutubeProvider } from "./index";

interface FakeChild extends EventEmitter {
  stdout: PassThrough;
  stderr: PassThrough;
  exitCode: number | null;
  killed: boolean;
  killCalls: number;
  kill: () => boolean;
}

function createFakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.killed = false;
  child.killCalls = 0;
  child.kill = () => {
    child.killCalls += 1;
    child.killed = true;
    return true;
  };
  return child;
}

const dummyClient = {} as Innertube;

test("YTDLP_STARTUP_TIMEOUT_MS defaults to 15 seconds", () => {
  assert.equal(YTDLP_STARTUP_TIMEOUT_MS, 15_000);
});

test("yt-dlp startup timeout kills child, logs distinct timeout, and falls back to SABR", async (t) => {
  const logs: string[] = [];
  t.mock.method(console, "info", (...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  });

  const child = createFakeChild();
  let sabrCalls = 0;
  const sabrFallback = Readable.from([Buffer.from("sabr-audio")]);

  const provider = YoutubeProvider.fromClient(dummyClient, {
    startupTimeoutMs: 25,
    spawnProcess: (() => child) as unknown as typeof spawn,
    sabrStream: async () => {
      sabrCalls += 1;
      return sabrFallback;
    },
  });

  const stream = await provider.getStream("wIlm9vBCcZI");
  assert.equal(stream, sabrFallback);
  assert.equal(child.killCalls, 1);
  assert.equal(child.killed, true);
  assert.equal(sabrCalls, 1);
  assert(logs.some((line) => line.includes("[youtube] yt-dlp startup timeout")));
  assert(
    logs.some((line) =>
      line.includes("[youtube] sabr-fallback triggered reason=yt-dlp startup timed out"),
    ),
  );
});

test("AbortSignal mid-spawn kills yt-dlp child and rejects without invoking SABR", async () => {
  const child = createFakeChild();
  let sabrCalls = 0;
  const controller = new AbortController();

  const provider = YoutubeProvider.fromClient(dummyClient, {
    startupTimeoutMs: 5_000,
    spawnProcess: (() => child) as unknown as typeof spawn,
    sabrStream: async () => {
      sabrCalls += 1;
      return Readable.from([Buffer.from("sabr-audio")]);
    },
  });

  const pending = provider.getStream("wIlm9vBCcZI", controller.signal);
  setTimeout(() => controller.abort(), 15);

  await assert.rejects(pending, (error: unknown) => {
    assert(error instanceof Error);
    assert.equal(error.name, "AbortError");
    return true;
  });
  assert.equal(child.killCalls, 1);
  assert.equal(child.killed, true);
  assert.equal(sabrCalls, 0);
});

test("AbortSignal mid-stream kills yt-dlp child and destroys returned stream cleanly", async () => {
  const child = createFakeChild();
  let sabrCalls = 0;
  const controller = new AbortController();

  const provider = YoutubeProvider.fromClient(dummyClient, {
    startupTimeoutMs: 5_000,
    spawnProcess: (() => {
      queueMicrotask(() => child.stdout.write(Buffer.from("audio-chunk")));
      return child;
    }) as unknown as typeof spawn,
    sabrStream: async () => {
      sabrCalls += 1;
      return Readable.from([Buffer.from("sabr-audio")]);
    },
  });

  const stream = await provider.getStream("wIlm9vBCcZI", controller.signal);
  const errorPromise = once(stream, "error");
  controller.abort();

  const [streamError] = (await errorPromise) as [unknown];
  assert(streamError instanceof Error);
  assert.equal(streamError.name, "AbortError");
  assert.equal(child.killCalls, 1);
  assert.equal(sabrCalls, 0);
});

test("pre-aborted AbortSignal skips spawning yt-dlp and SABR fallback", async () => {
  let spawnCalls = 0;
  let sabrCalls = 0;
  const controller = new AbortController();
  controller.abort();

  const provider = YoutubeProvider.fromClient(dummyClient, {
    spawnProcess: (() => {
      spawnCalls += 1;
      return createFakeChild();
    }) as unknown as typeof spawn,
    sabrStream: async () => {
      sabrCalls += 1;
      return Readable.from([Buffer.from("sabr-audio")]);
    },
  });

  await assert.rejects(provider.getStream("wIlm9vBCcZI", controller.signal), (error: unknown) => {
    assert(error instanceof Error);
    assert.equal(error.name, "AbortError");
    return true;
  });
  assert.equal(spawnCalls, 0);
  assert.equal(sabrCalls, 0);
});

test("successful yt-dlp startup clears timeout, skips SABR, and ends stream on clean exit", async (t) => {
  t.mock.method(console, "info", () => undefined);

  const child = createFakeChild();
  let sabrCalls = 0;
  let capturedUrl = "";

  const provider = YoutubeProvider.fromClient(dummyClient, {
    startupTimeoutMs: 30,
    spawnProcess: ((_cmd: string, args: readonly string[]) => {
      capturedUrl = args[1] ?? "";
      queueMicrotask(() => child.stdout.write(Buffer.from("chunk-1")));
      return child;
    }) as unknown as typeof spawn,
    sabrStream: async () => {
      sabrCalls += 1;
      return Readable.from([Buffer.from("sabr-audio")]);
    },
  });

  const stream = await provider.getStream("wIlm9vBCcZI");
  assert.equal(capturedUrl, "https://www.youtube.com/watch?v=wIlm9vBCcZI");
  assert.equal(sabrCalls, 0);

  // Wait past startupTimeoutMs to verify the startup timer was cleared on first stdout byte.
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(child.killCalls, 0);

  child.exitCode = 0;
  child.emit("close", 0, null);
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.from(chunk));
  }
  assert.equal(Buffer.concat(chunks).toString(), "chunk-1");
});

test("non-zero yt-dlp exit preserves SABR fallback and failure error format", async (t) => {
  const logs: string[] = [];
  t.mock.method(console, "info", (...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  });

  const sabrAudio = Readable.from([Buffer.from("sabr-audio")]);
  const providerOk = YoutubeProvider.fromClient(dummyClient, {
    startupTimeoutMs: 5_000,
    spawnProcess: (() => {
      const child = createFakeChild();
      queueMicrotask(() => {
        child.stderr.write("ERROR: [youtube] wIlm9vBCcZI: Requested format is not available.\n");
        child.exitCode = 1;
        child.emit("close", 1, null);
      });
      return child;
    }) as unknown as typeof spawn,
    sabrStream: async () => sabrAudio,
  });

  assert.equal(await providerOk.getStream("wIlm9vBCcZI"), sabrAudio);
  assert(
    logs.some((line) =>
      line.includes(
        "[youtube] sabr-fallback triggered reason=yt-dlp exited with code 1: Requested audio format is not available",
      ),
    ),
  );

  const providerFail = YoutubeProvider.fromClient(dummyClient, {
    startupTimeoutMs: 5_000,
    spawnProcess: (() => {
      const child = createFakeChild();
      queueMicrotask(() => {
        child.stderr.write("ERROR: [youtube] wIlm9vBCcZI: Video unavailable\n");
        child.exitCode = 1;
        child.emit("close", 1, null);
      });
      return child;
    }) as unknown as typeof spawn,
    sabrStream: async () => {
      throw new Error("SABR setup failed: Video is not playable: UNPLAYABLE");
    },
  });

  await assert.rejects(providerFail.getStream("wIlm9vBCcZI"), {
    message:
      "No compatible streams found for wIlm9vBCcZI. yt-dlp: yt-dlp exited with code 1: Video unavailable; SABR: SABR setup failed: Video is not playable: UNPLAYABLE",
  });
});
