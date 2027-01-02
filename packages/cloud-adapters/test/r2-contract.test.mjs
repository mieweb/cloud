import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Worker } from 'node:worker_threads';

import { createFsBucket } from '../src/adapters/r2-fs.mjs';
import { s3 } from '../test-support/s3.mjs';

const expected = { returnedNull: true, stored: 'first' };

async function replay(bucket) {
  const options = { onlyIf: { etagDoesNotMatch: '*' } };
  const created = await bucket.put('job', 'first', options);
  assert.equal(created.key, 'job');
  assert.equal(created.size, 'first'.length);
  const second = await bucket.put('job', 'replacement', options);
  if (second !== null) {
    assert.equal(second.key, 'job');
    assert.equal(second.size, 'replacement'.length);
  }
  const saved = await bucket.get('job');
  return { returnedNull: second === null, stored: await saved.text() };
}

test('S3 create-only replay returns null and preserves the first value', async (t) => {
  let stored;
  const { bucket, requests } = await s3(t, ({ method, headers, body }) => {
    if (method === 'GET') return { body: stored };
    if (method !== 'PUT') return { status: 400 };
    if (stored !== undefined && headers['if-none-match'] === '*') {
      return { status: 412, body: '<Error><Code>PreconditionFailed</Code></Error>' };
    }
    stored = body;
    return {};
  });
  assert.deepEqual(await replay(bucket), expected);
  assert.deepEqual(requests.map((r) => [r.method, r.url.pathname, r.headers['if-none-match']]), [
    ['PUT', '/test/job', '*'],
    ['PUT', '/test/job', '*'],
    ['GET', '/test/job', undefined],
  ]);
});

async function fsRoot(t) {
  const dir = await mkdtemp(join(tmpdir(), 'r2-contract-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('Filesystem create-only replay returns null and preserves the first value', async (t) => {
  assert.deepEqual(await replay(createFsBucket(await fsRoot(t))), expected);
});

test('Filesystem treats an undefined If-Match as absent on a create-only write', async (t) => {
  const bucket = createFsBucket(await fsRoot(t));
  const onlyIf = { etagDoesNotMatch: '*', etagMatches: undefined };
  assert.equal((await bucket.put('job', 'first', { onlyIf })).key, 'job');
  assert.equal(await bucket.put('job', 'replacement', { onlyIf }), null);
  assert.equal(await (await bucket.get('job')).text(), 'first');
});

test('Filesystem concurrent create-only writes preserve the winning body and metadata', async (t) => {
  const root = await fsRoot(t);
  const bucket = createFsBucket(root);
  const writers = ['object', 'headers', 'alternateHeaders', 'inherited', 'nonEnumerable'];
  const keys = Array.from({ length: 8 }, (_, i) => `jobs/${i}`);
  const barrier = new Int32Array(new SharedArrayBuffer(2 * Int32Array.BYTES_PER_ELEMENT));
  const workers = [];
  try {
    for (const writer of writers) {
      workers.push(new Worker(new URL('../test-support/r2-fs-writer.mjs', import.meta.url), {
        workerData: { root, writer, keys, barrier, count: writers.length },
      }));
    }
    const signal = AbortSignal.timeout(15_000);
    const results = await Promise.all(workers.map(async (worker) => {
      const [writes] = await once(worker, 'message', { signal });
      return writes;
    }));
    for (const [i, key] of keys.entries()) {
      const winners = results.map((writes) => writes[i]).filter((result) => result !== null);
      assert.equal(winners.length, 1, key);
      const [winner] = winners;
      const saved = await bucket.get(key);
      assert.equal(await saved.text(), `body-${winner}`);
      assert.deepEqual(saved.httpMetadata, { contentType: `text/type-${winner}` });
      assert.deepEqual(saved.customMetadata, { writer: winner });
    }
  } finally {
    await Promise.all(workers.map((worker) => worker.terminate()));
  }
});

test('Filesystem create-only propagates a directory collision and preserves nested keys', async (t) => {
  const bucket = createFsBucket(await fsRoot(t));
  await bucket.put('jobs/new', 'nested');
  await assert.rejects(bucket.put('jobs', 'replacement', { onlyIf: { etagDoesNotMatch: '*' } }), {
    code: 'EEXIST',
  });
  assert.equal(await bucket.head('jobs'), null);
  assert.equal(await (await bucket.get('jobs/new')).text(), 'nested');
});

test('Filesystem rejects unsupported conditions before changing the object', async (t) => {
  const bucket = createFsBucket(await fsRoot(t));
  await bucket.put('job', 'first', { httpMetadata, customMetadata });
  for (const onlyIf of [
    { etagMatches: '*' }, { etagDoesNotMatch: 'v1' }, { uploadedBefore: new Date() },
    { etagDoesNotMatch: '*', uploadedAfter: new Date() },
    { etagMatches: 'v1', etagDoesNotMatch: '*' },
    Object.create({ uploadedAfter: new Date() }),
    Object.defineProperty({ etagDoesNotMatch: '*' }, 'etagMatches', { value: 'v1' }),
    { 'If-None-Match': '*' },
    new Headers({ 'If-Match': '*' }), new Headers({ 'If-None-Match': '"v1"' }),
    new Headers({ 'If-Modified-Since': new Date(0).toUTCString() }),
    new Headers({ 'If-None-Match': '*', 'If-Unmodified-Since': new Date(0).toUTCString() }),
    { has: () => true }, { get: () => '*' },
  ]) {
    await assert.rejects(bucket.put('job', 'replacement', { onlyIf }), TypeError);
  }
  const saved = await bucket.get('job');
  assert.equal(await saved.text(), 'first');
  assert.deepEqual(saved.httpMetadata, httpMetadata);
  assert.deepEqual(saved.customMetadata, customMetadata);
});

test('Filesystem create-only propagates write errors and validates metadata before claiming a key', async (t) => {
  const bucket = createFsBucket(await fsRoot(t));
  const onlyIf = { etagDoesNotMatch: '*' };
  const invalid = {};
  invalid.circular = invalid;
  await assert.rejects(bucket.put('job', 'first', { onlyIf, customMetadata: invalid }), TypeError);
  assert.equal(await bucket.head('job'), null);
  await bucket.put('job', 'first', { onlyIf });
  await assert.rejects(bucket.put('job/child', 'replacement', { onlyIf }));
});

test('Filesystem puts without preconditions still replace existing objects', async (t) => {
  const bucket = createFsBucket(await fsRoot(t));
  await bucket.put('job', 'first', { onlyIf: new Headers({ 'If-None-Match': '*' }) });
  for (const onlyIf of [
    undefined, {}, { etagMatches: undefined }, { etagDoesNotMatch: undefined },
    new Headers({ 'Content-Type': 'text/plain' }),
  ]) {
    const written = await bucket.put('job', 'replacement', { onlyIf });
    assert.equal(written.size, 'replacement'.length);
  }
  assert.equal(await (await bucket.get('job')).text(), 'replacement');
});

test('S3 If-Match on a missing key returns null', async (t) => {
  const { bucket, requests } = await s3(t, {
    status: 404, body: '<Error><Code>NoSuchKey</Code></Error>',
  });
  const outcome = await bucket.put('missing', 'data', { onlyIf: { etagMatches: 'v1' } });
  assert.equal(outcome, null);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'PUT');
  assert.equal(requests[0].headers['if-match'], '"v1"');
});

