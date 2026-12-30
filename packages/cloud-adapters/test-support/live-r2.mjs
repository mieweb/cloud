import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createS3Bucket } from '../src/os/index.mjs';
import { minioEndpoint } from '../wait-for-infra.mjs';

export const composeMinio = {
  endpoint: minioEndpoint,
  accessKeyId: 'minioadmin',
  secretAccessKey: 'minioadmin',
};

// The optional local test can skip before calling this. The Docker harness always runs it.
export async function checkLiveR2(config) {
  const sdk = await import('@aws-sdk/client-s3');
  const Bucket = `mwc-test-${randomUUID()}`;
  const { endpoint, accessKeyId, secretAccessKey } = config;
  const client = new sdk.S3Client({
    endpoint, region: 'us-east-1', forcePathStyle: true, credentials: { accessKeyId, secretAccessKey },
  });
  let created = false;
  let passed = false;
  try {
    // Never clean up a bucket after a failed create or a name collision.
    await client.send(new sdk.CreateBucketCommand({ Bucket }));
    created = true;
    const r2 = await createS3Bucket({ ...config, bucket: Bucket, forcePathStyle: true, createIfMissing: false });
    await checkBucket(r2);
    passed = true;
  } finally {
    try {
      if (created) await removeTestBucket(client, sdk, Bucket);
    } catch (error) {
      if (passed) throw error;
      console.warn(`Cleanup of ${Bucket} also failed`, error);
    } finally {
      client.destroy();
    }
  }
}

// Use the SDK independently of the adapter under test. A failed assertion can leave
// any of the three test objects behind, including a PUT that should have failed.
async function removeTestBucket(client, sdk, Bucket) {
  const { Contents = [] } = await client.send(new sdk.ListObjectsV2Command({ Bucket }));
  if (Contents.length) {
    const Objects = Contents.map(({ Key }) => ({ Key }));
    const { Errors } = await client.send(new sdk.DeleteObjectsCommand({ Bucket, Delete: { Objects } }));
    if (Errors?.length) throw new AggregateError(Errors, `Failed to empty test bucket ${Bucket}`);
  }
  await client.send(new sdk.DeleteBucketCommand({ Bucket }));
}

async function checkBucket(r2) {
  await r2.put('greeting.txt', 'hello world', {
    httpMetadata: { contentType: 'text/plain' },
    customMetadata: { owner: 'alice' },
  });

  const obj = await r2.get('greeting.txt');
  assert.equal(await obj.text(), 'hello world');
  assert.equal(obj.httpMetadata.contentType, 'text/plain');
  assert.equal(obj.customMetadata.owner, 'alice');

  const ranged = await r2.get('greeting.txt', { range: { offset: 6, length: 5 } });
  assert.equal(await ranged.text(), 'world');

  const head = await r2.head('greeting.txt');
  assert.equal(head.size, 11);

  const options = {
    onlyIf: { etagDoesNotMatch: '*' },
    httpMetadata: { cacheControl: 'no-store' },
    sha256: await crypto.subtle.digest('SHA-256', new TextEncoder().encode('a')),
  };
  const created = await r2.put('docs/a.txt', 'a', options);
  assert.equal(created.size, 1);
  assert.equal(await r2.put('docs/a.txt', 'other', { onlyIf: options.onlyIf }), null);
  const saved = await r2.get('docs/a.txt');
  const metadata = await r2.head('docs/a.txt');
  assert.equal(await saved.text(), 'a');
  assert.equal(metadata.httpMetadata.cacheControl, 'no-store');
  for (const result of [saved, metadata]) {
    assert.deepEqual(Buffer.from(result.checksums.sha256), Buffer.from(options.sha256));
  }
  await assert.rejects(r2.put('docs/b.txt', 'b', options)); // digest belongs to 'a'
  await r2.put('docs/b.txt', 'b', { customMetadata: { owner: 'bob' } });
  const first = await r2.list({ prefix: 'docs/', limit: 1, include: ['httpMetadata'] });
  assert.equal(first.truncated, true);
  assert.deepEqual(first.objects.map((o) => o.key), ['docs/a.txt']);
  assert.equal(first.objects[0].httpMetadata.cacheControl, 'no-store');
  assert.deepEqual(first.objects[0].customMetadata, {});
  const second = await r2.list({
    prefix: 'docs/', limit: 1, cursor: first.cursor, include: ['customMetadata'],
  });
  assert.equal(second.truncated, false);
  assert.deepEqual(second.objects.map((o) => o.key), ['docs/b.txt']);
  assert.deepEqual(second.objects[0].customMetadata, { owner: 'bob' });
  assert.deepEqual(second.objects[0].httpMetadata, {});

  await r2.delete(['docs/a.txt', 'docs/b.txt']);
  assert.equal(await r2.head('docs/a.txt'), null);
  assert.equal(await r2.head('docs/b.txt'), null);
  await r2.delete('greeting.txt');
  assert.equal(await r2.get('greeting.txt'), null);
}
