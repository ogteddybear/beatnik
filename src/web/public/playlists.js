(() => {
  const root = document.getElementById("playlists");
  const status = document.getElementById("playlist-status");
  async function request(url, method = "GET", body) {
    const response = await fetch(url, {
      method,
      credentials: "same-origin",
      cache: "no-store",
      headers: { "Content-Type": "application/json", "X-Sashimi-Request": "playlists" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!response.ok)
      throw new Error(
        response.status === 401
          ? "Sign in again to manage playlists."
          : "Could not update playlists. Check the name or track URL and try again.",
      );
    return response.status === 204 ? null : response.json();
  }
  async function refresh() {
    const data = await request("/api/playlists");
    root.replaceChildren();
    for (const playlist of data.playlists) {
      const col = document.createElement("section");
      col.className = "col-12 col-lg-6";
      const card = document.createElement("div");
      card.className = "card card-outline card-primary dashboard-card h-100";
      const header = document.createElement("div");
      header.className = "card-header";
      const title = document.createElement("h2");
      title.className = "card-title h4 mb-0";
      title.textContent = playlist.name;
      header.append(title);
      const cardBody = document.createElement("div");
      cardBody.className = "card-body d-flex flex-column";
      const list = document.createElement("ol");
      for (const track of playlist.tracks) {
        const item = document.createElement("li");
        item.textContent = `${track.title} · ${Math.floor(track.length / 60)}:${String(Math.floor(track.length % 60)).padStart(2, "0")}`;
        list.append(item);
      }
      if (!playlist.tracks.length) {
        const empty = document.createElement("p");
        empty.className = "text-body-secondary";
        empty.textContent = "No tracks yet.";
        cardBody.append(empty);
      }
      const form = document.createElement("form");
      form.className =
        "d-flex flex-column flex-sm-row align-items-stretch align-items-sm-end gap-2 mt-3";
      const field = document.createElement("div");
      field.className = "flex-grow-1 w-100";
      const label = document.createElement("label");
      label.className = "form-label";
      label.htmlFor = `playlist-track-url-${playlist.id}`;
      label.textContent = "Track URL";
      const input = document.createElement("input");
      input.type = "url";
      input.id = label.htmlFor;
      input.required = true;
      input.className = "form-control";
      input.placeholder = "Track URL";
      input.setAttribute("aria-label", `Track URL for ${playlist.name}`);
      const add = document.createElement("button");
      add.type = "submit";
      add.className = "btn btn-primary flex-shrink-0 text-nowrap";
      add.textContent = "Add track";
      field.append(label, input);
      form.append(field, add);
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        void mutate(add, `/api/playlists/${playlist.id}/tracks`, "POST", { url: input.value });
      });
      const remove = document.createElement("button");
      remove.className = "btn btn-outline-danger mt-3 align-self-start";
      remove.type = "button";
      remove.textContent = "Delete playlist";
      remove.addEventListener(
        "click",
        () => void mutate(remove, `/api/playlists/${playlist.id}`, "DELETE"),
      );
      const actions = document.createElement("div");
      actions.className = "d-flex flex-wrap gap-2 mb-3";
      const edit = document.createElement("a");
      edit.className = "btn btn-outline-secondary";
      edit.href = `/playlists/${playlist.id}`;
      edit.textContent = "Edit playlist";
      const exportZip = document.createElement("a");
      exportZip.className = "btn btn-outline-primary";
      exportZip.href = `/api/playlists/${encodeURIComponent(playlist.id)}/export`;
      exportZip.dataset.exportLink = "";
      exportZip.textContent = "Export ZIP";
      actions.append(edit, exportZip);
      cardBody.append(list, actions, form, remove);
      card.append(header, cardBody);
      col.append(card);
      root.append(col);
    }
    status.textContent = data.playlists.length
      ? "Playlists are up to date."
      : "No playlists yet. Create your first playlist above.";
  }
  async function mutate(button, url, method, body) {
    button.disabled = true;
    status.textContent = "Saving…";
    try {
      await request(url, method, body);
      await refresh();
    } catch (error) {
      status.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  }
  document.getElementById("create-playlist").addEventListener("submit", (event) => {
    event.preventDefault();
    const name = document.getElementById("playlist-name");
    void mutate(event.currentTarget.querySelector("button"), "/api/playlists", "POST", {
      name: name.value,
    });
  });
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
  void refresh().catch((error) => {
    status.textContent = error.message;
  });
})();
