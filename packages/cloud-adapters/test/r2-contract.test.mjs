import assert from 'node:assert/strict';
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
  const outcome = await bucket.put('missing', 'data', { onlyIf: { etagMatches: 'v1' } })
    .catch((err) => ({ error: err.name, status: err.$metadata?.httpStatusCode }));
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'PUT');
  assert.equal(requests[0].headers['if-match'], '"v1"');
  checkContract(t, outcome, null, { error: 'NoSuchKey', status: 404 });
});

for (const [label, options, header] of [
  ['SHA-1 digest', { sha1: '0'.repeat(40) }, 'x-amz-checksum-sha1'],
  ['customer encryption key', { ssecKey: new ArrayBuffer(32) }, 'x-amz-server-side-encryption-customer-key'],
]) {
  test(`S3 rejects an unsupported ${label} before writing`, async (t) => {
    const { bucket, requests } = await s3(t, {});
    const outcome = await bucket.put('job', 'data', options)
      .then((object) => ({ written: object.size }), (err) => ({ error: err.name }));
    const sent = requests.map(({ method, body, headers }) => [method, body, header in headers]);
    checkContract(t, { outcome, sent },
      { outcome: { error: 'TypeError' }, sent: [] },
      { outcome: { written: 4 }, sent: [['PUT', 'data', false]] });
  });
}

test('S3 head requests the stored SHA-256 checksum', async (t) => {
  const digest = Buffer.alloc(32, 1);
  const { bucket, requests } = await s3(t, ({ headers }) => ({
    headers: headers['x-amz-checksum-mode'] === 'ENABLED'
      ? { 'x-amz-checksum-sha256': digest.toString('base64') } : {},
  }));
  const object = await bucket.head('job');
  assert.deepEqual(requests.map((req) => req.method), ['HEAD']);
  checkContract(t, object.checksums.toJSON(), { sha256: digest.toString('hex') }, {});
});
