import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { installCommand } from '../cloudflare-install.mjs';
import { compare } from './report.mjs';

const [reportPath, resultsPath, ...extra] = process.argv.slice(2);
if (extra.length) throw new Error('Usage: pnpm check:cloudflare-runtime [report.md] [results.json]');
const here = import.meta.dirname;
const json = (file) => JSON.parse(readFileSync(file, 'utf8'));
const baseline = json(join(here, 'baseline.json'));
const compatibilityDate = '2025-01-01';
const compatibilityFlags = ['nodejs_compat'];
const temporary = mkdtempSync(join(tmpdir(), 'workers-runtime-'));
const childEnv = { PATH: process.env.PATH, HOME: temporary, TMPDIR: temporary };
if (process.platform === 'win32') Object.assign(childEnv, {
  SYSTEMROOT: process.env.SYSTEMROOT, TEMP: temporary, TMP: temporary, USERPROFILE: temporary,
});
// Synchronous teardown also runs on a normal GitHub Actions cancellation.
process.once('SIGINT', () => process.exit(130));
process.once('SIGTERM', () => process.exit(143));
process.once('exit', () => rmSync(temporary, { recursive: true, force: true }));

// Don't forward subprocess output. SDK diagnostics can include configuration.
function run(label, command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 120_000, ...options });
  if (result.status !== 0) throw new Error(`${label} failed (${result.error?.code ?? result.signal ?? result.status})`);
  return result.stdout.trim();
}

function target(name, ports) {
  console.log(`Running required target: ${name}`);
  run(`${name} probes`, process.execPath, [
    join(here, 'target.mjs'), name, JSON.stringify({ compatibilityDate, compatibilityFlags, ports }),
  ], { cwd: temporary, env: childEnv, timeout: 60_000 });
  return json(join(temporary, name + '.json'));
}

async function ready(port, path) {
  for (let n = 0; n < 60; n++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(1000) });
      await res.body?.cancel();
      if (res.ok) return;
    } catch { /* Starting up. */ }
    await delay(500);
  }
  throw new Error('Required self-hosted service did not become ready');
}

async function selfHosted() {
  // A remote Docker context would publish ports on a different machine.
  const host = run('Docker context', 'docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}']);
  if (!/^(unix|npipe):/.test(host)) throw new Error('A local Docker socket is required for mieweb');
  run('Local Docker daemon for mieweb', 'docker', ['version', '--format', '{{.Server.Version}}']);
  const project = 'cloud-probe-' + randomUUID();
  function compose(...args) {
    return run('Docker Compose ' + args[0], 'docker', [
      'compose', '-p', project, '-f', join(here, '../../packages/cloud-adapters/docker-compose.yml'),
      '-f', join(here, 'ports.yml'), ...args,
    ]);
  }
  function port(name, internal) {
    const address = compose('port', name, internal);
    const match = /^127\.0\.0\.1:(\d+)$/.exec(address);
    if (!match) throw new Error('Expected a private port for ' + name);
    return Number(match[1]);
  }
  console.log(`Starting disposable Docker project ${project}`);
  const teardown = () => compose('down', '-v');
  process.prependOnceListener('exit', teardown);
  try {
    compose('up', '-d', '--wait');
    const ports = { libsql: port('libsql', '8080'), minio: port('minio', '9000'), valkey: port('valkey', '6379') };
    await Promise.all([ready(ports.libsql, '/health'), ready(ports.minio, '/minio/health/ready')]);
    return target('mieweb', ports).observations;
  } finally {
    process.off('exit', teardown);
    teardown();
  }
}

console.log('Installing the latest Wrangler in a temporary directory');
const [command, args] = installCommand(process.platform, 'runtime');
run('Wrangler installation', command, args, { cwd: temporary, env: childEnv });
const { versions, observations: workerd } = target('workerd');
const local = target('local').observations;
const mieweb = await selfHosted();
const results = { versions, compatibilityDate, compatibilityFlags, workerd, local, mieweb };
const report = compare(baseline, results, process.env.RUNTIME_RUN_URL);
console.log(report);
if (reportPath) writeFileSync(reportPath, report);
if (resultsPath) writeFileSync(resultsPath, JSON.stringify(results, null, 2) + '\n');
