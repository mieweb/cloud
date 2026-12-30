import { objectBody } from '../../adapters/r2-body.mjs';
import { listInclude, listedObject } from '../../adapters/r2-list.mjs';

/**
 * @typedef {object} S3PutOptions
 * @property {{ etagMatches: string, etagDoesNotMatch?: never } | { etagDoesNotMatch: '*', etagMatches?: never } | Headers} [onlyIf]
 * @property {{ contentType?: string, cacheControl?: string } | Headers} [httpMetadata]
 * @property {Record<string, string>} [customMetadata]
 * @property {ArrayBuffer | ArrayBufferView | string} [sha256]
 */

// XML 1.0 cannot encode these keys in a DeleteObjects request, even as entities.
const invalidXml = /[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u;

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
        // Another process may have created it concurrently.
        const exists = err instanceof Error && /BucketAlreadyOwnedByYou|BucketAlreadyExists/.test(err.name);
        if (!exists && httpStatus(err) !== 409) throw err;
      }
    }
  }

  /**
   * @param {string} key
   * @param {number} size
   * @param {{ ContentType?: string, CacheControl?: string, Metadata?: Record<string, string>, ETag?: string, LastModified?: Date, ChecksumSHA256?: string }} info
   */
  function toObject(key, size, info) {
    const etag = info.ETag ?? `"${size.toString(16)}"`;
    /** @type {{ contentType?: string, cacheControl?: string }} */
    const httpMetadata = {};
    if (info.ContentType) httpMetadata.contentType = info.ContentType;
    if (info.CacheControl) httpMetadata.cacheControl = info.CacheControl;
    // Multipart checksums carry a "-partCount" suffix and do not hash the whole object.
    // Workers v5 types the global Buffer constructor as any. Keep the decoded bytes typed.
    /** @type {import('node:buffer').Buffer | undefined} */
    const digest = info.ChecksumSHA256 && !info.ChecksumSHA256.includes('-')
      ? Buffer.from(info.ChecksumSHA256, 'base64')
      : undefined;
    return {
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
  }

  /** @param {string} Key */
  async function deleteKey(Key) {
    await client.send(new DeleteObjectCommand({ Bucket, Key }));
  }

  return {
    /**
     * @param {string} key
     * @param {{ range?: { offset?: number, length?: number } }} [opts]
     */
    async get(key, opts) {
      const Range = rangeHeader(opts?.range);
      try {
        const res = await client.send(new GetObjectCommand({
          Bucket, Key: key, Range, ChecksumMode: Range ? undefined : 'ENABLED',
        }));
        const buf = await streamToBuffer(res.Body);
        return { ...toObject(key, buf.length, res), ...objectBody(buf) };
      } catch (err) {
        if (isNotFound(err)) return null;
        throw err;
      }
    },

    /** @param {string} key */
    async head(key) {
      try {
        const input = { Bucket, Key: key };
        const res = await client.send(new HeadObjectCommand({ ...input, ChecksumMode: 'ENABLED' }))
          .catch((err) => {
            // Reading a KMS checksum can require privileges that metadata alone doesn't.
            if (httpStatus(err) !== 403) throw err;
            return client.send(new HeadObjectCommand(input));
          });
        return toObject(key, Number(res.ContentLength ?? 0), res);
      } catch (err) {
        if (isNotFound(err)) return null;
        throw err;
      }
    },

    /**
     * @param {string} key
     * @param {ArrayBuffer|ArrayBufferView|string|ReadableStream|Blob} value
     * @param {S3PutOptions} [opts]
     */
    async put(key, value, opts) {
      for (const option of ['md5', 'sha1', 'sha384', 'sha512', 'ssecKey']) {
        if (opts && Reflect.get(opts, option) !== undefined) throw new TypeError(`S3 put does not support ${option}`);
      }
      const condition = putCondition(opts?.onlyIf);
      const metadata = opts?.httpMetadata;
      const headers = isHeaders(metadata);
      const info = {
        ContentType: headers
          ? metadata.get('content-type') ?? undefined
          : metadata?.contentType,
        CacheControl: headers
          ? metadata.get('cache-control') ?? undefined
          : metadata?.cacheControl,
        Metadata: opts?.customMetadata,
        ChecksumSHA256: sha256Header(opts?.sha256),
      };
      const buf = await toBuffer(value);
      const command = new PutObjectCommand({ Bucket, Key: key, Body: buf, ...info, ...condition });
      // An older optional SDK can silently drop unrecognized fields during serialization.
      // Compare against the original protections before allowing any network request.
      if (condition || info.ChecksumSHA256) {
        const required = {
          'if-match': condition?.IfMatch,
          'if-none-match': condition?.IfNoneMatch,
          'x-amz-checksum-sha256': info.ChecksumSHA256,
        };
        command.middlewareStack.add((next) => async (args) => {
          const { headers } = /** @type {{ headers: Record<string, string> }} */ (args.request);
          for (const [name, value] of Object.entries(required)) {
            if (value !== undefined && headers[name] !== value) {
              throw new Error(`S3 SDK did not preserve ${name}. Refusing to send PUT.`);
            }
          }
          return next(args);
        }, { step: 'finalizeRequest', priority: 'low', name: 'verifyPutHeaders' });
      }
      try {
        const res = await client.send(command);
        return toObject(key, buf.length, { ...info, ETag: res.ETag });
      } catch (err) {
        // R2 returns null on a failed precondition. Propagate retryable 409 conflicts.
        if (condition && httpStatus(err) === 412) return null;
        if (condition?.IfMatch && err instanceof Error && err.name === 'NoSuchKey' && httpStatus(err) === 404) {
          return null;
        }
        throw err;
      }
    },

    /** @param {string | string[]} keys */
    async delete(keys) {
      if (typeof keys === 'string') return deleteKey(keys);
      if (!Array.isArray(keys) || keys.some((key) => typeof key !== 'string' || !key)) {
        throw new TypeError('Expected an array of object keys');
      }
      const batchable = [];
      for (const key of keys) {
        if (invalidXml.test(key)) await deleteKey(key);
        else batchable.push(key);
      }
      /** @type {NonNullable<import('@aws-sdk/client-s3').DeleteObjectsCommandOutput['Errors']>} */
      const failures = [];
      for (let offset = 0; offset < batchable.length; offset += 1000) {
        const Objects = batchable.slice(offset, offset + 1000).map((Key) => ({ Key }));
        const command = new DeleteObjectsCommand({ Bucket, Delete: { Objects, Quiet: true } });
        const res = await client.send(command).catch((cause) => {
          if (!failures.length) throw cause;
          throw new AggregateError(failures, 'S3 delete request failed after per-key errors', { cause });
        });
        // A successful response may include per-key errors. Finish the remaining batches.
        if (res.Errors?.length) failures.push(...res.Errors);
      }
      if (failures.length) {
        throw new AggregateError(failures, `S3 failed to delete ${failures.length} object(s)`);
      }
    },

    /**
     * @param {{
     *   prefix?: string, limit?: number, cursor?: string, delimiter?: string,
     *   startAfter?: string, include?: ('httpMetadata' | 'customMetadata')[]
     * }} [opts]
     */
    async list(opts) {
      const include = listInclude(opts?.include);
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
      const contents = res.Contents ?? [];
      const objects = [];
      // ListObjectsV2 omits both metadata groups. Bound the extra HEAD requests
      // and retain S3 order even if individual lookups finish out of order.
      const batchSize = 8;
      for (let i = 0; i < contents.length; i += batchSize) {
        const batch = await Promise.all(contents.slice(i, i + batchSize).map(async (entry) => {
          if (!entry.Key) throw new Error('S3 returned a list entry without an object key');
          let metadata;
          if (include.size) {
            try {
              metadata = await client.send(new HeadObjectCommand({
                Bucket, Key: entry.Key, IfMatch: entry.ETag,
              }));
            } catch (err) {
              // Don't mix a stale list entry with metadata from a replacement.
              if (isNotFound(err) || httpStatus(err) === 412) return null;
              throw err;
            }
          }
          const size = Number(metadata?.ContentLength ?? entry.Size ?? 0);
          return listedObject(toObject(entry.Key, size, { ...entry, ...metadata }), include);
        }));
        objects.push(...batch.filter((item) => item !== null));
      }
      return {
        objects,
        delimitedPrefixes: (res.CommonPrefixes ?? []).map((p) => p.Prefix),
        truncated: Boolean(res.IsTruncated),
        ...(res.IsTruncated && { cursor: res.NextContinuationToken }),
      };
    },
  };
}

