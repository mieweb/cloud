// Exercise the published files with npm, outside the workspace. A temporary
// registry serves our packed scoped packages so only `mieweb` needs installing.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const temp = mkdtempSync(join(tmpdir(), 'mieweb-cli-install-'));
const packages = new Map();
let registry;

try {
  const tarballs = join(temp, 'tarballs');
  mkdirSync(tarballs);
  for (const dir of readdirSync(join(root, 'packages'))) {
    const cwd = join(root, 'packages', dir);
    const manifestPath = join(cwd, 'package.json');
    if (!existsSync(manifestPath)) continue;
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    if (manifest.private) continue;
    const packed = execFileSync('pnpm', ['pack', '--pack-destination', tarballs], { cwd, encoding: 'utf8' })
      .trim().split('\n').pop();
    const packedManifest = JSON.parse(execFileSync('tar', ['-xzOf', packed, 'package/package.json'], { encoding: 'utf8' }));
    packages.set(manifest.name, { manifest: packedManifest, file: packed });
  }
  assert.ok(packages.has('mieweb'), 'the public mieweb package must be packed');

  // The external OS provider may depend on an earlier deploy-contract. Serve
  // its published versions alongside (and overridden by) the workspace tarball.
  const publicRegistry = 'https://registry.npmjs.org/';
  const contractMetadata = await fetch(new URL('@mieweb/deploy-contract', publicRegistry));
  assert.equal(contractMetadata.status, 200, 'fetch published deploy-contract versions');
  const publishedContracts = (await contractMetadata.json()).versions;
  registry = createServer((req, res) => {
    const path = decodeURIComponent(new URL(req.url, 'http://localhost').pathname).slice(1);
    if (path.startsWith('tarballs/')) {
      const pkg = [...packages.values()].find(({ file }) => file.endsWith(`/${path.slice('tarballs/'.length)}`));
      if (pkg) {
        res.setHeader('content-type', 'application/octet-stream');
        res.end(readFileSync(pkg.file));
        return;
      }
    } else if (packages.has(path)) {
      const { manifest, file } = packages.get(path);
      const version = { ...manifest, dist: { tarball: `${registryUrl}tarballs/${file.split('/').pop()}` } };
      const versions = path === '@mieweb/deploy-contract' ? { ...publishedContracts } : {};
      versions[manifest.version] = version;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ name: manifest.name, 'dist-tags': { latest: manifest.version }, versions }));
      return;
    } else if (path === '@mieweb/os-cloud-provider') {
      res.writeHead(302, { location: new URL(path, publicRegistry).href });
      res.end();
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: `Package not packed: ${path}` }));
  });
  await new Promise((resolveListen) => registry.listen(0, '127.0.0.1', resolveListen));
  const registryUrl = `http://127.0.0.1:${registry.address().port}/`;
  const npmrc = join(temp, 'npmrc');
  writeFileSync(npmrc, `registry=${publicRegistry}\n@mieweb:registry=${registryUrl}\nreplace-registry-host=never\n`);
  const env = {
    ...process.env,
    npm_config_userconfig: npmrc,
    npm_config_cache: join(temp, 'npm-cache'),
    WRANGLER_SEND_METRICS: 'false',
    CI: 'true',
  };
  // setup-node sets the uppercase form in the release job. Keep the fixture's
  // npmrc and cache authoritative even if the runner provides either setting.
  delete env.NPM_CONFIG_USERCONFIG;
  delete env.NPM_CONFIG_CACHE;
  delete env.MIEWEB_REAL_WRANGLER;
  delete env.MIEWEB_TARGET;
  delete env.CLOUDFLARE_ENV;
  const run = (cmd, args, cwd) => exec(cmd, args, { cwd, env, maxBuffer: 4 * 1024 * 1024 });
  const facade = packages.get('mieweb');
  const checkVersion = (stdout) => {
    assert.ok(stdout.includes(`mieweb ${packages.get('@mieweb/cli').manifest.version}`), stdout);
  };
  const assertNoWrangler = (installRoot) => {
    const requireFacade = createRequire(join(installRoot, 'node_modules', 'mieweb', 'package.json'));
    const requireCli = createRequire(requireFacade.resolve('@mieweb/cli/package.json'));
    const requireProvider = createRequire(requireCli.resolve('@mieweb/deploy-wrangler'));
    assert.throws(() => requireProvider.resolve('wrangler/package.json'), { code: 'MODULE_NOT_FOUND' },
      'installing mieweb must not install Wrangler');
  };

  const local = join(temp, 'local');
  mkdirSync(local);
  writeFileSync(join(local, 'package.json'), JSON.stringify({ name: 'cli-consumer', private: true }));
  await run('npm', ['install', '--no-audit', '--no-fund', facade.file], local);
  const installed = JSON.parse(readFileSync(join(local, 'package.json'), 'utf8'));
  assert.deepEqual(Object.keys(installed.dependencies), ['mieweb']);
  assertNoWrangler(local);
  const help = await run('npx', ['--no-install', 'mieweb', '--help'], local);
  assert.match(help.stdout, /Usage:/);
  assert.match(help.stdout, /mieweb containers list/);
  assert.match(help.stdout, /mieweb exec --site/);
  assert.match(help.stdout, /mieweb exec <instance>/);
  assert.doesNotMatch(help.stderr, /\[mieweb\] Target:/);
  const empty = join(temp, 'empty');
  mkdirSync(empty);
  const localBin = join(local, 'node_modules', '.bin', 'mieweb');
  assert.ok(realpathSync(localBin).startsWith(realpathSync(join(local, 'node_modules'))));
  const localVersion = await run(localBin, ['--version'], empty);
  checkVersion(localVersion.stdout);
  assert.doesNotMatch(localVersion.stderr, /\[mieweb\] Target:/);
  assertNoWrangler(local);
  console.log('ok npm install mieweb + npx mieweb (no Wrangler installed)');

  const authHome = join(temp, 'auth-home');
  mkdirSync(authHome);
  const authEnv = {
    ...env,
    HOME: authHome,
    XDG_CONFIG_HOME: join(authHome, '.config'),
    MIEWEB_REAL_WRANGLER: join(authHome, 'missing-wrangler'),
  };
  delete authEnv.MIEWEB_OS_CREDENTIALS;
  delete authEnv.MIEWEB_OS_TOKEN;
  delete authEnv.MIEWEB_OS_URL;
  await assert.rejects(exec(localBin, ['whoami'], { cwd: empty, env: authEnv }), (err) => {
    assert.equal(err.code, 1);
    assert.equal(err.stdout.trim(), 'Not authenticated — provider "opensource-server".');
    assert.match(err.stderr, /^\[mieweb\] Target: mieweb \(https:\/\/manager\.os\.mieweb\.org\)$/m);
    return true;
  });
  console.log('ok unconfigured mieweb whoami uses opensource-server');

  const providerProject = join(temp, 'provider-project');
  mkdirSync(providerProject);
  writeFileSync(join(providerProject, 'mieweb.jsonc'), JSON.stringify({
    targets: { mieweb: { provider: './provider.mjs' } },
  }));
  writeFileSync(join(providerProject, 'provider.mjs'), `export default {
    name: 'fixture', supports: (target) => target === 'mieweb',
    deploy: async () => ({ resources: [], url: 'https://fixture.invalid' }),
  };\n`);
  const fixtureDeploy = await exec(localBin, ['deploy'], { cwd: providerProject, env: authEnv });
  assert.match(fixtureDeploy.stdout, /https:\/\/fixture\.invalid/);
  assert.match(fixtureDeploy.stderr, /^\[mieweb\] Target: mieweb$/m);
  assertNoWrangler(local);
  console.log('ok mieweb provider dispatch without Wrangler (local fixture only)');

  const npxVersion = await run('npx', ['--yes', `--package=${facade.file}`, '--', 'mieweb', '--version'], empty);
  checkVersion(npxVersion.stdout);
  assert.equal(existsSync(join(empty, 'node_modules')), false);
  console.log('ok npx mieweb (no project installation)');

  const prefix = join(temp, 'global');
  await run('npm', ['install', '--global', '--prefix', prefix, '--no-audit', '--no-fund', facade.file], empty);
  const globalBin = join(prefix, 'bin', 'mieweb');
  assert.equal(realpathSync(globalBin), realpathSync(join(prefix, 'lib', 'node_modules', 'mieweb', 'src', 'index.mjs')));
  const globalEnv = { ...env, PATH: `${join(prefix, 'bin')}:${env.PATH}` };
  const globalHelp = await exec('mieweb', ['--help'], { cwd: empty, env: globalEnv });
  assert.match(globalHelp.stdout, /Usage:/);
  const globalVersion = await exec('mieweb', ['--version'], { cwd: empty, env: globalEnv });
  checkVersion(globalVersion.stdout);
  assertNoWrangler(join(prefix, 'lib'));
  assert.equal(existsSync(join(empty, 'package.json')), false);
  console.log('ok npm install -g mieweb + mieweb (empty directory, no Wrangler)');

  // Cloudflare alone fetches Wrangler into npx's cache, without adding it to
  // either the project or global mieweb installation.
  const cfHelp = await run(localBin, ['--target', 'cloudflare', 'd1', '--help'], empty);
  assert.match(cfHelp.stdout, /wrangler d1/);
  assert.match(cfHelp.stderr, /^\[mieweb\] Target: cloudflare$/m);
  assertNoWrangler(local);
  assertNoWrangler(join(prefix, 'lib'));
  assert.equal(existsSync(join(empty, 'node_modules')), false);
  console.log('ok Cloudflare fetches Wrangler on demand without changing mieweb installs');
} finally {
  if (registry) await new Promise((resolveClose) => registry.close(resolveClose));
  rmSync(temp, { recursive: true, force: true });
}
