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
const managerToken = 'inventory-token';
const cli = fileURLToPath(new URL('../src/index.mjs', import.meta.url));

function project(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'mieweb-output-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = { ...process.env };
  delete env.MIEWEB_TARGET;
  delete env.MIEWEB_OS_URL;
  delete env.MIEWEB_OS_TOKEN;
  delete env.MIEWEB_OS_SITE_ID;
  delete env.CLOUDFLARE_ENV;
  env.MIEWEB_OS_CREDENTIALS = join(cwd, 'credentials.json');
  return { cwd, env };
}

async function fakeManager(t, resources) {
  const requests = [];
  const execBodies = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const resource = url.pathname.replace(/^\/team\/api\/v1\//, '');
    requests.push(resource);
    const data = resources[resource];
    const method = resource.endsWith('/exec') ? 'POST' : 'GET';
    let status = 200;
    if (req.headers.authorization === 'Bearer forbidden-token') status = 403;
    else if (req.headers.authorization !== `Bearer ${managerToken}`) status = 401;
    else if (req.method !== method || data === undefined) status = 404;
    else if (resource.endsWith('/containers') && url.searchParams.get('user[0]') !== '*') status = 400;
    else if (method === 'POST') {
      let body = '';
      for await (const chunk of req) body += chunk;
      execBodies.push(body);
    }
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(status === 200 ? { data } : { error: { message: 'Manager request failed' } }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { manager: `http://127.0.0.1:${server.address().port}/team`, requests, execBodies };
}

test('whoami names the Manager used for the saved login and keeps the account on stdout', async (t) => {
  const options = project(t);
  const { manager } = await fakeManager(t, { session: { user: 'demo' } });
  options.env.MIEWEB_OS_URL = manager;
  writeFileSync(options.env.MIEWEB_OS_CREDENTIALS, JSON.stringify({ instances: { [manager]: { token: managerToken } } }));
  const { stdout, stderr } = await exec(process.execPath, [cli, 'whoami'], options);
  assert.equal(stdout.trim(), 'Authenticated as demo (login) — provider "opensource-server".');
  assert.equal(stderr.trim(), `[mieweb] Target: mieweb (${manager})`);
});

test('containers list reads every site on the selected Manager using its saved login', async (t) => {
  const options = project(t);
  const web = { id: 27, hostname: 'shared-web', nodeName: 'node-a', status: 'running' };
  const db = { id: 37, hostname: 'db', nodeName: 'node-b', status: 'running' };
  const { manager } = await fakeManager(t, {
    sites: [{ id: 2, name: 'alpha' }, { id: 3, name: 'beta' }],
    'sites/2/containers': [
      { ...web, environmentVars: { PASSWORD: 'private-env-marker' } },
      { id: 29, hostname: 'offline-web', nodeName: 'node-a', status: 'offline' },
    ],
    'sites/3/containers': [
      { id: 36, hostname: 'pending-db', nodeName: 'node-b', status: 'creating' },
      db,
    ],
  });
  writeFileSync(join(options.cwd, 'mieweb.jsonc'), JSON.stringify({ targets: { mieweb: { instanceUrl: manager + '/api/v1/' } } }));
  writeFileSync(options.env.MIEWEB_OS_CREDENTIALS, JSON.stringify({ instances: {
    'https://another-manager.example': { token: 'different-token' },
    [manager]: { token: managerToken },
  } }));
  const { stdout, stderr } = await exec(process.execPath, [cli, 'containers', 'list', '--json'], options);
  assert.deepEqual(JSON.parse(stdout).sort((a, b) => a.id - b.id), [{ siteId: 2, ...web }, { siteId: 3, ...db }]);
  assert.equal(stderr.trim(), `[mieweb] Target: mieweb (${manager})`);
  const table = await exec(process.execPath, [cli, 'containers', 'list'], options);
  assert.match(table.stdout, /HOSTNAME/);
  assert.match(table.stdout, /shared-web/);
  assert.match(table.stdout, /\bdb\b/);
  assert.doesNotMatch(table.stdout + table.stderr, /offline-web|pending-db|private-env-marker|inventory-token/);
});

test('containers list reports a closed stdout pipe without an unhandled error', async (t) => {
  const options = project(t);
  const { manager } = await fakeManager(t, { sites: [] });
  options.env.MIEWEB_OS_URL = manager;
  options.env.MIEWEB_OS_TOKEN = managerToken;
  const command = exec(process.execPath, [cli, 'containers', 'list'], options);
  // Close the reader before the Manager replies, so even a small write hits EPIPE.
  command.child.stdout.destroy();
  await assert.rejects(command, (err) => {
    assert.equal(err.code, 1);
    assert.match(err.stderr, /^mieweb containers: .*EPIPE/m);
    assert.doesNotMatch(err.stderr, /Unhandled 'error' event|node:events/);
    return true;
  });
});

test('exec accepts a proxy name or the IDs from containers list using the bundled provider', async (t) => {
  const options = project(t);
  const { manager, requests, execBodies } = await fakeManager(t, {
    session: { user: 'demo', isAdmin: true },
    sites: [{ id: 2 }],
    'sites/2/containers': [{
      id: 41, hostname: 'web', owner: 'demo', status: 'running',
      services: [{ type: 'http', httpService: { externalHostname: 'billing-api', domain: 'example.org' } }],
    }],
    'sites/2/containers/41/exec': {
      stdout: Buffer.from('v22.18.0\n').toString('base64'), stderr: '',
      exitCode: 0, stdoutTruncated: false, stderrTruncated: false,
    },
  });
  options.env.MIEWEB_OS_URL = manager;
  options.env.MIEWEB_OS_TOKEN = managerToken;
  const list = await exec(process.execPath, [cli, 'containers', 'list', '--json'], options);
  const [{ siteId, id }] = JSON.parse(list.stdout);
  const result = await exec(process.execPath, [
    cli, 'exec', '--site', String(siteId), '--container', String(id), '--', 'node', '--version',
  ], options);
  assert.deepEqual(requests, ['sites', 'sites/2/containers', 'sites/2/containers/41/exec']);
  assert.deepEqual(execBodies.map(body => JSON.parse(body)), [{ argv: ['node', '--version'] }]);
  assert.equal(result.stdout, 'v22.18.0\n');
  assert.equal(result.stderr, '');
  const argv = ['node', '--version', 'two words', '', '--target', 'local'];
  const named = await exec(process.execPath, [cli, 'exec', 'billing-api.example.org', '--', ...argv], options);
  assert.deepEqual(named, result);
  assert.deepEqual(execBodies.map(body => JSON.parse(body)), [{ argv: ['node', '--version'] }, { argv }]);
  assert.equal(requests.at(-1), 'sites/2/containers/41/exec');
});

test('containers list restricts inventory to the configured site or its environment override', async (t) => {
  const options = project(t);
  const { manager, requests } = await fakeManager(t, {
    'sites/4/containers': [{ id: 41, hostname: 'offline', nodeName: null, status: 'offline' }],
    'sites/8/containers': [],
  });
  options.env.MIEWEB_OS_TOKEN = managerToken;
  writeFileSync(join(options.cwd, 'mieweb.jsonc'), JSON.stringify({ targets: { mieweb: { instanceUrl: manager, siteId: 4 } } }));
  const list = (...flags) => exec(process.execPath, [cli, 'containers', 'list', ...flags], options);
  assert.deepEqual(JSON.parse((await list('--json')).stdout), []);
  assert.match((await list()).stdout, /no running containers/i);
  options.env.MIEWEB_OS_SITE_ID = '8';
  assert.deepEqual(JSON.parse((await list('--json')).stdout), []);
  options.env.MIEWEB_OS_SITE_ID = 'invalid';
  await assert.rejects(list('--json'), (err) => err.code === 1 && /site ID/.test(err.stderr) && err.stdout === '');
  assert.deepEqual(requests, ['sites/4/containers', 'sites/4/containers', 'sites/8/containers']);
});

test('containers list fails on Manager errors without printing a partial inventory or credentials', async (t) => {
  const options = project(t);
  const { manager, requests } = await fakeManager(t, {
    sites: [{ id: 1 }, { id: 2 }],
    'sites/1/containers': [{ id: 11, hostname: 'partial', nodeName: 'node-a', status: 'running' }],
  });
  options.env.MIEWEB_OS_URL = manager;
  writeFileSync(options.env.MIEWEB_OS_CREDENTIALS, JSON.stringify({ instances: {
    'https://another-manager.example': { token: managerToken },
  } }));
  await assert.rejects(exec(process.execPath, [cli, 'containers', 'list'], options), (err) => {
    assert.equal(err.stdout, '');
    assert.match(err.stderr, /mieweb login/);
    return err.code === 1;
  });
  assert.deepEqual(requests, []);
  for (const [token, status] of [['expired-token', 401], ['forbidden-token', 403], [managerToken, 404]]) {
    options.env.MIEWEB_OS_TOKEN = token;
    await assert.rejects(exec(process.execPath, [cli, 'containers', 'list', '--json'], options), (err) => {
      assert.equal(err.code, 1);
      assert.equal(err.stdout, '');
      assert.doesNotMatch(err.stderr, /expired-token|forbidden-token|inventory-token/);
      assert.ok(err.stderr.includes(`HTTP ${status}`));
      if (status === 401 || status === 403) assert.match(err.stderr, /mieweb login/);
      return true;
    });
  }
  assert.deepEqual(requests, ['sites', 'sites', 'sites', 'sites/1/containers', 'sites/2/containers']);
});

test('Cloudflare container subcommands and options are forwarded to Wrangler unchanged', async (t) => {
  const options = project(t);
  const wrangler = join(options.cwd, 'wrangler');
  writeFileSync(wrangler, '#!/usr/bin/env node\nconsole.log(JSON.stringify(process.argv.slice(2)))\n', { mode: 0o755 });
  options.env.MIEWEB_REAL_WRANGLER = wrangler;
  for (const args of [['containers', 'list'], ['containers', 'instances', 'app-id', '--json']]) {
    const { stdout } = await exec(process.execPath, [cli, '--target', 'cloudflare', ...args], options);
    assert.deepEqual(JSON.parse(stdout), args);
  }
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
