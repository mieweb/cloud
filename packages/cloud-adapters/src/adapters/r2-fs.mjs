import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
  statSync,
  readdirSync,
} from 'node:fs';
import { join, dirname, relative, sep } from 'node:path';
import { objectBody } from './r2-body.mjs';
import { isHeaders } from './r2-headers.mjs';
import { listInclude, listedObject } from './r2-list.mjs';

/** @typedef {ArrayBuffer|ArrayBufferView|string|ReadableStream|Blob} FsPutValue */
/**
 * @typedef {object} FsPutOptions
 * @property {{ etagDoesNotMatch?: '*', etagMatches?: never } | Headers} [onlyIf]
 * @property {Record<string, string>} [httpMetadata]
 * @property {Record<string, string>} [customMetadata]
 */

/** @param {FsPutOptions['onlyIf']} onlyIf */
function createOnly(onlyIf) {
  if (onlyIf === undefined) return false;
  if (isHeaders(onlyIf)) {
    if (!onlyIf.has('if-match') && !onlyIf.has('if-modified-since') && !onlyIf.has('if-unmodified-since')) {
      const none = onlyIf.get('if-none-match');
      if (none == null) return false;
      if (none === '*') return true;
    }
  } else if (onlyIf && typeof onlyIf === 'object' && !Array.isArray(onlyIf)
    && onlyIf.etagMatches === undefined
    && !('uploadedAfter' in onlyIf || 'uploadedBefore' in onlyIf)
    && Object.keys(onlyIf).every((key) => key === 'etagDoesNotMatch' || key === 'etagMatches')) {
    if (onlyIf.etagDoesNotMatch === undefined) return false;
    if (onlyIf.etagDoesNotMatch === '*') return true;
  }
  throw new TypeError('Filesystem PUT only supports If-None-Match: *');
}

/**
 * R2 → filesystem-backed object storage adapter.
 *
 * Implements the audited R2 subset: `put(key, value, opts)`,
 * `get(key, opts)` (including `range` reads used for audio streaming),
 * `head(key)`, `delete(key)`, and a basic `list({ prefix, include })`. Objects are
 * stored as `<root>/<key>` with a sibling `<key>.__meta.json` holding
 * httpMetadata + customMetadata so `get()` can reconstruct an R2Object.
 *
 * Keys may contain `/`; intermediate directories are created on write.
 *
 * @param {string} root directory that backs this bucket
 */
