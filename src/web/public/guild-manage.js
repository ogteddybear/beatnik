(() => {
  const base = `/api/dashboard/guilds/${encodeURIComponent(document.body.dataset.guildId)}`;
  const list = document.getElementById("full-queue");
  const status = document.getElementById("queue-status");
  const playerRoot = document.getElementById("guild-now-playing");
  const playerStatus = document.getElementById("guild-player-status");
  const playerControls = document.getElementById("guild-player-controls");
  const toggleBtn = document.getElementById("player-toggle");
  const skipBtn = document.getElementById("player-skip");
  const stopBtn = document.getElementById("player-stop");
  const shuffleBtn = document.getElementById("queue-shuffle");
  const clearBtn = document.getElementById("queue-clear");
  let snapshot = null;
  let busy = false;
  let dragging = false;
  let polling = false;
  let version = 0;
  async function request(path, options = {}) {
    const response = await fetch(base + path, {
      credentials: "same-origin",
      ...options,
      headers: {
        "Content-Type": "application/json",
        "X-Sashimi-Request": "guild",
        ...options.headers,
      },
    });
    if (!response.ok) {
      const body = await response.json().catch(() => null);
      throw new Error(
        body?.error || `Request failed (${response.status}). Check your permissions and refresh.`,
      );
    }
    return response.json();
  }
  function button(label, text, action, disabled) {
    const element = document.createElement("button");
    element.type = "button";
    element.className = "btn btn-sm btn-outline-secondary";
    element.textContent = text;
    element.setAttribute("aria-label", label);
    element.disabled = disabled;
    element.addEventListener("click", action);
    return element;
  }
  function renderPlayer(player) {
    if (!playerRoot) return;
    if (!player) {
      if (playerStatus) playerStatus.textContent = "Idle";
      const empty = document.createElement("p");
      empty.className = "text-body-secondary mb-0";
      empty.textContent = "Nothing is playing right now.";
      playerRoot.replaceChildren(empty);
      return;
    }
    if (playerStatus) {
      playerStatus.textContent = player.isLive
        ? `🔴 LIVE · ${player.status === "loading" ? "Connecting…" : player.status}`
        : `${player.status} · Loop: ${player.loopMode}`;
    }
    const header = document.createElement("div");
    header.className = "d-flex align-items-center gap-3";
    if (/^(?:https?:\/\/|\/api\/image-proxy\/)/i.test(player.track.thumbnail || "")) {
      const thumb = document.createElement("img");
      thumb.alt = "";
      thumb.width = 56;
      thumb.height = 56;
      thumb.className = "rounded object-fit-cover";
      thumb.src = player.track.thumbnail;
      thumb.addEventListener("error", () => {
        thumb.hidden = true;
      });
      header.append(thumb);
    }
    const identity = document.createElement("div");
    const title = document.createElement("h3");
    title.className = "h5 mb-1";
    title.textContent = player.track.title;
    const artist = document.createElement("p");
    artist.className = "text-body-secondary mb-0";
    artist.textContent = player.track.artist;
    identity.append(title, artist);
    if (player.isLive && player.liveMetadata?.streamTitle) {
      const liveTitle = document.createElement("p");
      liveTitle.className = "small mt-2 mb-0";
      liveTitle.textContent = `🎵 ${player.liveMetadata.streamTitle}`;
      identity.append(liveTitle);
    }
    header.append(identity);
    playerRoot.replaceChildren(header);
    if (!player.isLive) {
      const time = (seconds) => {
        const value = Math.max(0, Math.floor(seconds));
        return `${Math.floor(value / 60)}:${String(value % 60).padStart(2, "0")}`;
      };
      const pos = document.createElement("p");
      pos.className = "small text-body-secondary mt-2 mb-1";
      pos.textContent = `${time(player.progressSeconds)} / ${player.track.durationSeconds ? time(player.track.durationSeconds) : "Live"}`;
      const progress = document.createElement("div");
      progress.className = "progress";
      progress.setAttribute("role", "progressbar");
      progress.setAttribute("aria-label", "Playback progress");
      progress.setAttribute("aria-valuemin", "0");
      progress.setAttribute("aria-valuemax", "100");
      const pct = Math.max(0, Math.min(100, player.progressPercent));
      progress.setAttribute("aria-valuenow", String(pct));
      const bar = document.createElement("div");
      bar.className = "progress-bar bg-primary";
      bar.style.width = `${pct}%`;
      progress.append(bar);
      playerRoot.append(pos, progress);
    }
  }
  function renderControls(player) {
    const loading = busy || snapshot?.loading;
    if (playerControls) playerControls.hidden = !player;
    if (toggleBtn) {
      const action = player?.status === "paused" ? "resume" : "pause";
      toggleBtn.textContent = action === "resume" ? "Resume" : "Pause";
      toggleBtn.dataset.playerAction = action;
      toggleBtn.hidden = !player || !!player.isLive;
      toggleBtn.disabled = loading || !player || !!player.isLive || player.status === "loading";
    }
    if (skipBtn) {
      skipBtn.hidden = !player || !!player.isLive;
      skipBtn.disabled = loading || !player || !!player.isLive || player.status === "loading";
    }
    if (stopBtn) {
      stopBtn.hidden = !player;
      stopBtn.disabled = busy || !player;
    }
    const hasUpcoming = Boolean(
      snapshot && snapshot.tracks.some((track) => !track.current && !track.played),
    );
    const queueDisabled = loading || !snapshot || !!player?.isLive || !hasUpcoming;
    if (shuffleBtn) shuffleBtn.disabled = queueDisabled;
    if (clearBtn) clearBtn.disabled = queueDisabled;
  }
  function render() {
    const player = snapshot?.player ?? null;
    renderPlayer(player);
    renderControls(player);
    list.replaceChildren();
    for (const track of snapshot.tracks) {
      const row = document.createElement("li");
      row.className = "list-group-item d-flex flex-wrap align-items-center gap-2";
      const handle = document.createElement("span");
      handle.className = "queue-drag-handle";
      handle.textContent = "⠿";
      handle.title = "Drag to reorder";
      handle.setAttribute("aria-hidden", "true");
      const title = document.createElement("span");
      title.className = "flex-grow-1 text-break";
      title.textContent = `${track.position}. ${track.title} — ${track.artist}${track.current ? " · Current" : track.played ? " · Played" : ""}`;
      const disabled = busy || snapshot.loading;
      row.append(
        handle,
        title,
        button(
          `Move ${track.title} up`,
          "↑",
          () => mutate("/queue/reorder", { from: track.position, to: track.position - 1 }),
          disabled || track.position === 1,
        ),
        button(
          `Move ${track.title} down`,
          "↓",
          () => mutate("/queue/reorder", { from: track.position, to: track.position + 1 }),
          disabled || track.position === snapshot.tracks.length,
        ),
        button(
          `Remove ${track.title}`,
          "🗑",
          () => mutate(`/queue/${track.position}`, null, "DELETE"),
          disabled,
        ),
      );
      list.append(row);
    }
  }
  async function refresh() {
    if (busy || dragging || polling || document.hidden) return;
    polling = true;
    const started = version;
    try {
      const data = await request("/queue");
      if (busy || dragging || started !== version) return;
      snapshot = data;
      render();
      status.textContent = snapshot.tracks.length ? "Queue is up to date." : "The queue is empty.";
    } catch (error) {
      status.textContent = error.message;
    } finally {
      polling = false;
    }
  }
  async function mutate(path, body, method = "POST") {
    if (busy || !snapshot) return;
    version++;
    busy = true;
    render();
    try {
      snapshot = await request(path, {
        method,
        headers: { "X-Queue-Revision": snapshot.revision },
        body: body !== undefined && body !== null ? JSON.stringify(body) : method === "POST" ? "{}" : undefined,
      });
      status.textContent = "Queue updated.";
    } catch (error) {
      status.textContent = error.message;
    } finally {
      busy = false;
      render();
    }
  }
  async function control(action) {
    if (busy || !snapshot) return;
    version++;
    busy = true;
    render();
    try {
      const response = await fetch(`${base}/control`, {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
          "X-Sashimi-Request": "control",
        },
        body: JSON.stringify({ action }),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        throw new Error(
          body?.error || `Request failed (${response.status}). Check your permissions and refresh.`,
        );
      }
      snapshot = await request("/queue");
      status.textContent =
        action === "stop" ? "Playback stopped and queue cleared." : "Playback updated.";
    } catch (error) {
      status.textContent = error.message;
    } finally {
      busy = false;
      render();
    }
  }
  if (window.Sortable) {
    window.Sortable.create(list, {
      handle: ".queue-drag-handle",
      animation: 150,
      onMove: () => !busy && !snapshot?.loading,
      onStart: () => {
        dragging = true;
      },
      onEnd: (event) => {
        dragging = false;
        if (!busy && snapshot && !snapshot.loading && event.oldIndex !== event.newIndex)
          void mutate("/queue/reorder", { from: event.oldIndex + 1, to: event.newIndex + 1 });
        else if (snapshot) render();
      },
    });
  }
  const settingsStatus = document.getElementById("settings-status");
  const fields = document.getElementById("settings-fields");
  async function loadSettings() {
    try {
      const settings = await request("/settings");
      document.getElementById("volume").value = settings.volume;
      document.getElementById("autoplay").checked = settings.autoplay_enabled;
      document.getElementById("dj-role").value = settings.dj_role_id || "";
      fields.disabled = false;
      settingsStatus.textContent = "";
    } catch (error) {
      settingsStatus.textContent = error.message;
    }
  }
  document.getElementById("guild-settings").addEventListener("submit", async (event) => {
    event.preventDefault();
    fields.disabled = true;
    try {
      await request("/settings", {
        method: "POST",
        body: JSON.stringify({
          volume: Number(document.getElementById("volume").value),
          autoplay_enabled: document.getElementById("autoplay").checked,
          dj_role_id: document.getElementById("dj-role").value.trim() || null,
        }),
      });
      settingsStatus.textContent = "Settings saved.";
    } catch (error) {
      settingsStatus.textContent = error.message;
    } finally {
      fields.disabled = false;
    }
  });
  const activityRows = document.getElementById("activity-rows");
  const activityStatus = document.getElementById("activity-status");
  const loadOlderBtn = document.getElementById("load-older-activity");
  const activitySeen = new Set();
  let activityLatestId = 0;
  let activityNextCursor = null;
  let activityBusy = false;

  function renderActivityRow(event) {
    const row = document.createElement("tr");
    row.dataset.eventId = event.id;
    if (["command_error", "player_error"].includes(event.eventType))
      row.classList.add("border-start", "border-danger");
    for (const [index, value] of [
      event.time,
      event.username || event.user,
      event.eventType,
      event.action,
      event.details,
    ].entries()) {
      const cell = document.createElement("td");
      if (
        index === 2 ||
        (index === 3 && (event.action === "download" || event.action === "export"))
      ) {
        const badge = document.createElement("span");
        badge.className = "event-badge";
        badge.dataset.kind = index === 2 ? event.eventType : event.action;
        badge.textContent = value;
        cell.append(badge);
      } else if (index === 4 && typeof event.metadataHtml === "string") {
        // Server-rendered by event-metadata.ejs with escaped values.
        cell.innerHTML = event.metadataHtml;
      } else {
        cell.textContent = value;
      }
      if (index === 4) cell.classList.add("event-details");
      if (index === 1 && event.userId) {
        const subtitle = document.createElement("small");
        subtitle.className = "text-body-secondary d-block";
        subtitle.textContent = event.userId;
        cell.append(subtitle);
      }
      if (index === 4 && event.trackName) {
        const title = document.createElement("strong");
        title.className = "d-block mb-1";
        title.textContent = event.trackName;
        cell.prepend(title);
      }
      row.append(cell);
    }
    return row;
  }

  async function loadActivity({ mode }) {
    if (!activityRows || activityBusy) return;
    if (mode === "live" && (document.hidden || !activityLatestId)) return;
    if (mode === "older" && !activityNextCursor) return;
    activityBusy = true;
    activityRows.setAttribute("aria-busy", "true");
    if (loadOlderBtn) loadOlderBtn.disabled = true;
    try {
      const query =
        mode === "older"
          ? `?before=${encodeURIComponent(activityNextCursor)}`
          : mode === "live"
            ? `?since=${encodeURIComponent(activityLatestId)}`
            : "";
      const data = await request(`/events${query}`);
      const items = Array.isArray(data.events) ? data.events : [];
      if (mode === "initial") {
        activitySeen.clear();
        activityRows.replaceChildren();
        for (const event of items) {
          if (activitySeen.has(event.id)) continue;
          activitySeen.add(event.id);
          activityRows.append(renderActivityRow(event));
        }
        activityLatestId = activityRows.firstElementChild
          ? Number(activityRows.firstElementChild.dataset.eventId)
          : 0;
        activityNextCursor = data.nextCursor ?? null;
        if (loadOlderBtn) loadOlderBtn.hidden = !data.hasMore;
        if (activityStatus) {
          activityStatus.textContent = activityRows.children.length ? "" : "No recent activity.";
        }
      } else if (mode === "older") {
        for (const event of items) {
          if (activitySeen.has(event.id)) continue;
          activitySeen.add(event.id);
          activityRows.append(renderActivityRow(event));
        }
        activityNextCursor = data.nextCursor ?? null;
        if (loadOlderBtn) loadOlderBtn.hidden = !data.hasMore;
        if (activityStatus && activityRows.children.length) activityStatus.textContent = "";
      } else if (mode === "live") {
        for (const event of items) {
          if (activitySeen.has(event.id)) continue;
          activitySeen.add(event.id);
          activityRows.prepend(renderActivityRow(event));
        }
        if (activityRows.firstElementChild) {
          activityLatestId = Number(activityRows.firstElementChild.dataset.eventId);
        }
        if (activityStatus && activityRows.children.length) activityStatus.textContent = "";
      }
    } catch (error) {
      if (activityStatus) activityStatus.textContent = error.message;
    } finally {
      activityBusy = false;
      activityRows.setAttribute("aria-busy", "false");
      if (loadOlderBtn) loadOlderBtn.disabled = false;
    }
  }

  function refreshAll() {
    void refresh();
    void loadActivity({ mode: "live" });
  }

  document.getElementById("refresh-queue").addEventListener("click", () => void refresh());
  loadOlderBtn?.addEventListener("click", () => void loadActivity({ mode: "older" }));
  toggleBtn?.addEventListener("click", () => void control(toggleBtn.dataset.playerAction || "pause"));
  skipBtn?.addEventListener("click", () => void mutate("/queue/skip"));
  stopBtn?.addEventListener("click", () => void control("stop"));
  shuffleBtn?.addEventListener("click", () => void mutate("/queue/shuffle"));
  clearBtn?.addEventListener("click", () => void mutate("/queue/clear"));
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) refreshAll();
  });
  void loadSettings();
  void refresh();
  void loadActivity({ mode: "initial" });
  if (window.sashimiLive) window.sashimiLive(refreshAll);
  else setInterval(() => void refreshAll(), 15000);
})();
