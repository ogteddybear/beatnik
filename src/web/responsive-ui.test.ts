import ejs from "ejs";
import { JSDOM } from "jsdom";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

test("charts use horizontal rankings and recolor existing canvases when the theme changes", async () => {
  const html = await ejs.renderFile("src/web/views/statistics.ejs", {
    statisticsUrl: "/statistics",
  });
  const dom = new JSDOM(html, { runScripts: "outside-only", url: "https://sashimi.example" });
  interface ChartOptions {
    indexAxis: string;
    plugins: { legend: { labels: { color: string } } };
    scales?: Record<string, { ticks: { color: string }; grid: { color: string } }>;
  }
  const options: ChartOptions[] = [];
  let updated = 0;
  Object.assign(dom.window, {
    Chart: class {
      options: ChartOptions;
      constructor(_canvas: unknown, config: { options: ChartOptions }) {
        this.options = config.options;
        options.push(this.options);
      }
      update() {
        updated++;
      }
      destroy() {
        /* No canvas resources in this test. */
      }
    },
  });
  dom.window.fetch = async () =>
    Response.json({
      days: [{ day: "2026-11-27", plays: 1 }],
      topTracks: [{ title: "A long track", requests: 3 }],
      distribution: { commands: 1, plays: 1, skips: 0 },
    });
  try {
    dom.window.document.documentElement.style.setProperty("--text-secondary", "#aab7d1");
    dom.window.eval(await readFile("src/web/public/statistics.js", "utf8"));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(options.length, 3);
    assert.equal(options[1].indexAxis, "y");
    dom.window.document.documentElement.style.setProperty("--text-secondary", "#485b77");
    dom.window.document.dispatchEvent(new dom.window.CustomEvent("sashimi:theme"));
    assert.equal(updated, 3);
    assert(options.every((option) => option.plugins.legend.labels.color === "#485b77"));
    assert.equal(options[0].scales?.x.ticks.color, "#485b77");
  } finally {
    dom.window.close();
  }
});

test("shared layouts avoid broken avatars and provide bounded charts and mobile action layouts", async () => {
  const navbar = await ejs.renderFile("src/web/views/navbar.ejs", {
    avatarUrl: "",
    username: "User",
    isAdmin: true,
    active: "admin",
  });
  assert.doesNotMatch(navbar, /<img/);
  assert.match(navbar, /avatar-placeholder/);
  const css = await readFile("src/web/public/dashboard.css", "utf8");
  assert.match(css, /--bs-btn-color:\s*var\(--on-primary\)/);
  assert.match(css, /\.statistics-chart-tracks\s*\{\s*height:\s*400px/);
  assert.match(css, /\.playlist-handle[\s\S]*?touch-action:\s*none/);
  assert.match(css, /\.page-header\s*>\s*div:first-child\s*\{[\s\S]*?flex:\s*1 1 24rem/);
  assert.doesNotMatch(css, /\.page-header\s*>\s*div\s*\{/);
  assert.match(css, /\.sidebar-expand-lg\.layout-fixed\s+\.app-main\s*\{\s*overflow:\s*visible\s*;?\s*\}/);
  assert.doesNotMatch(css, /\.navbar-toggler|\.navbar-collapse|\.input-group-text/);
  assert.match(css, /@media\s*\(max-width:\s*575\.98px\)[\s\S]*?\.page-header\s+\.header-actions\s*\{[\s\S]*?width:\s*100%/);
  assert.doesNotMatch(css, /@media\s*\(max-width:\s*575\.98px\)[\s\S]*?\n\s*\.header-actions\s*\{/);
  assert.doesNotMatch(css, /@media\s*\(max-width:\s*991\.98px\)[\s\S]*?\.navbar-nav\s*\{/);
  for (const [view, viewLocals] of [
    ["admin", { avatarUrl: "", username: "User", isAdmin: true, guilds: [] }],
    [
      "admin-statistics",
      { avatarUrl: "", username: "User", isAdmin: true, statisticsTab: "overview" },
    ],
    ["dashboard", { avatarUrl: "", username: "User", isAdmin: false, inviteUrl: "/invite", guilds: [] }],
  ] as const) {
    const html = await ejs.renderFile(`src/web/views/${view}.ejs`, { ...viewLocals });
    const { window } = new JSDOM(html);
    const header = window.document.querySelector(".page-header");
    assert(header, `${view}: expected .page-header`);
    assert(header.classList.contains("justify-content-between"));
    assert(header.classList.contains("flex-wrap"));
    assert.equal(header.firstElementChild?.tagName, "DIV");
    assert(!header.firstElementChild?.classList.contains("header-actions"));
    if (view !== "dashboard") {
      const actions = header.querySelector(".header-actions");
      assert(actions, `${view}: expected .header-actions`);
      assert.equal(actions.parentElement, header);
    }
    window.close();
  }
  const playlists = await ejs.renderFile("src/web/views/playlists.ejs", {
    avatarUrl: "",
    username: "User",
    isAdmin: false,
  });
  assert.match(playlists, /flex-column flex-sm-row/);
});
