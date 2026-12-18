// @ts-check
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { delimiter, dirname, join, isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { AuthError } from '@mieweb/deploy-contract';
import { parse as parseJsonc } from 'jsonc-parser';

/**
 * `@mieweb/deploy-wrangler` — the Cloudflare **reference** deploy provider.
 *
 * Implements `DeployProvider` from `@mieweb/deploy-contract` by delegating to
 * the real `wrangler` binary. Cloudflare is the reference implementation of the
 * portability layer, so this provider does the least translation possible:
 * `deploy`/`dev`/`tail` shell out to wrangler verbatim, and resource identity is
 * read straight back out of the wrangler.jsonc manifest (wrangler itself owns
 * provisioning + write-back).
 *
 * Every other provider (opensource-server, future AWS/GCP) is measured against
 * this one via the contract's conformance test-kit.
 *
 * Authored as plain ESM with JSDoc types (no build step) to match the rest of
 * the mieweb CLI tooling. This file opts into `// @ts-check` (top of file) so
 * `tsc --noEmit` type-checks the JSDoc against `@mieweb/deploy-contract` —
 * despite the repo's global `checkJs: false` — catching drift from
 * `DeployProvider`.
 *
 * @typedef {import('@mieweb/deploy-contract').DeployProvider} DeployProvider
 * @typedef {import('@mieweb/deploy-contract').DeployContext} DeployContext
 * @typedef {import('@mieweb/deploy-contract').DeployResult} DeployResult
 * @typedef {import('@mieweb/deploy-contract').DeployHandle} DeployHandle
 * @typedef {import('@mieweb/deploy-contract').ResourceHandle} ResourceHandle
 * @typedef {import('@mieweb/deploy-contract').ResourceKind} ResourceKind
 * @typedef {import('@mieweb/deploy-contract').DeployTarget} DeployTarget
 */

/**
 * Max bytes of captured stderr retained (a bounded suffix). The capture buffer
 * is only used to classify an eventual auth failure, so long-running commands
 * (`tail`) must not accumulate it unbounded. 64 KiB comfortably holds any
 * wrangler auth message.
 */
const STDERR_CAP = 64 * 1024;

const NOT_FOUND =
  'wrangler could not be launched. For Cloudflare commands, install it in your ' +
  'project (`npm install -D wrangler`) or set MIEWEB_REAL_WRANGLER to its path.';

/**
 * Spawn `wrangler` and resolve with its exit status.
 *
 * Resolution order: an explicit `MIEWEB_REAL_WRANGLER` escape hatch, the
 * project's installed wrangler, then any installation available to this provider. When
 * none is installed, npx runs Wrangler on demand for this Cloudflare command.
 * Installed CLI bins run with the current Node executable. Other targets never
 * call this function or need to install Wrangler. Output is inherited so
 * wrangler's own UX (prompts, colors, progress) stays untouched.
 *
 * With `capture: true`, stderr is additionally teed into an in-memory buffer and
 * returned as `stderr` — used to classify failures (e.g. auth errors) without
 * losing the live terminal output. Capture is automatically **disabled when
 * stderr is a TTY**, so interactive `deploy`/`dev`/`tail` keep wrangler's native
 * colors, progress, and prompts (near-verbatim delegation); classification then
 * relies on exit codes and the user sees wrangler's own message.
 *
 * Resolves with the raw exit `code` **and** any terminating `signal`: a child
 * killed by a signal reports `code === null`, which callers must treat as
 * failure rather than success (see {@link assertOk}).
 *
 * @param {string[]} args wrangler argv
 * Set captureStdout for machine-readable output. The default inherits stdout.
 * @param {{ cwd: string, signal?: AbortSignal, capture?: boolean, captureStdout?: boolean }} opts
 * @returns {Promise<{ code: number|null, signal: NodeJS.Signals|null, stderr: string, stdout: string }>}
 */
export function runWrangler(args, opts) {
  const real = process.env.MIEWEB_REAL_WRANGLER;
  let cmd = real || process.execPath;
  let finalArgs = args;
  if (!real) {
    try {
      const cli = resolveWranglerCli(opts.cwd);
      if (cli) {
        finalArgs = [cli, ...args];
      } else {
        const runner = onDemandRunner();
        cmd = runner.cmd;
        finalArgs = [...runner.prefix, '--yes', '--package=wrangler@^4.169.1', '--', 'wrangler', ...args];
        process.stderr.write('mieweb: running Wrangler on demand for Cloudflare.\n');
      }
    } catch (err) {
      return Promise.reject(err);
    }
  }
  // Capture stderr only when requested AND stderr is not a TTY. On a TTY,
  // piping would flip wrangler's own `isTTY` detection (changing its colors,
  // progress, and prompts), so we must inherit and leave `stderr` empty — the
  // caller then falls back to a whoami probe for auth classification. In
  // non-interactive/CI runs stderr is already a pipe, so capturing changes
  // nothing the user perceives and lets us classify from the verb's own output.
  const capture = opts.capture === true && !process.stderr.isTTY;

  return new Promise((resolvePromise, reject) => {
    const child = spawn(cmd, finalArgs, {
      cwd: opts.cwd,
      // A user's WRANGLER_LOG=error suppresses even --version. Machine
      // reads need Wrangler's normal JSON/version output on the child only.
      env: opts.captureStdout ? { ...process.env, WRANGLER_LOG: 'log' } : process.env,
      stdio: ['inherit', opts.captureStdout ? 'pipe' : 'inherit', capture ? 'pipe' : 'inherit'],
      signal: opts.signal,
    });
    let stdout = '';
    if (opts.captureStdout && child.stdout) {
      child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    }
    let stderr = '';
    if (capture && child.stderr) {
      child.stderr.on('data', (chunk) => {
        // Keep only a bounded suffix: the buffer exists solely to classify an
        // eventual auth failure, so an unbounded accumulation would leak memory
        // on long-running commands (e.g. `tail`). CAP is generous enough to
        // retain any auth message while staying constant-space.
        stderr = (stderr + chunk).slice(-STDERR_CAP);
        // Tee: keep wrangler's live output on the terminal. This is the child's
        // own output under the contract's subprocess-stdio exception (see
        // DeployLogger docs), not provider-authored logging.
        process.stderr.write(chunk);
      });
    }
    child.on('error', (/** @type {any} */ err) => {
      // Preserve the override's executable semantics, including an actionable
      // error when its path does not exist.
      reject(err?.code === 'ENOENT' ? new Error(NOT_FOUND) : err);
    });
    // Resolve on `close`, not `exit`: `close` fires only after the child's
    // stdio streams have fully flushed, so a captured stderr buffer is complete
    // (an auth message can otherwise arrive after `exit` and be missed).
    child.on('close', (code, signal) => resolvePromise({ code, signal, stderr, stdout }));
  });
}

/**
 * Resolve Wrangler's published bin entry, preferring a project installation
 * and then any installation available to this provider.
 * @param {string} cwd project directory
 * @returns {string|null} absolute CLI path, or null when not installed
 */
function resolveWranglerCli(cwd) {
  const projectRequire = createRequire(pathToFileURL(resolve(cwd, 'package.json')).href);
  const providerRequire = createRequire(import.meta.url);
  for (const req of [projectRequire, providerRequire]) {
    let packagePath;
    try {
      packagePath = req.resolve('wrangler/package.json');
    } catch {
      continue;
    }
    const pkg = JSON.parse(readFileSync(packagePath, 'utf8'));
    const bin = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.wrangler;
    if (typeof bin !== 'string') throw new Error(`wrangler package at ${packagePath} has no CLI bin entry.`);
    return resolve(dirname(packagePath), bin);
  }
  return null;
}

/** @returns {{ cmd: string, prefix: string[] }} */
function onDemandRunner() {
  if (process.platform === 'win32') {
    // npm installs npx.cmd next to node.exe or on PATH. Run its JS entry with
    // Node when available: .cmd files otherwise require a shell, which would
    // reinterpret the user's forwarded Wrangler arguments.
    const npmExec = process.env.npm_execpath;
    const adjacent = npmExec ? join(dirname(npmExec), 'npx-cli.js') : undefined;
    if (adjacent && existsSync(adjacent)) return { cmd: process.execPath, prefix: [adjacent] };
    for (const dir of [dirname(process.execPath), ...(process.env.PATH ?? '').split(delimiter)]) {
      const cli = join(dir, 'node_modules', 'npm', 'bin', 'npx-cli.js');
      if (existsSync(cli)) return { cmd: process.execPath, prefix: [cli] };
    }
    throw new Error(NOT_FOUND);
  }
  return { cmd: 'npx', prefix: [] };
}

/**
 * Throw a consistent error unless wrangler exited cleanly with code 0. A
 * `null` code (child terminated by a signal, e.g. SIGKILL/SIGTERM) is a
 * failure, not a success — mapping it to 0 would let a killed deploy/login
 * report success.
 *
 * @param {{ code: number|null, signal: NodeJS.Signals|null }} result
 * @param {string} verb for the message
 */
function assertOk(result, verb) {
  if (result.code !== 0) throw exitError(result, verb);
}

/**
 * @param {{ code: number|null, signal: NodeJS.Signals|null }} result
 * @param {string} verb
 * @returns {Error}
 */
function exitError(result, verb) {
  return new Error(
    result.signal
      ? `wrangler ${verb} was terminated by signal ${result.signal}`
      : `wrangler ${verb} exited with code ${result.code}`,
  );
}

/**
 * Run wrangler for a verb in the context's project.
 * @param {DeployContext} context
 * @param {string[]} args
 * @param {{ capture?: boolean, signal?: AbortSignal }} [opts]
 */
function run(context, args, opts = {}) {
  return runWrangler(args, { cwd: context.root, signal: opts.signal ?? context.signal, capture: opts.capture });
}

/**
 * Whether `err` is the AbortError from the caller interrupting (Ctrl-C).
 * @param {unknown} err
 * @param {AbortSignal} signal
 */
function interrupted(err, signal) {
  return /** @type {any} */ (err)?.name === 'AbortError' && signal.aborted;
}

/** Exit codes wrangler uses when the caller is unauthenticated/forbidden. */
const AUTH_EXIT_HINT =
  'run `wrangler login`, or set CLOUDFLARE_API_TOKEN (+ CLOUDFLARE_ACCOUNT_ID) in your environment';

/**
 * Build wrangler's `--config <path>` flag from the context's resolved manifest
 * path, so a project whose canonical manifest lives at a custom location is
 * deployed (and reloaded) correctly. Empty when no path is known (wrangler then
 * uses its own discovery) OR when the user already passed their own `--config`
 * in argv — in which case we must not add a second, conflicting flag.
 * @param {DeployContext} context
 * @returns {string[]}
 */
function configFlag(context) {
  if (userConfigPath(context.argv) !== null) return []; // user supplied one
  return context.manifestPath ? ['--config', context.manifestPath] : [];
}

/**
 * Extract a user-supplied wrangler config path from passthrough argv, if any
 * (`--config <p>`, `--config=<p>`, `-c <p>`). Returns the path, or null when the
 * user did not specify one.
 * @param {readonly string[]} argv
 * @returns {string|null}
 */
function userConfigPath(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--config' || a === '-c') return argv[i + 1] ?? '';
    if (a.startsWith('--config=')) return a.slice('--config='.length);
  }
  return null;
}

