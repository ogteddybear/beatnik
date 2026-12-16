import { type S3BucketUsage, isS3Configured, listBucketUsage } from "@/core/cache/s3";
import { log } from "@/shared";
import { statfs } from "node:fs/promises";
import os from "node:os";

export async function getLocalSystemMetrics() {
  const loadAverage = os.loadavg();
  const coreCount = os.cpus().length;
  let disk: { totalBytes: number; freeBytes: number } | null = null;
  try {
    const fs = await statfs("/data");
    disk = { totalBytes: fs.blocks * fs.bsize, freeBytes: fs.bavail * fs.bsize };
  } catch {
    // /data may not exist in development, or statfs may not be supported.
  }
  return {
    rssBytes: process.memoryUsage().rss,
    loadAverage,
    coreCount,
    // Windows always returns zero load averages, not a measured idle CPU.
    cpuPercent:
      process.platform === "win32" || !coreCount ? null : (loadAverage[0] / coreCount) * 100,
    uptimeSeconds: process.uptime(),
    disk,
  };
}

export interface FlyInfrastructureMetrics {
  totalMemoryBytes: number | null;
  volumeTotalBytes: number | null;
  volumeFreeBytes: number | null;
}

async function queryFlyMetric(query: string, fetcher: typeof fetch): Promise<number | null> {
  const token = process.env.FLY_API_TOKEN || "";
  const org = process.env.FLY_ORG_SLUG;
  // Validate the path segment; it must not change the destination or URL path.
  if (!token || !org || !/^[a-zA-Z0-9_-]+$/.test(org)) return null;
  let authHeader = "";
  if (token.startsWith("FlyV1 ")) {
    authHeader = token;
  } else if (token.startsWith("fm2_")) {
    authHeader = `FlyV1 ${token}`;
  } else {
    // Fallback for legacy tokens.
    authHeader = `Bearer ${token}`;
  }
  const url = new URL(`https://api.fly.io/prometheus/${encodeURIComponent(org)}/api/v1/query`);
  url.searchParams.set("query", query);
  try {
    const response = await fetcher(url, {
      headers: { Authorization: authHeader },
      signal: AbortSignal.timeout(3000),
      redirect: "error",
    });
    if (!response.ok) return null;
    const body: unknown = await response.json();
    if (!body || typeof body !== "object") return null;
    const result = body as { status?: unknown; data?: { resultType?: unknown; result?: unknown } };
    if (
      result.status !== "success" ||
      result.data?.resultType !== "vector" ||
      !Array.isArray(result.data.result)
    )
      return null;
    const samples = result.data.result as { metric?: Record<string, string>; value?: unknown[] }[];
    const machineId = process.env.FLY_MACHINE_ID || process.env.FLY_ALLOC_ID;
    const matching = machineId
      ? samples.filter((sample) =>
          [sample.metric?.instance, sample.metric?.machine_id, sample.metric?.alloc_id].includes(
            machineId,
          ),
        )
      : [];
    // Never sum other machines/volumes or pick an arbitrary org-wide series.
    const hasMachineLabels = samples.some(
      (sample) => sample.metric?.instance || sample.metric?.machine_id || sample.metric?.alloc_id,
    );
    const candidates = machineId && hasMachineLabels ? matching : samples;
    if (candidates.length !== 1) return null;
    const raw = candidates[0]?.value?.[1];
    if (typeof raw !== "string" || raw.trim() === "") return null;
    const value = Number(raw);
    return Number.isFinite(value) && value >= 0 ? value : null;
  } catch {
    // Do not log fetch errors, headers or API bodies: these can contain secrets.
    return null;
  }
}

export async function getFlyInfrastructureMetrics(
  fetcher: typeof fetch = fetch,
): Promise<FlyInfrastructureMetrics> {
  const [totalMemoryBytes, volumeTotalBytes, volumeFreeBytes] = await Promise.all([
    queryFlyMetric('fly_instance_memory_mem_total{app="ogteddybear-beatnik"}', fetcher),
    queryFlyMetric('fly_volume_size_bytes{volume_name="beatnik_data"}', fetcher),
    queryFlyMetric('fly_volume_free_bytes{volume_name="beatnik_data"}', fetcher),
  ]);
  return { totalMemoryBytes, volumeTotalBytes, volumeFreeBytes };
}

export function formatUptime(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  return `${Math.floor(minutes / 1440)}d ${Math.floor(minutes / 60) % 24}h ${minutes % 60}m`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const exponent = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), 4);
  return `${(bytes / 1024 ** exponent).toFixed(1)} ${["B", "KB", "MB", "GB", "TB"][exponent]}`;
}

function meter(used: number, total: number | null) {
  const percentage = total !== null && total > 0 ? (used / total) * 100 : null;
  return {
    text: `${formatBytes(used)} / ${total === null ? "Unavailable" : formatBytes(total)}`,
    percentage,
  };
}

export const S3_USAGE_TTL_MS = 5 * 60_000;

export interface S3UsageMetrics {
  bytes: number | null;
  objects: number | null;
  available: boolean;
  fetchedAt: number | null;
  text: string;
  subtext: string | null;
}

