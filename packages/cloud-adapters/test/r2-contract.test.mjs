import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createFsBucket } from '../src/adapters/r2-fs.mjs';
import { checkContract } from '../test-support/contract.mjs';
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

test('Filesystem create-only replay returns null and preserves the first value', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'r2-contract-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const actual = await replay(createFsBucket(dir));
  checkContract(t, actual, expected, { returnedNull: false, stored: 'replacement' });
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
