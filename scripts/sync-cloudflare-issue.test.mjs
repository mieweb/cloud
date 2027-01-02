import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { syncCloudflareIssue } from './sync-cloudflare-issue.mjs';

const env = { GH_TOKEN: 'test', GITHUB_REPOSITORY: 'org/repo', GITHUB_API_URL: 'https://api.example.test' };
const upstream = { ...env, GITHUB_REPOSITORY: 'mieweb/cloud' };
const bot = { login: 'github-actions[bot]' };
const tracker = { number: 42, state: 'open', user: bot, title: 'Review upstream changes to the Cloudflare Workers contract' };
const section = (report) => `<!-- mieweb:cloudflare-contract:start -->\n${report}\n<!-- mieweb:cloudflare-contract:end -->`;
const issues = (page = 1) => `?state=all&per_page=100&page=${page}`;
const comments = (number, page = 1) => `/${number}/comments?per_page=100&page=${page}`;
const next = (items) => Response.json(items, { headers: { Link: '<https://api.example.test/?page=2>; rel="next"' } });

// Match every request in order, including the exact fields we allow a write to change.
async function run(report, steps, config = env, kind = 'contract') {
  const base = `${config.GITHUB_API_URL}/repos/${config.GITHUB_REPOSITORY}/issues`;
  const result = await syncCloudflareIssue(report, config, async (url, options) => {
    assert.ok(steps.length, `Unexpected ${options.method} ${url}`);
    const [method, path, response, expected] = steps.shift();
    assert.equal(url, base + path);
    assert.equal(options.method, method);
    assert.equal(options.headers.Authorization, 'Bearer test');
    const data = options.body && JSON.parse(options.body);
    if (typeof expected === 'function') expected(data);
    else assert.deepEqual(data, expected);
    return response instanceof Response ? response : Response.json(response);
  }, kind);
  assert.equal(steps.length, 0, 'Expected more GitHub requests');
  return result;
}

test('a blank report requires no credentials or requests', async () => {
  await syncCloudflareIssue(' \n', {}, assert.fail);
  await syncCloudflareIssue('Version 5\n<!-- contract-diff -->\n', {}, assert.fail);
});

test('exclude PRs and user copies, then create an introductory issue and one managed comment', async () => {
  const result = await run('new\n', [
    ['GET', issues(), [
      { ...tracker, body: section('old'), pull_request: {} },
      { ...tracker, user: { login: 'user' }, author_association: 'NONE', body: section('old') },
      { ...tracker, user: { login: 'owner' }, author_association: 'MEMBER', body: section('quoted report') },
      { ...tracker, title: 'other issue', body: section('copied') },
    ]],
    ['POST', '', { number: 42 }, ({ title, body }) => {
      assert.equal(title, tracker.title);
      assert.ok(body.trim());
      assert.doesNotMatch(body, /mieweb:cloudflare-contract/);
    }],
    ['POST', '/42/comments', {}, { body: section('new') }],
  ]);
  assert.equal(result, 'Opened issue #42.');
});

test('prefer an open bot tracker on a later page and migrate a changed legacy report to a comment', async () => {
  const result = await run('new', [
    ['GET', issues(), next([{ ...tracker, number: 12, state: 'closed' }])],
    ['GET', issues(2), [{ ...tracker, number: 11, body: 'Review notes\n' + section('old') }]],
    ['GET', comments(11), []],
    ['POST', '/11/comments', {}, { body: section('new') }],
  ]);
  assert.equal(result, 'Updated issue #11.');
});

for (const state of ['open', 'closed']) {
  test(`leave an identical ${state} legacy issue alone`, async () => {
    const body = 'Notes\n' + section('same').replaceAll('\n', '\r\n') + '\nChecklist';
    const result = await run('same', [
      ['GET', issues(), [{ ...tracker, state, body }]],
      ['GET', comments(42), []],
    ]);
    assert.equal(result, 'Issue #42 is unchanged.');
  });

  test(`update the bot comment on a changed ${state} issue without editing the issue body`, async () => {
    const result = await run('new', [
      ['GET', issues(), [{ ...tracker, state, body: section('new') }]],
      ['GET', comments(42), [{ id: 67, user: bot, body: section('old') }]],
      ...(state === 'closed' ? [['PATCH', '/42', {}, { state: 'open' }]] : []),
      ['PATCH', '/comments/67', {}, { body: section('new') }],
    ]);
    assert.equal(result, 'Updated issue #42.');
  });
}

test('new versions and run links alone do not reopen a closed issue', async () => {
  const body = section('v5.0, run 7\n<!-- contract-diff -->\nR2 changed');
  const result = await run('v5.1, run 8\n<!-- contract-diff -->\nR2 changed', [
    ['GET', issues(), [{ ...tracker, state: 'closed', body: 'Checklist' }]],
    ['GET', comments(42), [{ id: 67, user: bot, body }]],
  ]);
  assert.equal(result, 'Issue #42 is unchanged.');
});

const runtimeTracker = { ...tracker, number: 51, title: 'Review Cloudflare Workers runtime compatibility changes' };
const runtimeSection = (report) => `<!-- mieweb:cloudflare-runtime:start -->\n${report}\n<!-- mieweb:cloudflare-runtime:end -->`;
const runtimeReport = 'Wrangler 4.1, run 7\n<!-- runtime-diff -->\nR2 expected null, received object';

