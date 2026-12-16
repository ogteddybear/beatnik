import ejs from "ejs";
import { JSDOM } from "jsdom";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

import { parseEventMetadata } from "./format-metadata";

test("activity renders recorded names, muted UID and safe download/export badges", async () => {
  const html = await ejs.renderFile("src/web/views/guild-detail.ejs", {
    username: "Owner",
    avatarUrl: "",
    isAdmin: true,
    statisticsTab: "events",
    guildId: "1",
    guildName: "Server",
  });
  const exportMetadataHtml = await ejs.renderFile("src/web/views/event-metadata.ejs", {
    metadata: parseEventMetadata(
      JSON.stringify({
        playlistId: 8,
        playlistName: "Mixed Mix",
        scope: "guild",
        format: "mp3",
        mode: "zip",
        tracks: 5,
        exported: 4,
        skipped: 1,
      }),
    ),
    detailsId: "activity-details-2",
  });
  const dom = new JSDOM(html, { runScripts: "outside-only", url: "https://sashimi.example" });
  const { window } = dom;
  window.setInterval = (() => 1) as typeof window.setInterval;
  Object.defineProperty(window.document, "hidden", { value: false });
  window.fetch = async (url) =>
    Response.json(
      String(url).includes("/summary")
        ? { allTime: {}, storageUsed: "0 B", ranges: { day: {}, week: {}, month: {} } }
        : {
            events: [
              {
                id: 1,
                time: "2026-11-26T00:00:00Z",
                username: "Recorded listener",
                user: "123",
                userId: "123",
                trackName: "<b>Track title</b>",
                eventType: "library",
                action: "download",
                details: "trackId: id",
              },
              {
                id: 2,
                time: "2026-11-26T00:05:00Z",
                username: "Exporter",
                user: "456",
                userId: "456",
                trackName: null,
                eventType: "library",
                action: "export",
                details: "playlistName: Mixed Mix · mode: zip",
                metadataHtml: exportMetadataHtml,
              },
            ],
            hasMore: false,
          },
    );
  try {
    assert.equal(
      window.document.querySelector('#type option[value="library"]')?.textContent,
      "Library (downloads & exports)",
    );
    window.eval(await readFile("src/web/public/dashboard-live.js", "utf8"));
    await new Promise<void>((resolve) => setImmediate(resolve));
    const row = window.document.querySelector('[data-event-id="1"]');
    assert(row);
    assert.match(row.textContent ?? "", /Recorded listener/);
    assert.equal(row.querySelector("small.text-body-secondary")?.textContent, "123");
    assert.equal(row.querySelector("strong")?.textContent, "<b>Track title</b>");
    assert.equal(row.querySelector("b"), null);
    assert.equal(row.querySelector('[data-kind="download"]')?.textContent, "download");

    const exportRow = window.document.querySelector('[data-event-id="2"]');
    assert(exportRow);
    assert.equal(exportRow.querySelector('[data-kind="export"]')?.textContent, "export");
    assert.match(exportRow.textContent ?? "", /Mixed Mix/);
    assert.match(exportRow.textContent ?? "", /Playlist Id/);
    assert.match(exportRow.textContent ?? "", /Show all \(8\)/);
  } finally {
    window.close();
  }
});
