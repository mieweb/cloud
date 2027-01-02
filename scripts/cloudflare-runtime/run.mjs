import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { installCommand } from '../cloudflare-install.mjs';
import { compare } from './report.mjs';
import { run } from './subprocess.mjs';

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
const cancellation = new AbortController();
const { signal } = cancellation;
process.on('SIGINT', () => cancellation.abort());
process.on('SIGTERM', () => cancellation.abort());

async function target(name, ports) {
  console.log(`Running required target: ${name}`);
  await run(`${name} probes`, process.execPath, [
    join(here, 'target.mjs'), name, JSON.stringify({ compatibilityDate, compatibilityFlags, ports }),
  ], { cwd: temporary, env: childEnv, timeout: 60_000, signal });
  return json(join(temporary, name + '.json'));
}

async function ready(port, path) {
  for (let n = 0; n < 60; n++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(1000)]),
      });
      await res.body?.cancel();
      if (res.ok) return;
    } catch { /* Starting up. */ }
    await delay(500, undefined, { signal });
  }
  throw new Error('Required self-hosted service did not become ready');
}

async function selfHosted() {
  // A remote Docker context would publish ports on a different machine.
  const host = await run('Docker context', 'docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], { signal });
  if (!/^(unix|npipe):/.test(host)) throw new Error('A local Docker socket is required for mieweb');
  await run('Local Docker daemon for mieweb', 'docker', ['version', '--format', '{{.Server.Version}}'], { signal });
  const project = 'cloud-probe-' + randomUUID();
  function compose(...args) {
    return run('Docker Compose ' + args[0], 'docker', [
      'compose', '-p', project, '-f', join(here, '../../packages/cloud-adapters/docker-compose.yml'),
      '-f', join(here, 'ports.yml'), ...args,
    ], { signal: args[0] === 'down' ? undefined : signal });
  }
  async function port(name, internal) {
    const address = await compose('port', name, internal);
    const match = /^127\.0\.0\.1:(\d+)$/.exec(address);
    if (!match) throw new Error('Expected a private port for ' + name);
    return Number(match[1]);
  }
  console.log(`Starting disposable Docker project ${project}`);
  try {
    await compose('up', '-d', '--wait');
    const ports = {
      libsql: await port('libsql', '8080'),
      minio: await port('minio', '9000'),
      valkey: await port('valkey', '6379'),
    };
    await Promise.all([ready(ports.libsql, '/health'), ready(ports.minio, '/minio/health/ready')]);
    return (await target('mieweb', ports)).observations;
  } finally {
    // Teardown must finish even if the user or Actions cancelled the comparison.
    await compose('down', '-v', '--timeout', '1');
  }
}

try {
  console.log('Installing the latest Wrangler in a temporary directory');
  const [command, args] = installCommand(process.platform, 'runtime');
  await run('Wrangler installation', command, args, { cwd: temporary, env: childEnv, signal });
  const { versions, observations: workerd } = await target('workerd');
  const local = (await target('local')).observations;
  const mieweb = await selfHosted();
  signal.throwIfAborted();
  const results = { versions, compatibilityDate, compatibilityFlags, workerd, local, mieweb };
  const report = compare(baseline, results, process.env.RUNTIME_RUN_URL);
  console.log(report);
  if (reportPath) writeFileSync(reportPath, report);
  if (resultsPath) writeFileSync(resultsPath, JSON.stringify(results, null, 2) + '\n');
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
