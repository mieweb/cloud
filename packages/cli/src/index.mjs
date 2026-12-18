#!/usr/bin/env node
/**
 * `mieweb` — develop and deploy on os.mieweb.org by default.
 *
 *   mieweb dev
 *   mieweb deploy
 *   mieweb tail
 *   mieweb --target local d1 migrations apply bluehive-hum
 *
 * On the explicit `cloudflare` target most commands are forwarded verbatim
 * to the real `wrangler` binary. The deploy lifecycle verbs (`deploy`, `dev`,
 * `tail`, plus `login`/`logout`/`whoami`/`destroy`) instead run through a
 * pluggable deploy provider (`@mieweb/deploy-contract`); the Cloudflare
 * reference provider still drives `wrangler` underneath, adding config
 * injection, structured logging, resource reporting, and auth-aware errors.
 * Select another environment with `--target <t>` or `MIEWEB_TARGET=<t>`; those
 * commands are handled by the matching @mieweb adapter/provider instead.
 *
 * This file is plain ESM JavaScript on purpose so `mieweb` runs with bare
 * `node` — no build step, no transpiler, no extra runtime dependency.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.mjs';
import { runExec } from './exec.mjs';
import { delegateToWrangler } from './cloudflare.mjs';
import { runContainersCommand } from './containers.mjs';
import { runHostTarget } from './local.mjs';
import { runInit } from './init.mjs';
import { runImagesCommand, runRegistryCommand } from './images.mjs';
import { formatEnvironment, PROVIDER_VERBS, resolveProvider, runProviderVerb, usesOpensourceServer } from './provider.mjs';

/** Read this CLI's version from its package.json. */
function miewebVersion() {
  try {
    const pkgUrl = new URL('../package.json', import.meta.url);
    const pkg = JSON.parse(readFileSync(fileURLToPath(pkgUrl), 'utf8'));
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/** @param {string[]} argv */
async function main(argv) {
  // Pull a leading `--target <t>` / `--target=<t>` out of the arg list before
  // it reaches wrangler (which wouldn't understand it).
  let overrideTarget = null;
  /** @type {string[]} */
  let args = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--') {
      args = args.concat(argv.slice(i));
      break;
    }
    if (a === '--target' || a === '-t') {
      overrideTarget = argv[i + 1] ?? null;
      i += 1;
      continue;
    }
    if (a.startsWith('--target=')) {
      overrideTarget = a.slice('--target='.length);
      continue;
    }
    args.push(a);
  }

  if (args[0] === 'help' || args.length === 0 || args[0] === '--help' || args[0] === '-h') {
    printHelp();
    return 0;
  }

  // Version is local to this CLI and never needs a provider or tool download.
  if (args[0] === '--version' || args[0] === '-v' || args[0] === '-V') {
    process.stdout.write(`mieweb ${miewebVersion()}\n`);
    return 0;
  }

  // `init` scaffolds a NEW project, so it runs before config resolution (there
  // is no mieweb.jsonc to load yet) and is target-independent.
  if (args[0] === 'init') {
    return runInit(args.slice(1));
  }

  if (args[0] === 'exec') return runExec(args.slice(1), overrideTarget);

  const config = loadConfig({ overrideTarget });
  process.stderr.write(`[mieweb] Target: ${formatEnvironment(config, args)}\n`);

  if (args[0] === 'containers' && usesOpensourceServer(config)) {
    return runContainersCommand(args.slice(1), config);
  }

  // Container image plumbing (build once, skopeo copy — container-plan.md M2).
  // `images push` on the cloudflare target delegates to wrangler's managed
  // registry; every other target goes through skopeo to its own registry.
  if (args[0] === 'images') {
    if (config.target === 'cloudflare' && args[1] === 'push') {
      return delegateToWrangler(['containers', 'push', ...args.slice(2)], { cwd: config.root });
    }
    return runImagesCommand(args.slice(1), config).catch((err) => {
      console.error(err?.message ?? err);
      return 1;
    });
  }
  if (args[0] === 'registry') {
    return runRegistryCommand(args.slice(1), config).catch((err) => {
      console.error(err?.message ?? err);
      return 1;
    });
  }

  // Deploy-contract verbs route through a DeployProvider when one resolves for
  // the active target. The opensource-server provider handles the remote
  // lifecycle. Its development server runs on the Node host harness below.
  if (/** @type {readonly string[]} */ (PROVIDER_VERBS).includes(args[0])) {
    let provider = null;
    try {
      provider = await resolveProvider(config);
    } catch (err) {
      console.error(`mieweb: ${err?.message ?? err}`);
      return 1;
    }
    const useHostDev = args[0] === 'dev' && !provider?.dev && usesOpensourceServer(config);
    if (provider && !useHostDev) {
      return runProviderVerb(
        /** @type {import('./provider.mjs').ProviderVerb} */ (args[0]),
        provider,
        config,
        args.slice(1),
      );
    }
  }

  if (config.target === 'cloudflare') {
    // Reference path for non-provider commands: hand to wrangler untouched.
    return delegateToWrangler(args, { cwd: config.root });
  }

  // Node "host" targets run the unchanged worker via the host harness. `local`
  // uses the in-process adapters; `mieweb` (os.mieweb.org) uses the networked
  // ones (libSQL/S3/Valkey), registered when local.mjs imports @mieweb/cloud-adapters/os.
  if (config.target === 'local' || config.target === 'mieweb') {
    return runHostTarget(args, config);
  }

  console.error(
    `mieweb: target "${config.target}" has no adapter yet. ` +
      `Supported today: cloudflare (delegates to wrangler), local + mieweb (Node host harness).`,
  );
  return 1;
}

