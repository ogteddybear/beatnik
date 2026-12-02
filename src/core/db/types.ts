import type { ProviderPlaylist, ProviderTrack } from "@/providers";

export interface DatabaseTrack extends ProviderTrack {
  int_id: number;
  playlistId: number | null;
}

export interface DatabasePlaylist extends Omit<ProviderPlaylist, "tracks"> {
  int_id: number;
  lastUpdated: string;
  guild_id: string | null;
}

// virtual interface
export interface DatabasePlaylistWithTracks extends DatabasePlaylist {
  tracks: DatabaseTrack[];
}
