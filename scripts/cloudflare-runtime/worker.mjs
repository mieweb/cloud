// One invocation per disposable environment. Only Web and Workers APIs belong
// here so every target executes exactly the same operations.
async function createOnly(bucket) {
  const onlyIf = { etagDoesNotMatch: '*' };
  const first = await bucket.put('create', 'first', { onlyIf });
  const replay = await bucket.put('create', 'replacement', { onlyIf });
  const saved = await bucket.get('create');
  return { created: first?.size === 5, replayNull: replay === null, preserved: await saved?.text() === 'first' };
}

async function checksums(bucket) {
  const sha256 = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('value'));
  const expected = new Uint8Array(sha256);
  const matches = (object) => {
    const digest = object?.checksums?.sha256;
    return digest instanceof ArrayBuffer && digest.byteLength === sha256.byteLength &&
      new Uint8Array(digest).every((byte, i) => byte === expected[i]);
  };
  const put = await bucket.put('digest', 'value', { sha256 });
  const head = await bucket.head('digest');
  const get = await bucket.get('digest');
  await get?.arrayBuffer();
  const rejected = await bucket.put('wrong', 'different', { sha256 }).then(() => false, () => true);
  return {
    put: matches(put), head: matches(head), get: matches(get),
    rejected, absent: await bucket.head('wrong') === null,
  };
}

async function pages(store, describe) {
  for (const key of ['page/a', 'page/b']) await store.put(key, 'value');
  const options = { prefix: 'page/', limit: 1 };
  const first = await store.list(options);
  const result = [describe(first)];
  if (first.cursor) result.push(describe(await store.list({ ...options, cursor: first.cursor })));
  return result;
}

async function deletion(bucket) {
  const keys = ['bulk/a', 'bulk/b'];
  for (const key of ['single', ...keys]) await bucket.put(key, 'value');
  await bucket.delete('single');
  // The filesystem driver currently accepts only a single key.
  const bulk = await bucket.delete(keys).then(() => 'ok', (error) => {
    if (error instanceof TypeError) return 'TypeError';
    throw error;
  });
  const removed = await Promise.all(keys.map(async (key) => await bucket.head(key) === null));
  return { single: await bucket.head('single') === null, bulk, removed };
}

async function results(db) {
  await db.exec('CREATE TABLE probe (id INTEGER PRIMARY KEY, label TEXT)');
  const write = await db.prepare('INSERT INTO probe VALUES (?, ?)').bind(7, 'sample').run();
  const query = db.prepare('SELECT id, label FROM probe WHERE id = ?').bind(7);
  const read = await query.all();
  return {
    inserted: write.success, changes: write.meta.changes, success: read.success,
    rows: read.results, raw: await query.raw({ columnNames: true }),
  };
}

async function probe({ BUCKET, DB, CACHE, JOBS }) {
  // Require reachable bindings before comparing individual operations. A failed
  // send also fails the run because the queue handler could never be observed.
  await BUCKET.head('preflight');
  await DB.prepare('SELECT 1').first();
  await CACHE.get('preflight');
  const probes = {
    'r2.createOnly': () => createOnly(BUCKET),
    'r2.sha256': () => checksums(BUCKET),
    'r2.pagination': () => pages(BUCKET, (page) => ({
      keys: page.objects.map((o) => o.key), truncated: page.truncated, cursor: Boolean(page.cursor),
    })),
    'r2.delete': () => deletion(BUCKET),
    'd1.results': () => results(DB),
    // Valkey SCAN can return a page's keys in arbitrary order.
    'kv.list': () => pages(CACHE, (page) => ({
      keys: page.keys.map((k) => k.name).sort(), complete: page.list_complete, cursor: Boolean(page.cursor),
    })),
  };
  const observations = {};
  for (const [name, run] of Object.entries(probes)) {
    try {
      observations[name] = await run();
    } catch {
      observations[name] = { error: 'threw' };
    }
  }
  const sent = await JOBS.send({ job: 'probe' });
  const metrics = sent?.metadata?.metrics;
  observations['queue.send'] = { count: typeof metrics?.backlogCount, bytes: typeof metrics?.backlogBytes };
  return observations;
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    try {
      if (path === '/probe') return Response.json(await probe(env));
      if (path === '/events') {
        return Response.json({
          scheduled: await env.CACHE.get('scheduled', 'json'),
          queue: await env.CACHE.get('queue', 'json'),
        });
      }
      return new Response(null, { status: 404 });
    } catch {
      // Driver errors may contain connection details. Fail the run without logging them.
      return new Response('Worker probe failed', { status: 500 });
    }
  },

  async scheduled(controller, env) {
    const { cron, scheduledTime, noRetry } = controller;
    await env.CACHE.put('scheduled', JSON.stringify({ cron, scheduledTime, noRetry: typeof noRetry }));
  },

  async queue(batch, env) {
    const [message] = batch.messages;
    const delivery = {
      queue: batch.queue, count: batch.messages.length, body: message?.body?.job === 'probe',
      id: typeof message?.id === 'string' && message.id.length > 0,
      timestamp: message?.timestamp instanceof Date, attempts: message?.attempts,
      ack: typeof message?.ack, retry: typeof message?.retry,
    };
    message?.ack?.();
    await env.CACHE.put('queue', JSON.stringify(delivery));
  },
};
