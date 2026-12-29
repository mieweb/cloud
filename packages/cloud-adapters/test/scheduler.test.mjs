import assert from 'node:assert/strict';
import test from 'node:test';
import { startLocalHost } from '../src/host.mjs';

// Serve this module as the Worker so the tests exercise the host's real startup and stop paths.
const worker = { scheduled() {}, fetch: () => new Response('ok') };
export default worker;

function start(crons) {
  return startLocalHost({
    config: {
      root: import.meta.dirname,
      target: 'local',
      targetConfig: { port: 0 },
      wrangler: { main: import.meta.filename, triggers: { crons }, vars: { TEST_BINDING: 'ok' } },
    },
  });
}

function clock(t, now) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.parse(now) });
  return (ms) => t.mock.timers.tick(ms);
}

test('every five minutes and daily at 06:17 UTC run independently on scheduled boundaries', async (t) => {
  const tick = clock(t, '2026-11-27T06:14:47.789Z');
  const calls = [];
  t.mock.method(worker, 'scheduled', (event, env, ctx) => {
    calls.push([event.cron, event.scheduledTime, event.type, env.TEST_BINDING, typeof ctx.waitUntil]);
  });
  const maintenance = '*/5 * * * *';
  const daily = '17 6 * * *';
  const host = await start([maintenance, daily]);
  t.after(() => host.stop());

  tick(12_210);
  assert.deepEqual(calls, []);
  tick(1);
  tick(60_000);
  assert.equal(calls.length, 1);
  tick(60_000);
  tick(180_000 + 3_456); // The timer callback arrives late.
  assert.deepEqual(calls, [
    [maintenance, Date.parse('2026-11-27T06:15Z'), 'scheduled', 'ok', 'function'],
    [daily, Date.parse('2026-11-27T06:17Z'), 'scheduled', 'ok', 'function'],
    [maintenance, Date.parse('2026-11-27T06:20Z'), 'scheduled', 'ok', 'function'],
  ]);
  host.stop();
  tick(86_400_000);
  assert.equal(calls.length, 3);
});

test('overlapping UTC triggers preserve their expressions and use Sunday=1 through Saturday=7', async (t) => {
  const tick = clock(t, '2026-11-28T23:58:59.999Z');
  const calls = [];
  t.mock.method(worker, 'scheduled', ({ cron }) => calls.push(cron));
  const saturday = '59 23 * * 7';
  const stepped = '9/10 23 * * L';
  const sunday = '0 0 * * 1';
  const named = '0  0 * nov  sUn';
  const host = await start([saturday, stepped, sunday, named, '0 0 * * 2-6']);
  t.after(() => host.stop());
  tick(1);
  assert.deepEqual(calls.slice().sort(), [saturday, stepped].sort());
  tick(60_000);
  assert.deepEqual(calls.slice(2).sort(), [sunday, named].sort());
});

test('overnight hour and minute ranges keep their step across midnight', async (t) => {
  const tick = clock(t, '2026-12-31T19:59Z');
  const overnight = '0 20-4/2 * * *';
  const minutes = '56-5/3 23-0 * * *';
  const calls = [];
  t.mock.method(worker, 'scheduled', ({ cron, scheduledTime }) => {
    calls.push([cron, new Date(scheduledTime).toISOString().slice(11, 16)]);
  });
  const host = await start([overnight, minutes]);
  t.after(() => host.stop());
  for (let i = 0; i < 10 * 60; i++) tick(60_000);
  assert.deepEqual(calls, [
    [overnight, '20:00'], [overnight, '22:00'],
    [minutes, '23:02'], [minutes, '23:05'], [minutes, '23:56'], [minutes, '23:59'],
    [overnight, '00:00'],
    [minutes, '00:02'], [minutes, '00:05'], [minutes, '00:56'], [minutes, '00:59'],
    [overnight, '02:00'], [overnight, '04:00'],
  ]);
});

