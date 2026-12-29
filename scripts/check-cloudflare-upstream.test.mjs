import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadContract } from './cloudflare-contract.mjs';
import { compareContracts } from './check-cloudflare-upstream.mjs';

const pinned = loadContract();
const reference = readFileSync('node_modules/@cloudflare/workers-types/index.d.ts', 'utf8');

// Use real declarations and the actual project fixture without a registry request.
function candidate(t, declarations) {
  const root = mkdtempSync(join(tmpdir(), 'contract-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ version: '99.0.0' }));
  writeFileSync(join(root, 'index.d.ts'), declarations);
  return loadContract(root);
}

test('a new release with identical declarations produces no issue', (t) => {
  const latest = candidate(t, reference + '\n// documentation change\n');
  assert.equal(compareContracts(pinned, latest, 'https://example.org/run'), '');
});

test('report added and removed fields and a signature change with unchanged adapter status', (t) => {
  const latest = candidate(t, reference
    .replace('get(key: Key, type: "text"): Promise<string | null>;', 'get(key: Key, type: "text"): Promise<number | null>;')
    .replace('interface R2ListOptions {', 'interface R2ListOptions { newField?: boolean;')
    .replace(/(interface R2ListOptions \{[^}]*?)startAfter\?: string;/, '$1')
    .replace('resumeMultipartUpload(key: string, uploadId: string)', 'resumeMultipartUpload(key: string, uploadId: number)'));
  const report = compareContracts(pinned, latest, 'https://example.org/run');
  assert.match(report, /99\.0\.0/);
  assert.match(report, /\[Comparison run\]\(https:\/\/example.org\/run\)/);
  assert.match(report, /\+ R2ListOptions.newField: optional boolean/);
  assert.match(report, /- R2ListOptions.startAfter:/);
  assert.match(report, /\+ R2 list options · S3 · newField: absent/);
  assert.match(report, /- R2 list options · S3 · startAfter: assignable/);
  assert.match(report, /- R2Bucket.resumeMultipartUpload: .*uploadId: string/);
  assert.match(report, /\+ R2Bucket.resumeMultipartUpload: .*uploadId: number/);
  assert.doesNotMatch(report, /S3 · resumeMultipartUpload/);
  assert.match(report, /- KVNamespace.get \(overload \d+\): .*Promise<string \| null>/);
  assert.match(report, /\+ KVNamespace.get \(overload \d+\): .*Promise<number \| null>/);
  assert.doesNotMatch(report, /KV · memory · get:/);
});

test('a missing reference type in the candidate is actionable, a broken baseline fails the run', (t) => {
  const broken = candidate(t, reference.replace('interface R2Bucket {', 'interface RenamedBucket {'));
  assert.match(compareContracts(pinned, broken), /TS2304 .*R2Bucket/);
  assert.throws(() => compareContracts(broken, pinned), /TS2304 .*R2Bucket/);
});
