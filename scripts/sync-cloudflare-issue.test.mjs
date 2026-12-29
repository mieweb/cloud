import assert from 'node:assert/strict';
import test from 'node:test';
import { syncCloudflareIssue } from './sync-cloudflare-issue.mjs';

const env = { GH_TOKEN: 'test', GITHUB_REPOSITORY: 'org/repo', GITHUB_API_URL: 'https://api.example.test' };
const base = 'https://api.example.test/repos/org/repo/issues';
const bot = { login: 'github-actions[bot]' };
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
      { user: bot, body: section('old'), pull_request: {} },
      { user: { login: 'user' }, author_association: 'NONE', body: section('old') },
      { author_association: 'MEMBER', body: 'a separate runtime issue' },
      { user: bot, body: 'other issue' },
    ]);
    assert.equal(JSON.parse(options.body).body, section('new'));
    return Response.json({ number: 42 });
  });
  assert.deepEqual(calls, [['GET', base + '?state=all&per_page=100&page=1'], ['POST', base]]);
});

test('prefer an open maintainer tracker on a later page over a closed bot tracker', async () => {
  const result = await syncCloudflareIssue('new', env, async (url, options) => {
    if (url.endsWith('page=1')) {
      return Response.json([{ number: 12, user: bot, state: 'closed', body: section('old') }], {
        headers: { Link: `<${base}?page=2>; rel="next"` },
      });
    }
    if (url.endsWith('page=2')) return Response.json([{
      number: 11, user: { login: 'maintainer' }, author_association: 'MEMBER', state: 'open',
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
      return Response.json([{ number: 42, user: bot, state, body: section('same').replaceAll('\n', '\r\n') }]);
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
      if (url.endsWith('page=2')) return Response.json([{ number: 42, user: bot, state, body: notes('old') }]);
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
    return Response.json([{ number: 42, user: bot, state: 'closed', body }]);
  });
});

test('an incomplete managed section prevents overwriting issue notes', async () => {
  const body = '<!-- mieweb:cloudflare-contract:start -->\nNotes';
  await assert.rejects(syncCloudflareIssue('new', env, async (_, options) => {
    assert.equal(options.method, 'GET');
    return Response.json([{ number: 42, user: bot, state: 'open', body }]);
  }), /markers on issue #42/);
});

test('a failed lookup cannot cause a duplicate issue', async () => {
  await assert.rejects(syncCloudflareIssue('new', env, async (_, options) => {
    assert.equal(options.method, 'GET');
    return new Response(null, { status: 403 });
  }), /HTTP 403/);
});