for (const [name, value] of [
  ['md5', '0'.repeat(32)],
  ['sha1', '0'.repeat(40)],
  ['sha384', '0'.repeat(96)],
  ['sha512', '0'.repeat(128)],
  ['ssecKey', new ArrayBuffer(32)],
]) {
  test(`S3 rejects unsupported ${name} before writing`, async (t) => {
    const { bucket, requests } = await s3(t);
    await assert.rejects(bucket.put('job', 'data', { [name]: value }), TypeError);
    assert.equal(requests.length, 0);
  });
}

test('S3 head and full get request the stored SHA-256 checksum', async (t) => {
  const digest = createHash('sha256').update('data').digest();
  const { bucket, requests } = await s3(t, ({ method, headers }) => ({
    headers: headers['x-amz-checksum-mode'] === 'ENABLED'
      ? { 'x-amz-checksum-sha256': digest.toString('base64') } : {},
    body: method === 'GET' ? 'data' : undefined,
  }));
  for (const object of [await bucket.head('job'), await bucket.get('job')]) {
    assert.deepEqual(object.checksums.toJSON(), { sha256: digest.toString('hex') });
    assert.deepEqual(Buffer.from(object.checksums.sha256), digest);
  }
  assert.deepEqual(requests.map((req) => req.method), ['HEAD', 'GET']);
});

const httpMetadata = { contentType: 'text/plain', cacheControl: 'no-store' };
const customMetadata = { owner: 'alice' };

async function checkListMetadata(bucket) {
  for (const include of [undefined, [], ['customMetadata'], ['httpMetadata'], ['httpMetadata', 'customMetadata']]) {
    const { objects } = await bucket.list({ prefix: 'docs/', include });
    assert.deepEqual(objects.map(({ key, size }) => [key, size]), [['docs/a', 4]]);
    const [item] = objects;
    assert.deepEqual(item.customMetadata, include?.includes('customMetadata') ? customMetadata : {});
    const headers = new Headers();
    item.writeHttpMetadata(headers);
    if (include?.includes('httpMetadata')) {
      assert.deepEqual(item.httpMetadata, httpMetadata);
      assert.equal(headers.get('content-type'), 'text/plain');
      assert.equal(headers.get('cache-control'), 'no-store');
    } else {
      assert.deepEqual(item.httpMetadata, {});
      assert.deepEqual([...headers], []);
    }
  }
  await assert.rejects(bucket.list({ include: ['invalid'] }), RangeError);
}

test('Filesystem list returns only the requested R2 metadata', async (t) => {
  const bucket = createFsBucket(await fsRoot(t));
  await bucket.put('docs/a', 'data', { httpMetadata, customMetadata });
  await bucket.put('other', 'unrelated');
  await checkListMetadata(bucket);
  assert.deepEqual((await bucket.head('docs/a')).customMetadata, customMetadata);
});

test('S3 list fetches metadata only when requested, with one HEAD per object', async (t) => {
  const { bucket, requests } = await s3(t, ({ method }) => method === 'GET' ? {
    body: '<ListBucketResult><Contents><Key>docs/a</Key><Size>4</Size><ETag>"v1"</ETag></Contents></ListBucketResult>',
  } : {
    headers: { 'content-type': 'text/plain', 'cache-control': 'no-store', 'x-amz-meta-owner': 'alice' },
  });
  await checkListMetadata(bucket);
  assert.deepEqual(requests.map(({ method }) => method), ['GET', 'GET', 'GET', 'HEAD', 'GET', 'HEAD', 'GET', 'HEAD']);
  for (const { headers, url } of requests.filter(({ method }) => method === 'HEAD')) {
    assert.equal(url.pathname, '/test/docs/a');
    assert.equal(headers['if-match'], '"v1"');
  }
});
