import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runInit } from '../src/init.mjs';
import { parseJsonc } from '../src/jsonc.mjs';

test('init scaffolds an os.mieweb.org app with explicit local and Cloudflare dev scripts', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'mieweb-init-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  assert.equal(runInit(['My.App'], { cwd }), 0);
  const root = join(cwd, 'My.App');
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const cli = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.deepEqual(pkg.dependencies, {
    mieweb: `^${cli.version}`,
    '@mieweb/cloud': `^${cli.version}`,
    '@libsql/client': '^0.14.0',
    ioredis: '^5.4.1',
  });
  assert.deepEqual(pkg.devDependencies, { 'better-sqlite3': '^13.0.0' });
  assert.equal(pkg.scripts.dev, 'mieweb --target local dev');
  assert.equal(pkg.scripts['dev:cf'], 'mieweb --target cloudflare dev');
  assert.equal(pkg.scripts.deploy, 'mieweb deploy');
  assert.equal(pkg.scripts.start, 'mieweb --target mieweb dev');

  const mieweb = parseJsonc(readFileSync(join(root, 'mieweb.jsonc'), 'utf8'));
  const wrangler = parseJsonc(readFileSync(join(root, 'wrangler.jsonc'), 'utf8'));
  assert.equal(mieweb.target, 'mieweb');
  assert.equal(wrangler.name, 'my-app');
  assert.match(mieweb.$schema, /^https:\/\//);
  assert.match(wrangler.$schema, /^https:\/\//);
});

test('PR preview init uses the exact scoped packages available on GitHub Packages', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'mieweb-preview-init-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const packageRoot = join(cwd, 'preview-cli');
  const source = join(packageRoot, 'src', 'init.mjs');
  mkdirSync(join(packageRoot, 'src'), { recursive: true });
  writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({ version: '0.4.0-pr42.7' }));
  copyFileSync(new URL('../src/init.mjs', import.meta.url), source);
  const preview = await import(pathToFileURL(source).href);
  assert.equal(preview.runInit(['app'], { cwd }), 0);

  const root = join(cwd, 'app');
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.dependencies['@mieweb/cli'], '0.4.0-pr42.7');
  assert.equal(pkg.dependencies['@mieweb/cloud'], '0.4.0-pr42.7');
  assert.equal(pkg.dependencies.mieweb, undefined);
  const mieweb = parseJsonc(readFileSync(join(root, 'mieweb.jsonc'), 'utf8'));
  assert.equal(mieweb.$schema, 'node_modules/@mieweb/cli/mieweb-config.schema.json');
});
