import { isDeepStrictEqual as same } from 'node:util';

const targets = ['workerd', 'local', 'mieweb'];

// A stable key order keeps issue deduplication independent of property order
// in the response. Array order matters (pages, rows, columns).
function value(input) {
  return JSON.stringify(input, (_, v) => v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]])) : v);
}

export function compare(baseline, actual, runUrl) {
  const probes = Object.keys(baseline.workerd).sort();
  if (!probes.length || !same(actual.compatibilityDate, baseline.compatibilityDate) ||
      !same(actual.compatibilityFlags, baseline.compatibilityFlags)) {
    throw new Error('Review the compatibility date, flags and baseline before comparing results');
  }
  const { wrangler, miniflare, workerd } = actual.versions;
  if (!wrangler || !miniflare || !workerd) throw new Error('Required runtime versions are missing');
  const summary = [
    '## Cloudflare Workers runtime comparison',
    '',
    `Wrangler \`${wrangler}\`, Miniflare \`${miniflare}\`, workerd \`${workerd}\`.`,
    `Compatibility date \`${actual.compatibilityDate}\`, flags \`${actual.compatibilityFlags.join(', ')}\`.`,
    '',
    `Ran on local workerd, local Node and self-hosted Node (mieweb with Docker) — ${probes.join(', ')}.`,
    'Live Cloudflare coverage unavailable. These checks use simulated bindings. Production scheduling, retries and cross-region behavior require a live account.',
    'Durable Objects, Vectorize, Workers AI and Containers are outside this probe set.',
    '',
    'Reproduce with Docker running using `pnpm install --frozen-lockfile` and `pnpm check:cloudflare-runtime`.',
    ...(runUrl ? [`[Comparison run and observed results](${runUrl})`] : []),
    '',
  ];
  const changes = [];
  for (const target of targets) {
    const observed = actual[target];
    const overrides = baseline[target];
    if (!observed || !same(Object.keys(observed).sort(), probes) ||
        !overrides || Object.keys(overrides).some((key) => !probes.includes(key))) {
      throw new Error(`Missing or unexpected probes for required target ${target}`);
    }
    // An unlisted adapter result inherits the *reviewed* reference. A
    // reference-only change must not generate two extra adapter alerts.
    const expected = { ...baseline.workerd, ...overrides };
    const differences = [];
    const known = [];
    for (const name of probes) {
      if (observed[name] == null) throw new Error(`Missing result for ${target} ${name}`);
      if (!same(expected[name], observed[name])) {
        differences.push(`- \`${name}\` expected \`${value(expected[name])}\`, actual \`${value(observed[name])}\`.`);
      } else if (target !== 'workerd' && !same(actual.workerd[name], observed[name]) && Object.hasOwn(overrides, name)) {
        known.push(name);
      }
    }
    if (known.length) summary.push(`Known differences still present on ${target} — ${known.join(', ')}.`);
    if (differences.length) {
      const label = target === 'workerd' ? 'Reference changes (local workerd)' : `Adapter changes (${target})`;
      changes.push(`### ${label}`, '', ...differences, '');
    }
  }
  if (!changes.length) summary.push('All results match the reviewed baseline.');
  return [...summary, '', '<!-- runtime-diff -->', ...changes, ''].join('\n');
}
