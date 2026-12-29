import assert from 'node:assert/strict';
import test from 'node:test';
import { checkContract } from '../test-support/contract.mjs';
import { startLocalHost } from '../src/host.mjs';

const worker = { scheduled() {}, fetch: () => new Response('ok') };
export default worker;

const minute = 60_000;
const maintenance = '*/5 * * * *';
const daily = '17 6 * * *';

async function observe(t, now, crons, bindings = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now });
  const calls = [];
  let receivedEnv;
  t.mock.method(worker, 'scheduled', ({ cron, scheduledTime }, env) => {
    receivedEnv = env;
    calls.push([cron, scheduledTime, Date.now()]);
  });
  const host = await startLocalHost({
    config: {
      root: import.meta.dirname,
      target: 'local',
      targetConfig: { port: 0 },
      wrangler: { main: import.meta.filename, triggers: { crons }, ...bindings },
    },
  });
  t.after(() => host.stop());
  return { calls, getEnv: () => receivedEnv };
}

test('Two triggers dispatch 288 five-minute jobs and one daily job at 06:17 UTC', async (t) => {
  const midnight = Date.parse('2026-11-27T00:00Z');
  const { calls } = await observe(t, midnight - minute, [maintenance, daily]);
  // Advance one minute at a time so every callback runs on its scheduled boundary.
  for (let i = 0; i < 24 * 60; i++) t.mock.timers.tick(minute);

  assert.deepEqual(
    [maintenance, daily].map((expression) => calls.filter(([cron]) => cron === expression).length),
    [288, 1],
  );
  const expected = Array.from({ length: 288 }, (_, i) => {
    const time = midnight + i * 5 * minute;
    return [maintenance, time, time];
  });
  const dailyTime = Date.parse('2026-11-27T06:17Z');
  expected.push([daily, dailyTime, dailyTime]);
  assert.deepEqual(calls, expected.sort((a, b) => a[1] - b[1]));
});

test('scheduledTime when a late cron callback crosses the next matching minute', async (t) => {
  const { calls } = await observe(t, Date.parse('2026-11-27T06:14Z'), [maintenance]);
  t.mock.timers.tick(7 * minute); // The 06:15 timer runs at 06:21, past the 06:20 match.

  assert.equal(calls.length, 1);
  const [[cron, scheduledTime, invokedAt]] = calls;
  assert.equal(cron, maintenance);
  assert.equal(invokedAt, Date.parse('2026-11-27T06:21Z'));
  checkContract(t, new Date(scheduledTime).toISOString(),
    '2026-11-27T06:15:00.000Z', '2026-11-27T06:20:00.000Z');
});

test('Node explicitly rejects an unimplemented container binding', async (t) => {
  const { getEnv } = await observe(t, Date.parse('2026-11-27T06:14Z'), [maintenance], {
    containers: [{ class_name: 'Example' }],
    durable_objects: { bindings: [{ name: 'TEST_CONTAINER', class_name: 'Example' }] },
  });
  t.mock.timers.tick(minute);
  const container = getEnv().TEST_CONTAINER;
  assert.throws(() => container.idFromName('example'), {
    name: 'UnsupportedBindingError', message: /TEST_CONTAINER.*local/,
  });
});