/**
 * The manifest path to reload after a deploy: the user's `--config` if they
 * supplied one (resolved against root), else the context's manifest path.
 * Ensures reported resource handles come from the manifest actually deployed.
 * @param {DeployContext} context
 * @returns {string|undefined}
 */
function effectiveManifestPath(context) {
  const user = userConfigPath(context.argv);
  if (user) return isAbsolute(user) ? user : join(context.root, user);
  return context.manifestPath;
}

/**
 * Heuristically decide whether captured wrangler stderr indicates a genuine
 * authentication/authorization failure (as opposed to a network, config, or
 * resource error). We look for explicit markers so we only steer the user to
 * `mieweb login` when that is actually the problem.
 * @param {string} stderr
 * @returns {boolean}
 */
function isAuthFailure(stderr) {
  // `[code: 10000]` is wrangler's "Authentication error".
  return /\[code: 10000\]|\b40[13]\b|unauthorized|not authenticated|authentication error|please run `wrangler login`/i.test(
    stderr ?? '',
  );
}

/**
 * Decide whether a failed `deploy`/`dev`/`tail` was an authentication/permission
 * failure, so the CLI can offer the login hint.
 *
 * Authority order:
 *   1. **The verb's own captured stderr** (present in non-interactive/CI runs,
 *      where we can capture without harming wrangler's UX). An explicit auth
 *      marker there — including 401/403 for a valid-but-unauthorized token — is
 *      the definitive signal.
 *   2. **A strict `whoami` probe**, used only when the verb's stderr was not
 *      captured (interactive TTY). It classifies as auth *only* on an explicit
 *      not-authenticated marker from whoami — never on an empty stderr or a bare
 *      non-zero exit, so an ambiguous/network whoami failure does not get
 *      mislabeled as auth. (This path cannot see operation-level 403s when the
 *      token is otherwise valid; those are reported generically rather than
 *      guessed.)
 *
 * @param {DeployContext} context
 * @param {{ stderr: string }} result the failed verb's result
 * @returns {Promise<boolean>}
 */
