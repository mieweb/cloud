/**
 * R2 → S3-compatible object storage adapter (os.mieweb.org target).
 *
 * Targets one bucket on an S3 API (MinIO, SeaweedFS, AWS S3). Supports
 * conditional put, ranged get, head, single/bulk delete and paginated list.
 * Exposes R2-style metadata and body accessors to the worker.
 *
 * Construction is async (ensures the bucket exists); `settleEnv` awaits it.
 *
 * @param {{
 *   endpoint?: string, region?: string, bucket: string,
 *   accessKeyId?: string, secretAccessKey?: string,
 *   forcePathStyle?: boolean, createIfMissing?: boolean
 * }} cfg
 * @returns {Promise<import('../../index.mjs').LocalBucket>}
 */
export async function createS3Bucket(cfg) {
  const s3 = await loadS3();
  const {
    S3Client,
    GetObjectCommand,
    HeadObjectCommand,
    PutObjectCommand,
    DeleteObjectCommand,
    DeleteObjectsCommand,
    ListObjectsV2Command,
    CreateBucketCommand,
    HeadBucketCommand,
  } = s3;

  const Bucket = cfg.bucket;
  const client = new S3Client({
    endpoint: cfg.endpoint,
    region: cfg.region ?? 'us-east-1',
    forcePathStyle: cfg.forcePathStyle ?? true,
    credentials:
      cfg.accessKeyId && cfg.secretAccessKey
        ? { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey }
        : undefined,
  });

  if (cfg.createIfMissing !== false) {
    try {
      await client.send(new HeadBucketCommand({ Bucket }));
    } catch {
      try {
        await client.send(new CreateBucketCommand({ Bucket }));
      } catch (err) {
        // Another process may have created it concurrently; ignore.
        if (!String(err?.name).match(/BucketAlreadyOwnedByYou|BucketAlreadyExists/)) {
          // Surface only genuinely unexpected failures.
          if (err?.$metadata?.httpStatusCode !== 409) throw err;
        }
      }
    }
  }

  /**
   * @param {string} key
   * @param {number} size
   * @param {{ ContentType?: string, CacheControl?: string, Metadata?: Record<string, string>, ETag?: string, LastModified?: Date, ChecksumSHA256?: string }} info
   * @param {Buffer} [buf] Only get() needs a body. Keep head and list independent of object size.
   */
  function toObject(key, size, info, buf) {
    const etag = info.ETag ?? `"${size.toString(16)}"`;
    const httpMetadata = {};
    if (info.ContentType) httpMetadata.contentType = info.ContentType;
    if (info.CacheControl) httpMetadata.cacheControl = info.CacheControl;
    // Multipart checksums carry a "-partCount" suffix and do not hash the whole object.
    const digest = info.ChecksumSHA256 && !info.ChecksumSHA256.includes('-')
      ? Buffer.from(info.ChecksumSHA256, 'base64')
      : undefined;
    const base = {
      key,
      size,
      etag,
      httpEtag: etag,
      uploaded: info.LastModified ?? new Date(),
      httpMetadata,
      customMetadata: info.Metadata ?? {},
      checksums: {
        ...(digest && { sha256: Uint8Array.from(digest).buffer }),
        toJSON: () => digest ? { sha256: digest.toString('hex') } : {},
      },
      /** @param {Headers} headers */
      writeHttpMetadata(headers) {
        if (info.ContentType) headers.set('content-type', info.ContentType);
        if (info.CacheControl) headers.set('cache-control', info.CacheControl);
      },
    };
    if (!buf) return base;
    return {
      ...base,
      body: bufferToReadableStream(buf),
      bodyUsed: false,
      async arrayBuffer() {
        return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
      },
      async text() {
        return buf.toString('utf8');
      },
      async json() {
        return JSON.parse(buf.toString('utf8'));
      },
      async blob() {
        return new Blob([buf]);
      },
    };
  }

  return {
    /**
     * @param {string} key
     * @param {{ range?: { offset?: number, length?: number } }} [opts]
     */
    async get(key, opts) {
      const Range = rangeHeader(opts?.range);
      try {
        const res = await client.send(new GetObjectCommand({ Bucket, Key: key, Range }));
        const buf = await streamToBuffer(res.Body);
        return toObject(key, buf.length, res, buf);
      } catch (err) {
        if (isNotFound(err)) return null;
        throw err;
      }
    },

    /** @param {string} key */
    async head(key) {
      try {
        const res = await client.send(new HeadObjectCommand({ Bucket, Key: key }));
        return toObject(key, Number(res.ContentLength ?? 0), res);
      } catch (err) {
        if (isNotFound(err)) return null;
        throw err;
      }
    },

    /**
     * @param {string} key
     * @param {ArrayBuffer|ArrayBufferView|string|ReadableStream|Blob} value
     * @param {R2PutOptions} [opts]
     */
    async put(key, value, opts) {
      const condition = putCondition(opts?.onlyIf);
      const metadata = opts?.httpMetadata;
      const info = {
        ContentType: metadata instanceof Headers
          ? metadata.get('content-type') ?? undefined
          : metadata?.contentType,
        CacheControl: metadata instanceof Headers
          ? metadata.get('cache-control') ?? undefined
          : metadata?.cacheControl,
        Metadata: opts?.customMetadata,
        ChecksumSHA256: sha256Header(opts?.sha256),
      };
      const buf = await toBuffer(value);
      try {
        const res = await client.send(
          new PutObjectCommand({ Bucket, Key: key, Body: buf, ...info, ...condition }),
        );
        return toObject(key, buf.length, { ...info, ETag: res.ETag });
      } catch (err) {
        // R2 returns null on a failed precondition. Propagate retryable 409 conflicts.
        if (condition && err?.$metadata?.httpStatusCode === 412) return null;
        throw err;
      }
    },

    /** @param {string | string[]} keys */
    async delete(keys) {
      if (typeof keys === 'string') {
        await client.send(new DeleteObjectCommand({ Bucket, Key: keys }));
        return;
      }
      if (!Array.isArray(keys) || keys.some((key) => typeof key !== 'string' || !key)) {
        throw new TypeError('Expected an array of object keys');
      }
      for (let offset = 0; offset < keys.length; offset += 1000) {
        const Objects = keys.slice(offset, offset + 1000).map((Key) => ({ Key }));
        const res = await client.send(
          new DeleteObjectsCommand({ Bucket, Delete: { Objects, Quiet: true } }),
        );
        // S3 can return HTTP 200 with per-key failures. Reject so the caller
        // keeps its deletion queue and can safely retry the entire batch.
        if (res.Errors?.length) {
          throw new Error(`S3 failed to delete ${res.Errors.length} object(s)`);
        }
      }
    },

    /** @param {R2ListOptions} [opts] */
    async list(opts) {
      const res = await client.send(
        new ListObjectsV2Command({
          Bucket,
          Prefix: opts?.prefix,
          MaxKeys: opts?.limit,
          ContinuationToken: opts?.cursor,
          Delimiter: opts?.delimiter,
          StartAfter: opts?.startAfter,
        }),
      );
      if (res.IsTruncated && !res.NextContinuationToken) {
        throw new Error('S3 returned a truncated page without a continuation token');
      }
      return {
        objects: (res.Contents ?? []).map((o) => toObject(o.Key, Number(o.Size ?? 0), o)),
        delimitedPrefixes: (res.CommonPrefixes ?? []).map((p) => p.Prefix),
        truncated: Boolean(res.IsTruncated),
        ...(res.IsTruncated && { cursor: res.NextContinuationToken }),
      };
    },
  };
}

