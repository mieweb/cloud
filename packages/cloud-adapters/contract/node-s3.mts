// Compile the public adapter as a Node consumer without ambient Workers declarations.
import type { createS3Bucket } from '@mieweb/cloud-adapters/os';

declare const bucket: Awaited<ReturnType<typeof createS3Bucket>>;
bucket.put('key', 'value', { onlyIf: { etagMatches: 'v1' }, sha256: new Uint8Array(32) });
bucket.put('key', 'value', { onlyIf: { etagDoesNotMatch: '*' }, httpMetadata: new Headers() });
bucket.list({ prefix: 'docs/', limit: 2, cursor: 'token' });

// @ts-expect-error An unresolved Workers global would accept a numeric digest.
bucket.put('key', 'value', { sha256: 42 });
// @ts-expect-error The driver only supports create-only If-None-Match.
bucket.put('key', 'value', { onlyIf: { etagDoesNotMatch: 'v1' } });
// @ts-expect-error A PUT cannot combine If-Match with If-None-Match.
bucket.put('key', 'value', { onlyIf: { etagMatches: 'v1', etagDoesNotMatch: '*' } });
// @ts-expect-error Customer encryption keys are unsupported.
bucket.put('key', 'value', { ssecKey: 'key' });
// @ts-expect-error A page size must be numeric.
bucket.list({ limit: '2' });
