import type { PlayerState } from "@/core/player";
import ejs from "ejs";
import { JSDOM } from "jsdom";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

test("live player widget renders safe titles, progress, upcoming tracks, pauses and idle", async () => {
  const player: PlayerState = {
    status: "playing",
    track: {
      id: "one",
      title: "<script>Track</script>",
      artist: "Artist",
      thumbnail: "https://example.com/cover.jpg",
      durationSeconds: 100,
    },
    progressSeconds: 25,
    progressPercent: 25,
    loopMode: "off",
    nextTracks: Array.from({ length: 7 }, (_, id) => ({
      id: String(id),
      title: `Next ${id}`,
      artist: "Artist",
      thumbnail: "",
      durationSeconds: 60,
    })),
  };
  const guild: { id: string; name: string; iconUrl: null; player: PlayerState | null } = {
    id: "guild",
    name: "Music club",
    iconUrl: null,
    player,
  };
  const html = await ejs.renderFile("src/web/views/dashboard.ejs", {
    username: "Listener",
    avatarUrl: "",
    isAdmin: false,
    guilds: [],
    inviteUrl: "/invite",
  });
  const dom = new JSDOM(html, { runScripts: "outside-only", url: "https://sashimi.example" });
  const { window } = dom;
  let tick: () => void = () => {
    throw new Error("No poll registered");
  };
  window.setInterval = ((callback: () => void) => {
    tick = callback;
    return 1;
  }) as typeof window.setInterval;
  Object.defineProperty(window.document, "hidden", { value: false });
  let pendingControl!: (response: Response) => void;
  const controls: { url: string; options: RequestInit }[] = [];
  let denied = false;
  let savedQueue: unknown;
  window.prompt = () => "Saved queue";
  window.fetch = async (url, options) => {
    if (String(url) === "/api/playlists") {
      savedQueue = JSON.parse(String(options?.body));
      assert.equal(new Headers(options?.headers).get("X-Sashimi-Request"), "playlists");
      return Response.json({ playlist: { id: 1 } }, { status: 201 });
    }
    if (options?.method === "POST") {
      controls.push({ url: String(url), options });
      if (denied) return new Response("", { status: 403 });
      return new Promise<Response>((resolve) => {
        pendingControl = resolve;
      });
    }
    if (String(url).endsWith("/queue")) return Response.json({ revision: "rev-1" });
    return Response.json({ guilds: [guild] });
  };
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  try {
    window.eval(await readFile("src/web/public/dashboard-live.js", "utf8"));
    await flush();
    const root = window.document.getElementById("live-players");
    assert(root);
    assert.equal(root.querySelector("h3")?.textContent, "<script>Track</script>");
    assert.equal(root.querySelector("script"), null);
    assert.equal(root.querySelectorAll("li").length, 5);
    assert.equal(root.querySelector<HTMLElement>(".progress-bar")?.style.width, "25%");
    assert(root.querySelector("img"));
    const queuedImage = root.querySelector("img");
    tick();
    await flush();
    assert.equal(
      root.querySelector("img"),
      queuedImage,
      "queue progress refreshes preserve artwork too",
    );
    root.querySelector<HTMLButtonElement>('[data-player-action="pause"]')?.click();
    assert.equal(root.querySelectorAll("button:disabled").length, 3);
    assert(root.querySelector(".spinner-border"));
    assert.deepEqual(JSON.parse(String(controls[0].options.body)), { action: "pause" });
    assert.equal(new Headers(controls[0].options.headers).get("X-Sashimi-Request"), "control");
    player.status = "paused";
    tick();
    await flush();
    assert(
      root.querySelector(".spinner-border"),
      "Polling must preserve pending state even after the action takes effect",
    );
    pendingControl(Response.json({ player }));
    await flush();
    assert.equal(root.querySelector(".spinner-border"), null);
    assert.equal(root.querySelectorAll("button:disabled").length, 0);
    assert(root.querySelector('[data-player-action="resume"]'));
    denied = true;
    root.querySelector<HTMLButtonElement>('[data-player-action="skip"]')?.click();
    await flush();
    assert.match(
      window.document.getElementById("player-control-status")?.textContent ?? "",
      /permission/,
    );
    assert.equal(controls.length, 2, "Failed controls must not be automatically retried");
    assert.equal(controls[1].url, "/api/dashboard/guilds/guild/queue/skip");
    assert.equal(new Headers(controls[1].options.headers).get("X-Sashimi-Request"), "guild");
    assert.equal(new Headers(controls[1].options.headers).get("X-Queue-Revision"), "rev-1");
    denied = false;
    root.querySelector<HTMLButtonElement>("[data-save-queue]")?.click();
    await flush();
    assert.deepEqual(savedQueue, { name: "Saved queue", guildId: "guild" });
    tick();
    await flush();
    assert.match(root.textContent ?? "", /paused/);
    assert.match(root.textContent ?? "", /0:25 \/ 1:40/);
    player.isLive = true;
    player.track.thumbnail = "https://www.technobase.fm/media/icons/tb/apple-touch-icon.png";
    player.liveMetadata = { streamTitle: "<script>ICY title</script>", title: "ICY title" };
    tick();
    await flush();
    assert.equal(
      root.querySelector("[data-live-metadata]")?.textContent,
      "🎵 <script>ICY title</script>",
    );
    assert.equal(root.querySelector("script"), null);
    const stationImage = root.querySelector<HTMLImageElement>("img");
    assert.ok(stationImage);
    assert.equal(
      new URL(stationImage.src).pathname,
      `/api/image-proxy/${Buffer.from(player.track.thumbnail).toString("base64url")}`,
    );
    assert.equal(root.querySelector('[role="progressbar"]'), null);
    assert.equal(root.querySelector('[data-player-action="skip"]'), null);
    let artworkWrites = 0;
    const observer = new window.MutationObserver((records) => {
      artworkWrites += records.filter((record) => record.type === "attributes").length;
    });
    observer.observe(root, { subtree: true, attributes: true, attributeFilter: ["src"] });
    player.liveMetadata = { streamTitle: "Next radio song", title: "Next radio song" };
    tick();
    await flush();
    assert.equal(
      root.querySelector("img"),
      stationImage,
      "radio metadata updates must preserve the existing artwork node",
    );
    assert.match(root.querySelector("[data-live-metadata]")?.textContent ?? "", /Next radio song/);
    tick();
    await flush();
    assert.equal(
      root.querySelector("img"),
      stationImage,
      "unchanged dashboard polls must not recreate the radio artwork",
    );
    assert.equal(artworkWrites, 0, "unchanged artwork must not have its src reassigned");
    player.status = "loading";
    tick();
    await flush();
    assert.equal(root.querySelector("img"), stationImage, "reconnect status must preserve artwork");
    assert.equal(artworkWrites, 0);
    assert.match(root.textContent ?? "", /Connecting/);
    player.status = "playing";
    player.track.thumbnail = "https://www.housetime.fm/media/icons/ht/apple-touch-icon.png";
    tick();
    await flush();
    assert.equal(root.querySelector("img"), stationImage);
    assert.equal(artworkWrites, 1, "switching artwork updates src exactly once");
    assert.equal(
      new URL(stationImage.src).pathname,
      `/api/image-proxy/${Buffer.from(player.track.thumbnail).toString("base64url")}`,
    );
    observer.disconnect();
    root.querySelector<HTMLButtonElement>('[data-player-action="stop"]')?.click();
    assert(root.querySelector(".spinner-border"));
    guild.player = null;
    pendingControl(Response.json({ player: null }));
    await flush();
    assert.match(root.textContent ?? "", /Nothing is playing/);
    assert.equal(root.querySelector("img"), null);

    // Multi-guild rendering: each card shows its own guild name, link, and icon (or fallback),
    // and uses btn-outline-secondary rather than btn-outline-light.
    guild.player = { ...player, isLive: false };
    const secondGuild = {
      id: "guild-2",
      name: "Jazz lounge",
      iconUrl: "https://cdn.discordapp.com/icons/guild-2/abc.png",
      player: {
        ...player,
        isLive: false,
        track: { ...player.track, title: "Blue Note", thumbnail: "" },
      },
    };
    window.fetch = async () => Response.json({ guilds: [guild, secondGuild] });
    tick();
    await flush();
    const firstCard = root.querySelector('[data-player-guild-id="guild"]');
    const secondCard = root.querySelector('[data-player-guild-id="guild-2"]');
    assert(firstCard && secondCard);
    assert.equal(
      firstCard.querySelector("[data-player-guild-name]")?.textContent,
      "Music club",
    );
    assert.equal(
      firstCard.querySelector<HTMLAnchorElement>("[data-player-guild-name]")?.getAttribute("href"),
      "/dashboard/guilds/guild",
    );
    assert.equal(
      firstCard.querySelector("[data-player-guild-placeholder]")?.textContent,
      "M",
    );
    assert.equal(
      secondCard.querySelector("[data-player-guild-name]")?.textContent,
      "Jazz lounge",
    );
    const secondIcon = secondCard.querySelector<HTMLImageElement>("[data-player-guild-icon]");
    assert(secondIcon);
    assert.equal(
      new URL(secondIcon.src).pathname,
      `/api/image-proxy/${Buffer.from(secondGuild.iconUrl).toString("base64url")}`,
    );
    assert.equal(root.querySelector(".btn-outline-light"), null);
    assert(root.querySelector(".btn-outline-secondary"));

    // Subsequent poll reuses the guild bar and <img> element instance, updating status text only.
    secondGuild.player = { ...secondGuild.player, status: "paused" };
    tick();
    await flush();
    assert.strictEqual(
      secondCard.querySelector<HTMLImageElement>("[data-player-guild-icon]"),
      secondIcon,
    );
    assert.match(
      secondCard.querySelector("[data-player-guild-status]")?.textContent ?? "",
      /^paused · Loop:/,
    );
  } finally {
    window.close();
  }
});