async function failedDueToAuth(context, result) {
  // 1. Prefer the verb's own output when we have it (captures 401/403 including
  //    valid-token-but-forbidden, which a whoami probe cannot see).
  if (result.stderr && result.stderr.trim() !== '') {
    return isAuthFailure(result.stderr);
  }
  // 2. Interactive TTY: the verb's stderr wasn't captured. Probe whoami, but
  //    only trust an *explicit* not-authenticated marker.
  try {
    const who = await run(context, ['whoami'], { capture: true });
    if (who.code === 0) return false; // clearly authenticated
    return isAuthFailure(who.stderr); // explicit marker only; no empty fallback
  } catch {
    return false; // couldn't probe → don't mislabel
  }
}

/**
 * Read the resources declared in a wrangler manifest as neutral
 * {@link ResourceHandle}s. On Cloudflare, identity lives in wrangler's native
 * fields (`database_id`, `bucket_name`, `id`, …); after a successful deploy the
 * committed manifest is authoritative, so we surface whatever ids are present.
 * Entries still missing an id (freshly auto-provisioned, not yet written back)
 * are reported with an empty id — the contract permits it, and the reference
 * flow leaves persistence to wrangler/the user committing the file.
 *
 * @param {Readonly<Record<string, unknown>>} manifest
 * @returns {ResourceHandle[]}
 */
