(() => {
  const { guildId } = document.body.dataset;
  const form = document.getElementById("create-guild-playlist");
  const input = document.getElementById("guild-playlist-name");
  const status = document.getElementById("guild-playlist-status");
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