export interface S3UsageOptions {
  configured?: boolean;
  fetchUsage?: () => Promise<S3BucketUsage>;
  now?: () => number;
  ttlMs?: number;
  onWarn?: (message: string) => void;
}

interface S3UsageCache {
  expires: number;
  value?: S3UsageMetrics;
  lastGood?: { bytes: number; objects: number; fetchedAt: number };
  pending?: Promise<S3UsageMetrics>;
  warnedFailure: boolean;
}

const s3Cache: S3UsageCache = { expires: 0, warnedFailure: false };

export function resetS3UsageCache(): void {
  s3Cache.expires = 0;
  s3Cache.value = undefined;
  s3Cache.lastGood = undefined;
  s3Cache.pending = undefined;
  s3Cache.warnedFailure = false;
}

function formatS3Usage(state: {
  bytes: number | null;
  objects: number | null;
  available: boolean;
  fetchedAt: number | null;
}): S3UsageMetrics {
  if (state.bytes === null || state.objects === null) {
    return {
      bytes: null,
      objects: null,
      available: state.available,
      fetchedAt: state.fetchedAt,
      text: "Unavailable",
      subtext: null,
    };
  }
  const count = `${state.objects.toLocaleString("en-US")} ${state.objects === 1 ? "object" : "objects"}`;
  return {
    bytes: state.bytes,
    objects: state.objects,
    available: state.available,
    fetchedAt: state.fetchedAt,
    text: formatBytes(state.bytes),
    subtext: state.available ? count : `${count} · stale`,
  };
}

/**
 * Returns cached total S3 bucket usage and object count, refreshing at most once
 * per 5-minute TTL and sharing any concurrent in-flight lookup across callers.
 */
export async function getS3Usage(options?: S3UsageOptions): Promise<S3UsageMetrics> {
  if (!(options?.configured ?? isS3Configured())) {
    return formatS3Usage({ bytes: null, objects: null, available: false, fetchedAt: null });
  }
  const now = options?.now ?? Date.now;
  const ttlMs = options?.ttlMs ?? S3_USAGE_TTL_MS;
  if (s3Cache.value && now() < s3Cache.expires) return s3Cache.value;
  if (s3Cache.pending) return s3Cache.pending;

  const fetchUsage = options?.fetchUsage ?? (() => listBucketUsage());
  const warn =
    options?.onWarn ??
    ((message: string) => log({ component: "CORE", name: "CACHE", level: "WARN", message }));

  const run = (async (): Promise<S3UsageMetrics> => {
    try {
      const usage = await fetchUsage();
      const fetchedAt = now();
      s3Cache.lastGood = { bytes: usage.bytes, objects: usage.objects, fetchedAt };
      s3Cache.warnedFailure = false;
      const value = formatS3Usage({
        bytes: usage.bytes,
        objects: usage.objects,
        available: true,
        fetchedAt,
      });
      s3Cache.value = value;
      s3Cache.expires = fetchedAt + ttlMs;
      return value;
    } catch {
      if (!s3Cache.warnedFailure) {
        s3Cache.warnedFailure = true;
        warn("Unable to fetch S3 bucket usage; showing last known value if available.");
      }
      const value = formatS3Usage({
        bytes: s3Cache.lastGood?.bytes ?? null,
        objects: s3Cache.lastGood?.objects ?? null,
        available: false,
        fetchedAt: s3Cache.lastGood?.fetchedAt ?? null,
      });
      s3Cache.value = value;
      s3Cache.expires = now() + ttlMs;
      return value;
    } finally {
      s3Cache.pending = undefined;
    }
  })();

  s3Cache.pending = run;
  return run;
}

// Share the bounded platform request across concurrent page loads and polls.
let flyCache: { expires: number; pending: Promise<FlyInfrastructureMetrics> } | undefined;
export async function getInfrastructureMetrics() {
  if (!flyCache || Date.now() >= flyCache.expires) {
    flyCache = { expires: Date.now() + 15_000, pending: getFlyInfrastructureMetrics() };
  }
  const [local, fly, s3] = await Promise.all([
    getLocalSystemMetrics(),
    flyCache.pending,
    getS3Usage(),
  ]);
  const total = fly.volumeTotalBytes ?? local.disk?.totalBytes ?? null;
  // Never combine a platform total with a different filesystem's free space.
  const free =
    fly.volumeTotalBytes !== null ? fly.volumeFreeBytes : (local.disk?.freeBytes ?? null);
  const volume =
    total !== null && free !== null && free <= total ? meter(total - free, total) : null;
  return {
    uptime: formatUptime(local.uptimeSeconds),
    memory: meter(local.rssBytes, fly.totalMemoryBytes),
    cpu:
      local.cpuPercent === null
        ? null
        : {
            text: `${local.cpuPercent.toFixed(1)}%`,
            percentage: local.cpuPercent,
          },
    loadAverage: local.loadAverage.map((value) => value.toFixed(2)).join(" / "),
    coreCount: local.coreCount,
    volume,
    volumeSource:
      fly.volumeTotalBytes !== null
        ? "Fly Prometheus"
        : local.disk
          ? "Local /data filesystem"
          : "Unavailable",
    s3,
  };
}
