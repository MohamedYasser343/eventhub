import { Readable } from "node:stream";
import {
  AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CopyObjectCommand, CreateBucketCommand, CreateMultipartUploadCommand,
  DeleteObjectCommand, GetObjectCommand, HeadBucketCommand, HeadObjectCommand, ListMultipartUploadsCommand, ListObjectsV2Command,
  ListPartsCommand, PutBucketLifecycleConfigurationCommand, PutObjectCommand, S3Client, UploadPartCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type { StorageConfig } from "../config.ts";

// Lecture 24: the smallest useful storage adapter (put / get / head / delete + list for reconciliation).
// The application depends on THIS interface, not on the SDK, so services are testable with a fake and the
// provider is replaceable. Keys are chosen by the application; the adapter never invents names.

/** The storage service could not be reached or answered 5xx / timed out. Maps to HTTP 503 (retry later). */
export class StorageUnavailableError extends Error {
  constructor() {
    super("object storage unavailable"); // fixed text: the SDK's message can embed hosts and request details
    this.name = "StorageUnavailableError";
  }
}
/** A precondition (If-None-Match / If-Match) failed: somebody else got there first. */
export class PreconditionFailedError extends Error {
  constructor() {
    super("precondition failed");
    this.name = "PreconditionFailedError";
  }
}

/** The multipart upload id is unknown to the store (never existed, already completed or aborted). */
export class NoSuchUploadError extends Error {
  constructor() {
    super("no such multipart upload");
    this.name = "NoSuchUploadError";
  }
}

export interface PutOptions {
  /** REQUIRED: S3 needs a known length to accept a streamed body without buffering it. */
  contentLength: number;
  contentType: string;
  signal?: AbortSignal;
  /** Create only if the key does not exist (If-None-Match: *); a second writer gets PreconditionFailedError. */
  createOnly?: boolean;
}
export interface ObjectHead {
  size: number;
  etag: string | undefined;
  contentType: string | undefined;
}
export interface ObjectBody extends ObjectHead {
  body: Readable;
}
export interface ListedObject {
  key: string;
  size: number;
  lastModified: Date;
}

export interface PartInfo {
  partNumber: number;
  size: number;
  etag: string;
}
export interface OpenUpload {
  key: string;
  uploadId: string;
  initiated: Date;
}

export interface ObjectStore {
  put(key: string, body: Readable | Buffer, opts: PutOptions): Promise<void>;
  // ---- lecture 25: server-side copy, multipart control plane, presigned (bearer) URLs
  copy(sourceKey: string, destKey: string, opts?: { createOnly?: boolean }): Promise<void>;
  createMultipart(key: string, contentType: string): Promise<string>;
  listParts(key: string, uploadId: string): Promise<PartInfo[]>; // throws NoSuchUploadError
  completeMultipart(key: string, uploadId: string, parts: readonly { partNumber: number; etag: string }[]): Promise<void>; // throws NoSuchUploadError
  abortMultipart(key: string, uploadId: string): Promise<void>; // an unknown upload is fine (already gone)
  listOpenUploads(prefix: string): AsyncIterable<OpenUpload>;
  /** The signed headers are part of the signature: the client MUST send exactly these (type and length). */
  presignPut(key: string, o: { ttlSeconds: number; contentType: string; contentLength: number }): Promise<string>;
  presignUploadPart(key: string, uploadId: string, partNumber: number, o: { ttlSeconds: number; contentLength: number }): Promise<string>;
  presignGet(key: string, o: { ttlSeconds: number; contentType?: string; disposition?: string }): Promise<string>;
  get(key: string, opts?: { signal?: AbortSignal }): Promise<ObjectBody | undefined>; // undefined = no such key
  head(key: string): Promise<ObjectHead | undefined>;
  delete(key: string): Promise<void>; // deleting a missing key succeeds (S3 semantics): safe to retry
  list(prefix: string): AsyncIterable<ListedObject>;
}

interface SdkErrorShape {
  name?: string;
  $metadata?: { httpStatusCode?: number };
  Code?: string;
}
const statusOf = (e: unknown): number | undefined => (e as SdkErrorShape)?.$metadata?.httpStatusCode;
const nameOf = (e: unknown): string => (e as SdkErrorShape)?.name ?? "";

// One place that classifies SDK failures. A caller's own abort is re-thrown untouched (it is not an outage);
// a reachable service that said 4xx is a real answer for the caller to interpret; everything else
// (no HTTP status = connection refused / reset / timeout, or 5xx) means "unavailable".
export function mapStorageError(err: unknown, signal?: AbortSignal): never {
  if (signal?.aborted) throw err;
  const status = statusOf(err);
  if (status === 412) throw new PreconditionFailedError();
  if (nameOf(err) === "NoSuchUpload") throw new NoSuchUploadError();
  if (status !== undefined && status < 500) throw err;
  throw new StorageUnavailableError();
}

export function createS3Client(cfg: StorageConfig): S3Client {
  return new S3Client({
    endpoint: cfg.endpoint,
    region: cfg.region,
    forcePathStyle: true, // bucket in the path: works for localhost and for most S3-compatible services
    credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey },
    // Newer SDKs add CRC32 trailers by default; S3-compatible services may not parse them. Only when required.
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
    maxAttempts: 2,
    // The SDK's own console warnings (e.g. 'non-retryable streaming request') would bypass our structured logger.
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    requestHandler: { connectionTimeout: cfg.connectTimeoutMs, requestTimeout: cfg.requestTimeoutMs },
  });
}

