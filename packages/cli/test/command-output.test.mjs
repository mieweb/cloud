import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../src/index.mjs', import.meta.url));

function project(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'mieweb-output-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = { ...process.env };
  delete env.MIEWEB_TARGET;
  delete env.MIEWEB_OS_URL;
  delete env.MIEWEB_OS_TOKEN;
  delete env.CLOUDFLARE_ENV;
  env.MIEWEB_OS_CREDENTIALS = join(cwd, 'credentials.json');
  return { cwd, env };
}

test('whoami names the Manager used for the saved login and keeps the account on stdout', async (t) => {
  const options = project(t);
  const server = createServer((req, res) => {
    const valid = req.url === '/team/api/v1/session' && req.headers.authorization === 'Bearer fixture';
    res.writeHead(valid ? 200 : 403, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: { user: 'demo' } }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const manager = `http://127.0.0.1:${server.address().port}/team`;
  options.env.MIEWEB_OS_URL = manager;
  writeFileSync(options.env.MIEWEB_OS_CREDENTIALS, JSON.stringify({ instances: { [manager]: { token: 'fixture' } } }));
  const { stdout, stderr } = await exec(process.execPath, [cli, 'whoami'], options);
  assert.equal(stdout.trim(), 'Authenticated as demo (login) — provider "opensource-server".');
  assert.equal(stderr.trim(), `[mieweb] Target: mieweb (${manager})`);
});

test('Wrangler passthrough leaves redirected JSON parseable', async (t) => {
  const options = project(t);
  const wrangler = join(options.cwd, 'wrangler');
  writeFileSync(wrangler, '#!/bin/sh\necho \'[{"name":"fixture"}]\'\n', { mode: 0o755 });
  options.env.MIEWEB_REAL_WRANGLER = wrangler;
  const { stdout, stderr } = await exec(process.execPath, [cli, '--target', 'cloudflare', 'd1', 'list', '--json'], options);
  assert.deepEqual(JSON.parse(stdout), [{ name: 'fixture' }]);
  assert.equal(stderr.trim(), '[mieweb] Target: cloudflare');
});

test('host, image and registry errors follow the selected target on stderr', async (t) => {
  const options = project(t);
  const cases = [
    { args: ['--target', 'local', 'd1', 'migrations', 'apply'], target: 'local' },
    { args: ['images', 'status'], target: 'mieweb' },
    { args: ['registry', 'unknown'], target: 'mieweb' },
  ];
  for (const { args, target } of cases) {
    await assert.rejects(exec(process.execPath, [cli, ...args], options), (err) => {
      assert.equal(err.code, 1);
      assert.equal(err.stdout, '');
      const [header, diagnostic] = err.stderr.split('\n');
      assert.equal(header, `[mieweb] Target: ${target}`);
      assert.ok(diagnostic);
      return true;
    });
  }
});

test('help, version and init skip target resolution', async (t) => {
  const options = project(t);
  writeFileSync(join(options.cwd, 'mieweb.jsonc'), '{invalid config');
  for (const args of [['--help'], ['--version'], ['init', 'app']]) {
    const { stdout, stderr } = await exec(process.execPath, [cli, ...args], options);
    assert.ok(stdout.trim());
    assert.doesNotMatch(stderr + stdout, /\[mieweb\] Target:/);
  }
});