function printHelp() {
  process.stdout.write(
    [
      'mieweb — develop and deploy on os.mieweb.org',
      '',
      'Usage:',
      '  mieweb [--target <mieweb|local|cloudflare>] <command> [...args]',
      '',
      'Targets:',
      '  mieweb (default)      Log in and deploy to os.mieweb.org.',
      '  local                 Run against the local Node host harness / adapters.',
      '  cloudflare            Use Wrangler for Cloudflare Workers.',
      '',
      'Common commands:',
      '  mieweb init [dir]                   Scaffold a new mieweb project.',
      "  mieweb login                        Authenticate the active target's provider.",
      "  mieweb logout                       Clear the provider's stored session.",
      "  mieweb whoami                       Show the provider's auth status.",
      '  mieweb containers list [--json]     List running containers on the connected Manager.',
      '  mieweb exec <instance> -- <program> [arg ...]',
      '                                      Run a command by instance name or ID on MIE Web or Cloudflare.',
      '  mieweb exec --site <id> --container <id> -- <program> [arg ...]',
      '                                      Run a one-shot command in a running guest.',
      '  mieweb dev                          Start a dev server for the active target.',
      "  mieweb deploy                       Deploy via the active target's provider.",
      '  mieweb tail                         Stream logs from the deployed worker.',
      '  mieweb --target local d1 migrations apply <db>   Apply local SQLite migrations.',
      '  mieweb images build|push|inspect|status   Build & skopeo-push container images.',
      '  mieweb registry login|logout        skopeo login to the target registry.',
      '',
      'Selecting a target:',
      '  mieweb --target local dev           Flag form.',
      '  mieweb --target cloudflare deploy   Deploy to Cloudflare with Wrangler.',
      '  MIEWEB_TARGET=local mieweb dev      Env form.',
      '  (or set "target" in mieweb.jsonc)',
      '',
      'Escape hatch:',
      '  MIEWEB_REAL_WRANGLER=/path/to/wrangler mieweb --target cloudflare deploy',
      '',
    ].join('\n'),
  );
}

main(process.argv.slice(2))
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
