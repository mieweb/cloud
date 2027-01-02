import assert from 'node:assert/strict';
import test from 'node:test';
import baseline from './baseline.json' with { type: 'json' };
import { compare } from './report.mjs';
import { syncCloudflareIssue } from '../sync-cloudflare-issue.mjs';
import worker from './worker.mjs';

function results() {
  const actual = structuredClone(baseline);
  for (const target of ['local', 'mieweb']) {
    actual[target] = { ...structuredClone(baseline.workerd), ...actual[target] };
  }
  return actual;
}

const findings = (markdown) => markdown.split('<!-- runtime-diff -->')[1].trim();

test('reviewed adapter differences and new runtime versions need no notification', async () => {
  const actual = results();
  actual.versions.wrangler = '4.999.0';
  const markdown = compare(baseline, actual, 'https://example.com/run');
  assert.match(markdown, /4\.999\.0/);
  assert.match(markdown, /example.com\/run/);
  assert.match(markdown, /Known differences still present on local/);
  assert.match(markdown, /Live Cloudflare coverage unavailable/);
  assert.equal(findings(markdown), '');
  await syncCloudflareIssue(markdown, {}, assert.fail, 'runtime');
});

test('a reference change does not mislabel unchanged adapters', () => {
  const actual = results();
  actual.workerd.scheduled.noRetry = 'undefined';
  const diff = findings(compare(baseline, actual));
  assert.match(diff, /Reference changes/);
  assert.match(diff, /expected .*"noRetry":"function".*actual .*"noRetry":"undefined"/);
  assert.doesNotMatch(diff, /Adapter changes/);
});

test('an upstream change can eliminate a known difference without an adapter change', () => {
  const actual = results();
  actual.workerd['queue.send'] = actual.local['queue.send'];
  const report = compare(baseline, actual);
  assert.doesNotMatch(report, /Known differences.*queue.send/);
  assert.match(findings(report), /Reference changes/);
  assert.doesNotMatch(findings(report), /Adapter changes/);
});

test('flag a new overwrite and an improvement to a known difference independently', () => {
  const actual = results();
  actual.local['r2.createOnly'].preserved = false;
  actual.mieweb['kv.list'] = actual.workerd['kv.list'];
  const diff = findings(compare(baseline, actual));
  assert.match(diff, /Adapter changes \(local\)[\s\S]*r2.createOnly.*"preserved":true.*"preserved":false/);
  assert.match(diff, /Adapter changes \(mieweb\)[\s\S]*kv.list.*expected .*actual /);
  assert.doesNotMatch(diff, /Reference changes|queue.send/);
  actual.versions.workerd = 'next';
  assert.equal(findings(compare(baseline, actual, 'https://example.com/other')), diff);
});

test('a partial run, missing version or unreviewed compatibility setting fails closed', () => {
  for (const key of ['workerd', 'local', 'mieweb']) {
    const actual = results();
    delete actual[key];
    assert.throws(() => compare(baseline, actual), /required target/);
  }
  for (const change of [
    (a) => { delete a.workerd['r2.delete']; },
    (a) => { a.local.scheduled = null; },
    (a) => { delete a.versions.workerd; },
    (a) => { a.compatibilityDate = '2030-01-01'; },
    (a) => { a.compatibilityFlags = []; },
  ]) {
    const actual = results();
    change(actual);
    assert.throws(() => compare(baseline, actual));
  }
});

test('unavailable bindings fail without leaking driver diagnostics', async () => {
  const response = await worker.fetch(new Request('http://probe.invalid/probe'), {
    BUCKET: { head() { throw new Error('private endpoint'); } },
  });
  assert.equal(response.status, 500);
  assert.doesNotMatch(await response.text(), /private endpoint/);
});
