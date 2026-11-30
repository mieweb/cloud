/**
 * `mieweb init [dir]` — scaffold a new mieweb project.
 *
 * Stamps out a minimal, runnable worker plus the three config surfaces the
 * layer expects:
 *
 *   wrangler.jsonc          source of truth for bindings (Cloudflare shapes)
 *   mieweb.jsonc            off-Cloudflare driver hints + default target
 *   worker/index.mjs        a normal `export default { fetch }` worker
 *   package.json            wired to mieweb with dev/deploy scripts
 *   .gitignore              ignores .data/ + node_modules
 *
 * Mirrors `wrangler init` / `npm create cloudflare`: it only writes files, then
 * prints next steps. It never installs deps or touches anything outside the
 * target directory.
 */
import { mkdirSync, writeFileSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve, join, basename } from 'node:path';

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
// GitHub Packages publishes the scoped PR previews, not the mieweb facade.
const isPrPreview = /-pr\d+\.\d+$/.test(version);

/**
 * @param {string[]} args  args after the `init` verb (e.g. ['my-app'])
 * @param {{ cwd?: string }} [opts]
 * @returns {number} exit code
 */
export function runInit(args, opts = {}) {
  const cwd = opts.cwd ?? process.cwd();

  // First non-flag arg is the target directory; default to '.' (cwd).
  const dirArg = args.find((a) => !a.startsWith('-')) ?? '.';
  const force = args.includes('--force') || args.includes('-f');

  const targetDir = resolve(cwd, dirArg);
  const projectName = sanitizeName(basename(targetDir));

  if (existsSync(targetDir) && readdirSync(targetDir).length > 0 && !force) {
    console.error(
      `mieweb init: "${dirArg}" already exists and is not empty. ` +
        `Pass --force to scaffold into it anyway.`,
    );
    return 1;
  }

  mkdirSync(join(targetDir, 'worker'), { recursive: true });

  /** @type {Array<[string, string]>} */
  const files = [
    ['package.json', packageJson(projectName)],
    ['wrangler.jsonc', wranglerJsonc(projectName)],
    ['mieweb.jsonc', miewebJsonc()],
    ['worker/index.mjs', workerIndex()],
    ['.gitignore', gitignore()],
    ['README.md', readme(projectName)],
  ];

  for (const [rel, contents] of files) {
    const dest = join(targetDir, rel);
    if (existsSync(dest) && !force) {
      console.error(`mieweb init: refusing to overwrite ${rel} (use --force)`);
      return 1;
    }
    writeFileSync(dest, contents);
  }

  const where = dirArg === '.' ? '.' : dirArg;
  process.stdout.write(
    [
      `Created a mieweb project in ${where}`,
      '',
      ...(dirArg === '.' ? [] : [`  cd ${dirArg}`]),
      '  npm install',
      '  npm run dev            # run locally',
      '',
      'Deploy to os.mieweb.org',
      '  npx mieweb login',
      '  npm run deploy',
      '',
    ].join('\n'),
  );
  return 0;
}

/** The Manager uses the app name as a DNS label. */
function sanitizeName(name) {
  const cleaned = name
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+/, '')
    .slice(0, 63)
    .replace(/-+$/, '');
  return cleaned || 'mieweb-app';
}

function packageJson(name) {
  const dependencyVersion = isPrPreview ? version : `^${version}`;
  return (
    JSON.stringify(
      {
        name,
        version: '0.0.0',
        private: true,
        type: 'module',
        scripts: {
          dev: 'mieweb --target local dev',
          'dev:cf': 'mieweb --target cloudflare dev',
          deploy: 'mieweb deploy',
          start: 'mieweb --target mieweb dev',
        },
        // The opensource-server cloud image runs the start script in production.
        dependencies: {
          [isPrPreview ? '@mieweb/cli' : 'mieweb']: dependencyVersion,
          '@mieweb/cloud': dependencyVersion,
          '@libsql/client': '^0.14.0',
          ioredis: '^5.4.1',
        },
        devDependencies: {
          'better-sqlite3': '^13.0.0',
        },
      },
      null,
      2,
    ) + '\n'
  );
}

