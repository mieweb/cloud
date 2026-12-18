import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { writeBytes } from './output.mjs';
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

async function getData(manager, token, path) {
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
  return body?.data;
}

async function getList(manager, token, path) {
  const data = await getData(manager, token, path);
  if (!Array.isArray(data)) throw new Error(`Expected a list from the Manager at ${path}.`);
  return data;
}

/** Iterate all sites before using a match so an unreadable site cannot hide ambiguity. */
async function* inventory(config, { siteId, forExec = false } = {}) {
  const manager = managerUrl(config, process.env);
  if (!manager) throw new Error('Invalid Manager URL. Use HTTPS or a loopback HTTP address.');
  const selected = siteId ?? configuredSiteId(config, process.env);
  if (selected !== undefined && (!Number.isSafeInteger(selected) || selected <= 0)) {
    throw new Error('The selected Manager site ID must be a positive integer.');
  }
  const token = await managerToken(manager, process.env);
  let scope = '?user[0]=*';
  let owner;
  if (forExec) {
    const session = await getData(manager, token, 'session');
    if (!session?.user || typeof session.user !== 'string' || typeof session.isAdmin !== 'boolean') {
      throw new Error('Expected an authenticated Manager session.');
    }
    if (!session.isAdmin) {
      // The default list is owner-only. Collaborators have view access but cannot exec.
      scope = '';
      owner = session.user;
    }
  }
  const sites = selected === undefined ? await getList(manager, token, 'sites') : [{ id: selected }];
  for (const site of sites) {
    const siteId = site?.id;
    if (!Number.isSafeInteger(siteId) || siteId <= 0) throw new Error('Manager returned an invalid site ID.');
    const containers = await getList(manager, token, `sites/${siteId}/containers${scope}`);
    for (const container of containers) {
      if (owner !== undefined && typeof container?.owner !== 'string') {
        throw new Error(`Missing container owner from Manager site ${siteId}.`);
      }
      if (owner === undefined || container.owner === owner) yield { siteId, container };
    }
  }
}

async function listRunningContainers(config) {
  const running = [];
  for await (const { siteId, container } of inventory(config)) {
    if (typeof container?.status !== 'string') throw new Error(`Missing container status from site ${siteId}.`);
    if (container.status !== 'running') continue;
    // Container records can contain deployment secrets. Project only the inventory columns.
    const { id, hostname, nodeName, status } = container;
    if (!Number.isSafeInteger(id) || typeof hostname !== 'string' || (nodeName != null && typeof nodeName !== 'string')) {
      throw new Error(`Invalid running container record from site ${siteId}.`);
    }
    running.push({ siteId, id, hostname, nodeName: nodeName ?? null, status });
  }
  return running.sort((a, b) => a.siteId - b.siteId || a.id - b.id);
}

/** @param {import('./config.mjs').MiewebConfig} config @param {string} selector @param {number} [siteId] */
export async function resolveManagerInstance(config, selector, siteId) {
  const name = selector.toLowerCase().replace(/\.$/, '');
  const matches = new Map();
  for await (const { siteId: site, container } of inventory(config, { siteId, forExec: true })) {
    const { id, hostname, services } = container;
    if (!Number.isSafeInteger(id) || id < 1 || typeof hostname !== 'string' || !Array.isArray(services)) {
      throw new Error(`Invalid container record from Manager site ${site}.`);
    }
    const proxyMatches = services.some((service) => {
      if (typeof service?.type !== 'string') throw new Error(`Invalid service on Manager container ${id}.`);
      if (service.type !== 'http' || service.httpService === null) return false;
      const { externalHostname, domain } = service.httpService ?? {};
      if (typeof externalHostname !== 'string' || !externalHostname || (domain != null && typeof domain !== 'string')) {
        throw new Error(`Invalid HTTP service on Manager container ${id}.`);
      }
      return externalHostname.toLowerCase() === name || (domain && `${externalHostname}.${domain}`.toLowerCase() === name);
    });
    if (String(id) === selector || hostname.toLowerCase() === name || proxyMatches) {
      matches.set(`${site}/${id}`, { siteId: site, containerId: id });
    }
  }
  if (!matches.size) throw new Error(`No manageable container matches ${JSON.stringify(selector)}.`);
  if (matches.size > 1) {
    const choices = [...matches.values()].map(({ siteId, containerId }) => `--site ${siteId} --container ${containerId}`);
    throw new Error(`Ambiguous Manager instance ${JSON.stringify(selector)}. Choose one with ${choices.join(' or ')}.`);
  }
  return matches.values().next().value;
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
    await writeBytes(process.stdout, Buffer.from(output + '\n'));
    return 0;
  } catch (err) {
    console.error(`mieweb containers: ${err.message}`);
    return 1;
  }
}
