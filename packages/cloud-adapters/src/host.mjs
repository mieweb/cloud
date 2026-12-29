import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { Cron } from 'croner';
import { createCloudEnv, settleEnv } from './index.mjs';
import { createUnsupportedBinding } from './adapters/unsupported.mjs';

/**
 * Node host harness: runs the **unchanged** worker handler off Cloudflare.
 *
 * Flow:
 *   1. Dynamically import the worker entry (its `main` from wrangler.jsonc).
 *      The entry's `export default { fetch, queue, scheduled }` is the same
 *      object Cloudflare invokes, and it re-exports the Durable Object classes.
 *   2. Build an `Env` from mieweb.jsonc via `createCloudEnv`, wiring the DO
 *      classes and the worker's own `queue` handler back in (late-bound).
 *   3. Serve `worker.fetch(request, env, ctx)` over HTTP with
 *      `@hono/node-server`, and tick `worker.scheduled(...)` on the cron
 *      cadence so background jobs run locally too.
 *
 * NOTE: importing a production worker under Node depends on it not touching
 * Cloudflare-only globals at module-eval time. The portable bindings, the
 * `mieweb:workers` shim, and queue/DO/cron wiring are handled here; any
 * remaining Cloudflare-global usage at import time is the one place app code
 * may still need a small guard. This is the documented edge of the POC.
 *
 * @param {object} args
 * @param {import('../../cli/src/config.mjs').MiewebConfig|any} args.config
 * @param {string[]} [args.doBindings] DO binding names to register
 * @returns {Promise<{ port: number, stop: () => void }>}
 */
export async function startLocalHost({ config }) {
  const root = config.root;
  const wrangler = config.wrangler ?? {};
  const targetConfig = config.targetConfig ?? {};
  const mainRel = typeof wrangler.main === 'string' ? wrangler.main : 'worker/index.ts';
  const mainUrl = pathToFileURL(resolve(root, mainRel)).href;

  // 1. Import the worker entry (TS). Requires a TS-capable loader (tsx / node
  //    type stripping); the CLI launches us with one.
  const workerMod = await import(mainUrl);
  const handler = workerMod.default ?? workerMod;
  // Validate every trigger before starting any timers, bindings or HTTP listeners.
  const crons = wrangler.triggers?.crons ?? [];
  if (!Array.isArray(crons)) throw new TypeError('[mieweb] triggers.crons must be an array');
  if (crons.length && typeof handler.scheduled !== 'function') {
    throw new TypeError('[mieweb] triggers.crons requires a scheduled() handler on the Worker');
  }
  const jobs = crons.map(compileTrigger);

  // Discover DO classes the worker re-exports (CallSession, SmsConversation…).
  /** @type {Record<string, new (s: any, e: any) => any>} */
  const exportedClasses = {};
  for (const [k, v] of Object.entries(workerMod)) {
    if (typeof v === 'function' && /^[A-Z]/.test(k)) exportedClasses[k] = v;
  }

  // Map DO *binding* names → classes via wrangler's durable_objects config.
  /** @type {Record<string, new (s: any, e: any) => any>} */
  const doClasses = {};
  const doBindings = wrangler?.durable_objects?.bindings ?? [];
  for (const b of doBindings) {
    const Klass = exportedClasses[b.class_name];
    if (Klass) doClasses[b.name] = Klass;
  }

  // 2. Build env (late-bind the queue consumer = the worker's own handler).
  const { env } = createCloudEnv({
    targetConfig,
    root,
    target: config.target,
    vars: wrangler.vars ?? {},
    getQueueConsumer: () =>
      typeof handler.queue === 'function' ? handler.queue.bind(handler) : undefined,
    doClasses,
  });
  await settleEnv(env);

  // Container-backed DO bindings (Cloudflare Containers) have no off-Cloudflare
  // runtime yet: boot cleanly, throw UnsupportedBindingError on first use.
  // (Reserved surface — see container-plan.md Milestone 4.)
  const containerClasses = new Set(
    (Array.isArray(wrangler.containers) ? wrangler.containers : []).map(
      (/** @type {{ class_name?: string }} */ c) => c.class_name,
    ),
  );
  for (const b of doBindings) {
    if (containerClasses.has(b.class_name) && env[b.name] === undefined) {
      env[b.name] = createUnsupportedBinding(
        b.name,
        config.target ?? 'local',
        'container runtime adapter not yet implemented (see container-plan.md)',
      );
    }
  }

  // 3. Serve fetch over HTTP.
  // The opensource-server image assigns the application port at startup.
  const hostedPort = config.target === 'mieweb' ? process.env.PORT : undefined;
  const port = hostedPort ? Number(hostedPort) : targetConfig.port ?? wrangler?.dev?.port ?? 8787;
  const { serve } = await import('@hono/node-server');
  const ctx = makeExecutionContext();

  const server = serve({
    port,
    fetch: (/** @type {Request} */ request) => handler.fetch(request, env, ctx),
  });

  const cancelTimers = jobs.map(({ cron, job }) => {
    // Croner's recurring callback exposes the actual start time. Arm a one-shot
    // for each match so even a delayed callback retains its original deadline.
    let timer;
    function arm() {
      const deadline = job.nextRun();
      if (!deadline) return;
      timer = new Cron(deadline, {
        timezone: 'UTC',
        unref: true,
        allowPast: true,
        catch: (err) => console.error(`[mieweb] scheduled() failed for ${cron}`, err),
      }, () => {
        arm(); // Skip missed matches and let stop() cancel the next timer from inside the handler.
        const controller = makeScheduledController(cron, deadline.getTime());
        return handler.scheduled(controller, env, makeExecutionContext());
      });
    }
    arm();
    return () => timer?.stop();
  });

  console.log(`[mieweb] local host listening on http://localhost:${port} (target=${config.target})`);

  return {
    port,
    stop() {
      for (const cancel of cancelTimers) cancel();
      server?.close?.();
    },
  };
}

