import { parentPort, workerData } from 'node:worker_threads';
import { createFsBucket } from '../src/adapters/r2-fs.mjs';

const { root, writer, keys, barrier, count } = workerData;
const bucket = createFsBucket(root);
const headers = new Headers({ 'If-None-Match': '*' });
const conditions = {
  object: { etagDoesNotMatch: '*' },
  headers,
  alternateHeaders: { get: headers.get.bind(headers), has: headers.has.bind(headers) },
  inherited: Object.create({ etagDoesNotMatch: '*' }),
  nonEnumerable: Object.defineProperty({}, 'etagDoesNotMatch', { value: '*' }),
};

const writes = [];
for (const [round, key] of keys.entries()) {
  // Count arrivals in slot 0. Advancing the round in slot 1 also lets a
  // late waiter proceed if the last writer woke the others before it waited.
  if (Atomics.add(barrier, 0, 1) === count - 1) {
    Atomics.store(barrier, 0, 0);
    Atomics.add(barrier, 1, 1);
    Atomics.notify(barrier, 1);
  } else if (Atomics.wait(barrier, 1, round, 5_000) === 'timed-out') {
    throw new Error(`Writers failed to synchronize on ${key}`);
  }
  const result = await bucket.put(key, `body-${writer}`, {
    onlyIf: conditions[writer],
    httpMetadata: { contentType: `text/type-${writer}` },
    customMetadata: { writer },
  });
  writes.push(result === null ? null : writer);
}
parentPort.postMessage(writes);
