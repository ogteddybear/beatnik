import ejs from "ejs";
import { JSDOM } from "jsdom";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

test("playlist editor safely renders tracks and wires rename, search, add, delete, import and drag", async () => {
  const html = await ejs.renderFile("src/web/views/playlist-editor.ejs", {
    playlist: { id: 1, name: "Playlist" },
    username: "User",
    avatarUrl: "",
    isAdmin: false,
  });
  const dom = new JSDOM(html, { runScripts: "outside-only", url: "https://sashimi.example" });
  const { window } = dom;
  let drag: ((event: { oldIndex: number; newIndex: number }) => void) | undefined;
  Object.assign(window, {
    Sortable: {
      create: (_element: unknown, options: { onEnd: typeof drag }) => {
        drag = options.onEnd;
      },
    },
  });
  const calls: { url: string; method: string; body: unknown }[] = [];
  window.fetch = async (url, options) => {
    const method = options?.method ?? "GET";
    assert.equal(new Headers(options?.headers).get("X-Sashimi-Request"), "playlists");
    calls.push({
      url: String(url),
      method,
      body: options?.body ? JSON.parse(String(options.body)) : null,
    });
    const tracks = [
      {
        title: "<script>Song</script>",
        channelName: "Artist",
        url: "https://youtu.be/song",
        playlistTrackId: 10,
      },
      { title: "Second", playlistTrackId: 11 },
    ];
    return Response.json(
      String(url).includes("/search/")
        ? { tracks: [tracks[0]] }
        : { playlist: { name: "Playlist", tracks } },
    );
  };
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  const submit = (id: string) =>
    window.document
      .getElementById(id)
      ?.dispatchEvent(new window.Event("submit", { cancelable: true }));
  try {
    window.eval(await readFile("src/web/public/playlist-editor.js", "utf8"));
    await flush();
    assert.equal(window.document.querySelectorAll("#editor-tracks li").length, 2);
    assert.equal(window.document.querySelector("#editor-tracks script"), null);
    submit("rename-playlist");
    await flush();
    assert(calls.some((call) => call.method === "PUT"));
    submit("search-tracks");
    await flush();
    window.document.querySelector<HTMLButtonElement>("#search-results button")?.click();
    await flush();
    assert(calls.some((call) => call.url.endsWith("/tracks") && call.method === "POST"));
    const remove = [
      ...window.document.querySelectorAll<HTMLButtonElement>("#editor-tracks button"),
    ].find((button) => button.textContent === "Remove");
    assert(remove);
    remove.click();
    await flush();
    assert(calls.some((call) => call.method === "DELETE" && call.url.endsWith("/tracks/10")));
    submit("spotify-import");
    await flush();
    assert(calls.some((call) => call.url.endsWith("/import/spotify")));
    assert(drag);
    drag({ oldIndex: 1, newIndex: 0 });
    await flush();
    assert(
      calls.some(
        (call) =>
          call.url.endsWith("/reorder") && JSON.stringify(call.body) === '{"trackIds":[11,10]}',
      ),
    );
  } finally {
    window.close();
  }
});

