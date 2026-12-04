import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { trpcMutation, trpcQuery, trpcResult, trpcError, authedContext, users } from './helpers';
import { newQaProofContext, qaGuestMutation } from './browser-proof-api';

async function setup() {
  const owner = await authedContext(users.alice.email);
  const guest = await newQaProofContext();
  try {
    const created = await trpcMutation(owner, 'guest.createClaimSession', {
      receiptData: { merchantName: 'Guard Test', subtotal: 1000, tax: 0, tip: 0, total: 1000, currency: 'RUB' },
      items: [{ name: 'Item', quantity: 1, unitPrice: 1000, totalPrice: 1000 }],
      people: ['Host', 'Alice', 'Bob'],
      creatorName: 'Host',
      paidByName: 'Bob',
    });
    expect(created.status()).toBe(200);
    const token = (await created.json()).result.data.json.shareToken as string;
    const join = await qaGuestMutation(guest, 'guest.joinSession', { token, name: 'Alice', joinKey: randomUUID() });
    expect(join.status()).toBe(200);
    const { personToken, personId } = (await join.json()).result.data.json as { personToken: string; personId: string };
    const mutate = (procedure: string, input: Record<string, unknown>) =>
      qaGuestMutation(guest, 'guest.' + procedure, { token, personToken, ...input }, personToken);
    const finalize = async () => {
      expect((await mutate('claimItems', { personId, claimedItemIndices: [0] })).status()).toBe(200);
      expect((await trpcMutation(owner, 'guest.confirmSessionParts', { token })).status()).toBe(200);
      expect((await trpcMutation(owner, 'guest.finalizeSession', { token })).status()).toBe(200);
      expect((await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }))).status).toBe('FINALIZED');
    };
    const expire = async () => {
      expect((await trpcMutation(owner, 'guest.expireSession', { token })).status()).toBe(200);
    };
    return {
      owner,
      guest,
      token,
      personId,
      personToken,
      mutate,
      finalize,
      expire,
      close: async () => {
        await guest.dispose();
        await owner.dispose();
      },
    };
  } catch (error) {
    await guest.dispose();
    await owner.dispose();
    throw error;
  }
}

const cases = [
  { proc: 'editPersonName', data: (personId: string) => ({ targetId: personId, newName: 'Carol' }) },
  { proc: 'removePerson', data: (personId: string) => ({ targetId: personId }) },
  { proc: 'splitClaimItem', data: () => ({ itemIndex: 0, splitQuantity: 1 }) },
];
test.describe('Session mutation guards — finalized', () => {
  for (const { proc, data } of cases) {
    test(proc + ' rejects finalized sessions', async () => {
      const f = await setup();
      try {
        await f.finalize();
        const before = await trpcResult(await trpcQuery(f.owner, 'guest.getSession', { token: f.token }));
        const response = await f.mutate(proc, data(f.personId));
        expect(response.status()).toBe(400);
        expect((await trpcError(response))?.data?.code).toBe('BAD_REQUEST');
        const after = await trpcResult(await trpcQuery(f.owner, 'guest.getSession', { token: f.token }));
        for (const key of ['people', 'items', 'assignments', 'summary']) expect(after[key]).toEqual(before[key]);
      } finally {
        await f.close();
      }
    });
  }
});
test.describe('Session mutation guards — expired', () => {
  for (const { proc, data } of [
    ...cases,
    { proc: 'claimItems', data: (personId: string) => ({ personId, claimedItemIndices: [0] }) },
  ]) {
    test(proc + ' rejects expired sessions', async () => {
      const f = await setup();
      try {
        await f.expire();
        const response = await f.mutate(proc, data(f.personId));
        expect(response.status()).toBe(404);
        expect((await trpcError(response))?.data?.code).toBe('NOT_FOUND');
      } finally {
        await f.close();
      }
    });
  }
  test('joinSession rejects expired sessions', async () => {
    const f = await setup();
    try {
      await f.expire();
      const response = await qaGuestMutation(f.guest, 'guest.joinSession', {
        token: f.token,
        name: 'Carol',
        joinKey: randomUUID(),
      });
      expect(response.status()).toBe(404);
      expect((await trpcError(response))?.data?.code).toBe('NOT_FOUND');
    } finally {
      await f.close();
    }
  });
  test('finalizeSession rejects expired sessions', async () => {
    const f = await setup();
    try {
      await f.expire();
      const response = await trpcMutation(f.owner, 'guest.finalizeSession', { token: f.token });
      expect(response.status()).toBe(404);
      expect((await trpcError(response))?.data?.code).toBe('NOT_FOUND');
      const anonymous = await f.mutate('finalizeSession', { personId: f.personId });
      expect(anonymous.status()).toBe(401);
    } finally {
      await f.close();
    }
  });
  test('getSession rejects expired sessions', async () => {
    const f = await setup();
    try {
      await f.expire();
      const response = await trpcQuery(f.guest, 'guest.getSession', { token: f.token });
      expect(response.status()).toBe(404);
      expect((await trpcError(response))?.data?.code).toBe('NOT_FOUND');
      const restored = await f.mutate('resumeSession', {});
      expect(restored.status()).toBe(404);
    } finally {
      await f.close();
    }
  });
});
