(() => {
  const status = document.getElementById("guild-playlist-status");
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
  const { guildId } = document.body.dataset;
  const form = document.getElementById("create-guild-playlist");
  const input = document.getElementById("guild-playlist-name");
  if (!guildId || !form || !input) return;
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = form.querySelector("button[type='submit']");
    const name = input.value.trim();
    if (!name) return;
    if (button) button.disabled = true;
    if (status) status.textContent = "Creating playlist…";
    try {
      const response = await fetch(
        `/api/dashboard/guilds/${encodeURIComponent(guildId)}/playlists`,
        {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json", "X-Sashimi-Request": "playlists" },
          body: JSON.stringify({ name }),
        },
      );
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        throw new Error(body?.error || `Request failed (${response.status}).`);
      }
      const data = await response.json();
      const target = `/dashboard/guilds/${encodeURIComponent(guildId)}/playlists/${encodeURIComponent(data.playlist.id)}`;
      (window.sashimiNavigate || ((url) => window.location.assign(url)))(target);
    } catch (error) {
      if (status) status.textContent = error.message;
      if (button) button.disabled = false;
    }
  });
})();