test('runtime watch skips clean comparisons and rejects malformed input before contacting GitHub', async () => {
  const sync = (report) => syncCloudflareIssue(report, {}, assert.fail, 'runtime');
  assert.equal(await sync('Wrangler 4.1\n<!-- runtime-diff -->\n'), 'No Cloudflare runtime changes.');
  await assert.rejects(sync('<!-- contract-diff -->\nR2 changed'), /single runtime diff delimiter/);
  await assert.rejects(sync(runtimeReport + '\n<!-- runtime-diff -->'), /single runtime diff delimiter/);
  await assert.rejects(sync(runtimeSection(runtimeReport)), /Unexpected issue marker/);
});

test('runtime watch creates its own tracker and an unchanged rerun makes no writes', async () => {
  const weekly = { ...tracker, number: 40 };
  const copy = { ...runtimeTracker, number: 39, user: { login: 'maintainer' } };
  let comment;
  const created = await run(runtimeReport, [
    ['GET', issues(), [weekly, copy]],
    ['POST', '', { number: 51 }, ({ title, body }) => {
      assert.equal(title, runtimeTracker.title);
      assert.match(body, /runtime compatibility/);
    }],
    ['POST', '/51/comments', {}, ({ body }) => {
      assert.equal(body, runtimeSection(runtimeReport));
      comment = { id: 79, user: bot, body };
    }],
  ], upstream, 'runtime');
  assert.equal(created, 'Opened issue #51.');

  for (const state of ['open', 'closed']) {
    const rerun = await run(runtimeReport.replace('4.1, run 7', '4.2, run 8'), [
      ['GET', issues(), [weekly, copy, { ...runtimeTracker, state }]],
      ['GET', comments(51), [comment]],
    ], upstream, 'runtime');
    assert.equal(rerun, 'Issue #51 is unchanged.');
  }
});

test('changed runtime findings reopen the same tracker and edit only its runtime comment', async () => {
  const changed = runtimeReport.replace('object', 'exception');
  const result = await run(changed, [
    ['GET', issues(), [{ ...runtimeTracker, state: 'closed' }]],
    ['GET', comments(51), [
      { id: 78, user: bot, body: section('weekly report') },
      { id: 79, user: bot, body: runtimeSection(runtimeReport) },
    ]],
    ['PATCH', '/51', {}, { state: 'open' }],
    ['PATCH', '/comments/79', {}, { body: runtimeSection(changed) }],
  ], upstream, 'runtime');
  assert.equal(result, 'Updated issue #51.');
});

test('configured #40 preserves a concurrent checklist edit and ignores foreign comments across pages', async () => {
  const issue = { number: 40, state: 'open', user: { login: 'maintainer' }, body: '- [ ] Review' };
  const snapshot = Response.json(issue);
  const result = await run('new', [
    ['GET', '/40', snapshot, () => { issue.body = '- [x] Review'; }],
    ['GET', comments(40), next([
      { id: 21, user: { login: 'member' }, body: section('new') },
      { id: 22, user: bot, body: 'Unrelated bot comment' },
    ])],
    ['GET', comments(40, 2), [{ id: 23, user: bot, body: section('old') }]],
    ['PATCH', '/comments/23', {}, { body: section('new') }],
  ], upstream);
  assert.equal(result, 'Updated issue #40.');
  assert.equal(issue.body, '- [x] Review');
});

test('a configured tracker without a legacy report receives its first comment', async () => {
  await run('new', [
    ['GET', '/40', { number: 40, state: 'open', body: null }],
    ['GET', comments(40), []],
    ['POST', '/40/comments', {}, { body: section('new') }],
  ], upstream);
});

test('malformed bot reports fail without overwriting unrelated content', async () => {
  for (const body of [
    '<!-- mieweb:cloudflare-contract:start -->\nNotes',
    'Before\n<!-- mieweb:cloudflare-contract:end -->\nAfter',
    section('old') + '\nNotes',
    'Before\n' + section('old') + '\nAfter',
    section('old') + '\n' + section('copy'),
  ]) {
    await assert.rejects(run('new', [
      ['GET', issues(), [tracker]],
      ['GET', comments(42), [{ id: 67, user: bot, body }]],
    ]), /markers on issue #42/);
  }
});

test('multiple bot reports across pages are ambiguous and must not be updated', async () => {
  await assert.rejects(run('new', [
    ['GET', issues(), [tracker]],
    ['GET', comments(42), next([{ id: 67, user: bot, body: section('old') }])],
    ['GET', comments(42, 2), [{ id: 68, user: bot, body: section('copy') }]],
  ]), /Multiple contract reports on issue #42/);
});

test('an incomplete legacy report cannot trigger a new comment', async () => {
  await assert.rejects(run('new', [
    ['GET', issues(), [{ ...tracker, body: '<!-- mieweb:cloudflare-contract:start -->\nNotes' }]],
    ['GET', comments(42), []],
  ]), /markers on issue #42/);
});

test('failed lookups never create duplicates or update the wrong tracker', async () => {
  await assert.rejects(run('new', [['GET', issues(), new Response(null, { status: 403 })]]), /HTTP 403/);
  await assert.rejects(run('new', [
    ['GET', issues(), [tracker]],
    ['GET', comments(42), new Response(null, { status: 403 })],
  ]), /HTTP 403/);
  for (const response of [
    new Response(null, { status: 404 }),
    { number: 41, body: section('old') },
    { number: 40, pull_request: {}, body: section('old') },
  ]) {
    await assert.rejects(run('new', [['GET', '/40', response]], upstream), /HTTP 404|Expected tracking issue #40/);
  }
});

test('direct invocation requires a report path even on Node versions without import.meta.main', () => {
  const result = spawnSync(process.execPath, ['scripts/sync-cloudflare-issue.mjs'], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Usage: node scripts\/sync-cloudflare-issue/);
});
