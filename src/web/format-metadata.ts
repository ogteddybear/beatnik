export interface MetadataEntry {
  key: string;
  label: string;
  value: unknown;
  displayValue: string;
  badge?: string;
  href?: string;
}

const providers = new Map([
  ["youtube", ["YouTube", "bg-danger"]],
  ["spotify", ["Spotify", "bg-success"]],
  ["spotify-link-resolver", ["Spotify", "bg-success"]],
  ["soundcloud", ["SoundCloud", "bg-warning text-dark"]],
  ["tidal", ["Tidal", "bg-info text-dark"]],
  ["mock", ["Mock", "bg-secondary"]],
]);

const present = (value: unknown) =>
  value != null && (typeof value !== "string" || value.trim() !== "");

function display(key: string, value: unknown, depth = 0): string {
  if (!present(value)) return "";
  if (typeof value === "boolean") return depth ? (value ? "yes" : "no") : value ? "✅" : "❌";
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    if (/duration(?:seconds)?$/i.test(key)) {
      const hours = Math.floor(value / 3600);
      const minutes = Math.floor(value / 60) % 60;
      const seconds = String(Math.floor(value) % 60).padStart(2, "0");
      return hours
        ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}`
        : `${minutes}:${seconds}`;
    }
    if (/(bytes|currentUsage|quota)$/i.test(key)) {
      const units = ["B", "KB", "MB", "GB"];
      let unit = 0;
      while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit++;
      }
      return `${Number(value.toFixed(2))} ${units[unit]}`;
    }
  }
  if (depth >= 8 && typeof value === "object") return "…";
  if (Array.isArray(value)) {
    const joined = value
      .map((item) => display(key, item, depth + 1))
      .filter(Boolean)
      .join(", ");
    return joined.length > 100 ? `${joined.slice(0, 99)}…` : joined;
  }
  if (value && typeof value === "object") {
    return Object.entries(value)
      .flatMap(([name, item]) => {
        const text = display(name, item, depth + 1);
        if (!text) return [];
        return [`${name}: ${typeof item === "string" ? JSON.stringify(text) : text}`];
      })
      .join(", ");
  }
  return String(value);
}

export function formatMetadata(metadata: Record<string, unknown>): MetadataEntry[] {
  const rawProvider = metadata.provider ?? metadata.providerId;
  const provider = typeof rawProvider === "string" ? rawProvider.split(",")[0].trim() : "";
  const entries = Object.entries(metadata).flatMap(([key, value]): MetadataEntry[] => {
    const text = display(key, value);
    if (!text) return [];
    const style = /^(provider|providerId)$/.test(key)
      ? providers.get(text.toLowerCase())
      : undefined;
    const title =
      typeof value === "string"
        ? value
        : Array.isArray(value)
          ? value.find((item) => typeof item === "string" && present(item))
          : undefined;
    const href =
      /title/i.test(key) && title
        ? `https://www.youtube.com/results?${new URLSearchParams({ search_query: [title, providers.get(provider)?.[0] ?? provider].filter(Boolean).join(" ") })}`
        : undefined;
    const words = key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/_/g, " ");
    return [
      {
        key,
        label: words.charAt(0).toUpperCase() + words.slice(1),
        value,
        displayValue: style?.[0] ?? text,
        badge: style?.[1],
        href,
      },
    ];
  });
  return entries.sort(
    (a, b) => Number(b.key === "errorMessage") - Number(a.key === "errorMessage"),
  );
}

// Legacy rows can contain arbitrary private fields. Only show known event metadata.
const visibleKeys = new Set([
  "arguments",
  "trackTitle",
  "trackTitles",
  "provider",
  "providerId",
  "source",
  "cached",
  "duration",
  "durationSeconds",
  "totalDuration",
  "trackCount",
  "countCleared",
  "reason",
  "errorClass",
  "errorMessage",
  "errorName",
  "code",
  "stage",
  "command",
  "target",
  "artist",
  "station",
  "service",
  "streamTitle",
  "trackId",
  "playlistId",
  "playlistName",
  "scope",
  "format",
  "mode",
  "tracks",
  "exported",
  "skipped",
  "count",
  "libraryRecordId",
  "channelName",
  "channelId",
  "percent",
  "previous",
  "removedCount",
  "loopMode",
  "position",
  "from",
  "to",
  "bytes",
  "sizeBytes",
  "attemptedBytes",
  "currentUsage",
  "quota",
  "maxStorageBytes",
]);

export function parseEventMetadata(raw: string | null): MetadataEntry[] {
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
    return formatMetadata(
      Object.fromEntries(Object.entries(parsed).filter(([key]) => visibleKeys.has(key))),
    );
  } catch {
    return [];
  }
}
