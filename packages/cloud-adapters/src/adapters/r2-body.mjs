/**
 * Only get() adds a body. Keep its inferred type separate from metadata-only reads.
 * @param {Buffer<ArrayBuffer>} buf
 */
export function objectBody(buf) {
  return {
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(buf));
        controller.close();
      },
    }),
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
