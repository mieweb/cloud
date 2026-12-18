// @ts-check
import { parseArgs } from 'node:util';
import { loadConfig } from './config.mjs';
import { writeBytes } from './output.mjs';
import { buildContext, resolveProvider, usesOpensourceServer, usesWrangler } from './provider.mjs';
import { resolveManagerInstance } from './containers.mjs';
import { runCloudflareExec } from './cloudflare-exec.mjs';

const usage = [
  'Usage: mieweb exec [--site <site-id>] <instance> -- <program> [arg ...]',
  '       mieweb exec --site <site-id> --container <manager-container-id> -- <program> [arg ...]',
].join('\n');
const cliFailure = 125;

/** @param {string[] | undefined} values @param {string} option */
function requiredId(values, option) {
  const value = values?.[0];
  const id = Number(value);
  if (values?.length !== 1 || !value || !/^\d+$/.test(value) || !Number.isSafeInteger(id) || id < 1) {
    throw new Error(`Supply exactly one positive integer for --${option}.\n${usage}`);
  }
  return id;
}

/** @param {string[]} args */
function parseRequest(args) {
  const end = args.indexOf('--');
  if (end < 0 || !args[end + 1]) throw new Error(usage);
  const { values, positionals } = parseArgs({
    args: args.slice(0, end),
    allowPositionals: true,
    options: {
      site: { type: 'string', multiple: true },
      container: { type: 'string', multiple: true },
    },
  });
  const argv = args.slice(end + 1);
  if (values.container !== undefined) {
    if (positionals.length) throw new Error(usage);
    const ids = { siteId: requiredId(values.site, 'site'), containerId: requiredId(values.container, 'container') };
    return { ids, argv };
  }
  if (positionals.length !== 1 || !positionals[0].trim()) throw new Error(usage);
  return { instance: positionals[0], siteId: values.site && requiredId(values.site, 'site'), argv };
}

/** @param {string[]} args @param {string | null} overrideTarget */
export async function runExec(args, overrideTarget) {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    console.log(usage);
    return 0;
  }

  try {
    const request = parseRequest(args);
    const config = loadConfig({ overrideTarget });
    if (request.instance !== undefined && usesWrangler(config)) {
      if (request.siteId !== undefined) throw new Error('--site applies only to Manager containers.');
      return await runCloudflareExec(config, request.instance, request.argv);
    }
    const provider = await resolveProvider(config);
    if (!provider?.exec) {
      const hint = usesOpensourceServer(config)
        ? ' Install an exec-capable version of @mieweb/os-cloud-provider in your project.'
        : '';
      throw new Error(`The provider for target "${config.target}" does not implement exec.${hint}`);
    }
    if (!request.ids && !usesOpensourceServer(config)) {
      throw new Error(`The provider for target "${config.target}" does not support instance-name lookup.`);
    }
    const ids = request.ids ?? await resolveManagerInstance(config, request.instance, request.siteId);
    // The executable and guest args belong exclusively to request.argv.
    const { context, dispose } = buildContext(config, []);
    try {
      const result = await provider.exec(context, { ...ids, argv: request.argv });
      if (!(result?.stdout instanceof Uint8Array) || !(result.stderr instanceof Uint8Array) ||
          !Number.isInteger(result.exitCode) || result.exitCode < 0 || result.exitCode > 255 ||
          typeof result.stdoutTruncated !== 'boolean' || typeof result.stderrTruncated !== 'boolean') {
        throw new Error('Invalid provider result. The command may have run. Check the guest before retrying.');
      }
      const notices = [];
      if (result.stdoutTruncated) notices.push('[mieweb exec] Guest stdout was truncated.');
      if (result.stderrTruncated) notices.push('[mieweb exec] Guest stderr was truncated.');
      // A shell has just 256 statuses. Label the collision with a CLI failure.
      if (result.exitCode === cliFailure) notices.push('[mieweb exec] Guest exited with status 125.');
      try {
        await writeBytes(process.stdout, result.stdout);
        await writeBytes(process.stderr, result.stderr);
        if (notices.length) {
          const newline = result.stderr.length && result.stderr.at(-1) !== 10 ? '\n' : '';
          await writeBytes(process.stderr, Buffer.from(newline + notices.join('\n') + '\n'));
        }
      } catch {
        throw new Error(`Guest exited with status ${result.exitCode}, but the CLI could not write its output.`);
      }
      return result.exitCode;
    } finally {
      dispose();
    }
  } catch (error) {
    console.error(`[mieweb exec] Request failed: ${error instanceof Error ? error.message : String(error)}`);
    return cliFailure;
  }
}
