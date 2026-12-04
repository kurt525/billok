import { describe, it, expect } from 'vitest';
import { makePageTargetStamp, readPageTargetStamp } from './page-target-stamp';
const secret = 'synthetic-internal-target-stamp-secret-for-qa-only';
const origin = 'https://billok.ru';
const now = 1_800_000_000_000;
const data = { origin, method: 'GET', target: '/groups?filter=a%20b&_rsc=x', proof: 'syntheticProof' };
describe('internal SSR target stamp', () => {
  it('preserves the original encoded URL including RSC query without authorizing the session', async () => {
    const stamp = await makePageTargetStamp(secret, data, now);
    expect(await readPageTargetStamp(secret, stamp, data.proof, origin, now)).toEqual(data);
  });
  it('rejects tampering, changed proof, origin, expiry and malformed stamps', async () => {
    const stamp = await makePageTargetStamp(secret, data, now);
    for (const candidate of [stamp + 'a', stamp.replace(/^./u, stamp[0] === 'A' ? 'B' : 'A'), 'forged', ''])
      expect(await readPageTargetStamp(secret, candidate, data.proof, origin, now)).toBeNull();
    expect(await readPageTargetStamp(secret, stamp, 'differentProof', origin, now)).toBeNull();
    expect(await readPageTargetStamp(secret, stamp, data.proof, 'https://other.invalid', now)).toBeNull();
    expect(await readPageTargetStamp(secret, stamp, data.proof, origin, now + 60_001)).toBeNull();
  });
  it('never stamps state-changing or API requests', async () => {
    for (const patch of [
      { method: 'POST' },
      { target: '/api/auth/session' },
      { target: '//other.invalid/' },
      { target: '/a/../groups' },
    ]) {
      await expect(makePageTargetStamp(secret, { ...data, ...patch }, now)).rejects.toThrow();
    }
  });
});
