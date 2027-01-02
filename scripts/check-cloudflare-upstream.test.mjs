import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadContract } from './cloudflare-contract.mjs';
import { installCommand } from './cloudflare-install.mjs';
import { compareContracts } from './check-cloudflare-upstream.mjs';

const pinned = loadContract();
const reference = readFileSync('node_modules/@cloudflare/workers-types/index.d.ts', 'utf8');

// Use real declarations and the actual project fixture without a registry request.
function candidate(t, declarations, nested) {
  const root = mkdtempSync(join(tmpdir(), 'contract-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ version: '99.0.0' }));
  if (declarations !== undefined) writeFileSync(join(root, 'index.d.ts'), declarations);
  if (nested !== undefined) {
    mkdirSync(join(root, 'types'));
    writeFileSync(join(root, 'types', 'service.d.ts'), nested);
  }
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

test('watch nested results and options even when their enclosing signatures stay the same', (t) => {
  const latest = candidate(t, reference
    .replace('interface R2StringChecksums {', '$& crc64?: string;')
    .replace('metadata: Metadata | null;', 'metadata: Metadata | undefined;')
    .replace('retryAlarm?: boolean;', 'retryAlarm: boolean;')
    .replace('byokAlias?: string;', 'byokAlias: string;')
    .replace('readonly aud: string;', 'readonly aud: string[];')
    .replace('startSpan(name: string): Span;', 'startSpan(name: string, root?: boolean): Span;')
    .replace('get isTraced(): boolean;', 'get isTraced(): boolean | null;'));
  const report = compareContracts(pinned, latest);
  assert.match(report, /\+ R2StringChecksums\.crc64: optional string/);
  assert.match(report, /\+ KVNamespaceGetWithMetadataResult\.metadata: Metadata \| undefined/);
  assert.match(report, /\+ DurableObjectAbortOptions\.retryAlarm: boolean/);
  assert.match(report, /\+ AiWebSearchRequest\.byokAlias: string/);
  assert.match(report, /\+ CloudflareAccessContext\.aud: readonly string\[\]/);
  assert.match(report, /\+ Tracing\.startSpan: .*root\?: boolean/);
  assert.match(report, /\+ Span\.isTraced: boolean \| null/);
  assert.doesNotMatch(report, /R2Checksums\.toJSON|KVNamespace\.getWithMetadata|DurableObjectState\.abort|Ai\.websearch/);
});

test('a missing reference type in the candidate is actionable, a broken baseline fails the run', (t) => {
  const broken = candidate(t, reference.replace('interface R2Bucket {', 'interface RenamedBucket {'));
  assert.match(compareContracts(pinned, broken), /TS2304 .*R2Bucket/);
  assert.throws(() => compareContracts(broken, pinned), /TS2304 .*R2Bucket/);
});

test('watch fields unique to one range variant and parameters behind optional handler aliases', (t) => {
  const latest = candidate(t, reference
    .replace('suffix: number;', 'suffix: string;')
    .replace('controller: ScheduledController,', 'controller: ScheduledController | null,')
    .replace('batch: MessageBatch<Message>,', 'batch: MessageBatch<Message> | null,'));
  const report = compareContracts(pinned, latest);
  assert.match(report, /- R2Range: .*offset: number.*suffix: number/);
  assert.match(report, /\+ R2Range: .*offset: number.*suffix: string/);
  assert.match(report, /\+ ExportedHandler.scheduled: optional .*controller: ScheduledController \| null/);
  assert.match(report, /\+ ExportedHandler.queue: optional .*batch: MessageBatch<QueueHandlerMessage> \| null/);
  assert.doesNotMatch(report, /ExportedHandler.fetch/);
});

test('distinguish nullable handler properties from nullable return types and preserve overloads', (t) => {
  const latest = candidate(t, reference
    .replace('scheduled?: ExportedHandlerScheduledHandler<Env, Props>;',
      'scheduled?: ExportedHandlerScheduledHandler<Env, Props> | null;')
    .replace('interface ExportedHandler<', `
      interface ExportedHandlerExtras {
        (value: string): null;
        (value: number): void;
      }
      interface ExportedHandler<`)
    .replace('queue?: ExportedHandlerQueueHandler<Env, QueueHandlerMessage, Props>;',
      'queue: ExportedHandlerExtras | undefined;'));
  const report = compareContracts(pinned, latest);
  assert.match(report, /- ExportedHandler\.scheduled: optional .*controller: ScheduledController.*\} \| undefined$/m);
  assert.match(report, /\+ ExportedHandler\.scheduled: optional .*controller: ScheduledController.*\} \| null \| undefined$/m);
  assert.match(report, /\+ ExportedHandler\.queue \(overload 1\): \{ \(value: string\): null \} \| undefined/);
  assert.match(report, /\+ ExportedHandler\.queue \(overload 2\): \{ \(value: number\): void \} \| undefined/);
});

test('missing entry point is reported for a candidate and fatal for the baseline', (t) => {
  const missing = candidate(t);
  const message = /Missing @cloudflare\/workers-types\/index\.d\.ts/;
  assert.match(compareContracts(pinned, missing), message);
  assert.throws(() => compareContracts(missing, pinned), message);
});

test('nested declaration diagnostics stay identical across temporary directories', (t) => {
  const entry = '/// <reference path="./types/service.d.ts" />\n' + reference;
  const run = () => compareContracts(pinned, candidate(t, entry, 'interface Broken { value: ; }'));
  const report = run();
  assert.match(report, /@cloudflare\/workers-types\/types\/service\.d\.ts:1:\d+ TS/);
  assert.doesNotMatch(report, /contract-test-/);
  assert.equal(report, run());
});

test('direct invocation validates arguments without a registry request', () => {
  const result = spawnSync(process.execPath, ['scripts/check-cloudflare-upstream.mjs', 'one', 'two'],
    { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Usage: pnpm check:cloudflare-upstream/);
});

test('Windows invokes npm.cmd with the same fixed install arguments and a relative prefix', () => {
  const [npm, args] = installCommand('linux');
  assert.equal(npm, 'npm');
  assert.deepEqual(args.slice(0, 3), ['install', '--prefix', '.']);
  assert.ok(args.includes('--ignore-scripts'));
  assert.deepEqual(installCommand('win32'), ['cmd.exe', ['/d', '/s', '/c', 'npm.cmd ' + args.join(' ')]]);
});
