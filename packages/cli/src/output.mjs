// @ts-check

/** Wait for redirected output to drain before the CLI exits.
 * @param {NodeJS.WriteStream} stream
 * @param {Uint8Array} bytes
 */
export async function writeBytes(stream, bytes) {
  if (!bytes.length) return;
  await new Promise((resolve, reject) => {
    stream.once('error', reject);
    stream.write(bytes, error => {
      // A failed write can emit 'error' after its callback. Leave the one-shot
      // listener in place for that event and remove it here only on success.
      if (error) return reject(error);
      stream.removeListener('error', reject);
      resolve(undefined);
    });
  });
}
