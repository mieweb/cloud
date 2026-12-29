import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';

import { createS3Bucket } from '../src/os/adapters/r2-s3.mjs';

// Exercise the SDK's serialization too. For example, passing an array as the
// Key of DeleteObject can produce a successful DELETE for a single wrong key.
async function s3(t, ...replies) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({
      method: req.method,
      url: new URL(req.url, 'http://localhost'),
      headers: req.headers,
      body: Buffer.concat(chunks).toString(),
    });
    const { status = 200, headers, body } = replies.shift() ?? { status: 400 };
    res.writeHead(status, { 'content-type': 'application/xml', ...headers });
    res.end(body);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const bucket = await createS3Bucket({
    endpoint: `http://127.0.0.1:${server.address().port}`,
    bucket: 'test',
    accessKeyId: 'test',
    secretAccessKey: 'test',
    createIfMissing: false,
  });
  return { bucket, requests };
}

test('conditional put sends the checksum and only maps failed preconditions to null', async (t) => {
  const precondition = { status: 412, body: '<Error><Code>PreconditionFailed</Code></Error>' };
  const { bucket, requests } = await s3(
    t,
    {},
    precondition,
    { status: 409, body: '<Error><Code>ConditionalRequestConflict</Code></Error>' },
    precondition,
  );
  const digest = createHash('sha256').update('data').digest();
  const opts = { onlyIf: { etagDoesNotMatch: '*' } };
  const written = await bucket.put('key', 'data', { ...opts, sha256: Uint8Array.from(digest).buffer });
  assert.equal(written.size, 4);
  assert.equal(await bucket.put('key', 'data', { ...opts, sha256: digest.toString('hex') }), null);
  await assert.rejects(bucket.put('key', 'data', opts), { name: 'ConditionalRequestConflict' });
  await assert.rejects(bucket.put('key', 'data'), { name: 'PreconditionFailed' });

  for (const req of requests.slice(0, 2)) {
    assert.equal(req.method, 'PUT');
    assert.equal(req.headers['if-none-match'], '*');
    assert.equal(req.headers['x-amz-checksum-sha256'], digest.toString('base64'));
  }
});

test('put preserves If-Match quotes, Headers metadata and the selected digest bytes', async (t) => {
  const { bucket, requests } = await s3(t, {}, {});
  const digest = createHash('sha256').update('data').digest();
  const padded = new Uint8Array(34);
  padded.set(digest, 1);
  const written = await bucket.put('key', 'data', {
    onlyIf: new Headers({ 'If-Match': '"v1"' }),
    httpMetadata: new Headers({ 'Cache-Control': 'no-store' }),
    sha256: padded.subarray(1, 33),
  });
  await bucket.put('key', 'data', { onlyIf: { etagMatches: 'v2' } });
  assert.equal(requests[0].headers['if-match'], '"v1"');
  assert.equal(requests[1].headers['if-match'], '"v2"');
  assert.equal(requests[0].headers['cache-control'], 'no-store');
  assert.equal(requests[0].headers['x-amz-checksum-sha256'], digest.toString('base64'));
  assert.deepEqual(written.checksums.toJSON(), { sha256: digest.toString('hex') });
});

test('put rejects invalid digests and unsupported preconditions before writing', async (t) => {
  const { bucket, requests } = await s3(t);
  for (const opts of [
    { sha256: 'z'.repeat(64) },
    { sha256: new Uint8Array(31) },
    { onlyIf: { etagDoesNotMatch: 'v1' } },
    { onlyIf: new Headers({ 'If-Unmodified-Since': new Date(0).toUTCString() }) },
  ]) {
    await assert.rejects(bucket.put('key', 'data', opts), TypeError);
  }
  assert.equal(requests.length, 0);
});

test('cache policy survives put, head, get and writeHttpMetadata', async (t) => {
  const headers = { 'cache-control': 'no-store', 'content-type': 'text/plain', 'content-length': '4' };
  const { bucket, requests } = await s3(t, {}, { headers }, { headers, body: 'data' });
  const written = await bucket.put('key', 'data', {
    httpMetadata: { contentType: 'text/plain', cacheControl: 'no-store' },
  });
  assert.equal(requests[0].headers['cache-control'], 'no-store');
  for (const obj of [written, await bucket.head('key'), await bucket.get('key')]) {
    assert.equal(obj.httpMetadata.cacheControl, 'no-store');
    const response = new Headers();
    obj.writeHttpMetadata(response);
    assert.equal(response.get('cache-control'), 'no-store');
    assert.equal(response.get('content-type'), 'text/plain');
  }
});

test('delete distinguishes strings from key arrays and batches at the S3 limit', async (t) => {
  const success = { body: '<DeleteResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"></DeleteResult>' };
  const { bucket, requests } = await s3(t, { status: 204 }, success, success, success);
  await bucket.delete([]);
  assert.equal(requests.length, 0);
  await bucket.delete('tx/a');
  await bucket.delete(['tx/b']);
  const keys = Array.from({ length: 1001 }, (_, i) => `tx/${i}`);
  await bucket.delete(keys);

  assert.equal(requests[0].method, 'DELETE');
  assert.equal(requests[0].url.pathname, '/test/tx/a');
  const batches = requests.slice(1).map(({ method, url, body }) => {
    assert.equal(method, 'POST');
    assert.ok(url.searchParams.has('delete'));
    return Array.from(body.matchAll(/<Key>(.*?)<\/Key>/g), (match) => match[1]);
  });
  assert.deepEqual(batches, [['tx/b'], keys.slice(0, 1000), keys.slice(1000)]);
});

test('delete rejects per-key failures even when S3 returns HTTP 200', async (t) => {
  const { bucket } = await s3(t, {
    body: '<DeleteResult><Error><Key>tx/b</Key><Code>AccessDenied</Code></Error></DeleteResult>',
  });
  await assert.rejects(bucket.delete(['tx/a', 'tx/b']), /failed to delete 1 object/);
});

test('list respects the page size and round-trips opaque continuation tokens', async (t) => {
  const { bucket, requests } = await s3(
    t,
    { body: `<ListBucketResult>
      <Contents><Key>tx/a</Key><Size>7</Size></Contents>
      <IsTruncated>true</IsTruncated><NextContinuationToken>ab+/=</NextContinuationToken>
    </ListBucketResult>` },
    { body: `<ListBucketResult>
      <Contents><Key>tx/b</Key><Size>8</Size></Contents><IsTruncated>false</IsTruncated>
    </ListBucketResult>` },
  );
  const first = await bucket.list({ prefix: 'tx/', limit: 1 });
  assert.equal(first.truncated, true);
  assert.equal(first.cursor, 'ab+/=');
  assert.equal(first.objects[0].key, 'tx/a');
  assert.equal(first.objects[0].size, 7);
  const second = await bucket.list({ prefix: 'tx/', limit: 1, cursor: first.cursor });
  assert.equal(second.truncated, false);
  assert.equal(second.cursor, undefined);
  assert.equal(second.objects[0].key, 'tx/b');

  for (const { url } of requests) {
    assert.equal(url.searchParams.get('prefix'), 'tx/');
    assert.equal(url.searchParams.get('max-keys'), '1');
  }
  assert.equal(requests[0].url.searchParams.has('continuation-token'), false);
  assert.equal(requests[1].url.searchParams.get('continuation-token'), first.cursor);
});

test('list rejects truncated pages without a continuation token', async (t) => {
  const { bucket } = await s3(t, {
    body: '<ListBucketResult><IsTruncated>true</IsTruncated></ListBucketResult>',
  });
  await assert.rejects(bucket.list({ limit: 1 }));
});
