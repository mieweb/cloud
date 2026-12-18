import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const cli = fileURLToPath(new URL('../src/index.mjs', import.meta.url));
const select = ['--site', '2', '--container', '41', '--'];

function project(t, result = "throw new Error('Unexpected provider call.');") {
  const cwd = mkdtempSync(join(tmpdir(), 'mieweb-exec-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, 'mieweb.jsonc'), JSON.stringify({
    target: 'mieweb', targets: { mieweb: { provider: './fixture.mjs' } },
  }));
  writeFileSync(join(cwd, 'fixture.mjs'), `
    import { appendFileSync } from 'node:fs';
    export default {
      name: 'fixture', supports: target => target === 'mieweb', deploy() {},
      async exec(context, request) {
        appendFileSync('requests', JSON.stringify(request) + '\\n');
        ${result}
      }
    };
  `);
  const env = { ...process.env, MIEWEB_TARGET: '' };
  const run = (...args) => execFileAsync(process.execPath, [cli, 'exec', ...args], { cwd, env, encoding: 'buffer' });
  return { run, cwd };
}

test('passes the executable and literal guest arguments, and drains raw streams', async t => {
  const { run, cwd } = project(t, `
    return { stdout: Buffer.alloc(131072, 0xff), stderr: Buffer.from([0, 13, 255]),
      exitCode: 0, stdoutTruncated: false, stderrTruncated: false };
  `);
  const guest = ['tool', 'space here', '', '--target', 'local', '-t', '$HOME', '--', '--help'];
  const { stdout, stderr } = await run('--target', 'mieweb', ...select, ...guest);
  assert.deepEqual(stdout, Buffer.alloc(131072, 0xff));
  assert.deepEqual(stderr, Buffer.from([0, 13, 255]));
  assert.deepEqual(JSON.parse(readFileSync(join(cwd, 'requests'), 'utf8')), { siteId: 2, containerId: 41, argv: guest });
});

test('returns a guest failure including its unmodified stderr', async t => {
  const { run } = project(t, `
    return { stdout: Buffer.from('out'), stderr: Buffer.from('guest error'),
      exitCode: 17, stdoutTruncated: false, stderrTruncated: false };
  `);
  await assert.rejects(run(...select, 'guest'), err => {
    assert.equal(err.code, 17);
    assert.equal(err.stdout.toString(), 'out');
    assert.equal(err.stderr.toString(), 'guest error');
    return true;
  });
});

test('identifies truncation and distinguishes guest exit 125 from a request failure', async t => {
  const { run } = project(t, `
    return { stdout: Buffer.from('out'), stderr: Buffer.from('err'),
      exitCode: 125, stdoutTruncated: false, stderrTruncated: true };
  `);
  await assert.rejects(run(...select, 'guest'), err => {
    assert.equal(err.code, 125);
    assert.equal(err.stdout.toString(), 'out');
    assert.equal(err.stderr.toString(), 'err\n[mieweb exec] Guest stderr was truncated.\n[mieweb exec] Guest exited with status 125.\n');
    return true;
  });
});

test('rejects bad results and reports provider failures without retrying the exec', async t => {
  for (const [body, detail] of [
    ["throw new Error('Manager denied this guest.');", /Manager denied this guest/],
    ["throw new Error('Connection lost. Check the guest before retrying.');", /Check the guest/],
    ['return { stdout: new Uint8Array(), stderr: new Uint8Array(), exitCode: -1 };', /command may have run/],
  ]) {
    const { run, cwd } = project(t, body);
    await assert.rejects(run(...select, 'guest'), err => {
      assert.equal(err.code, 125);
      assert.equal(err.stdout.length, 0);
      assert.match(err.stderr.toString(), /^\[mieweb exec\] Request failed:/);
      assert.match(err.stderr.toString(), detail);
      assert.equal(readFileSync(join(cwd, 'requests'), 'utf8').trim().split('\n').length, 1);
      return true;
    });
  }
});

test('validates ambiguous selectors, requires the delimiter and executable, and offers local help', async t => {
  const { run } = project(t);
  for (const args of [
    ['--site', '2', '--', 'guest'], ['--site', '2', '--container', '0', '--', 'guest'],
    ['--site', '2', '--site', '3', '--container', '41', '--', 'guest'], select,
    ['--site', '2', '--container', '41', 'guest'],
    ['web', 'other', '--', 'guest'], ['web', '--container', '41', '--', 'guest'],
    ['--site', 'zero', 'web', '--', 'guest'], ['', '--', 'guest'], ['web', '--'],
  ]) {
    await assert.rejects(run(...args), err => {
      assert.equal(err.code, 125);
      assert.match(err.stderr.toString(), /Usage: mieweb exec/);
      return true;
    });
  }
  const help = await run('--help');
  assert.match(help.stdout.toString(), /Usage: mieweb exec/);
  assert.match(help.stdout.toString(), /<instance>/);
  assert.equal(help.stderr.length, 0);
  await assert.rejects(run('--target', 'local', ...select, 'guest'), err => {
    assert.equal(err.code, 125);
    assert.match(err.stderr.toString(), /target "local" does not implement exec/);
    return true;
  });
  await assert.rejects(run('web', '--', 'guest'), err => {
    assert.equal(err.code, 125);
    assert.match(err.stderr.toString(), /does not support instance-name lookup/);
    return true;
  });
  await assert.rejects(run('--target', 'cloudflare', '--site', '1', 'web', '--', 'guest'), err => {
    assert.equal(err.code, 125);
    assert.match(err.stderr.toString(), /--site applies only to Manager containers/);
    return true;
  });
});
