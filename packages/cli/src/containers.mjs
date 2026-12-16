import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { configuredSiteId, managerUrl } from './provider.mjs';

const usage = 'Usage: mieweb containers list [--json]';
const loginHint = 'Run `mieweb login` or set MIEWEB_OS_TOKEN.';

/** Read the OS provider's login for this exact Manager, using the same CI override as deploy. */
async function managerToken(manager, env) {
  const token = env.MIEWEB_OS_TOKEN?.trim();
  if (token) return token;
  const file = env.MIEWEB_OS_CREDENTIALS?.trim() || join(env.HOME?.trim() || homedir(), '.mieweb', 'os.json');
  try {
    const cache = JSON.parse(await readFile(file, 'utf8'));
    const saved = cache?.instances?.[manager]?.token;
    if (typeof saved === 'string' && saved.trim()) return saved;
  } catch (err) {
    if (err instanceof SyntaxError) throw new Error(`Invalid Manager login file at ${file}. ${loginHint}`);
    if (err.code !== 'ENOENT') throw err;
  }
  throw new Error(`No credentials for ${manager}. ${loginHint}`);
}

async function getList(manager, token, path) {
  const response = await fetch(`${manager}/api/v1/${path}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    redirect: 'manual',
    signal: AbortSignal.timeout(30_000),
  });
  if (response.status === 401 || response.status === 403) {
    throw new Error(`Manager denied access (HTTP ${response.status}). ${loginHint}`);
  }
  if (!response.ok) throw new Error(`Manager request for ${path} failed (HTTP ${response.status}).`);
  const body = await response.json().catch(() => null);
  if (!Array.isArray(body?.data)) throw new Error(`Expected a list from the Manager at ${path}.`);
  return body.data;
}

async function listRunningContainers(config) {
  const manager = managerUrl(config, process.env);
  if (!manager) throw new Error('Invalid Manager URL. Use HTTPS or a loopback HTTP address.');
  const selected = configuredSiteId(config, process.env);
  if (selected === null) throw new Error('The selected Manager site ID must be a positive integer.');
  const token = await managerToken(manager, process.env);
  const sites = selected === undefined ? await getList(manager, token, 'sites') : [{ id: selected }];
  const running = [];
  for (const site of sites) {
    const siteId = site?.id;
    if (!Number.isSafeInteger(siteId) || siteId <= 0) throw new Error('Manager returned an invalid site ID.');
    // The Manager defaults to caller-owned containers. The wildcard includes
    // shared containers and keeps the authenticated account's visibility rules.
    const containers = await getList(manager, token, `sites/${siteId}/containers?user[0]=*`);
    for (const container of containers) {
      if (typeof container?.status !== 'string') throw new Error(`Missing container status from site ${siteId}.`);
      if (container.status !== 'running') continue;
      // Container records can contain deployment secrets. Project only the inventory columns.
      const { id, hostname, nodeName, status } = container;
      if (!Number.isSafeInteger(id) || typeof hostname !== 'string' || (nodeName != null && typeof nodeName !== 'string')) {
        throw new Error(`Invalid running container record from site ${siteId}.`);
      }
      running.push({ siteId, id, hostname, nodeName: nodeName ?? null, status });
    }
  }
  return running.sort((a, b) => a.siteId - b.siteId || a.id - b.id);
}

function formatTable(rows) {
  if (rows.length === 0) return 'No running containers.';
  const lines = [['SITE ID', 'ID', 'HOSTNAME', 'NODE', 'STATUS']];
  for (const { siteId, id, hostname, nodeName, status } of rows) {
    // Keep Manager-supplied names on one terminal line.
    const cells = [siteId, id, hostname, nodeName ?? '-', status];
    lines.push(cells.map((value) => JSON.stringify(String(value)).slice(1, -1)));
  }
  const widths = lines[0].map((_, i) => lines.reduce((max, row) => Math.max(max, row[i].length), 0));
  return lines.map((row) => row.map((cell, i) => cell.padEnd(widths[i])).join('  ').trimEnd()).join('\n');
}

/** @param {string[]} args @param {import('./config.mjs').MiewebConfig} config */
export async function runContainersCommand(args, config) {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(usage);
    return 0;
  }
  if (args[0] !== 'list' || args.slice(1).some((arg) => arg !== '--json')) {
    console.error(usage);
    return 1;
  }
  try {
    const rows = await listRunningContainers(config);
    const output = args.includes('--json') ? JSON.stringify(rows, null, 2) : formatTable(rows);
    // The CLI exits explicitly. Wait for large inventories piped to stdout to drain.
    await new Promise((resolve, reject) => {
      process.stdout.write(output + '\n', (err) => err ? reject(err) : resolve());
    });
    return 0;
  } catch (err) {
    console.error(`mieweb containers: ${err.message}`);
    return 1;
  }
}
