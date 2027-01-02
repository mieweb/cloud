/**
 * Other fetch implementations can supply Headers with a different prototype.
 * @param {unknown} value
 * @returns {value is Pick<Headers, 'get' | 'has'>}
 */
export function isHeaders(value) {
  if (value === null || typeof value !== 'object') return false;
  if (!('get' in value) && !('has' in value)) return false;
  if (!('get' in value) || typeof value.get !== 'function'
    || !('has' in value) || typeof value.has !== 'function') {
    throw new TypeError('Expected Headers with both get() and has()');
  }
  return true;
}