function readResources(manifest) {
  /** @type {ResourceHandle[]} */
  const out = [];
  /**
   * @param {string} key manifest array key
   * @param {ResourceKind} kind neutral kind
   * @param {string} idField wrangler's identity field for this kind
   */
  const collect = (key, kind, idField) => {
    const arr = manifest[key];
    if (!Array.isArray(arr)) return;
    for (const entry of arr) {
      if (!entry || typeof entry !== 'object') continue;
      const binding = entry.binding ?? entry.name;
      if (typeof binding !== 'string') continue;
      out.push({ binding, kind, id: typeof entry[idField] === 'string' ? entry[idField] : '' });
    }
  };

  collect('d1_databases', 'database', 'database_id');
  collect('r2_buckets', 'bucket', 'bucket_name');
  collect('kv_namespaces', 'kv', 'id');
  collect('vectorize', 'vector', 'index_name');
  // Note: the AI binding (`ai: { binding: "AI" }`) is intentionally omitted.
  // It is an object, not an array, and Workers AI is not provisioned per-app —
  // there is no backend resource id to report, and the binding name is not one.

  // Queue *producers* live under `queues.producers`, each with a `binding` and
  // a `queue` (the queue name = its identity).
  const queues = /** @type {any} */ (manifest.queues);
  if (queues && typeof queues === 'object' && Array.isArray(queues.producers)) {
    for (const p of queues.producers) {
      if (p && typeof p === 'object' && typeof p.binding === 'string') {
        out.push({ binding: p.binding, kind: 'queue', id: typeof p.queue === 'string' ? p.queue : '' });
      }
    }
  }

  return out;
}