/** @param {string} cron Original Wrangler expression, including whitespace and casing. */
function compileTrigger(cron) {
  // Croner also accepts ISO dates, aliases and extra operators outside Workers' syntax.
  if (typeof cron !== 'string' || !/^[\da-z*,/#\s-]+$/i.test(cron) || /(^|[\s,])\//.test(cron)) {
    throw new Error(`[mieweb] invalid cron trigger: ${cron}`);
  }
  const fields = cron.trim().split(/\s+/);
  if (fields.length !== 5) throw new Error(`[mieweb] invalid cron trigger: ${cron}`);
  // A standalone L in the weekday field means Saturday in Cloudflare's parser.
  if (fields[4] === 'L') fields[4] = 'SAT';
  const job = new Cron(fields.map(expandWrappedRanges).join(' '), {
    mode: '5-part',
    timezone: 'UTC',
    alternativeWeekdays: true, // Workers use 1 = Sunday through 7 = Saturday.
    sloppyRanges: true, // Allow a step from a starting value, e.g. 5/10.
  });
  return { cron, job };
}

const cronFields = [
  { min: 0, max: 59 },
  { min: 0, max: 23 },
  { min: 1, max: 31 },
  { min: 1, max: 12, names: 'JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC'.split(' ') },
  { min: 1, max: 7, names: 'SUN MON TUE WED THU FRI SAT'.split(' ') },
];

/** @param {string} field @param {number} index */
function expandWrappedRanges(field, index) {
  const { min, max, names = [] } = cronFields[index];
  const width = max - min + 1;
  const value = (token) => /^\d+$/.test(token) ? Number(token) : min + names.indexOf(token.toUpperCase());
  return field.split(',').map((part) => {
    const range = /^([a-z]{3}|\d+)-([a-z]{3}|\d+)(?:\/(\d+))?$/i.exec(part);
    if (!range) return part;
    const start = value(range[1]);
    const end = value(range[2]);
    const step = Number(range[3] ?? 1);
    if (start <= end) return part; // Croner handles ordinary ranges.
    if (end < min || start > max || step < 1 || step >= width) {
      throw new Error(`[mieweb] invalid cron range: ${part}`);
    }
    // Workers step continuously across the boundary. 56-5/3 means 56,59,2,5.
    const values = [];
    for (let i = start; i <= end + width; i += step) values.push(i > max ? i - width : i);
    return values.join(',');
  }).join(',');
}

/** @typedef {ReturnType<typeof makeScheduledController>} NodeScheduledController */
/** @typedef {ReturnType<typeof makeExecutionContext>} NodeExecutionContext */

/** @param {string} cron @param {number} scheduledTime */
function makeScheduledController(cron, scheduledTime) {
  return { type: 'scheduled', cron, scheduledTime, noRetry() {} };
}

/** Minimal ExecutionContext: runs waitUntil work but doesn't block responses. */
function makeExecutionContext() {
  return {
    /** @param {Promise<unknown>} p */
    waitUntil(p) {
      Promise.resolve(p).catch((err) => console.error('[mieweb] waitUntil rejected', err));
    },
    passThroughOnException() {},
  };
}
