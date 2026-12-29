import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { checkContract, strictContract } from '../test-support/contract.mjs';
import { hasSqlite } from '../test-support/sqlite.mjs';
import { createAiBackend } from '../src/adapters/ai-multi.mjs';
import { createInprocNamespace } from '../src/adapters/durable-inproc.mjs';
import { createLibsqlVecIndex } from '../src/os/adapters/vectorize-libsql.mjs';
import { createSqliteD1 } from '../src/adapters/d1-sqlite.mjs';
import { createMemoryKV } from '../src/adapters/kv-memory.mjs';
import { createInprocQueue } from '../src/adapters/queue-inproc.mjs';
import { createLibsqlD1 } from '../src/os/adapters/d1-libsql.mjs';

for (const [driver, open] of [
  ['sqlite', createSqliteD1],
  ['libsql', (file) => createLibsqlD1({ url: pathToFileURL(file).href })],
]) {
  test(`D1 (${driver}) raw({ columnNames: true }) header row`, async (t) => {
    if (driver === 'sqlite' && !strictContract && !(await hasSqlite())) {
      return t.skip('better-sqlite3 unavailable');
    }
    const dir = await mkdtemp(join(tmpdir(), 'd1-contract-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const db = await open(join(dir, 'test.sqlite'));
    try {
      const rows = await db.prepare("SELECT 7 AS id, 'Ada' AS name").raw({ columnNames: true });
      checkContract(t, rows, [['id', 'name'], [7, 'Ada']], [[7, 'Ada']]);
    } finally {
      db._raw.close();
    }
  });
}

test('KV (memory) respects limit and returns a continuation cursor', async (t) => {
  const kv = createMemoryKV();
  await kv.put('a', 'one');
  await kv.put('b', 'two');
  const first = await kv.list({ limit: 1 });
  const page = {
    keys: first.keys.map((key) => key.name),
    complete: first.list_complete,
    cursor: typeof first.cursor,
  };
  checkContract(t, page,
    { keys: ['a'], complete: false, cursor: 'string' },
    { keys: ['a', 'b'], complete: true, cursor: 'undefined' });
});

test('Queue (inproc) send returns metrics after enqueueing', async (t) => {
  const received = Promise.withResolvers();
  const queue = createInprocQueue('jobs', () => received.resolve, () => ({}));
  const response = await queue.send('job');
  assert.equal((await received.promise).messages[0].body, 'job');
  const metrics = response?.metadata?.metrics;
  const types = response === undefined ? undefined : [typeof metrics?.backlogCount, typeof metrics?.backlogBytes];
  checkContract(t, types, ['number', 'number'], undefined);
});

test('Durable Object storage honors list prefixes', async (t) => {
  class Counter {
    constructor(state) { this.state = state; }
    async fetch() {
      const { storage } = this.state;
      await storage.put('a/1', 1);
      await storage.put('b/2', 2);
      return Response.json([...(await storage.list({ prefix: 'a/' })).keys()]);
    }
  }
  const ns = createInprocNamespace('COUNTER', () => Counter, () => ({}));
  const res = await ns.get(ns.idFromName('demo')).fetch('https://counter.test/');
  checkContract(t, await res.json(), ['a/1'], ['a/1', 'b/2']);
});

test('Vectorize (libSQL) getByIds returns vector values', async (t) => {
  const index = await createLibsqlVecIndex({ url: 'file::memory:', dim: 2 });
  t.after(() => index._raw.close());
  await index.upsert([{ id: 'a', values: [1, 0] }]);
  const [row] = await index.getByIds(['a']);
  assert.equal(row.id, 'a');
  checkContract(t, row.values && Array.from(row.values), [1, 0], undefined);
});

test('Workers AI toMarkdown includes a conversion ID for each document', async (t) => {
  const ai = createAiBackend();
  const [doc] = await ai.toMarkdown([{ name: 'a.txt', blob: new Blob(['text'], { type: 'text/plain' }) }]);
  assert.equal(doc.data, 'text');
  checkContract(t, typeof doc.id, 'string', 'undefined');
});
