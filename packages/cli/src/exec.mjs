// @ts-check
import { parseArgs } from 'node:util';
import { loadConfig } from './config.mjs';
import { buildContext, resolveProvider, usesOpensourceServer } from './provider.mjs';

const usage = 'Usage: mieweb exec --site <site-id> --container <manager-container-id> -- <program> [arg ...]';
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

/** @param {string[]} args @returns {import('@mieweb/deploy-contract').ContainerExecRequest} */
function parseRequest(args) {
  const end = args.indexOf('--');
  if (end < 0 || !args[end + 1]) throw new Error(usage);
  const { values } = parseArgs({
    args: args.slice(0, end),
    options: {
      site: { type: 'string', multiple: true },
      container: { type: 'string', multiple: true },
    },
  });
  return {
    siteId: requiredId(values.site, 'site'),
    containerId: requiredId(values.container, 'container'),
    argv: args.slice(end + 1),
  };
}

/** @param {NodeJS.WriteStream} stream @param {Uint8Array} bytes */
async function writeBytes(stream, bytes) {
  if (!bytes.length) return;
  // The CLI exits explicitly. Wait for redirected streams to drain before returning.
  await new Promise((resolve, reject) => {
    stream.once('error', reject);
    stream.write(bytes, error => {
      if (error) return reject(error);
      stream.removeListener('error', reject);
      resolve(undefined);
    });
  });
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
    const provider = await resolveProvider(config);
    if (!provider?.exec) {
      const hint = usesOpensourceServer(config)
        ? ' Install an exec-capable version of @mieweb/os-cloud-provider in your project.'
        : '';
      throw new Error(`The provider for target "${config.target}" does not implement exec.${hint}`);
    }
    // The executable and guest args belong exclusively to request.argv.
    const { context, dispose } = buildContext(config, []);
    try {
      const result = await provider.exec(context, request);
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
