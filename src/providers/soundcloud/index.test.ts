import { DownloadTimeoutError } from "@/core/cache/download-timeout";
import SoundCloud from "@zibot/scdl";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { SoundCloudProvider } from "./index";

const id =
  "aHR0cHM6Ly9zb3VuZGNsb3VkLmNvbS9pbWthYnVraS9oYXBweS1rdXJ1LWt1cnUtaGFuYnVua28taGFuYWJpLWthYnVraS1yZW1peA";
const url = "https://soundcloud.com/imkabuki/happy-kuru-kuru-hanbunko-hanabi-kabuki-remix";

test("SoundCloud resolves profile URLs to the same paginated playlist of uploads", async (t) => {
  t.mock.method(SoundCloud.prototype, "init", async () => {});
  const runtime = SoundCloud.prototype as SoundCloud & { fetchItem(url: string): Promise<unknown> };
  t.mock.method(runtime, "fetchItem", async function (this: SoundCloud, input: string) {
    assert.equal(input, "https://soundcloud.com/artist");
    this.clientId = "fixture";
    return { kind: "user", id: 123, username: "Artist" };
  });
  const track = {
    id: 1,
    kind: "track",
    title: "First track",
    permalink_url: "https://soundcloud.com/artist/first",
    artwork_url: "https://i1.sndcdn.com/art.jpg",
    user: { username: "Artist" },
    duration: 15_000,
  };
  const request = t.mock.method(globalThis, "fetch", async (input: URL) => {
    assert.equal(input.pathname, "/users/123/tracks");
    assert.equal(input.searchParams.get("client_id"), "fixture");
    return Response.json(
      input.searchParams.has("cursor")
        ? { collection: [track, { ...track, id: 2, title: "Second track" }] }
        : { collection: [track], next_href: "/users/123/tracks?cursor=next" },
    );
  });
  const provider = new SoundCloudProvider();
  const resolved = await provider.resolve("https://soundcloud.com/artist");
  assert.equal(resolved?.type, "playlist");
  assert.deepEqual(resolved, await provider.resolve("https://soundcloud.com/artist/tracks/?utm_source=share"));
  const playlist = await provider.getPlaylist(resolved.resolvedQuery);
  assert.equal(playlist?.id, resolved.resolvedQuery);
  assert.equal(playlist.title, "Artist · Tracks");
  assert.deepEqual(playlist.tracks.map(({ title }) => title), ["First track", "Second track"]);
  assert.equal(playlist.tracks[0].thumbnailUrl, track.artwork_url);
  assert.equal(request.mock.callCount(), 2);
});

test("SoundCloud turns missing streams and download exceptions into a clean playback error", async (t) => {
  t.mock.method(SoundCloud.prototype, "init", async () => "test-client");
  const download = t.mock.method(
    SoundCloud.prototype,
    "downloadTrack",
    async (input: string): Promise<Readable | null | undefined> => {
      assert.equal(input, url);
      return undefined;
    },
  );
  const provider = new SoundCloudProvider();
  for (const missing of [undefined, null]) {
    download.mock.mockImplementation(async () => missing);
    await assert.rejects(provider.getStream(id), {
      name: "Error",
      message: "SoundCloud stream unavailable",
    });
  }
  download.mock.mockImplementation(async () => {
    throw new TypeError("Cannot read properties of undefined (reading 'as')");
  });
  await assert.rejects(provider.getStream(id), {
    name: "Error",
    message: "SoundCloud stream unavailable",
  });
  const stream = Readable.from(["audio"]);
  download.mock.mockImplementation(async () => stream);
  assert.equal(await provider.getStream(id), stream);
  assert(download.mock.calls.every((call) => call.arguments[0] === url));
  stream.destroy();
});

test("SoundCloud cancellation reaches isolated HTTP/HLS signals and disposes late streams", async (t) => {
  t.mock.method(SoundCloud.prototype, "init", async () => "test-client");
  let resolveDownload!: (stream: Readable) => void;
  let requestSignal: AbortSignal | undefined;
  const download = t.mock.method(
    SoundCloud.prototype,
    "downloadTrack",
    function (this: SoundCloud, _url: string, options?: { signal?: AbortSignal }) {
      requestSignal = options?.signal;
      assert.equal(
        (this as SoundCloud & { http: { defaults: { signal?: AbortSignal } } }).http.defaults
          .signal,
        requestSignal,
      );
      return new Promise<Readable>((resolve) => {
        resolveDownload = resolve;
      });
    },
  );
  const provider = new SoundCloudProvider();
  const controller = new AbortController();
  const pending = provider.getStream(id, controller.signal);
  controller.abort();
  await assert.rejects(pending, DownloadTimeoutError);
  assert.equal(requestSignal?.aborted, true);
  const late = Readable.from(["must not be cached"]);
  resolveDownload(late);
  await delay(0);
  assert.equal(late.destroyed, true);

  // Timeout during acquisition must not become a one-minute playback limit.
  const acquisition = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => acquisition.signal);
  const playback = new Readable({
    read() {
      /* Remain open like a long playback stream. */
    },
  });
  download.mock.mockImplementation(async () => playback);
  assert.equal(await provider.getStream(id), playback);
  acquisition.abort();
  assert.equal(playback.destroyed, false);
  playback.destroy();

  const library = new Readable({
    read() {
      /* Remain open until the operation aborts. */
    },
  });
  download.mock.mockImplementation(async () => library);
  const libraryDeadline = new AbortController();
  await provider.getStream(id, libraryDeadline.signal);
  libraryDeadline.abort();
  assert.equal(library.destroyed, true);
});
