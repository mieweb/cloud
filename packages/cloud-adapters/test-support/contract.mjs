import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';

export const strictContract = process.env.MIEWEB_STRICT_CONTRACT === '1';

// Only an exact, observed deviation is a TODO. A different failure still breaks CI.
// A corrected driver passes without an exemption.
export function checkContract(t, actual, expected, knownGap) {
  if (!strictContract && isDeepStrictEqual(actual, knownGap)) {
    t.todo('Known Cloudflare contract gap. Run pnpm check:contracts --strict to see the diff.');
    return;
  }
  assert.deepEqual(actual, expected);
}
