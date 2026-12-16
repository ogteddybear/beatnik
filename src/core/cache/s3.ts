import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { createReadStream } from "node:fs";
import { Readable } from "node:stream";

const endpoint = process.env.AWS_ENDPOINT_URL_S3 || "https://t3.storage.dev";
const accessKeyId = process.env.AWS_ACCESS_KEY_ID;
const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY;
export const bucketName = process.env.BUCKET_NAME ?? "";

export const s3Client =
  bucketName && accessKeyId && secretAccessKey
    ? new S3Client({
        endpoint,
        region: "auto",
        credentials: { accessKeyId, secretAccessKey },
        // Use a standard Content-Length PUT instead of AWS-specific checksum trailers.
        requestChecksumCalculation: "WHEN_REQUIRED",
      })
    : undefined;

export function isS3Configured(): boolean {
  return s3Client !== undefined;
}

function requireClient(): S3Client {
  if (!s3Client) throw new Error("S3 cache is not configured");
  return s3Client;
}

export async function uploadFile(
  key: string,
  filePath: string,
  bytes: number,
  contentType: string,
  signal?: AbortSignal,
  createOnly = false,
): Promise<void> {
  const body = createReadStream(filePath);
  try {
    await requireClient().send(
      new PutObjectCommand({
        Bucket: bucketName,
        Key: key,
        Body: body,
        ContentLength: bytes,
        ContentType: contentType,
        IfNoneMatch: createOnly ? "*" : undefined,
      }),
      { abortSignal: signal },
    );
  } finally {
    body.destroy();
  }
}

export async function objectExists(key: string, signal?: AbortSignal): Promise<boolean> {
  try {
    await requireClient().send(new HeadObjectCommand({ Bucket: bucketName, Key: key }), {
      abortSignal: signal ?? AbortSignal.timeout(10_000),
    });
    return true;
  } catch (error) {
    if (error instanceof S3ServiceException && error.$metadata.httpStatusCode === 404) return false;
    throw error;
  }
}

export function getPresignedUrl(key: string, expiresInSeconds = 3600): Promise<string> {
  return getSignedUrl(requireClient(), new GetObjectCommand({ Bucket: bucketName, Key: key }), {
    expiresIn: expiresInSeconds,
  });
}

export async function getObjectStream(
  key: string,
  signal?: AbortSignal,
): Promise<Readable | undefined> {
  if (!(await objectExists(key, signal))) return;
  const url = await getPresignedUrl(key);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await fetch(url, {
      signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
    });
    if (response.ok && response.body) {
      // fetch returns DOM ReadableStream; Readable.fromWeb expects node:stream/web's
      // structurally-identical type. Cast through unknown to satisfy TS.
      return Readable.fromWeb(
        response.body as unknown as import("node:stream/web").ReadableStream,
      );
    }
    await response.body?.cancel();
    if (response.status !== 404) throw new Error(`S3 cache read returned HTTP ${response.status}`);
  } finally {
    clearTimeout(timeout);
  }
}

export async function deleteObject(key: string): Promise<void> {
  await requireClient().send(new DeleteObjectCommand({ Bucket: bucketName, Key: key }), {
    abortSignal: AbortSignal.timeout(10_000),
  });
}

export interface S3BucketUsage {
  bytes: number;
  objects: number;
}

export interface S3ListClient {
  send(
    command: ListObjectsV2Command,
    options?: { abortSignal?: AbortSignal },
  ): Promise<{
    Contents?: { Size?: number }[];
    IsTruncated?: boolean;
    NextContinuationToken?: string;
  }>;
}

/**
 * Sums total bytes and object count across the configured S3 bucket via ListObjectsV2.
 * Note: S3 total can exceed DB-tracked usage (CacheObjects) due to orphaned objects or
 * in-flight writes — intentionally reported as-is rather than reconciled against SQLite.
 */
export async function listBucketUsage(
  client: S3ListClient = requireClient(),
  bucket = bucketName,
  signal?: AbortSignal,
): Promise<S3BucketUsage> {
  let continuationToken: string | undefined;
  let bytes = 0;
  let objects = 0;
  do {
    const response = await client.send(
      new ListObjectsV2Command({
        Bucket: bucket,
        MaxKeys: 1000,
        ContinuationToken: continuationToken,
      }),
      { abortSignal: signal ?? AbortSignal.timeout(10_000) },
    );
    for (const item of response.Contents ?? []) {
      objects++;
      bytes += item.Size ?? 0;
    }
    continuationToken = response.IsTruncated ? response.NextContinuationToken : undefined;
  } while (continuationToken);
  return { bytes, objects };
}
