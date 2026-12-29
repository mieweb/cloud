import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';

// Only an exact, observed deviation is a TODO. A different failure still breaks CI.
// All probes run in both modes. A corrected driver passes without an exemption.
export function checkContract(t, actual, expected, knownGap) {
  if (process.env.MIEWEB_STRICT_CONTRACT !== '1' && isDeepStrictEqual(actual, knownGap)) {
    t.todo('Known Cloudflare contract gap. Run pnpm check:contracts --strict to see the diff.');
    return;
  }
  assert.deepEqual(actual, expected);
}
