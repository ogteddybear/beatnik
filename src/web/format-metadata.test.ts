import ejs from "ejs";
import { JSDOM } from "jsdom";
import assert from "node:assert/strict";
import { test } from "node:test";

import { formatMetadata, parseEventMetadata } from "./format-metadata";

test("metadata formats durations, byte counts, nested arguments and providers", () => {
  const entries = formatMetadata({
    duration: 242,
    totalDuration: 3662,
    attemptedBytes: 2.5 * 1024 ** 2,
    cached: false,
    arguments: { name: "Evening mix", shuffle: false, start: 0 },
    provider: "soundcloud",
    trackTitles: ["Night Drive", "A".repeat(110)],
    errorClass: "TypeError",
    errorMessage: "Track is unavailable",
    noValue: null,
    blank: "",
  });
  const byKey = Object.fromEntries(entries.map((entry) => [entry.key, entry]));
  assert.equal(entries[0].key, "errorMessage");
  assert.equal(byKey.duration.displayValue, "4:02");
  assert.equal(byKey.totalDuration.displayValue, "1:01:02");
  assert.equal(byKey.attemptedBytes.displayValue, "2.5 MB");
  assert.equal(byKey.cached.displayValue, "❌");
  assert.equal(byKey.arguments.displayValue, 'name: "Evening mix", shuffle: no, start: 0');
  assert.match(byKey.provider.badge ?? "", /bg-warning/);
  assert.equal(byKey.provider.displayValue, "SoundCloud");
  assert.equal(byKey.trackTitles.displayValue.length, 100);
  assert.match(byKey.trackTitles.displayValue, /…$/);
  assert(byKey.trackTitles.href);
  assert.equal(
    new URL(byKey.trackTitles.href).searchParams.get("search_query"),
    "Night Drive SoundCloud",
  );
  assert.equal(byKey.blank, undefined);
  assert.equal(byKey.noValue, undefined);
  assert.deepEqual(parseEventMetadata("{broken"), []);
  assert.deepEqual(parseEventMetadata('{"secret":"private legacy field"}'), []);
});

test("event metadata partial escapes content and prioritizes the error in the preview", async () => {
  const metadata = parseEventMetadata(
    JSON.stringify({
      trackTitle: `<script>alert("unsafe")</script>`,
      provider: "youtube",
      command: "play",
      errorClass: "SoundCloudStreamUnavailableError",
      errorMessage: "<img src=x> Stream unavailable",
    }),
  );
  const html = await ejs.renderFile("src/web/views/event-metadata.ejs", {
    metadata,
    detailsId: "activity-details-42",
  });
  const { document } = new JSDOM(html).window;
  assert.equal(document.querySelector("script, img"), null);
  assert.match(
    document.querySelector("dl:first-of-type dd.text-danger")?.textContent ?? "",
    /Stream unavailable/,
  );
  const toggle = document.querySelector("[data-bs-toggle=collapse]");
  assert.equal(toggle?.textContent, "Show all (5)");
  assert.equal(toggle?.getAttribute("data-bs-target"), "#activity-details-42");
  assert.equal(
    document.querySelector("#activity-details-42 code.text-danger")?.textContent,
    "SoundCloudStreamUnavailableError",
  );
  assert.match(document.querySelector("a")?.href ?? "", /^https:\/\/www\.youtube\.com\/results\?/);
});

test("event metadata allowlist retains playlist export summary fields", async () => {
  const metadata = parseEventMetadata(
    JSON.stringify({
      playlistId: 8,
      playlistName: "Awww yeeee",
      scope: "guild",
      format: "mp3",
      mode: "zip",
      tracks: 28,
      exported: 27,
      skipped: 1,
    }),
  );
  const byKey = Object.fromEntries(metadata.map((entry) => [entry.key, entry]));
  assert.equal(byKey.playlistName.label, "Playlist Name");
  assert.equal(byKey.playlistName.displayValue, "Awww yeeee");
  assert.equal(byKey.scope.displayValue, "guild");
  assert.equal(byKey.format.displayValue, "mp3");
  assert.equal(byKey.mode.displayValue, "zip");
  assert.equal(byKey.tracks.displayValue, "28");
  assert.equal(byKey.exported.displayValue, "27");
  assert.equal(byKey.skipped.displayValue, "1");

  const html = await ejs.renderFile("src/web/views/event-metadata.ejs", {
    metadata,
    detailsId: "activity-details-export",
  });
  const { document } = new JSDOM(html).window;
  assert.match(document.body.textContent ?? "", /Awww yeeee/);
  assert.equal(document.querySelector("[data-bs-toggle=collapse]")?.textContent, "Show all (8)");
});
