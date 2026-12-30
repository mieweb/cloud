import assert from 'node:assert/strict';
import test from 'node:test';
import { S3Client } from '@aws-sdk/client-s3';

import { checkLiveR2, composeMinio } from '../test-support/live-r2.mjs';
import { s3 } from '../test-support/s3.mjs';

test('HEAD retries without checksum mode only on permission errors', async (t) => {
  const denied = { status: 403 };
  const { bucket, requests } = await s3(t,
    denied, { headers: { 'content-length': '123' } },
    denied, denied,
    { status: 404 }, { status: 400 },
  );
  const metadata = await bucket.head('encrypted');
  assert.equal(metadata.size, 123);
  assert.deepEqual(metadata.checksums.toJSON(), {});
  await assert.rejects(bucket.head('denied'), (err) => err.$metadata.httpStatusCode === 403);
  assert.equal(await bucket.head('missing'), null);
  await assert.rejects(bucket.head('bad'), (err) => err.$metadata.httpStatusCode === 400);
  assert.deepEqual(requests.map((r) => [r.url.pathname, r.headers['x-amz-checksum-mode']]), [
    ['/test/encrypted', 'ENABLED'], ['/test/encrypted', undefined],
    ['/test/denied', 'ENABLED'], ['/test/denied', undefined],
    ['/test/missing', 'ENABLED'], ['/test/bad', 'ENABLED'],
  ]);
});

test('GET distinguishes missing buckets from missing objects', async (t) => {
  const { bucket } = await s3(t,
    { status: 404, body: '<Error><Code>NoSuchBucket</Code></Error>' },
    { status: 404, body: '<Error><Code>NoSuchKey</Code></Error>' },
  );
  await assert.rejects(bucket.get('key'), { name: 'NoSuchBucket' });
  assert.equal(await bucket.get('key'), null);
});

test('conditional PUT distinguishes missing keys from bucket, unknown, and conflict errors', async (t) => {
  const missing = { status: 404, body: '<Error><Code>NoSuchKey</Code></Error>' };
  const { bucket } = await s3(t,
    { status: 404, body: '<Error><Code>NoSuchBucket</Code></Error>' },
    { status: 404 },
    { status: 409, body: '<Error><Code>ConditionalRequestConflict</Code></Error>' },
    missing, missing,
  );
  const replace = { onlyIf: { etagMatches: 'v1' } };
  await assert.rejects(bucket.put('key', 'value', replace), { name: 'NoSuchBucket' });
  await assert.rejects(bucket.put('key', 'value', replace), (err) => err.$metadata.httpStatusCode === 404);
  await assert.rejects(bucket.put('key', 'value', replace), { name: 'ConditionalRequestConflict' });
  await assert.rejects(bucket.put('key', 'value', { onlyIf: { etagDoesNotMatch: '*' } }), { name: 'NoSuchKey' });
  await assert.rejects(bucket.put('key', 'value'), { name: 'NoSuchKey' });
});

test('a serializer that loses a requested protection cannot send a PUT', async (t) => {
  const { bucket, requests } = await s3(t, {});
  const send = S3Client.prototype.send;
  t.mock.method(S3Client.prototype, 'send', function (command) {
    // Simulate a peer SDK whose serializer does not recognize the input field.
    delete command.input.IfMatch;
    delete command.input.IfNoneMatch;
    delete command.input.ChecksumSHA256;
    return send.call(this, command);
  });
  await assert.rejects(bucket.put('key', 'value', { onlyIf: { etagMatches: 'v1' } }), /if-match/);
  await assert.rejects(bucket.put('key', 'value', { onlyIf: { etagDoesNotMatch: '*' } }), /if-none-match/);
  await assert.rejects(bucket.put('key', 'value', { sha256: '0'.repeat(64) }), /x-amz-checksum-sha256/);
  assert.equal(requests.length, 0);
});

test('partial deletion preserves the failed keys, codes and messages', async (t) => {
  const { bucket } = await s3(t, {
    body: `<DeleteResult>
      <Error><Key>private</Key><Code>AccessDenied</Code><Message>Denied</Message></Error>
      <Error><Key>busy</Key><Code>InternalError</Code><Message>Retry</Message></Error>
    </DeleteResult>`,
  });
  await assert.rejects(bucket.delete(['private', 'busy', 'gone']), (err) => {
    assert.ok(err instanceof AggregateError);
    assert.deepEqual(err.errors, [
      { Key: 'private', Code: 'AccessDenied', Message: 'Denied' },
      { Key: 'busy', Code: 'InternalError', Message: 'Retry' },
    ]);
    return true;
  });
});

