import { deletePlaylistFromLibrary, updatePlaylistInLibrary } from "@/core/cache/operations";
import { config } from "@/core/config";
import { resolveCustomPlaylistTrack, supportedTrackUrl } from "@/core/custom-playlists";
import { isProviderEnabled } from "@/core/db/bot-settings";
import { logEvent } from "@/core/db/guild-events";
import { playlists } from "@/core/db/playlist";
import { userPlaylists } from "@/core/db/user-playlists";
import { libraryPlaylistSource, libraryTrackMetadata } from "@/core/event-metadata";
import { providers } from "@/core/manager";
import { getValidSpotifyAccessToken } from "@/providers/spotify/tokens";
import express from "express";

import {
  type PlaylistExportDeps,
  handlePlaylistZipExport,
  handleSingleTrackDownload,
} from "./playlist-export";

export function mountGuildPlaylistEditor(
  app: express.Express,
  auth: express.RequestHandler,
  exportDeps?: PlaylistExportDeps,
) {
  const pagePath = "/dashboard/guilds/:guildId/playlists";
  const apiPath = "/api/dashboard/guilds/:guildId/playlists/:id";
  const paginate = 25;
  app.get(pagePath, auth, (req, res) => {
    const guildId = req.params.guildId;
    if (typeof guildId !== "string") return res.sendStatus(404);
    const page = req.query.page === undefined ? 1 : Number(req.query.page);
    if (!Number.isSafeInteger(page) || page < 1 || page > 100_000) return res.sendStatus(400);
    const entries = playlists.all(guildId, paginate + 1, (page - 1) * paginate, false);
    const globalEntries = playlists.global();
    return res.render("guild-playlists", {
      guildId,
      entries: entries.slice(0, paginate),
      globalEntries,
      hasNext: entries.length > paginate,
      page,
      ...res.locals.playlistViewer,
    });
  });
  app.post(
    "/api/dashboard/guilds/:guildId/playlists",
    auth,
    express.json({ limit: "2kb" }),
    (req, res) => {
      const guildId = req.params.guildId;
      if (typeof guildId !== "string") return res.sendStatus(404);
      const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
      if (!name || name.length > 100) {
        return res.status(400).json({ error: "Use a playlist name of 1–100 characters." });
      }
      const viewer = res.locals.playlistViewer;
      const playlist = playlists.createEmpty(guildId, name, viewer.username);
      try {
        logEvent({
          guildId,
          userId: viewer.userId,
          username: viewer.username,
          eventType: "library",
          action: "playlist_edit",
          metadata: { libraryRecordId: playlist.id, operation: "create" },
        });
      } catch {
        console.error("Unable to record dashboard playlist creation.");
      }
      return res.status(201).json({ playlist });
    },
  );
  app.get(`${pagePath}/:id`, auth, (req, res) => {
    const guildId = req.params.guildId;
    if (typeof guildId !== "string") return res.sendStatus(404);
    const playlist = playlists.getView(guildId, Number(req.params.id));
    if (!playlist) return res.sendStatus(404);
    return res.render("playlist-editor", { playlist, guildId, ...res.locals.playlistViewer });
  });
  app.get(`${apiPath}/export`, auth, async (req, res) => {
    const viewer = res.locals.playlistViewer as { userId?: string; username?: string } | undefined;
    if (!viewer?.userId) return res.sendStatus(401);
    const guildId = req.params.guildId;
    if (typeof guildId !== "string") return res.sendStatus(404);
    const playlistId = Number(req.params.id);
    if (!Number.isSafeInteger(playlistId) || playlistId < 1) return res.sendStatus(404);
    const playlist = playlists.getView(guildId, playlistId);
    if (!playlist) return res.sendStatus(404);
    return handlePlaylistZipExport(req, res, {
      userId: viewer.userId,
      playlistId,
      playlistName: playlist.name,
      tracks: playlist.tracks,
      guildId,
      readOnly: playlist.readOnly,
      actor: { userId: viewer.userId, username: viewer.username ?? "" },
      deps: exportDeps,
    });
  });
  app.get(`${apiPath}/tracks/:trackId/download`, auth, async (req, res) => {
    const viewer = res.locals.playlistViewer as { userId?: string; username?: string } | undefined;
    if (!viewer?.userId) return res.sendStatus(401);
    const guildId = req.params.guildId;
    if (typeof guildId !== "string") return res.sendStatus(404);
    const playlistId = Number(req.params.id);
    const trackId = Number(req.params.trackId);
    if (!Number.isSafeInteger(playlistId) || playlistId < 1 || !Number.isSafeInteger(trackId) || trackId < 1) {
      return res.sendStatus(404);
    }
    const playlist = playlists.getView(guildId, playlistId);
    if (!playlist) return res.sendStatus(404);
    const track = playlist.tracks.find((entry) => entry.playlistTrackId === trackId);
    if (!track) return res.sendStatus(404);
    return handleSingleTrackDownload(req, res, {
      userId: viewer.userId,
      playlistId,
      playlistName: playlist.name,
      track,
      guildId,
      readOnly: playlist.readOnly,
      actor: { userId: viewer.userId, username: viewer.username ?? "" },
      deps: exportDeps,
    });
  });

  const mutate = express.Router({ mergeParams: true });
  mutate.get("/", (req, res) => {
    const { guildId, id } = req.params as { guildId: string; id: string };
    const playlist = playlists.getView(guildId, Number(id));
    return playlist ? res.json({ playlist }) : res.sendStatus(404);
  });
  mutate.use(express.json({ limit: "100kb" }));
  mutate.use((req, res, next) => {
    const { guildId, id } = req.params as { guildId: string; id: string };
    const view = playlists.getView(guildId, Number(id));
    if (!view) return res.sendStatus(404);
    if (view.readOnly) {
      return res.status(403).json({ error: "Shared global playlists are read-only." });
    }
    next();
  });
  function audit(res: express.Response, guildId: string, id: number, operation: string) {
    const viewer = res.locals.playlistViewer;
    try {
      logEvent({
        guildId,
        userId: viewer.userId,
        username: viewer.username,
        eventType: "library",
        action: "playlist_edit",
        metadata: { libraryRecordId: id, operation },
      });
    } catch {
      console.error("Unable to record dashboard playlist edit.");
    }
  }
  const save = (
    req: express.Request,
    res: express.Response,
    edit: Parameters<typeof playlists.edit>[2],
    operation: string,
  ) => {
    const { guildId, id } = req.params as { guildId: string; id: string };
    const playlist = playlists.edit(guildId, Number(id), edit);
    if (!playlist) return res.sendStatus(404);
    audit(res, guildId, Number(id), operation);
    return res.json({ playlist });
  };
  mutate.put("/", (req, res) => {
    const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
    if (!name || name.length > 100) return res.sendStatus(400);
    return save(req, res, { name }, "rename");
  });
  mutate.delete("/", async (req, res) => {
    const { guildId, id } = req.params as { guildId: string; id: string };
    const playlistId = Number(id);
    const operation = await deletePlaylistFromLibrary(guildId, playlistId);
    if (!operation) return res.sendStatus(404);
    const viewer = res.locals.playlistViewer;
    try {
      logEvent({
        guildId,
        userId: viewer.userId,
        username: viewer.username,
        eventType: "library",
        action: "remove",
        metadata: {
          libraryRecordId: playlistId,
          ...libraryTrackMetadata(
            operation.tracks,
            libraryPlaylistSource(operation.url),
            operation.providerId,
          ),
        },
      });
    } catch {
      console.error("Unable to record library event.");
    }
    return res.json({ deleted: true });
  });
  mutate.post("/refresh", async (req, res) => {
    const { guildId, id } = req.params as { guildId: string; id: string };
    const playlistId = Number(id);
    const current = playlists.getEditable(guildId, playlistId);
    if (!current) return res.sendStatus(404);
    if (!current.url.trim() || current.providerId === "custom") {
      return res.status(400).json({ error: "This playlist has no source URL to refresh." });
    }
    const viewer = res.locals.playlistViewer;
    try {
      const update = await updatePlaylistInLibrary(guildId, playlistId, undefined, {
        userId: viewer.userId,
        username: viewer.username,
      });
      if (!update) return res.sendStatus(404);
      if (update.operation.completed > 0) {
        try {
          logEvent({
            guildId,
            userId: viewer.userId,
            username: viewer.username,
            eventType: "library",
            action: "update",
            metadata: {
              playlistId: update.playlistData.id,
              count: update.operation.completed,
            },
          });
        } catch {
          console.error("Unable to record library event.");
        }
      }
      return res.json({
        playlist: playlists.getEditable(guildId, playlistId),
        update: update.operation,
      });
    } catch (error) {
      return res.status(502).json({
        error: error instanceof Error ? error.message : "Could not refresh playlist from source.",
      });
    }
  });
  mutate.delete("/tracks/:trackId", (req, res) => {
    return save(req, res, { removeTrackId: Number(req.params.trackId) }, "remove_track");
  });
  mutate.post("/reorder", (req, res) => {
    const ids: unknown = req.body?.trackIds;
    if (!Array.isArray(ids) || !ids.every((id) => Number.isSafeInteger(id) && id > 0)) {
      return res.sendStatus(400);
    }
    try {
      return save(req, res, { trackIds: ids }, "reorder");
    } catch {
      return res.status(409).json({ error: "Playlist changed. Refresh before reordering." });
    }
  });
  mutate.post("/tracks", async (req, res) => {
    if (!supportedTrackUrl(req.body?.url)) return res.sendStatus(400);
    let track;
    try {
      track = await resolveCustomPlaylistTrack(req.body.url);
    } catch {
      return res.status(422).json({ error: "Could not resolve this track." });
    }
    if (!track) return res.status(422).json({ error: "Could not resolve this track." });
    return save(req, res, { track }, "add_track");
  });
  app.use(apiPath, auth, mutate);
}

