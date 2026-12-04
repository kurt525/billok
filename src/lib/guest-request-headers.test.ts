import { randomUUID, randomBytes } from 'node:crypto';
import { describe, it, expect } from 'vitest';
import { guestRequestHeaders } from './guest-request-headers';
describe('guest transport selector', () => {
  it('passes only a UUID selector, never the personal link secret', () => {
    const id = randomUUID();
    expect(guestRequestHeaders({ sessionId: id })).toMatchObject({ 'X-Billok-Guest-Session': id });
    expect(guestRequestHeaders({ personToken: id })).toMatchObject({ 'X-Billok-Guest-Session': id });
    for (const input of [
      null,
      [],
      { personToken: randomBytes(32).toString('base64url') },
      { sessionId: 'invalid' },
      { sessionId: 'invalid', personToken: id },
    ])
      expect(guestRequestHeaders(input)).not.toHaveProperty('X-Billok-Guest-Session');
  });
});