function wranglerJsonc(name) {
  return `{
  // wrangler.jsonc is the source of truth for your bindings. On the cloudflare
  // target \`mieweb\` forwards verbatim to wrangler; other targets read these
  // shapes and back each binding with an adapter (see mieweb.jsonc).
  "$schema": "https://unpkg.com/wrangler/config-schema.json",
  "name": "${name}",
  "main": "worker/index.mjs",
  "compatibility_date": "2025-01-01",
  "compatibility_flags": ["nodejs_compat"],

  // \`import { DurableObject } from 'mieweb:workers'\` → the real
  // \`cloudflare:workers\` here, a pure-JS base on other targets. Owned by the
  // layer; leave as-is.
  "alias": { "mieweb:workers": "@mieweb/cloud/workers" },

  // A starter D1 + KV binding. Add R2/Queues/Durable Objects/Vectorize/AI as
  // you need them — every contract surface is portable across targets.
  "d1_databases": [
    { "binding": "DB", "database_name": "${name}", "database_id": "local-${name}" }
  ],
  "kv_namespaces": [{ "binding": "CACHE", "id": "local-${name}-cache" }]
}
`;
}

function miewebJsonc() {
  const schema = isPrPreview
    ? 'node_modules/@mieweb/cli/mieweb-config.schema.json'
    : `https://unpkg.com/@mieweb/cli@${version}/mieweb-config.schema.json`;
  return `{
  // Off-Cloudflare driver hints. wrangler.jsonc stays the source of truth for
  // WHICH bindings exist; this sidecar only says which adapter backs each one
  // per target. Pick a target with \`mieweb --target <t> dev\` or the field below.
  "$schema": "${schema}",
  "wrangler": "./wrangler.jsonc",
  "target": "mieweb",
  "targets": {
    // local: in-process Node adapters, zero external services.
    "local": {
      "port": 8787,
      "bindings": {
        "DB": { "driver": "sqlite", "path": ".data/local/d1.sqlite" },
        "CACHE": { "driver": "memory" }
      }
    },

    // The cloud image on os.mieweb.org runs libSQL and Valkey alongside the app.
    // For development on your machine, use @mieweb/cloud-adapters/docker-compose.yml.
    "mieweb": {
      "port": 8787,
      "bindings": {
        "DB": { "driver": "libsql", "url": "http://127.0.0.1:8080" },
        "CACHE": { "driver": "valkey", "host": "127.0.0.1", "port": 6379, "namespace": "app" }
      }
    }
  }
}
`;
}

function workerIndex() {
  return `/**
 * A normal Cloudflare worker — \`export default { fetch }\`. The same module runs
 * unchanged on every target:
 *
 *   cloudflare : \`mieweb --target cloudflare dev\` (wrangler / Miniflare) with native bindings
 *   local      : \`mieweb --target local dev\` (SQLite + in-memory KV)
 *   mieweb/os  : \`mieweb --target mieweb dev\` (libSQL + Valkey)
 *
 * @typedef {Object} Env
 * @property {D1Database} DB
 * @property {KVNamespace} CACHE
 */

const json = (data, status = 200) =>
  new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { 'content-type': 'application/json' },
  });

export default {
  /**
   * @param {Request} request
   * @param {Env} env
   */
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/') {
      return json({ ok: true, hint: 'try /hits' });
    }

    // /hits — a tiny D1 + KV example: count requests in D1, cache the last
    // count in KV. Touches two portable surfaces with no Cloudflare lock-in.
    if (url.pathname === '/hits') {
      await env.DB.prepare(
        'CREATE TABLE IF NOT EXISTS hits (id INTEGER PRIMARY KEY, at TEXT)',
      ).run();
      await env.DB.prepare('INSERT INTO hits (at) VALUES (?)')
        .bind(new Date().toISOString())
        .run();
      const { results } = await env.DB.prepare(
        'SELECT COUNT(*) AS n FROM hits',
      ).all();
      const n = results?.[0]?.n ?? 0;
      await env.CACHE.put('last-count', String(n));
      return json({ hits: n });
    }

    return json({ error: 'not found' }, 404);
  },
};
`;
}

function gitignore() {
  return `node_modules/
.data/
.wrangler/
*.log
`;
}

function readme(name) {
  return `# ${name}

A [mieweb](https://github.com/mieweb/cloud) project — one worker, portable across
Cloudflare, local Node, and os.mieweb.org.

## Develop

\`\`\`sh
npm install

# local Node adapters (SQLite + in-memory KV), no external services
npx mieweb --target local dev

# Cloudflare (wrangler / Miniflare)
npx mieweb --target cloudflare dev
\`\`\`

Hit a route:

\`\`\`sh
curl localhost:8787/hits
\`\`\`

## Deploy

The default target is os.mieweb.org. Sign in through your browser, then
deploy the project from this directory.

\`\`\`sh
npx mieweb login
npx mieweb whoami
npm run deploy
\`\`\`

To deploy to Cloudflare, configure your Cloudflare bindings in
\`wrangler.jsonc\` and select that target explicitly.

\`\`\`sh
npx mieweb --target cloudflare login
npx mieweb --target cloudflare deploy
\`\`\`
`;
}