export function mountPlaylistEditor(
  app: express.Express,
  auth: express.RequestHandler,
  owner: (req: express.Request) => string | null,
  viewer?: (req: express.Request) => { username: string; avatarUrl: string } | null,
  exportDeps?: PlaylistExportDeps,
) {
  app.get("/playlists/:id", auth, (req, res) => {
    const userId = owner(req);
    const playlist = userId ? userPlaylists.get(userId, Number(req.params.id)) : undefined;
    if (!playlist) return res.sendStatus(404);
    const info = viewer?.(req);
    return res.render("playlist-editor", {
      playlist,
      username: info?.username ?? "Your playlists",
      avatarUrl: info?.avatarUrl ?? "",
      isAdmin: userId === config.discord.ownerId,
    });
  });
  app.get("/api/playlists/:id/export", auth, async (req, res) => {
    const userId = owner(req);
    if (!userId) return res.sendStatus(401);
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return res.sendStatus(404);
    const playlist = userPlaylists.get(userId, id);
    if (!playlist) return res.sendStatus(404);
    return handlePlaylistZipExport(req, res, {
      userId,
      playlistId: id,
      playlistName: playlist.name,
      tracks: playlist.tracks,
      deps: exportDeps,
    });
  });
  app.get("/api/playlists/:id/tracks/:trackId/download", auth, async (req, res) => {
    const userId = owner(req);
    if (!userId) return res.sendStatus(401);
    const id = Number(req.params.id);
    const trackId = Number(req.params.trackId);
    if (!Number.isSafeInteger(id) || id < 1 || !Number.isSafeInteger(trackId) || trackId < 1) {
      return res.sendStatus(404);
    }
    const playlist = userPlaylists.get(userId, id);
    if (!playlist) return res.sendStatus(404);
    const track = playlist.tracks.find((entry) => entry.playlistTrackId === trackId);
    if (!track) return res.sendStatus(404);
    return handleSingleTrackDownload(req, res, {
      userId,
      playlistId: id,
      playlistName: playlist.name,
      track,
      deps: exportDeps,
    });
  });
  app.get("/api/playlists/:id", auth, (req, res) => {
    const playlist = userPlaylists.get(owner(req) ?? "", Number(req.params.id));
    return playlist ? res.json({ playlist }) : res.sendStatus(404);
  });
  app.put("/api/playlists/:id", auth, express.json({ limit: "2kb" }), (req, res) => {
    const id = Number(req.params.id),
      userId = owner(req) ?? "";
    if (!userPlaylists.get(userId, id)) return res.sendStatus(404);
    if (
      typeof req.body?.name !== "string" ||
      !req.body.name.trim() ||
      req.body.name.trim().length > 100
    )
      return res.sendStatus(400);
    try {
      userPlaylists.rename(userId, id, req.body.name);
      return res.json({ playlist: userPlaylists.get(userId, id) });
    } catch {
      return res.status(409).json({ error: "Playlist name already exists." });
    }
  });
  app.delete("/api/playlists/:id/tracks/:trackId", auth, (req, res) => {
    const userId = owner(req) ?? "",
      id = Number(req.params.id),
      entryId = Number(req.params.trackId);
    if (!Number.isSafeInteger(entryId) || !userPlaylists.removeTrack(userId, id, entryId))
      return res.sendStatus(404);
    return res.json({ playlist: userPlaylists.get(userId, id) });
  });
  app.post("/api/playlists/:id/reorder", auth, express.json({ limit: "16kb" }), (req, res) => {
    const id = Number(req.params.id),
      userId = owner(req) ?? "";
    if (!userPlaylists.get(userId, id)) return res.sendStatus(404);
    const ids: unknown = req.body?.trackIds;
    if (
      !Array.isArray(ids) ||
      ids.length > 1000 ||
      !ids.every((value) => Number.isSafeInteger(value) && value > 0)
    )
      return res.sendStatus(400);
    try {
      userPlaylists.reorder(userId, id, ids);
      return res.json({ playlist: userPlaylists.get(userId, id) });
    } catch {
      return res.status(409).json({ error: "Playlist changed. Refresh before reordering." });
    }
  });
  app.get("/api/search/youtube", auth, async (req, res) => {
    const q = req.query.q;
    if (typeof q !== "string" || !q.trim() || q.length > 200) return res.sendStatus(400);
    const youtube = providers.find(
      (provider) => provider.id === "youtube" && isProviderEnabled(provider.id),
    );
    if (!youtube?.search) return res.status(503).json({ error: "YouTube search is unavailable." });
    try {
      const track = await youtube.search(q.trim());
      return res.json({ tracks: track ? [track] : [] });
    } catch {
      return res.status(502).json({ error: "No results or search temporarily unavailable." });
    }
  });
  app.post(
    "/api/playlists/:id/import/spotify",
    auth,
    express.json({ limit: "2kb" }),
    async (req, res) => {
      const userId = owner(req) ?? "",
        id = Number(req.params.id);
      if (!userPlaylists.get(userId, id)) return res.sendStatus(404);
      if (!(await getValidSpotifyAccessToken(userId)))
        return res.status(409).json({ error: "Link Spotify first at /auth/spotify." });
      const input = req.body?.playlist;
      let spotifyId = typeof input === "string" && /^[A-Za-z0-9]{1,64}$/.test(input) ? input : null;
      if (!spotifyId && typeof input === "string") {
        try {
          const url = new URL(input);
          if (url.protocol === "https:" && url.hostname === "open.spotify.com")
            spotifyId =
              url.pathname.match(/^\/(?:intl-[a-z]{2}\/)?playlist\/([A-Za-z0-9]{1,64})\/?$/)?.[1] ??
              null;
        } catch {
          /* Invalid URL is rejected below. */
        }
      }
      if (!spotifyId) return res.sendStatus(400);
      try {
        const resolver = providers.find(
          (provider) => provider.id === "spotify-link-resolver" && isProviderEnabled(provider.id),
        );
        const playlist = await resolver?.getPlaylist(`spotify:playlist:${spotifyId}`, {
          requestingUserId: userId,
        });
        if (!playlist?.tracks.length)
          return res.status(422).json({ error: "No playable tracks found." });
        if (!userPlaylists.append(userId, id, playlist.tracks)) return res.sendStatus(404);
        return res.json({ playlist: userPlaylists.get(userId, id) });
      } catch {
        return res
          .status(409)
          .json({ error: "Import failed or the 1000-track limit was exceeded." });
      }
    },
  );
}
