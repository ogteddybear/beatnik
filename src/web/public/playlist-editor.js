(() => {
  const { guildId, playlistId, readOnly: initialReadOnly } = document.body.dataset;
  const serverPlaylists = guildId && `/dashboard/guilds/${encodeURIComponent(guildId)}/playlists`;
  const base = `${serverPlaylists ? `/api${serverPlaylists}` : "/api/playlists"}/${encodeURIComponent(playlistId)}`;
  const status = document.getElementById("editor-status");
  const list = document.getElementById("editor-tracks");
  let playlist;
  let busy = false;
  const isReadOnly = () => initialReadOnly === "true" || Boolean(playlist?.readOnly);
  async function request(url, method = "GET", body) {
    const response = await fetch(url, {
      method,
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", "X-Sashimi-Request": "playlists" },
      ...(body !== undefined
        ? { body: JSON.stringify(body) }
        : method === "POST"
          ? { body: "{}" }
          : {}),
    });
    if (!response.ok) {
      const error = await response.json().catch(() => null);
      throw new Error(
        error?.error || `Request failed (${response.status}). Refresh and try again.`,
      );
    }
    return response.json();
  }
  function button(text, action) {
    const element = document.createElement("button");
    element.type = "button";
    element.className = "btn btn-sm btn-outline-secondary";
    element.textContent = text;
    element.disabled = busy;
    element.addEventListener("click", action);
    return element;
  }
  async function action(work, message = "Playlist updated.") {
    if (busy) return;
    busy = true;
    document.querySelectorAll("button").forEach((button) => {
      button.disabled = true;
    });
    try {
      const result = await work();
      status.textContent = typeof result === "string" ? result : message;
    } catch (error) {
      status.textContent = error.message;
    } finally {
      busy = false;
      render();
      document.querySelectorAll("button").forEach((button) => {
        button.disabled = false;
      });
    }
  }
  function render() {
    list.replaceChildren();
    const readOnly = isReadOnly();
    for (const [index, track] of (playlist?.tracks || []).entries()) {
      const row = document.createElement("li");
      row.className = "list-group-item playlist-track-row";
      const title = document.createElement("span");
      title.className = "playlist-track-title";
      title.textContent = `${index + 1}. ${track.title}`;
      const download = document.createElement("a");
      download.className = "btn btn-sm btn-outline-secondary";
      download.href = `${base}/tracks/${encodeURIComponent(track.playlistTrackId)}/download`;
      download.dataset.exportLink = "";
      download.textContent = "Download";
      if (readOnly) {
        const controls = document.createElement("div");
        controls.className = "playlist-track-controls";
        controls.append(download);
        row.append(title, controls);
      } else {
        const handle = document.createElement("button");
        handle.type = "button";
        handle.setAttribute(
          "aria-label",
          `Drag ${track.title} to reorder; or use the arrow buttons`,
        );
        handle.className = "playlist-handle";
        handle.textContent = "⠿";
        const controls = document.createElement("div");
        controls.className = "playlist-track-controls";
        controls.append(
          download,
          button("↑", () => move(index, index - 1)),
          button("↓", () => move(index, index + 1)),
          button("Remove", () =>
            action(async () => {
              playlist = (await request(`${base}/tracks/${track.playlistTrackId}`, "DELETE"))
                .playlist;
            }),
          ),
        );
        row.append(handle, title, controls);
      }
      list.append(row);
    }
  }
  function move(from, to) {
    if (isReadOnly() || !playlist || to < 0 || to >= playlist.tracks.length) return;
    void action(async () => {
      const ids = playlist.tracks.map((track) => track.playlistTrackId);
      ids.splice(to, 0, ids.splice(from, 1)[0]);
      playlist = (await request(`${base}/reorder`, "POST", { trackIds: ids })).playlist;
    });
  }
  if (window.Sortable && initialReadOnly !== "true")
    window.Sortable.create(list, {
      handle: ".playlist-handle",
      onMove: () => !busy && !isReadOnly(),
      onEnd: (event) => {
        if (!busy && !isReadOnly() && event.oldIndex !== event.newIndex)
          move(event.oldIndex, event.newIndex);
        else render();
      },
    });
  document.getElementById("rename-playlist")?.addEventListener("submit", (event) => {
    event.preventDefault();
    void action(async () => {
      playlist = (
        await request(base, "PUT", { name: document.getElementById("playlist-name").value })
      ).playlist;
    });
  });
  document.getElementById("search-tracks")?.addEventListener("submit", (event) => {
    event.preventDefault();
    void action(async () => {
      const data = await request(
        `/api/search/youtube?q=${encodeURIComponent(document.getElementById("search-query").value)}`,
      );
      const results = document.getElementById("search-results");
      results.replaceChildren();
      for (const track of data.tracks) {
        const title = document.createElement("p");
        title.textContent = `${track.title} — ${track.channelName}`;
        const add = button("Add track", () =>
          action(async () => {
            playlist = (await request(`${base}/tracks`, "POST", { url: track.url })).playlist;
          }),
        );
        results.append(title, add);
      }
      if (!data.tracks.length) results.textContent = "No tracks found.";
    });
  });
  document.getElementById("spotify-import")?.addEventListener("submit", (event) => {
    event.preventDefault();
    void action(async () => {
      playlist = (
        await request(`${base}/import/spotify`, "POST", {
          playlist: document.getElementById("spotify-playlist").value.trim(),
        })
      ).playlist;
    });
  });
  document.getElementById("add-track-url")?.addEventListener("submit", (event) => {
    event.preventDefault();
    void action(async () => {
      const input = document.getElementById("track-url");
      playlist = (await request(`${base}/tracks`, "POST", { url: input.value.trim() })).playlist;
      input.value = "";
    });
  });
  document.getElementById("refresh-source-playlist")?.addEventListener("click", () => {
    void action(async () => {
      const result = await request(`${base}/refresh`, "POST");
      playlist = result.playlist;
      const completed = result.update?.completed ?? 0;
      const errors = result.update?.errors ?? 0;
      return `Refreshed from source (${completed} downloaded, ${errors} errors).`;
    });
  });
  document.getElementById("confirm-delete-playlist")?.addEventListener("click", () => {
    const modalElement = document.getElementById("delete-playlist-modal");
    if (modalElement) window.bootstrap?.Modal?.getInstance(modalElement)?.hide();
    void action(async () => {
      await request(base, "DELETE");
      (window.sashimiNavigate || ((url) => window.location.assign(url)))(serverPlaylists);
    });
  });
  async function load() {
    await action(async () => {
      playlist = (await request(base)).playlist;
      const nameInput = document.getElementById("playlist-name");
      if (nameInput) nameInput.value = playlist.name;
    });
  }
  document.addEventListener("click", async (event) => {
    const link = event.target?.closest?.("a[data-export-link]");
    if (!link) return;
    event.preventDefault();
    if (link.dataset.exportChecking === "1") return;
    const label = link.dataset.exportLabel || link.textContent;
    link.dataset.exportLabel = label;
    link.dataset.exportChecking = "1";
    link.textContent = "Preparing export…";
    try {
      const response = await fetch(link.href, {
        method: "HEAD",
        credentials: "same-origin",
        cache: "no-store",
      });
      if (response.status === 200) {
        window.clearTimeout(Number(link.dataset.exportTimer || 0));
        link.dataset.exportTimer = String(
          window.setTimeout(() => {
            link.textContent = label;
          }, 4000),
        );
        (window.sashimiNavigate || ((url) => { window.location.href = url; }))(link.href);
        return;
      }
      link.textContent = label;
      const body = (await response.text().catch(() => "")).trim();
      if (status) {
        status.textContent =
          body ||
          (response.status === 409
            ? "An export is already in progress. Wait for it to finish or cancel it first."
            : response.status === 400
              ? "Nothing to export."
              : response.status === 401
                ? "Sign in again to export playlists."
                : `Export failed (${response.status}).`);
      }
    } catch {
      link.textContent = label;
      if (status) status.textContent = "Could not start export. Refresh and try again.";
    } finally {
      delete link.dataset.exportChecking;
    }
  });
  document.getElementById("editor-refresh")?.addEventListener("click", () => void load());
  void load();
})();