test("server playlist editor gates refresh on sourceUrl, uses BS5 delete modal, and renders read-only global views", async () => {
  // 1. Hand-built server playlist (no source URL): no Refresh from source button, BS5 delete modal present.
  const customHtml = await ejs.renderFile("src/web/views/playlist-editor.ejs", {
    playlist: { id: 5, name: "Hand-built", url: "", providerId: "custom", readOnly: false },
    guildId: "g1",
    guildName: "Guild One",
    username: "Manager",
    avatarUrl: "",
    isAdmin: false,
  });
  const customDom = new JSDOM(customHtml, { url: "https://sashimi.example" });
  try {
    assert.equal(customDom.window.document.getElementById("refresh-source-playlist"), null);
    assert(customDom.window.document.getElementById("delete-playlist-modal"));
    assert(customDom.window.document.getElementById("confirm-delete-playlist"));
    assert.equal(
      customDom.window.document
        .getElementById("delete-server-playlist")
        ?.getAttribute("data-bs-target"),
      "#delete-playlist-modal",
    );
  } finally {
    customDom.window.close();
  }

  // 2. Sourced server playlist: renders Refresh from source & wires refresh + BS5 confirm delete.
  const sourcedHtml = await ejs.renderFile("src/web/views/playlist-editor.ejs", {
    playlist: {
      id: 6,
      name: "Imported",
      url: "https://www.youtube.com/playlist?list=PL123",
      providerId: "youtube",
      readOnly: false,
    },
    guildId: "g1",
    guildName: "Guild One",
    username: "Manager",
    avatarUrl: "",
    isAdmin: false,
  });
  const sourcedDom = new JSDOM(sourcedHtml, {
    runScripts: "outside-only",
    url: "https://sashimi.example",
  });
  const calls: { url: string; method: string }[] = [];
  sourcedDom.window.fetch = async (url, options) => {
    calls.push({ url: String(url), method: options?.method ?? "GET" });
    if (String(url).endsWith("/refresh")) {
      return Response.json({
        playlist: { name: "Imported", tracks: [{ title: "Refreshed", playlistTrackId: 1 }] },
        update: { completed: 1, errors: 0 },
      });
    }
    if (options?.method === "DELETE") return Response.json({ deleted: true });
    return Response.json({ playlist: { name: "Imported", tracks: [] } });
  };
  let assigned = "";
  Object.assign(sourcedDom.window, {
    sashimiNavigate: (target: string) => {
      assigned = target;
    },
  });
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  try {
    sourcedDom.window.eval(await readFile("src/web/public/playlist-editor.js", "utf8"));
    await flush();
    const refreshBtn = sourcedDom.window.document.getElementById("refresh-source-playlist");
    assert(refreshBtn);
    refreshBtn.click();
    await flush();
    assert(calls.some((c) => c.method === "POST" && c.url.endsWith("/refresh")));
    assert.match(sourcedDom.window.document.querySelector("#editor-tracks")?.textContent ?? "", /Refreshed/);
    const confirmBtn = sourcedDom.window.document.getElementById("confirm-delete-playlist");
    assert(confirmBtn);
    confirmBtn.click();
    await flush();
    assert(
      calls.some(
        (c) => c.method === "DELETE" && c.url.endsWith("/api/dashboard/guilds/g1/playlists/6"),
      ),
    );
    assert.equal(assigned, "/dashboard/guilds/g1/playlists");
  } finally {
    sourcedDom.window.close();
  }

  // 3. Global read-only view: omits mutation forms, buttons, and track reorder/remove controls.
  const globalHtml = await ejs.renderFile("src/web/views/playlist-editor.ejs", {
    playlist: {
      id: 7,
      name: "Shared Mix",
      url: "https://www.youtube.com/playlist?list=PLGLOBAL",
      providerId: "youtube",
      readOnly: true,
    },
    guildId: "g1",
    guildName: "Guild One",
    username: "Manager",
    avatarUrl: "",
    isAdmin: false,
  });
  const globalDom = new JSDOM(globalHtml, {
    runScripts: "outside-only",
    url: "https://sashimi.example",
  });
  globalDom.window.fetch = async () =>
    Response.json({
      playlist: {
        name: "Shared Mix",
        readOnly: true,
        tracks: [{ title: "Global Song", playlistTrackId: 20 }],
      },
    });
  try {
    assert.equal(globalDom.window.document.getElementById("rename-playlist"), null);
    assert.equal(globalDom.window.document.getElementById("search-tracks"), null);
    assert.equal(globalDom.window.document.getElementById("add-track-url"), null);
    assert.equal(globalDom.window.document.getElementById("refresh-source-playlist"), null);
    assert.equal(globalDom.window.document.getElementById("delete-server-playlist"), null);
    globalDom.window.eval(await readFile("src/web/public/playlist-editor.js", "utf8"));
    await flush();
    assert.equal(globalDom.window.document.querySelectorAll("#editor-tracks li").length, 1);
    assert.equal(globalDom.window.document.querySelectorAll("#editor-tracks button").length, 0);
  } finally {
    globalDom.window.close();
  }

  // 4. Server playlists index renders create form and read-only global section.
  const listHtml = await ejs.renderFile("src/web/views/guild-playlists.ejs", {
    guildId: "g1",
    guildName: "Guild One",
    entries: [{ int_id: 5, title: "Hand-built" }],
    globalEntries: [{ int_id: 7, title: "Shared Mix" }],
    hasNext: false,
    page: 1,
    username: "Manager",
    avatarUrl: "",
    isAdmin: false,
  });
  const listDom = new JSDOM(listHtml, {
    runScripts: "outside-only",
    url: "https://sashimi.example",
  });
  let createCall: { url: string; body: unknown } | undefined;
  listDom.window.fetch = async (url, options) => {
    createCall = {
      url: String(url),
      body: options?.body ? JSON.parse(String(options.body)) : null,
    };
    return Response.json({ playlist: { id: 9 } }, { status: 201 });
  };
  let createdRedirect = "";
  Object.assign(listDom.window, {
    sashimiNavigate: (target: string) => {
      createdRedirect = target;
    },
  });
  try {
    assert.match(listDom.window.document.body.textContent ?? "", /Shared Mix/);
    assert.match(listDom.window.document.body.textContent ?? "", /Read-only/);
    listDom.window.eval(await readFile("src/web/public/guild-playlists.js", "utf8"));
    const input = listDom.window.document.querySelector<HTMLInputElement>("#guild-playlist-name");
    assert(input);
    input.value = "Friday Mix";
    listDom.window.document
      .getElementById("create-guild-playlist")
      ?.dispatchEvent(new listDom.window.Event("submit", { cancelable: true }));
    await flush();
    assert.equal(createCall?.url, "/api/dashboard/guilds/g1/playlists");
    assert.deepEqual(createCall?.body, { name: "Friday Mix" });
    assert.equal(createdRedirect, "/dashboard/guilds/g1/playlists/9");
  } finally {
    listDom.window.close();
  }
});
