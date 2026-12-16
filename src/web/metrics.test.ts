import { listBucketUsage, type S3ListClient } from "@/core/cache/s3";
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  formatUptime,
  getFlyInfrastructureMetrics,
  getInfrastructureMetrics,
  getLocalSystemMetrics,
  getS3Usage,
  resetS3UsageCache,
} from "./metrics";

test("infrastructure metrics isolate query failures, select the machine, and never return credentials", async () => {
  const saved = {
    token: process.env.FLY_API_TOKEN,
    org: process.env.FLY_ORG_SLUG,
    machine: process.env.FLY_MACHINE_ID,
    alloc: process.env.FLY_ALLOC_ID,
  };
  const originalFetch = globalThis.fetch;
  try {
    delete process.env.FLY_API_TOKEN;
    delete process.env.FLY_ORG_SLUG;
    const noNetwork: typeof fetch = async () => {
      throw new Error("Should not fetch without credentials");
    };
    assert.deepEqual(await getFlyInfrastructureMetrics(noNetwork), {
      totalMemoryBytes: null,
      volumeTotalBytes: null,
      volumeFreeBytes: null,
    });
    process.env.FLY_API_TOKEN = "metrics-test-secret";
    process.env.FLY_ORG_SLUG = "test-org";
    process.env.FLY_MACHINE_ID = "my-machine";
    delete process.env.FLY_ALLOC_ID;
    const vector = (values: { metric: Record<string, string>; value: [number, string] }[]) =>
      Response.json({ status: "success", data: { resultType: "vector", result: values } });
    const sample = (value: string, machine = "my-machine") => ({
      metric: { instance: machine },
      value: [1, value] as [number, string],
    });
    for (const [token, expected] of [
      ["fm2_test-macaroon", "FlyV1 fm2_test-macaroon"],
      ["FlyV1 fm2_test-macaroon", "FlyV1 fm2_test-macaroon"],
      ["fo1_test-legacy", "Bearer fo1_test-legacy"],
    ]) {
      process.env.FLY_API_TOKEN = token;
      const headers: (string | null)[] = [];
      const authFetcher: typeof fetch = async (_url, options) => {
        headers.push(new Headers(options?.headers).get("Authorization"));
        return vector([sample("123")]);
      };
      const metrics = await getFlyInfrastructureMetrics(authFetcher);
      assert.deepEqual(headers, [expected, expected, expected]);
      assert.equal(metrics.totalMemoryBytes, 123);
    }
    process.env.FLY_API_TOKEN = "metrics-test-secret";
    const queries: string[] = [];
    const fetcher: typeof fetch = async (url, options) => {
      const endpoint = new URL(String(url));
      assert.equal(endpoint.origin, "https://api.fly.io");
      assert.equal(endpoint.pathname, "/prometheus/test-org/api/v1/query");
      assert.equal(
        new Headers(options?.headers).get("Authorization"),
        "Bearer metrics-test-secret",
      );
      assert(options?.signal);
      assert.equal(options?.redirect, "error");
      const query = endpoint.searchParams.get("query") ?? "";
      queries.push(query);
      if (query.startsWith("fly_instance"))
        return vector([sample("999", "other"), sample("1073741824")]);
      if (query.startsWith("fly_volume_size")) return vector([sample("21474836480")]);
      return new Response("private server failure details", { status: 503 });
    };
    assert.deepEqual(await getFlyInfrastructureMetrics(fetcher), {
      totalMemoryBytes: 1073741824,
      volumeTotalBytes: 21474836480,
      volumeFreeBytes: null,
    });
    assert.equal(queries.length, 3);
    const bad: typeof fetch = async () => vector([sample("NaN")]);
    assert.equal((await getFlyInfrastructureMetrics(bad)).totalMemoryBytes, null);
    const wrongMachine: typeof fetch = async () => vector([sample("123", "other")]);
    assert.equal((await getFlyInfrastructureMetrics(wrongMachine)).totalMemoryBytes, null);
    delete process.env.FLY_MACHINE_ID;
    const ambiguous: typeof fetch = async () => vector([sample("1", "a"), sample("2", "b")]);
    assert.equal((await getFlyInfrastructureMetrics(ambiguous)).volumeTotalBytes, null);
    const malformed: typeof fetch = async () =>
      Response.json({ status: "success", data: { result: [] } });
    assert.equal((await getFlyInfrastructureMetrics(malformed)).volumeFreeBytes, null);
    const timedOut: typeof fetch = async () => {
      throw new DOMException("timeout", "TimeoutError");
    };
    assert.equal((await getFlyInfrastructureMetrics(timedOut)).totalMemoryBytes, null);
    process.env.FLY_ORG_SLUG = "../bad";
    assert.equal((await getFlyInfrastructureMetrics(noNetwork)).totalMemoryBytes, null);
    process.env.FLY_ORG_SLUG = "test-org";
    process.env.FLY_MACHINE_ID = "my-machine";
    queries.length = 0;
    globalThis.fetch = fetcher;
    const [first, second] = await Promise.all([
      getInfrastructureMetrics(),
      getInfrastructureMetrics(),
    ]);
    assert.equal(queries.length, 3, "Concurrent callers share the platform request");
    assert.equal(first.memory.text.includes("GB"), true);
    assert.equal(first.volume, null, "Do not combine platform total with local filesystem free space");
    assert.equal(second.volume, null);
    assert.equal(typeof first.s3.available, "boolean");
    assert.equal(typeof first.s3.text, "string");
    assert.doesNotMatch(
      JSON.stringify(first),
      /metrics-test-secret|test-org|Authorization|private server/,
    );
    const local = await getLocalSystemMetrics();
    assert(local.rssBytes > 0);
    assert(local.uptimeSeconds >= 0);
    assert.equal(local.loadAverage.length, 3);
    assert.equal(formatUptime(3 * 86400 + 4 * 3600 + 12 * 60), "3d 4h 12m");
    if (process.platform === "win32") assert.equal(local.cpuPercent, null);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries({
      FLY_API_TOKEN: saved.token,
      FLY_ORG_SLUG: saved.org,
      FLY_MACHINE_ID: saved.machine,
      FLY_ALLOC_ID: saved.alloc,
    })) {
      if (value === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = value;
    }
  }
});