export function createFsBucket(root) {
  mkdirSync(root, { recursive: true });

  /** @param {string} key */
  const objPath = (key) => join(root, key);
  /** @param {string} key */
  const metaPath = (key) => join(root, `${key}.__meta.json`);

  /** @param {string} key */
  function readMeta(key) {
    try {
      return JSON.parse(readFileSync(metaPath(key), 'utf8'));
    } catch {
      return { httpMetadata: {}, customMetadata: {} };
    }
  }

  /**
   * Build the metadata shared by head, get, list and put.
   * @param {string} key
   * @param {{ size: number, mtime: Date }} file
   */
  function toObject(key, file, meta = readMeta(key)) {
    return {
      key,
      size: file.size,
      etag: `"${file.size.toString(16)}"`,
      httpEtag: `"${file.size.toString(16)}"`,
      uploaded: file.mtime,
      httpMetadata: meta.httpMetadata ?? {},
      customMetadata: meta.customMetadata ?? {},
      /** @param {Headers} headers */
      writeHttpMetadata(headers) {
        const ct = meta.httpMetadata?.contentType;
        if (ct) headers.set('content-type', ct);
        if (meta.httpMetadata?.cacheControl) headers.set('cache-control', meta.httpMetadata.cacheControl);
      },
    };
  }

  return {
    /**
     * @param {string} key
     * @param {{ range?: { offset?: number, length?: number } }} [opts]
     */
    async get(key, opts) {
      const p = objPath(key);
      const file = statSync(p, { throwIfNoEntry: false });
      if (!file?.isFile()) return null;
      let buf = readFileSync(p);
      const range = opts?.range;
      if (range && typeof range.offset === 'number') {
        const start = range.offset;
        const end =
          typeof range.length === 'number' ? start + range.length : buf.length;
        buf = buf.subarray(start, end);
      }
      return { ...toObject(key, { size: buf.length, mtime: file.mtime }), ...objectBody(buf) };
    },

    /** @param {string} key */
    async head(key) {
      const file = statSync(objPath(key), { throwIfNoEntry: false });
      return file?.isFile() ? toObject(key, file) : null;
    },

    /**
     * @overload
     * @param {string} key
     * @param {FsPutValue} value
     * @param {FsPutOptions & { onlyIf?: { etagDoesNotMatch?: never, etagMatches?: never } }} [opts]
     * @returns {Promise<ReturnType<typeof toObject>>}
     */
    /**
     * @overload
     * @param {string} key
     * @param {FsPutValue} value
     * @param {FsPutOptions} [opts]
     * @returns {Promise<ReturnType<typeof toObject> | null>}
     */
    /**
     * @param {string} key
     * @param {FsPutValue} value
     * @param {FsPutOptions} [opts]
     */
    async put(key, value, opts) {
      const exclusive = createOnly(opts?.onlyIf);
      const p = objPath(key);
      const buf = await toBuffer(value);
      const metadata = JSON.stringify({
        httpMetadata: opts?.httpMetadata ?? {},
        customMetadata: opts?.customMetadata ?? {},
      });
      mkdirSync(dirname(p), { recursive: true });
      // Claim the key in one filesystem operation, even across bucket instances.
      try {
        writeFileSync(p, buf, { flag: exclusive ? 'wx' : 'w' });
      } catch (error) {
        // A prefix directory can also collide. Only a file represents an
        // existing object, just as in head() and get().
        if (exclusive && error instanceof Error && 'code' in error && error.code === 'EEXIST'
          && statSync(p, { throwIfNoEntry: false })?.isFile()) return null;
        throw error;
      }
      writeFileSync(metaPath(key), metadata);
      return toObject(key, statSync(p));
    },

    /** @param {string} key */
    async delete(key) {
      rmSync(objPath(key), { force: true });
      rmSync(metaPath(key), { force: true });
    },

    /** @param {{ prefix?: string, include?: ('httpMetadata' | 'customMetadata')[] }} [opts] */
    async list(opts) {
      const include = listInclude(opts?.include);
      const prefix = opts?.prefix ?? '';
      const objects = [];
      for (const key of walk(root, root)) {
        if (key.endsWith('.__meta.json')) continue;
        if (!key.startsWith(prefix)) continue;
        const file = statSync(objPath(key), { throwIfNoEntry: false });
        if (!file?.isFile()) continue;
        const object = toObject(key, file, include.size ? readMeta(key) : {});
        objects.push(listedObject(object, include));
      }
      return { objects, truncated: false, delimitedPrefixes: [] };
    },
  };
}

/**
 * @param {string} dir
 * @param {string} root
 * @returns {string[]} relative keys
 */
function walk(dir, root) {
  /** @type {string[]} */
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full, root));
    else out.push(relative(root, full).split(sep).join('/'));
  }
  return out;
}

/** @param {FsPutValue} value */
async function toBuffer(value) {
  if (typeof value === 'string') return Buffer.from(value, 'utf8');
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  if (ArrayBuffer.isView(value)) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  if (value instanceof Blob) return Buffer.from(await value.arrayBuffer());
  if (value instanceof ReadableStream) {
    const reader = value.getReader();
    const chunks = [];
    // eslint-disable-next-line no-constant-condition
    while (true) {
      // eslint-disable-next-line no-await-in-loop
      const { done, value: chunk } = await reader.read();
      if (done) break;
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }
  throw new TypeError('Unsupported R2 put() value type');
}
