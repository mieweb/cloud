// @ts-check
import { resolveManifestPath } from './provider.mjs';
import { runWrangler } from '@mieweb/deploy-wrangler';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const compactUuid = /^[0-9a-f]{32}$/i;
const durableObjectId = /^[0-9a-f]{64}$/i;

/** @param {string} cwd @param {string[]} args */
async function output(cwd, args) {
  const result = await runWrangler(args, { cwd, captureStdout: true });
  if (result.code !== 0) throw new Error(`Wrangler ${args[0]} failed (${result.signal ?? result.code}).`);
  return result.stdout.trim();
}

/** @param {string} cwd @param {string[]} args @param {(id: string) => boolean} validId */
async function list(cwd, args, validId) {
  const raw = await output(cwd, args);
  let rows;
  try {
    rows = JSON.parse(raw);
  } catch {
    throw new Error(`Wrangler returned invalid JSON for containers ${args[1]}.`);
  }
  if (!Array.isArray(rows) || rows.some(row => typeof row?.id !== 'string' || !validId(row.id))) {
    throw new Error(`Expected a JSON list of IDs from wrangler containers ${args[1]}.`);
  }
  return rows;
}

/** @param {string} id */
const applicationId = id => uuid.test(id) || compactUuid.test(id);
/** @param {string} id */
const instanceId = id => uuid.test(id) || compactUuid.test(id) || durableObjectId.test(id);

/** Wrangler's yargs parser coerces only these numeric positionals after "--". @param {string} word */
function wranglerChangesWord(word) {
  if (/^0x[0-9a-f]+$/i.test(word)) return true;
  if (/^0[^.]/.test(word) || !/^-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?$/.test(word)) return false;
  const number = Number(word);
  return Number.isSafeInteger(Math.floor(number)) && String(number) !== word;
}

/** @param {string[]} argv */
function remoteArgs(argv) {
  // Wrangler's argument parser normalizes some numeric words, e.g. 1e2 to
  // 100. In that case carry the literal words inside one POSIX shell script.
  if (argv.some(wranglerChangesWord)) {
    /** @param {string} value */
    const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
    return ['sh', '-c', 'exec ' + argv.map(quote).join(' ')];
  }
  return argv;
}

/**
 * @param {import('./config.mjs').MiewebConfig} config
 * @param {string} selector
 * @param {string[]} argv
 */
export async function runCloudflareExec(config, selector, argv) {
  const { root } = config;
  // Earlier versions join remote argv as shell text, lose its exit code and
  // switch to ProxyCommand mode when stdin and stdout are both redirected.
  const version = /^(\d+)\.(\d+)\.\d+/.exec(await output(root, ['--version']));
  if (!version || Number(version[1]) < 4 || (Number(version[1]) === 4 && Number(version[2]) < 172)) {
    throw new Error('Cloudflare exec requires Wrangler 4.172.0 or newer. Update the Wrangler installation used by this project.');
  }

  const manifest = resolveManifestPath(config);
  const configArgs = manifest ? ['--config', manifest] : [];
  let id = selector;
  if (!instanceId(id)) {
    const apps = await list(root, ['containers', 'list', '--json', ...configArgs], applicationId);
    const matches = new Set();
    for (const app of apps) {
      // Wrangler's --search checks all instance pages within an application.
      const rows = await list(root, ['containers', 'instances', app.id, `--search=${selector}`, '--json', ...configArgs], instanceId);
      for (const row of rows) {
        if (row.name === selector || row.id === selector) matches.add(row.id);
      }
    }
    if (!matches.size) throw new Error(`No Cloudflare instance matches ${JSON.stringify(selector)}.`);
    if (matches.size > 1) {
      throw new Error(`Multiple Cloudflare instances match ${JSON.stringify(selector)}. Use an instance ID: ${[...matches].sort().join(', ')}.`);
    }
    [id] = matches;
  }

  const result = await runWrangler(['containers', 'ssh', id, ...configArgs, '--no-tty', '--', ...remoteArgs(argv)], { cwd: root });
  if (result.code === null) throw new Error(`Wrangler SSH was terminated by ${result.signal}.`);
  return result.code;
}
