import ejs from "ejs";
import { JSDOM } from "jsdom";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

import { parseEventMetadata } from "./format-metadata";

test("guild management UI saves settings, renders safe full queues, deletes and drags with revision checks", async () => {
  const html = await ejs.renderFile("src/web/views/guild-manage.ejs", {
    username: "Manager",
    avatarUrl: "",
    isAdmin: false,
    guildId: "guild",
    guildName: "Guild",
    guildIconUrl: "/api/image-proxy/guild-icon",
  });
  const dom = new JSDOM(html, {
    url: "https://sashimi.example",
    runScripts: "outside-only",
    pretendToBeVisual: true,
  });
  const { window } = dom;
  interface SortableOptions {
    handle: string;
    onStart(): void;
    onEnd(event: { oldIndex: number; newIndex: number }): void;
  }
  let sortable: SortableOptions | undefined;
  let liveRefresh: (() => void) | undefined;
  Object.assign(window, {
    Sortable: {
      create: (_element: unknown, options: SortableOptions) => {
        sortable = options;
      },
    },
    sashimiLive: (fn: () => void) => {
      liveRefresh = fn;
    },
  });
  const requests: { path: string; method: string; body: unknown }[] = [];
  const snapshot = {
    revision: "v1",
    loading: false,
    player: {
      status: "playing",
      track: {
        id: "one",
        title: "<script>Song</script>",
        artist: "<b>Artist</b>",
        thumbnail: "",
        durationSeconds: 120,
      },
      progressSeconds: 30,
      progressPercent: 25,
      loopMode: "off",
      nextTracks: [],
    },
    tracks: [
      { position: 1, title: "<script>Song</script>", artist: "<b>Artist</b>", current: true },
      { position: 2, title: "Next", artist: "Artist", current: false },
    ],
  };
  const exportMetadataHtml = await ejs.renderFile("src/web/views/event-metadata.ejs", {
    metadata: parseEventMetadata(
      JSON.stringify({
        playlistId: 8,
        playlistName: "Guild Mix",
        scope: "guild",
        format: "mp3",
        mode: "zip",
        tracks: 5,
        exported: 4,
        skipped: 1,
      }),
    ),
    detailsId: "activity-details-10",
  });
  window.fetch = async (url, options) => {
    const pathname = String(url);
    const method = options?.method ?? "GET";
    const body: unknown = options?.body ? JSON.parse(String(options.body)) : null;
    requests.push({ path: pathname, method, body });
    const headers = new Headers(options?.headers);
    if (pathname.endsWith("/control")) {
      assert.equal(headers.get("X-Sashimi-Request"), "control");
      return Response.json({ player: snapshot.player });
    }
    assert.equal(headers.get("X-Sashimi-Request"), "guild");
    if (pathname.endsWith("/settings"))
      return Response.json({ volume: 40, autoplay_enabled: true, dj_role_id: null });
    if (pathname.includes("/events?before=9")) {
      return Response.json({
        events: [
          {
            id: 8,
            time: "2026-12-16T00:00:00.000Z",
            user: "Listener",
            username: "Listener",
            userId: "333",
            trackName: "Older Song",
            eventType: "player",
            action: "play",
            details: "—",
            metadataHtml: '<span class="text-body-secondary">—</span>',
          },
        ],
        hasMore: false,
        nextCursor: null,
      });
    }
    if (pathname.includes("/events?since=10")) {
      return Response.json({
        events: [
          {
            id: 11,
            time: "2026-12-16T02:00:00.000Z",
            user: "Manager",
            username: "Manager",
            userId: "111",
            trackName: "Newest Song",
            eventType: "player",
            action: "request",
            details: "—",
            metadataHtml: '<span class="text-body-secondary">—</span>',
          },
        ],
        hasMore: false,
        nextCursor: null,
      });
    }
    if (pathname.endsWith("/events")) {
      return Response.json({
        events: [
          {
            id: 10,
            time: "2026-12-16T01:05:00.000Z",
            user: "Manager",
            username: "Manager",
            userId: "111",
            trackName: null,
            eventType: "library",
            action: "export",
            details: "playlistName: Guild Mix · exported: 4 · skipped: 1",
            metadataHtml: exportMetadataHtml,
          },
          {
            id: 9,
            time: "2026-12-16T01:00:00.000Z",
            user: "DJ",
            username: "DJ",
            userId: "222",
            trackName: "<script>QueueTrack</script>",
            eventType: "player",
            action: "skip",
            details: "—",
            metadataHtml: '<span class="text-body-secondary">—</span>',
          },
        ],
        hasMore: true,
        nextCursor: 9,
      });
    }
    if (method !== "GET") assert.equal(headers.get("X-Queue-Revision"), "v1");
    return Response.json(snapshot);
  };
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  try {
    window.eval(await readFile("src/web/public/guild-manage.js", "utf8"));
    await flush();
    assert.match(
      window.document.querySelector("#guild-now-playing")?.textContent ?? "",
      /<script>Song<\/script>/,
    );
    assert.equal(window.document.querySelector("#guild-now-playing script"), null);
    assert.match(
      window.document.querySelector("#guild-player-status")?.textContent ?? "",
      /playing · Loop: off/,
    );
    assert.equal(window.document.querySelectorAll("#full-queue li").length, 2);
    assert.equal(window.document.querySelector("#full-queue script"), null);
    assert.match(
      window.document.querySelector("#full-queue")?.textContent ?? "",
      /<script>Song<\/script>/,
    );
    const volume = window.document.querySelector<HTMLInputElement>("#volume");
    assert(volume);
    assert.equal(volume.value, "40");
    volume.value = "65";
    const form = window.document.querySelector("#guild-settings");
    assert(form);
    form.dispatchEvent(new window.Event("submit", { cancelable: true }));
    await flush();
    assert(
      requests.some(
        (request) =>
          request.method === "POST" &&
          request.path.endsWith("/settings") &&
          JSON.stringify(request.body) ===
            JSON.stringify({ volume: 65, autoplay_enabled: true, dj_role_id: null }),
      ),
    );
    const remove = window.document.querySelector<HTMLButtonElement>(
      '#full-queue button[aria-label^="Remove"]',
    );
    assert(remove);
    remove.click();
    await flush();
    assert(
      requests.some((request) => request.method === "DELETE" && request.path.endsWith("/queue/1")),
    );
    assert(sortable);
    assert.equal(sortable.handle, ".queue-drag-handle");
    sortable.onStart();
    sortable.onEnd({ oldIndex: 1, newIndex: 0 });
    await flush();
    assert(
      requests.some(
        (request) =>
          request.path.endsWith("/queue/reorder") &&
          JSON.stringify(request.body) === '{"from":2,"to":1}',
      ),
    );
    assert.match(window.document.querySelector("#queue-status")?.textContent ?? "", /updated/);

    for (const [selector, expectedPath] of [
      ["#player-toggle", "/control"],
      ["#player-skip", "/queue/skip"],
      ["#queue-shuffle", "/queue/shuffle"],
      ["#queue-clear", "/queue/clear"],
      ["#player-stop", "/control"],
    ] as const) {
      const btn = window.document.querySelector<HTMLButtonElement>(selector);
      assert(btn, `Expected ${selector}`);
      assert.equal(btn.disabled, false, `Expected ${selector} enabled`);
      btn.click();
      await flush();
      assert(
        requests.some((request) => request.method === "POST" && request.path.endsWith(expectedPath)),
        `Expected ${selector} click to POST ${expectedPath}`,
      );
    }

    const activityRows = window.document.querySelectorAll("#activity-rows tr");
    assert.equal(activityRows.length, 2);
    assert.equal(activityRows[0].querySelector('[data-kind="export"]')?.textContent, "export");
    assert.match(activityRows[0].textContent ?? "", /Guild Mix/);
    assert.match(activityRows[0].textContent ?? "", /Exported/);
    assert.match(activityRows[1].querySelector("strong")?.textContent ?? "", /<script>QueueTrack<\/script>/);
    assert.equal(window.document.querySelector("#activity-rows script"), null);

    const loadOlder = window.document.querySelector<HTMLButtonElement>("#load-older-activity");
    assert(loadOlder);
    assert.equal(loadOlder.hidden, false);
    loadOlder.click();
    await flush();
    const afterOlder = window.document.querySelectorAll("#activity-rows tr");
    assert.equal(afterOlder.length, 3);
    assert.equal(afterOlder[2].getAttribute("data-event-id"), "8");
    assert.equal(loadOlder.hidden, true);

    assert(liveRefresh);
    liveRefresh();
    await new Promise((r) => setTimeout(r, 120));
    await flush();
    const afterLive = window.document.querySelectorAll("#activity-rows tr");
    assert.equal(afterLive.length, 4);
    assert.equal(afterLive[0].getAttribute("data-event-id"), "11");
    assert.equal(loadOlder.hidden, true);
  } finally {
    window.close();
  }
});

