import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';

import { s3 } from '../test-support/s3.mjs';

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

test('put honors conditions and metadata from a different Headers implementation', async (t) => {
  const { bucket, requests } = await s3(t, {}, {
    status: 412, body: '<Error><Code>PreconditionFailed</Code></Error>',
  });
  // Same lookup semantics, different prototype from the host's global Headers.
  function otherHeaders(init) {
    const values = new Headers(init);
    return { get: values.get.bind(values), has: values.has.bind(values) };
  }
  const headers = otherHeaders({
    'If-None-Match': '*', 'Content-Type': 'text/plain', 'Cache-Control': 'no-store',
  });
  const written = await bucket.put('key', 'first', { onlyIf: headers, httpMetadata: headers });
  assert.equal(requests[0].headers['if-none-match'], '*');
  assert.equal(requests[0].headers['content-type'], 'text/plain');
  assert.equal(requests[0].headers['cache-control'], 'no-store');
  assert.deepEqual(written.httpMetadata, { contentType: 'text/plain', cacheControl: 'no-store' });
  const stale = otherHeaders({ 'If-Match': '"old"' });
  assert.equal(await bucket.put('key', 'second', { onlyIf: stale }), null);
  assert.equal(requests[1].headers['if-match'], '"old"');
  const dated = otherHeaders({ 'If-Unmodified-Since': new Date(0).toUTCString() });
  await assert.rejects(bucket.put('key', 'third', { onlyIf: dated }), TypeError);
  assert.equal(requests.length, 2);
});

test('empty condition objects and request Headers without preconditions allow a normal put', async (t) => {
  const { bucket, requests } = await s3(t, {}, {});
  for (const onlyIf of [{}, new Headers()]) {
    const written = await bucket.put('key', 'data', { onlyIf });
    assert.equal(written.size, 4);
  }
  assert.equal(requests.length, 2);
  for (const { headers } of requests) {
    assert.equal(headers['if-match'], undefined);
    assert.equal(headers['if-none-match'], undefined);
  }
});

test('put rejects invalid digests and unsupported preconditions before writing', async (t) => {
  const { bucket, requests } = await s3(t);
  for (const opts of [
    { sha256: 'z'.repeat(64) },
    { sha256: new Uint8Array(31) },
    { onlyIf: { etagDoesNotMatch: 'v1' } },
    { onlyIf: { get: () => '*' } },
    { onlyIf: { has: () => true } },
    { httpMetadata: { get: () => 'no-store', has: false } },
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

test('list skips deleted or replaced objects and keeps the page cursor and key order', async (t) => {
  const keys = ['a', 'deleted', 'replaced', 'd'];
  const { bucket } = await s3(t, ({ method, url }) => {
    if (method === 'GET') return {
      body: `<ListBucketResult>
        ${keys.map((key) => `<Contents><Key>${key}</Key><ETag>"v1"</ETag></Contents>`).join('')}
        <CommonPrefixes><Prefix>dir/</Prefix></CommonPrefixes>
        <IsTruncated>true</IsTruncated><NextContinuationToken>next</NextContinuationToken>
      </ListBucketResult>`,
    };
    if (url.pathname.endsWith('/deleted')) return { status: 404 };
    if (url.pathname.endsWith('/replaced')) return { status: 412 };
    return {};
  });
  const page = await bucket.list({ include: ['customMetadata'] });
  assert.deepEqual(page.objects.map((item) => item.key), ['a', 'd']);
  assert.deepEqual(page.objects[0].customMetadata, {});
  assert.deepEqual(page.delimitedPrefixes, ['dir/']);
  assert.equal(page.truncated, true);
  assert.equal(page.cursor, 'next');
});

test('list propagates permission failures when fetching metadata', async (t) => {
  const { bucket } = await s3(t,
    { body: '<ListBucketResult><Contents><Key>private</Key></Contents></ListBucketResult>' },
    { status: 403 },
  );
  await assert.rejects(bucket.list({ include: ['httpMetadata'] }), (err) => err.$metadata.httpStatusCode === 403);
});

test('list rejects a malformed entry before requesting metadata without a key', async (t) => {
  const { bucket, requests } = await s3(t,
    { body: '<ListBucketResult><Contents><Size>7</Size></Contents></ListBucketResult>' },
  );
  await assert.rejects(bucket.list({ include: ['customMetadata'] }), /without an object key/);
  assert.equal(requests.length, 1);
});

test('list bounds concurrent metadata lookups and preserves order across batches', async (t) => {
  const keys = Array.from({ length: 19 }, (_, i) => `key-${i}`);
  const contents = keys.map((key) => `<Contents><Key>${key}</Key></Contents>`).join('');
  const { bucket } = await s3(t, { body: `<ListBucketResult>${contents}</ListBucketResult>` });
  const send = S3Client.prototype.send;
  let pending = 0;
  let peak = 0;
  t.mock.method(S3Client.prototype, 'send', async function (command) {
    if (!(command instanceof HeadObjectCommand)) return send.call(this, command);
    peak = Math.max(peak, ++pending);
    // Let later entries finish ahead of the first, without relying on network timing.
    if (command.input.Key === keys[0]) await new Promise(setImmediate);
    else await Promise.resolve();
    pending--;
    return { Metadata: { label: command.input.Key } };
  });
  const { objects } = await bucket.list({ include: ['customMetadata'] });
  assert.equal(peak, 8);
  assert.deepEqual(objects.map((item) => item.customMetadata.label), keys);
});
