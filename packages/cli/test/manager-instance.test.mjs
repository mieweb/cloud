import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveManagerInstance } from '../src/containers.mjs';

const manager = 'https://manager.example.org';
const config = { target: 'mieweb', targetConfig: { instanceUrl: manager } };

function inventory(t, resources) {
  const requests = [];
  const saved = { ...process.env };
  delete process.env.MIEWEB_OS_SITE_ID;
  process.env.MIEWEB_OS_TOKEN = 'test-token';
  process.env.MIEWEB_OS_URL = manager;
  t.after(() => {
    for (const key of ['MIEWEB_OS_TOKEN', 'MIEWEB_OS_URL', 'MIEWEB_OS_SITE_ID']) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const path = url.slice((manager + '/api/v1/').length);
    requests.push(path);
    assert.ok(url.startsWith(manager + '/api/v1/'));
    assert.equal(options.headers.Authorization, 'Bearer test-token');
    assert.equal(options.redirect, 'manual');
    return Object.hasOwn(resources, path) ? Response.json({ data: resources[path] }) : new Response(null, { status: 404 });
  });
  return requests;
}

const route = (externalHostname, domain) => ({ type: 'http', httpService: { externalHostname, domain } });
const web = { id: 41, containerId: '701', hostname: 'web', owner: 'alice', services: [route('web', 'apps.example'), route('billing', 'apps.example')] };

test('resolves a Manager database ID, guest hostname, and configured HTTP proxy from owner-only inventory', async (t) => {
  const requests = inventory(t, {
    session: { user: 'alice', isAdmin: false },
    sites: [{ id: 1 }, { id: 2 }],
    'sites/1/containers': [{ ...web, id: 43, owner: 'other', collaborators: ['alice'] }],
    'sites/2/containers': [web],
  });
  for (const selector of ['41', 'web', 'billing', 'BILLING.apps.example.']) {
    assert.deepEqual(await resolveManagerInstance(config, selector), { siteId: 2, containerId: 41 });
  }
  await assert.rejects(resolveManagerInstance(config, '701'), /No manageable container/);
  assert.ok(requests.includes('sites/1/containers'));
  assert.ok(requests.includes('sites/2/containers'));
});

test('fails on ambiguous names for admins and respects explicit and configured site selection', async (t) => {
  const requests = inventory(t, {
    session: { user: 'admin', isAdmin: true },
    sites: [{ id: 1 }, { id: 2 }],
    'sites/1/containers?user[0]=*': [web],
    'sites/2/containers?user[0]=*': [{ ...web, id: 62, hostname: 'worker', status: 'stopped', services: [route('billing', 'other.example')] }],
  });
  await assert.rejects(resolveManagerInstance(config, 'billing'), /Ambiguous.*--site 1 --container 41.*--site 2 --container 62/);
  assert.deepEqual(await resolveManagerInstance(config, 'billing.other.example'), { siteId: 2, containerId: 62 });
  process.env.MIEWEB_OS_SITE_ID = '1';
  requests.length = 0;
  assert.deepEqual(await resolveManagerInstance(config, 'billing'), { siteId: 1, containerId: 41 });
  assert.deepEqual(await resolveManagerInstance(config, 'billing', 2), { siteId: 2, containerId: 62 });
  assert.ok(!requests.includes('sites'));
});

test('a numeric hostname or HTTP alias cannot silently shadow a different Manager database ID', async (t) => {
  inventory(t, {
    session: { user: 'alice', isAdmin: false },
    'sites/1/containers': [web, { ...web, id: 42, hostname: 'other', services: [route('41', 'apps.example')] }],
  });
  await assert.rejects(resolveManagerInstance(config, '41', 1), /Ambiguous.*--container 41.*--container 42/);
});

test('an incomplete record cannot hide a competing HTTP alias', async (t) => {
  inventory(t, {
    session: { user: 'alice', isAdmin: false },
    'sites/1/containers': [web, { ...web, id: 42, hostname: 'other', services: [{ type: 'http' }] }],
  });
  await assert.rejects(resolveManagerInstance(config, 'billing', 1), /Invalid HTTP service/);
});

test('a failed lookup on a later site prevents exec even when an earlier site matched', async (t) => {
  inventory(t, {
    session: { user: 'alice', isAdmin: false },
    sites: [{ id: 1 }, { id: 2 }],
    'sites/1/containers': [web],
  });
  await assert.rejects(resolveManagerInstance(config, 'web'), /sites\/2\/containers.*HTTP 404/);
});
