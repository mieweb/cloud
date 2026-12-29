import { Buffer } from 'node:buffer';

/**
 * @typedef {{ value: string, metadata: unknown }} Entry
 * @typedef {'text' | { type?: 'text', cacheTtl?: number }} TextOptions
 * @typedef {'json' | { type: 'json', cacheTtl?: number }} JsonOptions
 * @typedef {'text' | 'json' | { type?: 'text' | 'json', cacheTtl?: number }} ReadOptions
 */

/**
 * @template Value, Metadata
 * @typedef {{ value: Value | null, metadata: Metadata | null }} Result
 */

/**
 * @template Value, Metadata
 * @typedef {Map<string, (Result<Value, Metadata> & { cacheStatus: null }) | null>} Results
 */

/**
 * Both stores return raw entries in request order. Check for absence before
 * parsing JSON so a stored "null" still has a record and can carry metadata.
 *
 * @param {(keys: string[], metadata: boolean) => (Entry | null)[] | Promise<(Entry | null)[]>} readEntries
 * @returns {{
 *   get(key: string, opts?: TextOptions): Promise<string | null>,
 *   get<T = unknown>(key: string, opts: JsonOptions): Promise<T | null>,
 *   get(key: string, opts?: ReadOptions): Promise<unknown>,
 *   get(keys: string[], opts?: TextOptions): Promise<Map<string, string | null>>,
 *   get<T = unknown>(keys: string[], opts: JsonOptions): Promise<Map<string, T | null>>,
 *   getWithMetadata<M = unknown>(key: string, opts?: TextOptions): Promise<Result<string, M>>,
 *   getWithMetadata<T = unknown, M = unknown>(key: string, opts: JsonOptions): Promise<Result<T, M>>,
 *   getWithMetadata(key: string, opts?: ReadOptions): Promise<Result<unknown, unknown>>,
 *   getWithMetadata<M = unknown>(keys: string[], opts?: TextOptions): Promise<Results<string, M>>,
 *   getWithMetadata<T = unknown, M = unknown>(keys: string[], opts: JsonOptions): Promise<Results<T, M>>,
 * }}
 */
export function createKVReads(readEntries) {
  /**
   * @param {string | string[]} key
   * @param {ReadOptions | undefined} opts
   * @param {boolean} withMetadata
   */
  async function read(key, opts, withMetadata) {
    const type = typeof opts === 'string' ? opts : opts?.type ?? 'text';
    const bulk = Array.isArray(key);
    if (bulk) validateBulkRead(key, type, typeof opts === 'object' ? opts?.cacheTtl : undefined);
    // Snapshot before awaiting the backend so a caller cannot relabel results.
    const keys = bulk ? [...key] : [key];
    const entries = await readEntries(keys, withMetadata);
    if (bulk) {
      const bytes = entries.reduce((total, entry) => total + (entry ? Buffer.byteLength(entry.value) : 0), 0);
      if (bytes > 25 * 1024 * 1024) throw new RangeError('KV bulk response exceeds 25 MiB (413)');
    }
    const values = entries.map((entry) => {
      if (entry === null) return null;
      const value = type === 'json' ? JSON.parse(entry.value) : entry.value;
      if (!withMetadata) return value;
      const metadata = entry.metadata ?? null;
      return bulk ? { value, metadata, cacheStatus: null } : { value, metadata };
    });
    if (bulk) return new Map(keys.map((k, i) => [k, values[i]]));
    return withMetadata && values[0] === null ? { value: null, metadata: null } : values[0];
  }

  return {
    /** @param {string | string[]} key @param {ReadOptions} [opts] */
    get(key, opts) { return read(key, opts, false); },
    /** @param {string | string[]} key @param {ReadOptions} [opts] */
    getWithMetadata(key, opts) { return read(key, opts, true); },
  };
}

/** @param {string[]} keys @param {string} type @param {number} [cacheTtl] */
function validateBulkRead(keys, type, cacheTtl) {
  if (!keys.length || keys.length > 100) throw new RangeError('KV reads require 1 to 100 keys');
  if (type !== 'text' && type !== 'json') throw new TypeError('Multi-key KV reads require text or json');
  if (cacheTtl !== undefined && (!Number.isSafeInteger(cacheTtl) || cacheTtl < 30)) {
    throw new RangeError('KV cacheTtl must be an integer of at least 30 seconds');
  }
  for (const key of keys) {
    if (typeof key !== 'string' || !key || key === '.' || key === '..') throw new TypeError('Invalid KV key');
    if (Buffer.byteLength(key) > 512) throw new RangeError('KV keys cannot exceed 512 bytes');
  }
}
