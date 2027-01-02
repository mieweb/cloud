import type { createFsBucket } from '@mieweb/cloud-adapters';

declare const bucket: ReturnType<typeof createFsBucket>;
const written = await bucket.put('key', 'value', { customMetadata: { owner: 'alice' } });
written.size;
const empty = await bucket.put('key', 'value', { onlyIf: {} });
empty.size;
const inactive = await bucket.put('key', 'value', { onlyIf: { etagDoesNotMatch: undefined } });
inactive.size;
const created = await bucket.put('key', 'value', { onlyIf: { etagDoesNotMatch: '*' } });
// @ts-expect-error A failed precondition returns null.
created.size;
bucket.put('key', 'value', { onlyIf: { etagDoesNotMatch: '*', etagMatches: undefined } });
const byHeader = await bucket.put('key', 'value', { onlyIf: new Headers({ 'If-None-Match': '*' }) });
// @ts-expect-error A header can carry an active precondition.
byHeader.size;

// @ts-expect-error Only a wildcard If-None-Match can be enforced.
bucket.put('key', 'value', { onlyIf: { etagDoesNotMatch: 'v1' } });
// @ts-expect-error The filesystem driver cannot compare ETags.
bucket.put('key', 'value', { onlyIf: { etagMatches: 'v1' } });
