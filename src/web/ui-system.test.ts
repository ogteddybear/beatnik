import ejs from "ejs";
import { JSDOM } from "jsdom";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";

const locals = {
  username: "Listener",
  avatarUrl: "",
  isAdmin: true,
  statisticsTab: "events",
  inviteUrl: "/invite",
  guilds: [],
  guildId: "123",
  guildName: "Music club",
  message: "Authorization completed.",
  isAuthenticated: true,
};

for (const view of ["login", "dashboard", "admin", "guild-detail", "invite-result"]) {
  test(`${view} uses the shared theme and responsive viewport`, async () => {
    const html = await ejs.renderFile(`src/web/views/${view}.ejs`, locals);
    const { window } = new JSDOM(html);
    assert(window.document.querySelector('link[href="/static/dashboard.css"]'));
    assert(window.document.querySelector('meta[name="viewport"]'));
    assert(window.document.querySelector("h1.h2"));
    assert.equal(
      window.document.querySelector(".panel, .page-section, .table-dark, .text-secondary"),
      null,
    );
    // Dynamic Bootstrap progress widths/heights are the only inline styles.
    assert.equal(window.document.querySelector("[style]:not(.progress):not(.progress-bar)"), null);
    if (["dashboard", "admin", "guild-detail"].includes(view)) {
      assert(window.document.querySelector('nav[aria-label="Main navigation"]'));
    }
    window.close();
  });
}

