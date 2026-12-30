/** @param {('httpMetadata' | 'customMetadata')[]} [include] */
export function listInclude(include = []) {
  if (!Array.isArray(include)) throw new TypeError('Expected an array of R2 metadata fields');
  for (const field of include) {
    if (field !== 'httpMetadata' && field !== 'customMetadata') {
      throw new RangeError(`Unsupported R2 list include value: ${field}`);
    }
  }
  return new Set(include);
}

/**
 * Miniflare returns empty objects for unrequested metadata. Apply this only
 * to fresh list entries, leaving head/get/put results intact.
 * @template {{ httpMetadata: object, customMetadata: object, writeHttpMetadata: (headers: Headers) => void }} T
 * @param {T} object
 * @param {ReturnType<typeof listInclude>} include
 */
export function listedObject(object, include) {
  if (!include.has('httpMetadata')) {
    object.httpMetadata = {};
    object.writeHttpMetadata = () => {};
  }
  if (!include.has('customMetadata')) object.customMetadata = {};
  return object;
}