test("guild management UI handles empty activity and isolates activity fetch failures from queue", async () => {
  const html = await ejs.renderFile("src/web/views/guild-manage.ejs", {
    username: "Manager",
    avatarUrl: "",
    isAdmin: false,
    guildId: "guild",
    guildName: "Guild",
    guildIconUrl: null,
  });

  for (const mode of ["empty", "error"] as const) {
    const dom = new JSDOM(html, { url: "https://sashimi.example", runScripts: "outside-only" });
    const { window } = dom;
    window.setInterval = (() => 1) as typeof window.setInterval;
    Object.defineProperty(window.document, "hidden", { value: false });
    window.fetch = async (url) => {
      const pathname = String(url);
      if (pathname.endsWith("/settings")) {
        return Response.json({ volume: 50, autoplay_enabled: false, dj_role_id: null });
      }
      if (pathname.endsWith("/events")) {
        return mode === "empty"
          ? Response.json({ events: [], hasMore: false, nextCursor: null })
          : Response.json({ error: "Activity offline" }, { status: 500 });
      }
      return Response.json({
        revision: "v1",
        loading: false,
        player: null,
        tracks: [{ position: 1, title: "Still Plays", artist: "Artist", current: false }],
      });
    };
    try {
      window.eval(await readFile("src/web/public/guild-manage.js", "utf8"));
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(window.document.querySelectorAll("#full-queue li").length, 1);
      assert.equal(window.document.querySelectorAll("#activity-rows tr").length, 0);
      assert.equal(window.document.querySelector<HTMLButtonElement>("#load-older-activity")?.hidden, true);
      assert.equal(
        window.document.querySelector("#activity-status")?.textContent,
        mode === "empty" ? "No recent activity." : "Activity offline",
      );
      assert.equal(window.document.querySelector("#queue-status")?.textContent, "Queue is up to date.");
    } finally {
      window.close();
    }
  }
});
