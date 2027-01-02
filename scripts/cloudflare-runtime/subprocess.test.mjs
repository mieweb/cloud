import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { run } from './subprocess.mjs';

test('cancellation waits for a running child to stop before teardown', {
  skip: process.platform === 'win32' && 'Windows terminates processes without a SIGTERM handler',
}, async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'probe-cancel-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const controller = new AbortController();
  const child = run('fixture', process.execPath, ['-e', `
    const fs = require('node:fs');
    process.on('SIGTERM', () => setTimeout(() => {
      fs.writeFileSync('stopped', '');
      process.exit(0);
    }, 50));
    fs.writeFileSync('ready', '');
    setInterval(() => {}, 1000);
  `], { cwd, signal: controller.signal, timeout: 10_000 });
  const stopped = assert.rejects(child, /fixture cancelled/);
  for (let i = 0; i < 200 && !existsSync(join(cwd, 'ready')); i++) await delay(25);
  controller.abort();
  await stopped;
  assert.ok(existsSync(join(cwd, 'stopped')));
});

test('timeouts and unsuccessful commands fail without forwarding driver output', async () => {
  await assert.rejects(
    run('probe', process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { timeout: 75 }),
    /probe timed out/,
  );
  await assert.rejects(
    run('probe', process.execPath, ['-e', "console.error('private endpoint'); process.exit(1)"]),
    { message: 'probe failed (1)' },
  );
});
