import { randomUUID } from 'node:crypto';
import { test, expect } from '@playwright/test';
import { authedContext, createUnifiedReceiptFixture, trpcQuery, trpcResult, trpcError } from './helpers';
import { newQaProofContext, qaGuestMutation } from './browser-proof-api';

test.describe('Supported shared-link joins: rate limits without legacy groupSize', () => {
  test('the 11th rejoin is rate limited; another independent guest may still join', async () => {
    const owner = await authedContext('alice@qa.billok.ru');
    const guest = await newQaProofContext();
    const other = await newQaProofContext();
    try {
      const receipt = await createUnifiedReceiptFixture(owner, {
        merchantName: 'Проверка лимита входа',
        guestCount: 2,
        items: [{ name: 'Блюдо', quantity: 1, unitPrice: 100, totalPrice: 100 }],
      });
      const token = receipt.shareToken;
      const session = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
      const slotId = session.people[1].id as string;
      const otherSlotId = session.people[2].id as string;
      const first = await qaGuestMutation(guest, 'guest.joinGuestSlot', {
        token,
        slotId,
        name: 'Алиса',
        joinKey: randomUUID(),
      });
      expect(first.status()).toBe(200);
      const { personToken, personId } = (await first.json()).result.data.json;
      expect(personId).toBe(slotId);
      const started = Date.now();
      let selector = personToken as string;
      const selectors = new Set([selector]);
      for (let i = 0; i < 10; i++) {
        const retry = await qaGuestMutation(
          guest,
          'guest.joinGuestSlot',
          { token, slotId, name: 'Алиса', personToken: selector },
          selector,
        );
        expect(retry.status(), 'rejoin ' + (i + 1)).toBe(200);
        const joined = (await retry.json()).result.data.json;
        expect(joined.personId).toBe(slotId);
        selector = joined.personToken;
        selectors.add(selector);
      }
      const refused = await qaGuestMutation(
        guest,
        'guest.joinGuestSlot',
        { token, slotId, name: 'Алиса', personToken: selector },
        selector,
      );
      expect(refused.status()).toBe(429);
      expect((await trpcError(refused))?.data?.code).toBe('TOO_MANY_REQUESTS');
      // A foreign signing key cannot use even a valid selector to rejoin.
      const copied = await qaGuestMutation(
        other,
        'guest.joinGuestSlot',
        { token, slotId, name: 'Алиса', personToken: selector },
        selector,
      );
      expect(copied.status()).toBe(403);
      const bob = await qaGuestMutation(other, 'guest.joinGuestSlot', {
        token,
        slotId: otherSlotId,
        name: 'Борис',
        joinKey: randomUUID(),
      });
      expect(bob.status()).toBe(200);
      expect((await bob.json()).result.data.json.personId).toBe(otherSlotId);
      expect(Date.now() - started).toBeLessThan(60_000);
      expect(selectors.size).toBeGreaterThan(0);
      const after = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
      expect(after.people.map((p: { id: string }) => p.id)).toEqual(session.people.map((p: { id: string }) => p.id));
    } finally {
      await Promise.all([owner.dispose(), guest.dispose(), other.dispose()]);
    }
  });
});
