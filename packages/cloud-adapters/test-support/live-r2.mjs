import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createS3Bucket } from '../src/os/index.mjs';

export const composeMinio = {
  endpoint: 'http://localhost:9000',
  accessKeyId: 'minioadmin',
  secretAccessKey: 'minioadmin',
};

// The optional local test can skip before calling this. The Docker harness always runs it.
export async function checkLiveR2(config) {
  const bucket = `mwc-test-${randomUUID().slice(0, 8)}`;
  const r2 = await createS3Bucket({
    ...config,
    bucket,
    forcePathStyle: true,
  });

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
  await r2.put('docs/b.txt', 'b');
  const first = await r2.list({ prefix: 'docs/', limit: 1 });
  assert.equal(first.truncated, true);
  assert.deepEqual(first.objects.map((o) => o.key), ['docs/a.txt']);
  const second = await r2.list({ prefix: 'docs/', limit: 1, cursor: first.cursor });
  assert.equal(second.truncated, false);
  assert.deepEqual(second.objects.map((o) => o.key), ['docs/b.txt']);

  await r2.delete(['docs/a.txt', 'docs/b.txt']);
  assert.equal(await r2.head('docs/a.txt'), null);
  assert.equal(await r2.head('docs/b.txt'), null);
  await r2.delete('greeting.txt');
  assert.equal(await r2.get('greeting.txt'), null);
}