/**
 * Other fetch implementations can supply Headers with a different prototype.
 * @param {unknown} value
 * @returns {value is Pick<Headers, 'get' | 'has'>}
 */
function isHeaders(value) {
  if (value === null || typeof value !== 'object') return false;
  if (!('get' in value) && !('has' in value)) return false;
  if (!('get' in value) || typeof value.get !== 'function'
    || !('has' in value) || typeof value.has !== 'function') {
    throw new TypeError('Expected Headers with both get() and has()');
  }
  return true;
}

/**
 * Use an atomic S3 precondition. A separate HEAD before PUT would race other writers.
 * @param {{ etagMatches?: string, etagDoesNotMatch?: string, uploadedBefore?: Date, uploadedAfter?: Date } | Headers | undefined} onlyIf
 */
function putCondition(onlyIf) {
  if (!onlyIf) return;
  const headers = isHeaders(onlyIf);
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
 * @param {S3PutOptions['sha256']} value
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

/** @param {unknown} err */
function httpStatus(err) {
  if (!err || typeof err !== 'object' || !('$metadata' in err)) return;
  const metadata = err.$metadata;
  if (metadata && typeof metadata === 'object' && 'httpStatusCode' in metadata) {
    return metadata.httpStatusCode;
  }
}

/** @param {unknown} err */
function isNotFound(err) {
  if (err instanceof Error && err.name === 'NoSuchBucket') return false;
  return httpStatus(err) === 404 || (err instanceof Error && (err.name === 'NoSuchKey' || err.name === 'NotFound'));
}

/**
 * Read an AWS SDK v3 stream / web stream / Node Readable fully into a Buffer.
 * @param {import('@aws-sdk/client-s3').GetObjectCommandOutput['Body'] | ReadableStream | import('node:stream').Readable} body
 */
async function streamToBuffer(body) {
  if (!body) return Buffer.alloc(0);
  // AWS SDK v3 attaches transformToByteArray on Node/browser streams.
  if ('transformToByteArray' in body) {
    return Buffer.from(await body.transformToByteArray());
  }
  if ('getReader' in body) {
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
