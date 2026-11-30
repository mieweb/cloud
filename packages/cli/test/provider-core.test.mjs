import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildContext, formatEnvironment, resolveProvider } from '../src/provider.mjs';
import { delegateToWrangler } from '../src/cloudflare.mjs';
import { loadConfig } from '../src/config.mjs';

function tmp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mieweb-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('target precedence is flag, environment, project, then the mieweb default', (t) => {
  const root = tmp(t);
  const previous = process.env.MIEWEB_TARGET;
  t.after(() => {
    if (previous === undefined) delete process.env.MIEWEB_TARGET;
    else process.env.MIEWEB_TARGET = previous;
  });
  delete process.env.MIEWEB_TARGET;
  writeFileSync(join(root, 'wrangler.jsonc'), '{"name":"app"}');
  assert.equal(loadConfig({ cwd: root }).target, 'mieweb');
  writeFileSync(join(root, 'mieweb.jsonc'), '{"target":"cloudflare"}');
  assert.equal(loadConfig({ cwd: root }).target, 'cloudflare');
  process.env.MIEWEB_TARGET = 'local';
  assert.equal(loadConfig({ cwd: root }).target, 'local');
  assert.equal(loadConfig({ cwd: root, overrideTarget: 'mieweb' }).target, 'mieweb');
});

test('targetConfig reaches the provider minus bindings (auth-ish names are not secrets)', () => {
  const { context, dispose } = buildContext(
    {
      root: '/x',
      target: 'mieweb',
      raw: {},
      wrangler: {},
      targetConfig: { siteId: 1, authRequired: true, bindings: { DB: { authToken: 's' } } },
    },
    [],
  );
  dispose();
  assert.deepEqual(context.targetConfig, { siteId: 1, authRequired: true, instanceUrl: 'https://manager.os.mieweb.org' });
  assert.equal('mieweb' in context, false);
});

test('the default OS provider uses the public Manager and honors an explicit instance', async (t) => {
  const config = loadConfig({ cwd: tmp(t), overrideTarget: 'mieweb' });
  const provider = await resolveProvider(config);
  assert.equal(provider.name, 'opensource-server');
  assert.equal(typeof provider.login, 'function');
  assert.equal(typeof provider.deploy, 'function');
  for (const [targetConfig, expected] of [
    [{}, 'https://manager.os.mieweb.org'],
    [{ provider: '@mieweb/os-cloud-provider', instanceUrl: '  ' }, 'https://manager.os.mieweb.org'],
    [{ instanceUrl: 'https://manager.example.org' }, 'https://manager.example.org'],
    [{ provider: './custom-provider.mjs' }, undefined],
  ]) {
    const { context, dispose } = buildContext({ ...config, targetConfig }, []);
    dispose();
    assert.equal(context.targetConfig.instanceUrl, expected);
  }
});

test('target display follows the Manager and site selected for each OS command', () => {
  const config = { target: 'mieweb', targetConfig: { instanceUrl: 'https://config.example.org', siteId: 7 } };
  const env = { MIEWEB_OS_URL: ' https://manager.example.org/cluster/api/v1/?key=hidden#fragment ', MIEWEB_OS_SITE_ID: '12' };
  const args = ['--instance', 'http://localhost:3000/other/'];
  for (const verb of ['login', 'logout']) {
    assert.equal(formatEnvironment(config, [verb, ...args], env), 'mieweb (http://localhost:3000/other)');
    assert.equal(formatEnvironment(config, [verb, '--instance=https://flag.example.org'], env), 'mieweb (https://flag.example.org)');
    assert.equal(formatEnvironment(config, [verb, '--instance'], env), 'mieweb');
  }
  assert.equal(formatEnvironment(config, ['whoami', ...args], env), 'mieweb (https://manager.example.org/cluster)');
  for (const verb of ['deploy', 'destroy', 'tail']) {
    assert.equal(formatEnvironment(config, [verb, ...args], env), 'mieweb (https://manager.example.org/cluster, site 12)');
    assert.equal(formatEnvironment(config, [verb], {}), 'mieweb (https://config.example.org, site 7)');
  }
  assert.equal(formatEnvironment({ target: 'mieweb', targetConfig: {} }, ['whoami'], {}), 'mieweb (https://manager.os.mieweb.org)');
  for (const invalid of ['not-a-url', 'ftp://bad.example.org', 'https://user:secret@hidden.example.org', 'http://insecure.example.org']) {
    assert.equal(formatEnvironment(config, ['whoami'], { MIEWEB_OS_URL: invalid }), 'mieweb');
  }
  for (const verb of ['dev', 'registry', 'images', 'd1']) assert.equal(formatEnvironment(config, [verb], env), 'mieweb');
  for (const target of ['local', 'preview', 'mieweb']) {
    assert.equal(formatEnvironment({ target, targetConfig: { provider: './custom.mjs' } }, ['whoami'], env), target);
  }
});

test('target display shows Wrangler named environments on delegated commands', () => {
  const config = { target: 'cloudflare', targetConfig: {} };
  const env = { CLOUDFLARE_ENV: 'production' };
  for (const args of [['deploy', '--env', 'stage'], ['d1', 'list', '-e', 'stage'], ['images', 'push', '--env=stage']]) {
    assert.equal(formatEnvironment(config, args, env), 'cloudflare (env stage)');
  }
  assert.equal(formatEnvironment(config, ['deploy', '--', '--env=worker-arg'], env), 'cloudflare (env production)');
  assert.equal(formatEnvironment(config, ['deploy', '--env=first', '-e', 'second'], env), 'cloudflare');
  assert.equal(formatEnvironment(config, ['registry', 'login', '--env=stage'], env), 'cloudflare');
  assert.equal(formatEnvironment(config, ['images', 'status'], env), 'cloudflare');
  assert.equal(formatEnvironment(config, ['deploy'], {}), 'cloudflare');
  assert.equal(formatEnvironment({ ...config, targetConfig: { provider: './custom.mjs' } }, ['deploy', '--env=stage'], env), 'cloudflare');
});

