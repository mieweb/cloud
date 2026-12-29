import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { syncCloudflareIssue } from './sync-cloudflare-issue.mjs';

const env = { GH_TOKEN: 'test', GITHUB_REPOSITORY: 'org/repo', GITHUB_API_URL: 'https://api.example.test' };
const base = 'https://api.example.test/repos/org/repo/issues';
const upstream = { ...env, GITHUB_REPOSITORY: 'mieweb/cloud' };
const issueUrl = 'https://api.example.test/repos/mieweb/cloud/issues/40';
const tracker = { user: { login: 'github-actions[bot]' }, title: 'Review upstream changes to the Cloudflare Workers contract' };
const section = (report) => `<!-- mieweb:cloudflare-contract:start -->\n${report}\n<!-- mieweb:cloudflare-contract:end -->`;

test('a blank report requires no credentials or requests', async () => {
  await syncCloudflareIssue(' \n', {}, assert.fail);
  await syncCloudflareIssue('Version 5\n<!-- contract-diff -->\n', {}, assert.fail);
});

test('create only if no trusted tracker exists, excluding PRs and user copies', async () => {
  const calls = [];
  await syncCloudflareIssue('new\n', env, async (url, options) => {
    calls.push([options.method, url]);
    assert.equal(options.headers.Authorization, 'Bearer test');
    if (options.method === 'GET') return Response.json([
      { ...tracker, body: section('old'), pull_request: {} },
      { user: { login: 'user' }, author_association: 'NONE', body: section('old') },
      { ...tracker, user: { login: 'owner' }, author_association: 'MEMBER', body: section('quoted report') },
      { ...tracker, title: 'other issue', body: section('copied') },
    ]);
    assert.equal(JSON.parse(options.body).body, section('new'));
    return Response.json({ number: 42 });
  });
  assert.deepEqual(calls, [['GET', base + '?state=all&per_page=100&page=1'], ['POST', base]]);
});

test('prefer an open bot tracker on a later page over a closed one', async () => {
  const result = await syncCloudflareIssue('new', env, async (url, options) => {
    if (url.endsWith('page=1')) {
      return Response.json([{ number: 12, ...tracker, state: 'closed', body: section('old') }], {
        headers: { Link: `<${base}?page=2>; rel="next"` },
      });
    }
    if (url.endsWith('page=2')) return Response.json([{
      number: 11, ...tracker, state: 'open',
      body: 'Review notes\n' + section('old'),
    }]);
    assert.equal(options.method, 'PATCH');
    assert.equal(url, base + '/11');
    assert.deepEqual(JSON.parse(options.body), { body: 'Review notes\n' + section('new') });
    return Response.json({});
  });
  assert.equal(result, 'Updated issue #11.');
});

for (const state of ['open', 'closed']) {
  test(`leave an identical ${state} issue alone`, async () => {
    await syncCloudflareIssue('same', env, async (_, options) => {
      assert.equal(options.method, 'GET');
      return Response.json([{ number: 42, ...tracker, state, body: section('same').replaceAll('\n', '\r\n') }]);
    });
  });

  test(`update a changed ${state} issue across pages and preserve notes`, async () => {
    const calls = [];
    const notes = (report) => 'Context\n' + section(report) + '\nNotes';
    await syncCloudflareIssue('new', env, async (url, options) => {
      calls.push([options.method, url]);
      if (url.endsWith('page=1')) {
        return Response.json([], { headers: { Link: `<${base}?page=2>; rel="next"` } });
      }
      if (url.endsWith('page=2')) return Response.json([{ number: 42, ...tracker, state, body: notes('old') }]);
      assert.deepEqual(JSON.parse(options.body), {
        body: notes('new'), ...(state === 'closed' && { state: 'open' }),
      });
      return Response.json({});
    });
    assert.deepEqual(calls, [
      ['GET', base + '?state=all&per_page=100&page=1'],
      ['GET', base + '?state=all&per_page=100&page=2'],
      ['PATCH', base + '/42'],
    ]);
  });
}

test('new versions and run links alone do not reopen an issue', async () => {
  const body = section('v5.0, run 7\n<!-- contract-diff -->\nR2 changed');
  await syncCloudflareIssue('v5.1, run 8\n<!-- contract-diff -->\nR2 changed', env, async (_, options) => {
    assert.equal(options.method, 'GET');
    return Response.json([{ number: 42, ...tracker, state: 'closed', body }]);
  });
});

test('an incomplete managed section prevents overwriting issue notes', async () => {
  const body = '<!-- mieweb:cloudflare-contract:start -->\nNotes';
  await assert.rejects(syncCloudflareIssue('new', env, async (_, options) => {
    assert.equal(options.method, 'GET');
    return Response.json([{ number: 42, ...tracker, state: 'open', body }]);
  }), /markers on issue #42/);
});

test('a failed lookup cannot cause a duplicate issue', async () => {
  await assert.rejects(syncCloudflareIssue('new', env, async (_, options) => {
    assert.equal(options.method, 'GET');
    return new Response(null, { status: 403 });
  }), /HTTP 403/);
});

test('a configured maintainer issue is read directly and keeps notes outside the report', async () => {
  const methods = [];
  const result = await syncCloudflareIssue('new', upstream, async (url, options) => {
    assert.equal(url, issueUrl); // Never scan other issues that may quote the markers.
    methods.push(options.method);
    if (options.method === 'GET') return Response.json({
      number: 40, state: 'open', user: { login: 'maintainer' }, body: 'Checklist\n' + section('old'),
    });
    assert.deepEqual(JSON.parse(options.body), { body: 'Checklist\n' + section('new') });
    return Response.json({});
  });
  assert.deepEqual(methods, ['GET', 'PATCH']);
  assert.equal(result, 'Updated issue #40.');
});

test('a missing, unmarked or PR tracker fails without creating a duplicate or editing it', async () => {
  for (const response of [
    new Response(null, { status: 404 }),
    Response.json({ number: 40, body: null }),
    Response.json({ number: 40, pull_request: {}, body: section('old') }),
  ]) {
    await assert.rejects(syncCloudflareIssue('new', upstream, async (url, options) => {
      assert.equal(url, issueUrl);
      assert.equal(options.method, 'GET');
      return response;
    }), /HTTP 404|markers on issue #40|Expected tracking issue #40/);
  }
});

test('direct invocation requires a report path even on Node versions without import.meta.main', () => {
  const result = spawnSync(process.execPath, ['scripts/sync-cloudflare-issue.mjs'], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Usage: node scripts\/sync-cloudflare-issue/);
});