/**
 * Re-read the manifest from disk after a deploy. When wrangler auto-provisions a
 * resource it writes the new id back into the on-disk `wrangler.jsonc`; the
 * in-memory {@link DeployContext.manifest} was parsed *before* the deploy and is
 * stale, so reading ids from it would miss freshly-created resources. We reload
 * the file so surfaced {@link ResourceHandle}s carry the written-back ids.
 *
 * Uses the user's `--config` or {@link DeployContext.manifestPath} (the path
 * the CLI resolved). Best-effort: if there is no path or the file can't be read we
 * fall back to the in-memory manifest rather than fail the deploy — the deploy
 * already succeeded.
 *
 * @param {DeployContext} context
 * @returns {Readonly<Record<string, unknown>>}
 */
function reloadManifest(context) {
  const path = effectiveManifestPath(context);
  if (path) {
    try {
      return parseJsonc(readFileSync(path, 'utf8'), [], { allowTrailingComma: true }) ?? context.manifest;
    } catch {
      // unreadable: fall through
    }
  }
  return context.manifest;
}

/**
 * The reference provider instance. Stateless — safe to share.
 * @type {DeployProvider}
 */
const provider = {
  name: 'wrangler',

  /**
   * The reference provider owns the `cloudflare` target only. Other targets are
   * served by their own providers.
   * @param {DeployTarget} target
   */
  supports(target) {
    return target === 'cloudflare';
  },

  /**
   * Deploy by delegating to `wrangler deploy`. wrangler reads the manifest,
   * ensures resources exist (native provisioning), and pushes the worker; we
   * then reload the (possibly written-back) manifest and surface its resources
   * as neutral handles. Idempotent because wrangler's own deploy is.
   *
   * A genuine auth failure (explicit 401/403 / "not authenticated" in wrangler's
   * output) is mapped to {@link AuthError} so the CLI can offer the login hint.
   * We only translate *explicitly identified* auth errors: other non-zero exits
   * (network, config, resource errors) preserve the original deploy failure so
   * we don't mislead the user into re-authenticating.
   * @param {DeployContext} context
   * @returns {Promise<DeployResult>}
   */
  async deploy(context) {
    context.logger.info('wrangler: deploying to Cloudflare');
    // Request capture: honored only in non-TTY (CI), where the verb's own stderr
    // becomes the authoritative auth signal; on a TTY it inherits and we fall
    // back to a whoami probe. Either way TTY UX is preserved.
    const result = await run(context, ['deploy', ...configFlag(context), ...context.argv], { capture: true });
    if (result.code !== 0) {
      if (await failedDueToAuth(context, result)) {
        throw new AuthError('wrangler', context.target, AUTH_EXIT_HINT);
      }
      assertOk(result, 'deploy');
    }
    // wrangler may have written new ids back into wrangler.jsonc; read those.
    const resources = readResources(reloadManifest(context));
    context.logger.info(`wrangler: deploy complete (${resources.length} resource binding(s))`);
    return { resources };
  },

  /**
   * Start `wrangler dev`. wrangler stays in the foreground until interrupted; we
   * bridge that to the contract's {@link DeployHandle}. The handle's `closed`
   * promise resolves/rejects when the child exits on its own (crash, or the user
   * quitting wrangler), so the CLI can stop waiting instead of hanging.
   * @param {DeployContext} context
   * @returns {Promise<DeployHandle>}
   */
  async dev(context) {
    // Either the caller's signal or stop() ends the child.
    const controller = new AbortController();
    const signal = AbortSignal.any([context.signal, controller.signal]);

    const done = run(context, ['dev', ...configFlag(context), ...context.argv], { capture: true, signal }).then(
      async (result) => {
        // A clean exit (code 0) or a stop()-triggered abort is fine; anything
        // else is a dev failure the CLI should learn about via `closed`.
        if (result.code === 0 || signal.aborted) return;
        // Classify: the verb's own stderr (CI) or a whoami probe (TTY).
        if (await failedDueToAuth(context, result)) {
          throw new AuthError('wrangler', context.target, AUTH_EXIT_HINT);
        }
        throw exitError(result, 'dev');
      },
      (err) => {
        if (/** @type {any} */ (err)?.name === 'AbortError') return; // expected on stop()
        throw err;
      },
    );

    context.logger.info('wrangler: dev server started');
    return {
      closed: done,
      stop() {
        controller.abort();
        return done.catch(() => undefined);
      },
    };
  },

  /**
   * Stream logs via `wrangler tail`. This is an interactive, long-running
   * command: a user Ctrl-C is normal termination and returns success (like
   * {@link dev}), not an error. Genuine child failures still throw, and an
   * explicit auth failure is translated to {@link AuthError} for the login hint.
   * @param {DeployContext} context
   */
  async tail(context) {
    let result;
    try {
      result = await run(context, ['tail', ...configFlag(context), ...context.argv], { capture: true });
    } catch (err) {
      // Ctrl-C on an interactive stream is a clean stop, not a failure.
      if (interrupted(err, context.signal)) return;
      throw err;
    }
    // A signal stop we initiated via context.signal is also a clean exit.
    if (context.signal.aborted) return;
    if (result.code !== 0 && (await failedDueToAuth(context, result))) {
      throw new AuthError('wrangler', context.target, AUTH_EXIT_HINT);
    }
    assertOk(result, 'tail');
  },

  /**
   * Report auth status via `wrangler whoami`. We classify the result rather than
   * treating every non-zero exit as "not authenticated": only an explicit auth
   * failure yields `authenticated: false`. Other failures (network/DNS, config,
   * signal kill) throw, so the CLI surfaces "status could not be determined"
   * instead of falsely claiming the user is logged out.
   * @param {DeployContext} context
   * @returns {Promise<import('@mieweb/deploy-contract').AuthStatus>}
   */
  async whoami(context) {
    const result = await run(context, ['whoami', ...context.argv], { capture: true });
    if (result.code === 0) {
      // Env-token auth vs. the OAuth cache both satisfy wrangler; report the
      // dominant method for diagnostics without asserting which one wrangler used.
      const method = process.env.CLOUDFLARE_API_TOKEN || process.env.CLOUDFLARE_API_KEY ? 'env' : 'oauth';
      return { authenticated: true, method };
    }
    // Non-zero: only an explicit auth signal means "logged out".
    if (isAuthFailure(result.stderr)) {
      return { authenticated: false };
    }
    // Anything else (signal kill, network, config) is an *undetermined* status.
    throw new Error(`could not determine auth status: ${exitError(result, 'whoami').message}`);
  },

  /**
   * Authenticate via `wrangler login` (interactive browser OAuth). Inherits
   * stdio so wrangler's prompts/redirect flow work unchanged. A non-zero exit
   * (or a signal kill) means the flow was declined or failed.
   * @param {DeployContext} context
   */
  async login(context) {
    context.logger.info('wrangler: starting interactive login (browser OAuth)');
    let result;
    try {
      result = await run(context, ['login', ...context.argv]);
    } catch (err) {
      // Ctrl-C during the interactive flow: a cancelled login.
      if (interrupted(err, context.signal)) {
        throw new AuthError('wrangler', context.target, 'wrangler login was cancelled');
      }
      throw err;
    }
    if (result.code !== 0) {
      throw new AuthError('wrangler', context.target, 'wrangler login was cancelled or failed');
    }
  },

  /**
   * Clear the cached OAuth session via `wrangler logout`. Note this does not
   * (and cannot) unset `CLOUDFLARE_API_TOKEN`-style env credentials — those are
   * host-injected and outside wrangler's control; we surface that as a warning.
   * @param {DeployContext} context
   */
  async logout(context) {
    if (process.env.CLOUDFLARE_API_TOKEN || process.env.CLOUDFLARE_API_KEY) {
      context.logger.warn(
        'wrangler: environment credentials (CLOUDFLARE_API_TOKEN/KEY) are set and ' +
          'take precedence — unset them in your shell to fully log out.',
      );
    }
    const result = await run(context, ['logout', ...context.argv]);
    assertOk(result, 'logout');
  },
};

export default provider;