test('remembering a site edits only the selected sidecar target and keeps comments and user edits', async (t) => {
  const root = tmp(t);
  const file = join(root, 'mieweb.jsonc');
  const before = [
    '{', '  // User settings', '  "targets": {',
    '    "mieweb": {', '      "authRequired": true,', '    },',
    '    "local": { "siteId": 99 },', '  },', '}', '',
  ].join('\r\n');
  writeFileSync(file, before);
  const { context, dispose } = buildContext(loadConfig({ cwd: root, overrideTarget: 'mieweb' }), []);
  t.after(dispose);
  const logs = t.mock.method(context.logger, 'info', () => {});
  writeFileSync(file, before.replace('User settings', 'Edited during deploy'));
  const domain = 'private.example.org';
  assert.deepEqual(await Promise.all([
    context.persistTargetConfig({ siteId: 7 }),
    context.persistTargetConfig({ domain }),
  ]), [true, true]);
  const updated = readFileSync(file, 'utf8');
  assert.ok(updated.includes('// Edited during deploy'));
  assert.ok(updated.includes('    "local": { "siteId": 99 },'));
  assert.doesNotMatch(updated, /(?<!\r)\n/);
  assert.deepEqual(loadConfig({ cwd: root, overrideTarget: 'mieweb' }).targetConfig,
    { authRequired: true, siteId: 7, domain });
  assert.equal(logs.mock.callCount(), 2);
  assert.ok(logs.mock.calls.every(({ arguments: [message] }) => !message.includes(domain)));
  const inode = statSync(file).ino;
  assert.equal(await context.persistTargetConfig({ siteId: 7 }), false);
  assert.equal(readFileSync(file, 'utf8'), updated);
  assert.equal(statSync(file).ino, inode);
  assert.equal(logs.mock.callCount(), 2);
});

test('a new sidecar is created only for nonempty patches with non-secret settings', async (t) => {
  const root = tmp(t);
  const manifest = join(root, 'wrangler.jsonc');
  writeFileSync(manifest, '{"name":"app"}');
  const file = join(root, 'mieweb.jsonc');
  const { context, dispose } = buildContext(loadConfig({ cwd: root, overrideTarget: 'mieweb' }), []);
  t.after(dispose);
  t.mock.method(context.logger, 'info', () => {});
  assert.equal(await context.persistTargetConfig({}), false);
  for (const patch of [
    { siteId: 7, apiKey: 'private-marker' },
    { registry: [{ access_token: 'private-marker' }] },
    { bindings: { DB: { url: 'private-marker' } } },
  ]) {
    await assert.rejects(context.persistTargetConfig(patch),
      (error) => /Credentials belong in the environment/.test(error.message) && !error.message.includes('private-marker'));
  }
  assert.equal(existsSync(file), false);
  assert.equal(await context.persistTargetConfig({ siteId: 7 }), true);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { targets: { mieweb: { siteId: 7 } } });
  assert.equal(readFileSync(manifest, 'utf8'), '{"name":"app"}');
  writeFileSync(file, '{"targets": {');
  await assert.rejects(context.persistTargetConfig({ siteId: 8 }), SyntaxError);
  assert.equal(readFileSync(file, 'utf8'), '{"targets": {');
});

test('a provider installed in the project resolves from the project, incl. ESM-only exports', async (t) => {
  const root = tmp(t);
  const pkg = join(root, 'node_modules', 'esm-only-provider');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(root, 'package.json'), '{"name":"app","type":"module"}');
  writeFileSync(join(pkg, 'package.json'), '{"name":"esm-only-provider","type":"module","exports":{"import":"./i.js"}}');
  writeFileSync(
    join(pkg, 'i.js'),
    "export default { name: 'esm-only', supports: (t) => t === 'custom', deploy: async () => ({ resources: [] }) };",
  );
  const provider = await resolveProvider({ root, target: 'custom', targetConfig: { provider: 'esm-only-provider' } });
  assert.equal(provider?.name, 'esm-only');
});

test('a require-only provider installed in the project resolves from the project', async (t) => {
  const root = tmp(t);
  const pkg = join(root, 'node_modules', 'cjs-only-provider');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(root, 'package.json'), '{"name":"app"}');
  writeFileSync(join(pkg, 'package.json'), '{"name":"cjs-only-provider","exports":{"require":"./i.cjs"}}');
  writeFileSync(
    join(pkg, 'i.cjs'),
    "module.exports = { createProvider: () => ({ name: 'cjs-only', supports: () => true, deploy: async () => ({ resources: [] }) }) };",
  );
  const provider = await resolveProvider({ root, target: 'custom', targetConfig: { provider: 'cjs-only-provider' } });
  assert.equal(provider?.name, 'cjs-only');
});

test('delegateToWrangler returns wrangler’s exit code', async (t) => {
  const dir = tmp(t);
  const fake = join(dir, 'w');
  writeFileSync(fake, '#!/usr/bin/env bash\nexit 3\n');
  chmodSync(fake, 0o755);
  process.env.MIEWEB_REAL_WRANGLER = fake;
  t.after(() => delete process.env.MIEWEB_REAL_WRANGLER);
  assert.equal(await delegateToWrangler(['d1', 'migrations', 'apply'], { cwd: dir }), 3);
});