test('delete finishes all batches before reporting per-key failures across batches', async (t) => {
  const { bucket, requests } = await s3(t,
    { body: '<DeleteResult><Error><Key>k0</Key><Code>AccessDenied</Code></Error></DeleteResult>' },
    { body: '<DeleteResult><Error><Key>k1000</Key><Code>InternalError</Code></Error></DeleteResult>' },
    { body: '<DeleteResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"/>' },
  );
  const keys = Array.from({ length: 2001 }, (_, i) => `k${i}`);
  await assert.rejects(bucket.delete(keys), (err) => {
    assert.ok(err instanceof AggregateError);
    assert.deepEqual(err.errors, [
      { Key: 'k0', Code: 'AccessDenied' },
      { Key: 'k1000', Code: 'InternalError' },
    ]);
    return true;
  });
  assert.equal(requests.length, 3);
  assert.match(requests[2].body, /<Key>k2000<\/Key>/);
});

test('a failed delete request preserves earlier per-key failures and the request error', async (t) => {
  const denied = { status: 403, body: '<Error><Code>AccessDenied</Code></Error>' };
  const { bucket } = await s3(t,
    { body: '<DeleteResult><Error><Key>k0</Key><Code>InternalError</Code></Error></DeleteResult>' },
    denied, denied,
  );
  const keys = Array.from({ length: 1001 }, (_, i) => `k${i}`);
  await assert.rejects(bucket.delete(keys), (err) => {
    assert.ok(err instanceof AggregateError);
    assert.deepEqual(err.errors, [{ Key: 'k0', Code: 'InternalError' }]);
    assert.equal(err.cause.name, 'AccessDenied');
    assert.equal(err.cause.$metadata.httpStatusCode, 403);
    return true;
  });
  // A request failure alone still reaches the caller as the original SDK error.
  await assert.rejects(bucket.delete(['other']), { name: 'AccessDenied' });
});

test('delete sends XML-incompatible keys individually and batches the rest', async (t) => {
  const { bucket, requests } = await s3(t, ({ method }) =>
    method === 'DELETE' ? { status: 204 } : { body: '<DeleteResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"/>' },
  );
  await bucket.delete(['a&b', 'x\u0001y', 'ok-🌩', 'bad\uFFFE']);
  const singles = requests.filter((r) => r.method === 'DELETE');
  assert.deepEqual(singles.map((r) => decodeURIComponent(r.url.pathname)), [
    '/test/x\u0001y', '/test/bad\uFFFE',
  ]);
  const batches = requests.filter((r) => r.method === 'POST');
  assert.equal(batches.length, 1);
  assert.ok(batches[0].url.searchParams.has('delete'));
  assert.deepEqual(Array.from(batches[0].body.matchAll(/<Key>(.*?)<\/Key>/g), (m) => m[1]),
    ['a&amp;b', 'ok-🌩']);
});

test('live cleanup uses the created bucket and preserves the original failure if cleanup also fails', async (t) => {
  const failure = new Error('failed after writing an object');
  const cleanup = new Error('cannot delete bucket');
  const warnings = t.mock.method(console, 'warn', () => {});
  let bucket;
  const commands = [];
  t.mock.method(S3Client.prototype, 'send', async (command) => {
    const name = command.constructor.name;
    commands.push(name);
    if (name === 'CreateBucketCommand') bucket = command.input.Bucket;
    assert.equal(command.input.Bucket, bucket);
    if (name === 'PutObjectCommand') throw failure;
    if (name === 'ListObjectsV2Command') return { Contents: [{ Key: 'greeting.txt' }] };
    if (name === 'DeleteObjectsCommand') {
      assert.deepEqual(command.input.Delete.Objects, [{ Key: 'greeting.txt' }]);
    }
    if (name === 'DeleteBucketCommand') throw cleanup;
    return {};
  });
  await assert.rejects(checkLiveR2(composeMinio), (error) => error === failure);
  assert.deepEqual(commands, [
    'CreateBucketCommand', 'PutObjectCommand', 'ListObjectsV2Command', 'DeleteObjectsCommand', 'DeleteBucketCommand',
  ]);
  assert.equal(warnings.mock.calls[0].arguments[1], cleanup);
});
