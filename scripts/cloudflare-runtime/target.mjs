// Each target runs in a fresh process without application variables. Return
// only synthetic observations through a file, never driver logs or exceptions.
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import worker from './worker.mjs';
import { createCloudEnv, settleEnv } from '../../packages/cloud-adapters/src/index.mjs';
import { makeScheduledController } from '../../packages/cloud-adapters/src/scheduled.mjs';

const [target, config] = process.argv.slice(2);
const { compatibilityDate, compatibilityFlags, ports } = JSON.parse(config);
const queue = 'contract-jobs';
const cron = '* * * * *';
const scheduledTime = Date.UTC(2025, 0, 1);

async function exercise(fetchWorker, schedule) {
  async function get(path) {
    const response = await fetchWorker('http://probe.invalid/' + path);
    if (!response.ok) throw new Error('Worker request failed');
    return response.json();
  }
  const observations = await get('probe');
  await schedule();
  for (let attempt = 0; attempt < 100; attempt++) {
    const { scheduled, queue } = await get('events');
    if (scheduled && queue) return { ...observations, scheduled, 'queue.delivery': queue };
    await delay(100);
  }
  throw new Error('Missing scheduled or queue event');
}

async function reference() {
  // Resolve the actual runtime bundled with Wrangler, even if dependencies
  // move between the top-level and nested node_modules directories.
  const fromRoot = createRequire(join(process.cwd(), 'package.json'));
  const wrangler = createRequire(fromRoot.resolve('wrangler/package.json'));
  const miniflare = createRequire(wrangler.resolve('miniflare/package.json'));
  const versions = {
    wrangler: fromRoot('wrangler/package.json').version,
    miniflare: wrangler('miniflare/package.json').version,
    workerd: miniflare('workerd/package.json').version,
  };
  const { Miniflare, convertV4MiniflareOptions } = wrangler('miniflare');
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: readFileSync(new URL('./worker.mjs', import.meta.url), 'utf8'),
    compatibilityDate, compatibilityFlags,
    kvNamespaces: ['CACHE'], d1Databases: ['DB'], r2Buckets: ['BUCKET'],
    queueProducers: { JOBS: queue },
    queueConsumers: { [queue]: { maxBatchSize: 1, maxBatchTimeout: 1 } },
  }));
  try {
    const entry = await mf.getWorker();
    const observations = await exercise((url) => mf.dispatchFetch(url), async () => {
      const result = await entry.scheduled({ cron, scheduledTime });
      if (result.outcome !== 'ok') throw new Error('Scheduled dispatch failed');
    });
    return { versions, observations };
  } finally {
    await mf.dispose();
  }
}

async function adapters() {
  if (target === 'mieweb') await import('../../packages/cloud-adapters/src/os/index.mjs');
  const bindings = target === 'local' ? {
    DB: { driver: 'sqlite', path: 'probe.sqlite' },
    BUCKET: { driver: 'fs', path: 'bucket' },
    CACHE: { driver: 'memory' },
    JOBS: { driver: 'inproc', queue },
  } : {
    DB: { driver: 'libsql', url: `http://127.0.0.1:${ports.libsql}` },
    BUCKET: {
      driver: 's3', endpoint: `http://127.0.0.1:${ports.minio}`, bucket: 'probe-bucket',
      accessKeyId: 'minioadmin', secretAccessKey: 'minioadmin', forcePathStyle: true,
    },
    CACHE: { driver: 'valkey', host: '127.0.0.1', port: ports.valkey },
    JOBS: { driver: 'valkey-queue', host: '127.0.0.1', port: ports.valkey, queue },
  };
  const { env } = createCloudEnv({
    target, root: process.cwd(), targetConfig: { bindings }, getQueueConsumer: () => worker.queue,
  });
  try {
    await settleEnv(env);
    const observations = await exercise(
      (url) => worker.fetch(new Request(url), env),
      () => worker.scheduled(makeScheduledController(cron, scheduledTime), env),
    );
    return { observations };
  } finally {
    await env.JOBS._close?.();
    await env.CACHE._close?.();
  }
}

const result = target === 'workerd' ? await reference() : await adapters();
writeFileSync(`${target}.json`, JSON.stringify(result));
// A Valkey poll already in flight during _close can rearm its timer. This
// one-shot child has closed its clients and synchronously saved its only output.
if (target === 'mieweb') process.exit(0);
