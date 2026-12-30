import assert from 'node:assert/strict';
import test from 'node:test';
import { createMemoryKV } from '../src/adapters/kv-memory.mjs';
import { checkKVReads } from '../test-support/kv-reads.mjs';

test('KV (memory) multi-key reads distinguish missing entries from stored JSON null', async () => {
  await checkKVReads(createMemoryKV());
});

test('KV (memory) expires both value and metadata exactly at the deadline', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const kv = createMemoryKV();
  await kv.put('expired', 'old', { expiration: 2, metadata: 'old' });
  assert.equal((await kv.getWithMetadata(['expired'])).get('expired').metadata, 'old');
  t.mock.timers.tick(1000);
  assert.deepEqual(await kv.getWithMetadata(['expired']), new Map([['expired', null]]));
});

test('KV (memory) limits a bulk read to 25 MiB of values', async () => {
  const kv = createMemoryKV();
  await kv.put('chunk', 'x'.repeat(1024 * 1024));
  assert.equal((await kv.get(Array(25).fill('chunk'))).size, 1);
  await assert.rejects(kv.getWithMetadata(Array(26).fill('chunk')), /413/);
});
