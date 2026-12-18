import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../src/index.mjs', import.meta.url));
const app = '10000000-1111-1111-1111-111111111111';
const otherApp = '20000000-1111-1111-1111-111111111111';
const instance = 'c'.repeat(64);
const otherInstance = 'd'.repeat(64);

function fixture(t, inventory, version = '4.176.0') {
  const cwd = mkdtempSync(join(tmpdir(), 'mieweb-cf-exec-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const wrangler = join(cwd, 'wrangler.cjs');
  const manifest = join(cwd, 'production.jsonc');
  writeFileSync(join(cwd, 'mieweb.jsonc'), JSON.stringify({ target: 'cloudflare', wrangler: manifest }));
  writeFileSync(manifest, '{}');
  writeFileSync(wrangler, `#!${process.execPath}
const { appendFileSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
const inventory = ${JSON.stringify(inventory)};
if (args[1] !== 'ssh' && process.env.WRANGLER_LOG !== 'log') process.exit(0);
if (args[1] === 'ssh' && process.env.WRANGLER_LOG !== 'error') process.exit(11);
appendFileSync('calls', JSON.stringify(args)+'\\n');
if (args[0] === '--version') console.log(${JSON.stringify(version)});
else if (args[1] === 'list') console.log(JSON.stringify(Object.keys(inventory).map(id => ({ id }))));
else if (args[1] === 'instances') {
  const rows = inventory[args[2]];
  if (!rows) process.exit(1);
  console.log(JSON.stringify(rows));
} else if (args[1] === 'ssh') {
  // Wrangler parses scientific notation as a number before its SSH handler.
  const [command, ...argv] = args.slice(args.indexOf('--')+1).map(value => value === '1e2' ? '100' : value);
  process.exit(spawnSync(command, argv, { stdio: 'inherit' }).status ?? 1);
} else process.exit(2);
`, { mode: 0o755 });
  return {
    manifest,
    calls: () => readFileSync(join(cwd, 'calls'), 'utf8').trim().split('\n').map(line => JSON.parse(line)),
    run: (name, ...argv) => spawnSync(process.execPath, [cli, '--target', 'cloudflare', 'exec', name, '--', ...argv],
      { cwd, env: { ...process.env, MIEWEB_REAL_WRANGLER: wrangler, WRANGLER_LOG: 'error' }, encoding: 'utf8', timeout: 10000 }),
  };
}

test('looks up the exact instance name in every application and forwards streams and exit status', t => {
  const { run, calls, manifest } = fixture(t, {
    [app]: [{ name: 'billing', id: instance }], [otherApp]: [{ name: 'billing-old', id: otherInstance }],
  });
  const cmd = [process.execPath, '-e', 'process.stdout.write("yes"); process.stderr.write("err"); process.exit(23)'];
  const result = run('billing', ...cmd);
  assert.equal(result.status, 23, result.stderr);
  assert.equal(result.stdout, 'yes');
  assert.equal(result.stderr, 'err');
  assert.deepEqual(calls(), [
    ['--version'], ['containers', 'list', '--json', '--config', manifest],
    ...[app, otherApp].map(id => ['containers', 'instances', id, '--search=billing', '--json', '--config', manifest]),
    ['containers', 'ssh', instance, '--config', manifest, '--no-tty', '--', ...cmd],
  ]);
});

test('Wrangler receives unchanged non-numeric words directly without a guest shell', t => {
  const { run, calls } = fixture(t, {});
  const words = ['', '001', ' 42', '+01', '1E2', '9007199254740993', '-h', '--target'];
  const argv = [process.execPath, '-e', 'console.log(JSON.stringify(process.argv.slice(1)))', '--', ...words];
  const result = run(instance, ...argv);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), words);
  const ssh = calls().at(-1);
  assert.deepEqual(ssh.slice(ssh.indexOf('--') + 1), argv);
});

test('direct instance IDs bypass inventory and preserve numeric spellings and literal arguments', t => {
  const { run, calls } = fixture(t, {});
  const words = ['1e2', '1.0', '', "two ' words", '--target', '$HOME', 'this;that', 'line\nbreak'];
  const result = run(instance, process.execPath, '-e', 'console.log(JSON.stringify(process.argv.slice(1)))', '--', ...words);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), words);
  assert.deepEqual(calls().map(args => args[0] === '--version' ? 'version' : args[1]), ['version', 'ssh']);
});

for (const [description, inventory, expected] of [
  ['duplicate names', { [app]: [{ id: instance, name: 'x' }], [otherApp]: [{ id: otherInstance, name: 'x' }] }, /Multiple.*Use an instance ID/s],
  ['missing name', { [app]: [] }, /No Cloudflare instance/],
  ['incomplete discovery', { [app]: [{ id: instance, name: 'x' }], [otherApp]: null }, /Wrangler .* failed/],
  ['malformed inventory ID', { [app]: [{ id: '--no-tty', name: 'x' }] }, /Expected a JSON list of IDs/],
]) {
  test(`refuses dispatch for ${description}`, t => {
    const { run, calls } = fixture(t, inventory);
    const result = run('x', 'unused');
    assert.equal(result.status, 125);
    assert.match(result.stderr, expected);
    assert.ok(!calls().some(args => args[1] === 'ssh'));
  });
}

test('rejects legacy Wrangler before sending a remote command', t => {
  const { run, calls } = fixture(t, {}, '4.169.1');
  const result = run(instance, 'unused');
  assert.equal(result.status, 125);
  assert.match(result.stderr, /Wrangler 4\.172\.0 or newer/);
  assert.deepEqual(calls(), [['--version']]);
});