/**
 * Use an atomic S3 precondition. A separate HEAD before PUT would race other writers.
 * @param {R2Conditional | Headers | undefined} onlyIf
 */
function putCondition(onlyIf) {
  if (!onlyIf) return;
  const headers = onlyIf instanceof Headers;
  const match = headers ? onlyIf.get('if-match') : onlyIf.etagMatches;
  const none = headers ? onlyIf.get('if-none-match') : onlyIf.etagDoesNotMatch;
  const dated = headers
    ? onlyIf.has('if-modified-since') || onlyIf.has('if-unmodified-since')
    : onlyIf.uploadedBefore || onlyIf.uploadedAfter;
  if (dated || (match != null && none != null) || (none != null && none !== '*')) {
    throw new TypeError('S3 PUT supports a single If-Match or If-None-Match: * condition');
  }
  if (none === '*') return { IfNoneMatch: '*' };
  if (match != null) {
    if (!match) throw new TypeError('Expected a non-empty ETag');
    return { IfMatch: match === '*' || match.startsWith('"') ? match : `"${match}"` };
  }
}

/**
 * R2 accepts a binary or hex digest. S3 expects base64.
 * @param {R2PutOptions['sha256']} value
 */
function sha256Header(value) {
  if (value === undefined) return;
  if (typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value)) {
    return Buffer.from(value, 'hex').toString('base64');
  }
  if (ArrayBuffer.isView(value) && value.byteLength === 32) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64');
  }
  if (value instanceof ArrayBuffer && value.byteLength === 32) {
    return Buffer.from(value).toString('base64');
  }
  throw new TypeError('Expected a 32-byte or 64-digit hexadecimal SHA-256 digest');
}

/** @param {{ offset?: number, length?: number }} [range] */
function rangeHeader(range) {
  if (!range || typeof range.offset !== 'number') return undefined;
  const start = range.offset;
  if (typeof range.length === 'number') return `bytes=${start}-${start + range.length - 1}`;
  return `bytes=${start}-`;
}

/** @param {any} err */
function isNotFound(err) {
  const code = err?.$metadata?.httpStatusCode;
  return code === 404 || err?.name === 'NoSuchKey' || err?.name === 'NotFound';
}

/** @param {Buffer} buf */
function bufferToReadableStream(buf) {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(buf));
      controller.close();
    },
  });
}

/** Read an AWS SDK v3 stream / web stream / Node Readable fully into a Buffer. */
async function streamToBuffer(body) {
  if (!body) return Buffer.alloc(0);
  // AWS SDK v3 attaches transformToByteArray on Node/browser streams.
  if (typeof body.transformToByteArray === 'function') {
    return Buffer.from(await body.transformToByteArray());
  }
  if (body instanceof ReadableStream || typeof body.getReader === 'function') {
    const reader = body.getReader();
    const chunks = [];
    // eslint-disable-next-line no-constant-condition
    while (true) {
      // eslint-disable-next-line no-await-in-loop
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks);
  }
  // Node Readable.
  const chunks = [];
  for await (const chunk of body) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

/** @param {ArrayBuffer|ArrayBufferView|string|ReadableStream|Blob} value */
async function toBuffer(value) {
  if (typeof value === 'string') return Buffer.from(value, 'utf8');
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  if (ArrayBuffer.isView(value)) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  if (value instanceof Blob) return Buffer.from(await value.arrayBuffer());
  if (value instanceof ReadableStream) return streamToBuffer(value);
  throw new TypeError('Unsupported R2 put() value type');
}

async function loadS3() {
  try {
    return await import('@aws-sdk/client-s3');
  } catch {
    throw new Error(
      "The os R2 adapter needs '@aws-sdk/client-s3'. Install it with " +
        '`pnpm add @aws-sdk/client-s3` (or choose a different bucket driver).',
    );
  }
}
