import { test, expect, type APIRequestContext } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { authedContext, trpcMutation, trpcQuery, trpcResult, trpcError, users } from './helpers';
import { newQaProofContext, qaGuestMutation } from './browser-proof-api';

test.describe('claim-session rate limits', () => {
  async function newSession(owner: APIRequestContext, names: string[], itemCount: number) {
    const createRes = await trpcMutation(owner, 'guest.createClaimSession', {
      receiptData: {
        merchantName: 'Claim Limit',
        subtotal: itemCount * 100,
        tax: 0,
        tip: 0,
        total: itemCount * 100,
        currency: 'RUB',
      },
      items: Array.from({ length: itemCount }, (_, i) => ({
        name: 'Dish ' + i,
        quantity: 1,
        unitPrice: 100,
        totalPrice: 100,
      })),
      people: ['Host', ...names],
      creatorName: 'Host',
      paidByName: 'Host',
    });
    expect(createRes.ok(), await createRes.text()).toBe(true);
    return (await createRes.json()).result.data.json.shareToken as string;
  }

  async function join(ctx: APIRequestContext, token: string, name: string) {
    const result = await qaGuestMutation(ctx, 'guest.joinSession', { token, name, joinKey: randomUUID() });
    expect(result.status()).toBe(200);
    const joined = (await result.json()).result.data.json as { personId: string; personToken: string; name: string };
    expect(joined.name).toBe(name);
    expect(joined.personToken).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i);
    return joined;
  }

  function save(
    ctx: APIRequestContext,
    token: string,
    person: { personId: string; personToken: string },
    items: number[],
  ) {
    return qaGuestMutation(
      ctx,
      'guest.claimItems',
      { token, personId: person.personId, personToken: person.personToken, claimedItemIndices: items },
      person.personToken,
    );
  }

  test('lets eleven people save their claims in the same minute', async () => {
    const owner = await authedContext(users.alice.email);
    const guests: APIRequestContext[] = [];
    try {
      const names = Array.from({ length: 11 }, (_, i) => 'Person ' + i);
      const token = await newSession(owner, names, 11);
      const started = Date.now();
      const ids = [];
      for (const [i, name] of names.entries()) {
        const ctx = await newQaProofContext();
        guests.push(ctx);
        const person = await join(ctx, token, name);
        ids.push(person.personId);
        expect((await save(ctx, token, person, [i])).status()).toBe(200);
      }
      expect(Date.now() - started).toBeLessThan(60_000);
      const stored = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
      for (const [i, id] of ids.entries()) {
        expect(stored.assignments.find((a: { itemIndex: number }) => a.itemIndex === i).partsByPersonId).toEqual({
          [id]: 1,
        });
      }
    } finally {
      await Promise.all(guests.map((g) => g.dispose()));
      await owner.dispose();
    }
  });

  test("refuses a person's 31st save in a minute but still lets someone else save", async () => {
    const owner = await authedContext(users.alice.email);
    const first = await newQaProofContext();
    const second = await newQaProofContext();
    const another = await newQaProofContext();
    try {
      const token = await newSession(owner, ['Alice', 'Bob'], 2);
      const alice = await join(first, token, 'Alice');
      const bob = await join(another, token, 'Bob');
      // A separate physical key obtains its own logical session through the
      // legitimate personal-link exchange, without copying Alice's selector.
      const link = await qaGuestMutation(
        first,
        'guest.getOwnGuestPersonalLink',
        { token, personToken: alice.personToken },
        alice.personToken,
      );
      expect(link.status()).toBe(200);
      const linkSecret = (await link.json()).result.data.json.linkSecret as string;
      expect(linkSecret).toHaveLength(43);
      const exchange = await second.post('/api/guest/session/exchange', { data: { token, linkSecret } });
      expect(exchange.status()).toBe(200);
      const restored = (await exchange.json()) as { personId: string; sessionId: string };
      expect(restored.personId).toBe(alice.personId);
      expect(restored.sessionId === alice.personToken).toBe(false);
      const otherAlice = { personId: restored.personId, personToken: restored.sessionId };
      const started = Date.now();
      for (let i = 0; i < 30; i++) {
        const response =
          i % 2 === 0 ? await save(first, token, alice, [0]) : await save(second, token, otherAlice, [1]);
        expect(response.status(), 'save ' + (i + 1)).toBe(200);
      }
      const refused = await save(first, token, alice, [0]);
      expect(refused.status()).toBe(429);
      expect((await trpcError(refused))?.data?.code).toBe('TOO_MANY_REQUESTS');
      expect((await save(second, token, otherAlice, [0])).status()).toBe(429);
      expect((await save(another, token, bob, [1])).status()).toBe(200);
      expect(Date.now() - started).toBeLessThan(60_000);
      const stored = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
      expect(stored.assignments).toHaveLength(1);
      expect(stored.assignments[0].itemIndex).toBe(1);
      expect(stored.assignments[0].partsByPersonId).toEqual({ [alice.personId]: 1, [bob.personId]: 1 });
    } finally {
      await Promise.all([owner.dispose(), first.dispose(), second.dispose(), another.dispose()]);
    }
  });

  test('keeps answering reads past the old limit of 120 a minute', async () => {
    const owner = await authedContext(users.alice.email);
    const guest = await newQaProofContext();
    try {
      const token = await newSession(owner, ['Alice'], 1);
      const started = Date.now();
      for (let i = 0; i < 140; i++) {
        const res = await trpcQuery(guest, 'guest.getSession', { token });
        expect(res.status(), 'read ' + (i + 1)).toBe(200);
      }
      expect(Date.now() - started).toBeLessThan(60_000);
    } finally {
      await guest.dispose();
      await owner.dispose();
    }
  });
});