export class S3ObjectStore implements ObjectStore {
  readonly client: S3Client;
  readonly bucket: string;
  constructor(cfg: StorageConfig, client: S3Client = createS3Client(cfg)) {
    this.client = client;
    this.bucket = cfg.bucket;
  }

  async put(key: string, body: Readable | Buffer, o: PutOptions): Promise<void> {
    try {
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket, Key: key, Body: body, ContentLength: o.contentLength, ContentType: o.contentType,
          ...(o.createOnly ? { IfNoneMatch: "*" } : {}),
        }),
        o.signal ? { abortSignal: o.signal } : undefined,
      );
    } catch (err) {
      mapStorageError(err, o.signal);
    }
  }

  async get(key: string, opts: { signal?: AbortSignal } = {}): Promise<ObjectBody | undefined> {
    try {
      const out = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }), opts.signal ? { abortSignal: opts.signal } : undefined);
      return { body: out.Body as Readable, size: out.ContentLength ?? 0, etag: out.ETag, contentType: out.ContentType };
    } catch (err) {
      if (nameOf(err) === "NoSuchKey" || statusOf(err) === 404) return undefined;
      return mapStorageError(err, opts.signal);
    }
  }

  async head(key: string): Promise<ObjectHead | undefined> {
    try {
      const out = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return { size: out.ContentLength ?? 0, etag: out.ETag, contentType: out.ContentType };
    } catch (err) {
      if (statusOf(err) === 404) return undefined;
      return mapStorageError(err);
    }
  }

  async delete(key: string): Promise<void> {
    try {
      await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
    } catch (err) {
      mapStorageError(err);
    }
  }

  async *list(prefix: string): AsyncIterable<ListedObject> {
    let token: string | undefined;
    do {
      let page;
      try {
        page = await this.client.send(new ListObjectsV2Command({ Bucket: this.bucket, Prefix: prefix, ContinuationToken: token, MaxKeys: 500 }));
      } catch (err) {
        return mapStorageError(err);
      }
      for (const o of page.Contents ?? []) yield { key: o.Key!, size: o.Size ?? 0, lastModified: o.LastModified ?? new Date(0) };
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
  }

  // Operations tooling, not request handling: create the bucket if it is missing (idempotent).
  async ensureBucket(): Promise<void> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
    } catch {
      await this.client.send(new CreateBucketCommand({ Bucket: this.bucket }));
    }
  }

  async copy(sourceKey: string, destKey: string, opts: { createOnly?: boolean } = {}): Promise<void> {
    try {
      await this.client.send(
        new CopyObjectCommand({
          Bucket: this.bucket, Key: destKey, CopySource: `${this.bucket}/${encodeURIComponent(sourceKey).replaceAll("%2F", "/")}`,
          ...(opts.createOnly ? { IfNoneMatch: "*" } : {}),
        }),
      );
    } catch (err) {
      mapStorageError(err);
    }
  }

  async createMultipart(key: string, contentType: string): Promise<string> {
    try {
      const out = await this.client.send(new CreateMultipartUploadCommand({ Bucket: this.bucket, Key: key, ContentType: contentType }));
      return out.UploadId!;
    } catch (err) {
      return mapStorageError(err);
    }
  }

  async listParts(key: string, uploadId: string): Promise<PartInfo[]> {
    const parts: PartInfo[] = [];
    let marker: string | undefined;
    try {
      for (;;) {
        const page = await this.client.send(new ListPartsCommand({ Bucket: this.bucket, Key: key, UploadId: uploadId, PartNumberMarker: marker, MaxParts: 1000 }));
        for (const p of page.Parts ?? []) parts.push({ partNumber: p.PartNumber!, size: p.Size ?? 0, etag: p.ETag ?? "" });
        if (!page.IsTruncated) return parts;
        marker = String(page.NextPartNumberMarker);
      }
    } catch (err) {
      return mapStorageError(err);
    }
  }

  async completeMultipart(key: string, uploadId: string, parts: readonly { partNumber: number; etag: string }[]): Promise<void> {
    try {
      const out = await this.client.send(
        new CompleteMultipartUploadCommand({
          Bucket: this.bucket, Key: key, UploadId: uploadId,
          MultipartUpload: { Parts: parts.map((p) => ({ PartNumber: p.partNumber, ETag: p.etag })) },
        }),
      );
      if (!out.ETag) throw new StorageUnavailableError(); // a 200 can carry an embedded error; no ETag = no proof it completed
    } catch (err) {
      mapStorageError(err);
    }
  }

  async abortMultipart(key: string, uploadId: string): Promise<void> {
    try {
      await this.client.send(new AbortMultipartUploadCommand({ Bucket: this.bucket, Key: key, UploadId: uploadId }));
    } catch (err) {
      try {
        mapStorageError(err);
      } catch (mapped) {
        if (mapped instanceof NoSuchUploadError) return; // already completed or aborted: the goal state
        throw mapped;
      }
    }
  }

  async *listOpenUploads(prefix: string): AsyncIterable<OpenUpload> {
    let keyMarker: string | undefined;
    let idMarker: string | undefined;
    do {
      let page;
      try {
        page = await this.client.send(new ListMultipartUploadsCommand({ Bucket: this.bucket, Prefix: prefix, KeyMarker: keyMarker, UploadIdMarker: idMarker, MaxUploads: 500 }));
      } catch (err) {
        return mapStorageError(err);
      }
      for (const u of page.Uploads ?? []) yield { key: u.Key!, uploadId: u.UploadId!, initiated: u.Initiated ?? new Date(0) };
      keyMarker = page.IsTruncated ? page.NextKeyMarker : undefined;
      idMarker = page.IsTruncated ? page.NextUploadIdMarker : undefined;
    } while (keyMarker !== undefined);
  }

  // Presigning is a LOCAL computation (HMAC with the server's secret): no network call, no credential in the output.
  async presignPut(key: string, o: { ttlSeconds: number; contentType: string; contentLength: number }): Promise<string> {
    return getSignedUrl(this.client, new PutObjectCommand({ Bucket: this.bucket, Key: key, ContentType: o.contentType, ContentLength: o.contentLength }), {
      expiresIn: o.ttlSeconds,
      signableHeaders: new Set(["content-type", "content-length"]), // a size/type the client lied about breaks the signature
    });
  }
  async presignUploadPart(key: string, uploadId: string, partNumber: number, o: { ttlSeconds: number; contentLength: number }): Promise<string> {
    return getSignedUrl(this.client, new UploadPartCommand({ Bucket: this.bucket, Key: key, UploadId: uploadId, PartNumber: partNumber, ContentLength: o.contentLength }), {
      expiresIn: o.ttlSeconds,
      signableHeaders: new Set(["content-length"]),
    });
  }
  async presignGet(key: string, o: { ttlSeconds: number; contentType?: string; disposition?: string }): Promise<string> {
    return getSignedUrl(
      this.client,
      new GetObjectCommand({ Bucket: this.bucket, Key: key, ...(o.contentType ? { ResponseContentType: o.contentType } : {}), ...(o.disposition ? { ResponseContentDisposition: o.disposition } : {}) }),
      { expiresIn: o.ttlSeconds },
    );
  }

  // Operations tooling: abandoned multipart parts bill silently, so the bucket expires them by itself (belt) while
  // reconciliation aborts them explicitly (braces). `staging/` objects are scratch space and expire after a day.
  async ensureLifecycle(): Promise<void> {
    await this.client.send(
      new PutBucketLifecycleConfigurationCommand({
        Bucket: this.bucket,
        LifecycleConfiguration: {
          Rules: [
            { ID: "abort-incomplete-multipart", Status: "Enabled", Filter: { Prefix: "" }, AbortIncompleteMultipartUpload: { DaysAfterInitiation: 7 } },
            { ID: "expire-staging", Status: "Enabled", Filter: { Prefix: "staging/" }, Expiration: { Days: 1 } },
          ],
        },
      }),
    );
  }
}