test('wrapped days step through the end of the month and Saturday to Sunday', async (t) => {
  const tick = clock(t, '2027-01-28T00:00Z');
  const dates = '0 0 29-3/2 * *';
  const named = '0 0 * * sAt-WeD/2';
  const numeric = '0 0 * * 7-4/2';
  const days = { [dates]: [], [named]: [], [numeric]: [] };
  t.mock.method(worker, 'scheduled', ({ cron, scheduledTime }) => {
    days[cron].push(new Date(scheduledTime).getUTCDate());
  });
  const host = await start([dates, named, numeric]);
  t.after(() => host.stop());
  for (let day = 0; day < 7; day++) tick(86_400_000);
  assert.deepEqual(days[dates], [29, 31, 2]);
  assert.deepEqual(days[named], [30, 1, 3]);
  assert.deepEqual(days[numeric], days[named]);
});

test('wrapped month ranges keep their step across December and preserve the original cron', async (t) => {
  const tick = clock(t, '2026-10-01T00:00Z');
  const winter = '0 0 1 NOV-FEB *';
  const alternate = '0 0 1 nOv-fEb/2 *';
  const mixed = '0 0 1 12-3/2,JUN *';
  const calls = [];
  t.mock.method(worker, 'scheduled', ({ cron, scheduledTime }) => {
    calls.push([cron, new Date(scheduledTime).toISOString().slice(0, 7)]);
  });
  const host = await start([winter, alternate, mixed]);
  t.after(() => host.stop());
  // Include an off-season and a second November. Long waits exceed Node's maximum timeout.
  for (let day = 0; day < 400; day++) tick(86_400_000);
  const months = (expression) => calls.filter(([cron]) => cron === expression).map(([, month]) => month);
  assert.deepEqual(months(winter), ['2026-11', '2026-12', '2027-01', '2027-02', '2027-11']);
  assert.deepEqual(months(alternate), ['2026-11', '2027-01', '2027-11']);
  assert.deepEqual(months(mixed), ['2026-12', '2027-02', '2027-06']);
});

test('synchronous throws and rejected promises do not stop simultaneous or later invocations', async (t) => {
  const tick = clock(t, '2026-11-27T17:59:59.999Z');
  const errors = t.mock.method(console, 'error', () => {});
  const calls = [];
  t.mock.method(worker, 'scheduled', ({ cron }) => {
    calls.push(cron);
    if (cron === '0 18 * * 6L') throw new Error('sync');
    if (cron === '0 18 * * friL') return Promise.reject(new Error('async'));
  });
  const crons = ['0 18 * * 6L', '0 18 * * friL', '* * * * *'];
  const host = await start(crons);
  t.after(() => host.stop());
  tick(1);
  await Promise.resolve();
  assert.deepEqual(calls.slice().sort(), crons.slice().sort());
  assert.deepEqual(errors.mock.calls.map(({ arguments: args }) => args[1].message).sort(), ['async', 'sync']);
  tick(60_000);
  assert.equal(calls.length, 4);
  assert.equal(calls.at(-1), '* * * * *');
});

test('invalid triggers fail startup without scheduling earlier triggers', async (t) => {
  const tick = clock(t, '2026-11-29T00:00:00Z');
  const scheduled = t.mock.method(worker, 'scheduled');
  for (const cron of [
    '* * * * * *', '0 0 * * 0', '60 * * * *', '@daily', '/5 * * * *',
    '0 0 * NOV-FEB/0 *', '0 0 * 11-2/13 *', '0 0 * 13-2 *', '0 0 * 11-0 *',
    '60-5 * * * *', '55-5/0 * * * *', '0 24-4 * * *', '0 20-4/24 * * *',
    '0 0 31-0 * *', '0 0 32-3 * *', '0 0 * * 7-0', '0 0 * * 8-2',
    '0 0 * NOV-XYZ *', '0 0 * * SAT-XYZ', '0 20-JAN * * *',
  ]) {
    await assert.rejects(start(['* * * * *', cron]), /cron/i);
  }
  tick(60_000);
  assert.equal(scheduled.mock.callCount(), 0);
});

test('only Workers with configured cron jobs require a scheduled handler', async (t) => {
  const original = worker.scheduled;
  t.after(() => { worker.scheduled = original; });
  delete worker.scheduled;
  for (const crons of [undefined, []]) {
    const host = await start(crons);
    host.stop();
  }
  await assert.rejects(start('0 12 * * *'), /triggers\.crons must be an array/);
  for (const value of [undefined, true]) {
    worker.scheduled = value;
    await assert.rejects(async () => {
      const host = await start(['0 12 * * *']);
      host.stop();
    }, /triggers\.crons.*scheduled.*handler/);
  }
});