test("all dashboard pages use unified layout, headings, cards, tables, and form labels", async () => {
  const fullViews: [string, Record<string, unknown>][] = [
    ["login", locals],
    ["invite-result", locals],
    ["spotify-result", { ...locals, success: true }],
    ["tidal-result", { ...locals, success: false }],
    ["stats", { ...locals, servers: 2, plays: 10, uptime: 120 }],
    ["dashboard", locals],
    ["admin", locals],
    ["admin-statistics", { ...locals, statisticsTab: "events" }],
    ["guild-detail", locals],
    [
      "bot-settings",
      {
        ...locals,
        guildCount: 1,
        providerIds: ["youtube"],
        settings: { status: "online", activity: "", providers: { youtube: true } },
      },
    ],
    ["servers", { ...locals, overview: { totalPlays: 0, topTrack: null }, guilds: [] }],
    [
      "recap",
      {
        ...locals,
        recap: { plays: 0, topTrack: null, topArtist: null, durationSeconds: 0, measuredPlays: 0 },
      },
    ],
    ["playlists", locals],
    ["playlist-editor", { ...locals, playlist: { id: "p1", name: "Mix", readOnly: false } }],
    ["guild-playlists", { ...locals, entries: [], page: 1, hasNext: false, globalEntries: [] }],
    ["guild-manage", { ...locals, guildIconUrl: null }],
    [
      "onboard",
      {
        ...locals,
        settings: {
          volume: 100,
          dj_role_id: null,
          default_text_channel_id: null,
          autoplay_enabled: false,
        },
        roles: [],
        channels: [],
      },
    ],
  ];
  const viewFiles = (await readdir("src/web/views")).filter((file) => file.endsWith(".ejs"));
  for (const file of viewFiles) {
    const source = await readFile(path.join("src/web/views", file), "utf8");
    if (file !== "layout-start.ejs" && file !== "layout-end.ejs") {
      assert.doesNotMatch(
        source,
        /<!doctype|<html\b|<body\b|<\/body>/i,
        `${file}: document shell tags belong only in layout-start/layout-end`,
      );
    }
    if (file !== "head.ejs") {
      assert.doesNotMatch(source, /<script\b/i, `${file}: scripts belong in head.ejs scripts slot`);
    } else {
      assert.doesNotMatch(
        source,
        /<script(?![^>]*\bsrc=)[^>]*>/i,
        "head.ejs: inline <script> blocks are disallowed",
      );
    }
  }
  const noNavViews = new Set(["login", "invite-result", "spotify-result", "tidal-result"]);
  for (const [view, viewLocals] of fullViews) {
    const template = await readFile(`src/web/views/${view}.ejs`, "utf8");
    assert.match(template, /include\(['"]layout-start['"]/);
    assert.match(template, /include\(['"]layout-end['"]\)/);
    const html = await ejs.renderFile(`src/web/views/${view}.ejs`, viewLocals);
    const { window } = new JSDOM(html);
    assert.equal(
      window.document.documentElement.getAttribute("data-lte-color-mode"),
      "off",
      `${view}: expected data-lte-color-mode="off"`,
    );
    assert(
      window.document.querySelector(
        'link[rel="stylesheet"][href="/static/vendor/adminlte/css/adminlte.min.css"]',
      ),
      `${view}: expected self-hosted adminlte.min.css`,
    );
    assert.equal(
      window.document.querySelector('link[href*="bootstrap.min.css"]'),
      null,
      `${view}: must not load separate bootstrap.min.css`,
    );
    if (noNavViews.has(view)) {
      assert(window.document.querySelector(".login-page"), `${view}: expected .login-page`);
      assert.equal(
        window.document.querySelector(".app-wrapper"),
        null,
        `${view}: unexpected .app-wrapper on no-nav page`,
      );
      assert.equal(
        window.document.querySelector(".app-sidebar"),
        null,
        `${view}: unexpected .app-sidebar on no-nav page`,
      );
      assert.equal(
        window.document.querySelector(".app-header"),
        null,
        `${view}: unexpected .app-header on no-nav page`,
      );
    } else if (view === "stats") {
      assert(window.document.querySelector(".app-wrapper"), `${view}: expected .app-wrapper`);
      assert(window.document.querySelector(".app-header"), `${view}: expected .app-header`);
      assert.equal(
        window.document.querySelector(".app-sidebar"),
        null,
        `${view}: unexpected .app-sidebar on public stats`,
      );
    } else {
      assert(window.document.querySelector(".app-wrapper"), `${view}: expected .app-wrapper`);
      assert(window.document.querySelector(".app-header"), `${view}: expected .app-header`);
      assert(window.document.querySelector(".app-sidebar"), `${view}: expected .app-sidebar`);
      assert(
        window.document.body.classList.contains("layout-fixed"),
        `${view}: expected body.layout-fixed`,
      );
      assert(
        window.document.body.classList.contains("sidebar-expand-lg"),
        `${view}: expected body.sidebar-expand-lg`,
      );
    }
    assert(window.document.querySelector("h1.h2"), `${view}: expected h1.h2`);
    assert(window.document.querySelector("footer"), `${view}: expected shared footer`);
    assert.equal(
      window.document.querySelector(".panel, .page-section, .table-dark, .text-secondary"),
      null,
      `${view}: unexpected legacy seam class`,
    );
    for (const label of window.document.querySelectorAll("label")) {
      const valid =
        label.classList.contains("form-label") ||
        label.classList.contains("form-check-label") ||
        label.classList.contains("visually-hidden");
      assert(valid, `${view}: bare <label> missing Bootstrap label class`);
    }
    for (const table of window.document.querySelectorAll("table")) {
      assert(table.classList.contains("table"), `${view}: table missing .table`);
      assert(table.classList.contains("table-striped"), `${view}: table missing .table-striped`);
      assert(table.classList.contains("table-hover"), `${view}: table missing .table-hover`);
      assert(table.classList.contains("align-middle"), `${view}: table missing .align-middle`);
    }
    window.close();
  }
});

test("activity has intentional empty, error, and validation feedback", async () => {
  const html = await ejs.renderFile("src/web/views/guild-detail.ejs", locals);
  const dom = new JSDOM(html, { runScripts: "outside-only", url: "https://sashimi.example" });
  const { window } = dom;
  window.setInterval = (() => 1) as typeof window.setInterval;
  Object.defineProperty(window.document, "hidden", { value: false });
  let failed = false;
  window.fetch = async (url) => {
    if (failed) return new Response("", { status: 503 });
    return Response.json(
      String(url).includes("/summary")
        ? { allTime: {}, storageUsed: "0 B", ranges: { day: {}, week: {}, month: {} } }
        : { events: [], hasMore: false },
    );
  };
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  try {
    window.eval(await readFile("src/web/public/dashboard-live.js", "utf8"));
    await flush();
    assert.match(
      window.document.getElementById("activity-rows")?.textContent || "",
      /No activity matches/,
    );
    const range = window.document.querySelector<HTMLSelectElement>("#range");
    assert(range);
    range.value = "custom";
    window.document
      .querySelector("#activity-filters")
      ?.dispatchEvent(new window.Event("submit", { cancelable: true }));
    assert.equal(window.document.getElementById("live-status")?.dataset.state, "warning");
    range.value = "7";
    failed = true;
    window.document
      .querySelector("#activity-filters")
      ?.dispatchEvent(new window.Event("submit", { cancelable: true }));
    await flush();
    assert.equal(window.document.getElementById("live-status")?.dataset.state, "error");
    assert.match(
      window.document.getElementById("activity-rows")?.textContent || "",
      /couldn’t be loaded/,
    );
    assert.equal(window.document.querySelector<HTMLButtonElement>("#load-older")?.disabled, false);
  } finally {
    window.close();
  }
});

test("theme text and action colors meet normal-text contrast", async () => {
  const css = await readFile("src/web/public/dashboard.css", "utf8");
  const color = (token: string) => {
    const match = css.match(new RegExp(`--${token}:\\s*(#[\\da-f]{6});`, "i"));
    assert(match, `Missing color token: ${token}`);
    const rgb = match[1].slice(1).match(/../g);
    assert(rgb);
    const channels = rgb.map((hex) => {
      const value = parseInt(hex, 16) / 255;
      return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    });
    return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
  };
  for (const [foreground, background] of [
    ["text-primary", "surface-raised"],
    ["text-secondary", "surface-raised"],
    ["text-primary", "brand-primary"],
    ["accent", "surface-section"],
    ["success", "success-surface"],
    ["warning", "warning-surface"],
    ["error", "error-surface"],
  ]) {
    const a = color(foreground);
    const b = color(background);
    assert(
      (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) >= 4.5,
      `${foreground} on ${background}`,
    );
  }
  assert.match(css, /prefers-reduced-motion: reduce/);
  assert.match(css, /:focus-visible/);
});