test("listBucketUsage paginates ListObjectsV2 and getS3Usage caches with warn-once error handling", async () => {
  resetS3UsageCache();
  try {
    // 1. Unconfigured S3 returns nulls/Unavailable without logging a warning.
    let warnCount = 0;
    const unconfigured = await getS3Usage({
      configured: false,
      fetchUsage: async () => {
        throw new Error("Should not call S3 when unconfigured");
      },
      onWarn: () => {
        warnCount++;
      },
    });
    assert.deepEqual(unconfigured, {
      bytes: null,
      objects: null,
      available: false,
      fetchedAt: null,
      text: "Unavailable",
      subtext: null,
    });
    assert.equal(warnCount, 0);

    // 2. Single-page ListObjectsV2.
    const singleCalls: { Bucket?: string; MaxKeys?: number; ContinuationToken?: string }[] = [];
    const singleClient: S3ListClient = {
      send: async (cmd) => {
        singleCalls.push(cmd.input);
        return {
          Contents: [{ Size: 1024 }, { Size: 2048 }, { Size: undefined }],
          IsTruncated: false,
        };
      },
    };
    assert.deepEqual(await listBucketUsage(singleClient, "test-bucket"), {
      bytes: 3072,
      objects: 3,
    });
    assert.deepEqual(singleCalls, [
      { Bucket: "test-bucket", MaxKeys: 1000, ContinuationToken: undefined },
    ]);

    // 3. Multi-page IsTruncated ListObjectsV2.
    const tokens: (string | undefined)[] = [];
    const multiClient: S3ListClient = {
      send: async (cmd) => {
        tokens.push(cmd.input.ContinuationToken);
        if (!cmd.input.ContinuationToken) {
          return {
            Contents: [{ Size: 500 }, { Size: 1500 }],
            IsTruncated: true,
            NextContinuationToken: "page-2",
          };
        }
        return {
          Contents: [{ Size: 2500 }],
          IsTruncated: false,
        };
      },
    };
    assert.deepEqual(await listBucketUsage(multiClient, "test-bucket"), {
      bytes: 4500,
      objects: 3,
    });
    assert.deepEqual(tokens, [undefined, "page-2"]);

    // 4. Initial error with no prior good value: returns Unavailable and warns once per streak.
    let clock = 1_000_000;
    let shouldFail = true;
    let fetches = 0;
    let releaseGate!: () => void;
    let gatePromise: Promise<void> | undefined;
    const warnings: string[] = [];

    const options = {
      configured: true,
      now: () => clock,
      ttlMs: 300_000,
      onWarn: (message: string) => warnings.push(message),
      fetchUsage: async () => {
        fetches++;
        if (gatePromise) await gatePromise;
        if (shouldFail) throw new Error("S3 outage with secret-token");
        return { bytes: 4_028_904_068, objects: 943 };
      },
    };

    const initialErr = await getS3Usage(options);
    assert.deepEqual(initialErr, {
      bytes: null,
      objects: null,
      available: false,
      fetchedAt: null,
      text: "Unavailable",
      subtext: null,
    });
    assert.equal(warnings.length, 1);

    // Expired consecutive failure does not warn again.
    clock += 300_001;
    await getS3Usage(options);
    assert.equal(warnings.length, 1);
    assert.equal(fetches, 2);

    // 5. Recovery fetch: concurrent callers share in-flight lookup, and TTL prevents repeat calls.
    clock += 300_001;
    shouldFail = false;
    gatePromise = new Promise<void>((r) => {
      releaseGate = r;
    });
    const concurrentA = getS3Usage(options);
    const concurrentB = getS3Usage(options);
    releaseGate();
    const [okA, okB] = await Promise.all([concurrentA, concurrentB]);
    gatePromise = undefined;
    assert.equal(fetches, 3);
    assert.deepEqual(okA, {
      bytes: 4_028_904_068,
      objects: 943,
      available: true,
      fetchedAt: clock,
      text: "3.8 GB",
      subtext: "943 objects",
    });
    assert.deepEqual(okB, okA);

    clock += 60_000;
    await getS3Usage(options);
    assert.equal(fetches, 3, "Within 5-min TTL window must reuse cached S3 usage");

    // 6. Transient error after good value: preserves last good bytes/objects with available: false, warns once.
    const lastFetchedAt = okA.fetchedAt;
    clock += 300_000;
    shouldFail = true;
    const stale1 = await getS3Usage(options);
    assert.equal(fetches, 4);
    assert.equal(warnings.length, 2);
    assert.deepEqual(stale1, {
      bytes: 4_028_904_068,
      objects: 943,
      available: false,
      fetchedAt: lastFetchedAt,
      text: "3.8 GB",
      subtext: "943 objects · stale",
    });

    clock += 300_001;
    const stale2 = await getS3Usage(options);
    assert.equal(fetches, 5);
    assert.equal(stale2.available, false);
    assert.equal(warnings.length, 2, "Failure streak should WARN once, not on every expired poll");
  } finally {
    resetS3UsageCache();
  }
});
