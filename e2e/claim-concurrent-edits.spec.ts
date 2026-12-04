import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { authedContext, trpcMutation, trpcQuery, trpcResult, users } from './helpers';
import { guestBrowserMutation, joinBrowserGuest } from './guest-browser-api.mjs';

const ITEMS = ['Tea', 'Cake', 'Pie'];

type Session = {
  people: { name: string }[];
  assignments: { itemIndex: number; personIndices: number[] }[];
};

async function claimsOf(ctx: APIRequestContext, shareToken: string, name: string) {
  const session: Session = await trpcResult(await trpcQuery(ctx, 'guest.getSession', { token: shareToken }));
  const index = session.people.findIndex((p) => p.name === name);
  return session.assignments
    .filter((a) => a.personIndices.includes(index))
    .map((a) => ITEMS[a.itemIndex]!)
    .sort();
}

async function createSession(ctx: APIRequestContext) {
  const created = await trpcMutation(ctx, 'guest.createClaimSession', {
    receiptData: {
      merchantName: 'Concurrent item allocation',
      subtotal: 3000,
      tax: 0,
      tip: 0,
      total: 3000,
      currency: 'RUB',
    },
    items: ITEMS.map((name) => ({ name, quantity: 1, unitPrice: 1000, totalPrice: 1000 })),
    people: ['Host', 'Ann', 'Cat'],
    creatorName: 'Host',
    paidByName: 'Host',
  });
  expect(created.ok(), await created.text()).toBe(true);
  return (await created.json()).result.data.json.shareToken as string;
}

async function joinParticipant(page: Page, ctx: APIRequestContext, token: string, name: string) {
  const identity = await joinBrowserGuest(page, token, name);
  const state = await trpcResult(await trpcQuery(ctx, 'guest.getSession', { token }));
  const person = (state.people as { id: string; name: string }[]).find((p) => p.name === name);
  expect(person).toBeDefined();
  return { personId: person!.id, personToken: identity.personToken };
}

test.describe('TASK-BILLOK-003: atomic per-dish allocations across devices', () => {
  test("two real phones assign different dishes without losing each other's saved choices", async ({ browser }) => {
    const ctx = await authedContext(users.alice.email);
    const token = await createSession(ctx);
    const annBrowser = await browser.newContext({
      viewport: { width: 320, height: 720 },
      isMobile: true,
      hasTouch: true,
    });
    const catBrowser = await browser.newContext({
      viewport: { width: 360, height: 720 },
      isMobile: true,
      hasTouch: true,
    });
    try {
      const annPage = await annBrowser.newPage();
      const catPage = await catBrowser.newPage();
      await joinBrowserGuest(annPage, token, 'Ann');
      await joinBrowserGuest(catPage, token, 'Cat');
      await expect(annPage.getByTestId('dish-person-0-1')).toBeVisible({ timeout: 15_000 });
      await expect(catPage.getByTestId('dish-person-2-2')).toBeVisible({ timeout: 15_000 });
      await Promise.all([
        annPage.getByTestId('dish-person-0-1').click(),
        catPage.getByTestId('dish-person-2-2').click(),
      ]);
      await expect(annPage.getByTestId('dish-person-2-2')).toHaveAttribute('aria-pressed', 'true', { timeout: 15_000 });
      await expect(catPage.getByTestId('dish-person-0-1')).toHaveAttribute('aria-pressed', 'true', { timeout: 15_000 });
      await expect.poll(() => claimsOf(ctx, token, 'Ann')).toEqual(['Tea']);
      await expect.poll(() => claimsOf(ctx, token, 'Cat')).toEqual(['Pie']);

      await catPage.getByTestId('dish-person-2-2').click();
      await expect(annPage.getByTestId('dish-person-2-2')).toHaveAttribute('aria-pressed', 'false', {
        timeout: 15_000,
      });
      expect(await claimsOf(ctx, token, 'Ann')).toEqual(['Tea']);
      expect(await claimsOf(ctx, token, 'Cat')).toEqual([]);
      await expect(annPage.getByTestId('save-claims-btn')).toHaveCount(0);
    } finally {
      await annBrowser.close();
      await catBrowser.close();
      await ctx.dispose();
    }
  });

  test('two copies of the same absolute SET use one idempotency key and cannot overwrite later edits', async ({
    page,
  }) => {
    const ctx = await authedContext(users.alice.email);
    try {
      const token = await createSession(ctx);
      const ann = await joinParticipant(page, ctx, token, 'Ann');
      const key = randomUUID();
      const write = (parts: number, requestKey: string) =>
        guestBrowserMutation(page, 'guest.setReceiptItemParts', {
          token,
          personToken: ann.personToken,
          itemIndex: 0,
          changes: [{ personId: ann.personId, parts }],
          requestKey,
        });
      const same = await Promise.all([write(2, key), write(2, key)]);
      for (const response of same) expect(response.status).toBe(200);
      const conflict = await write(3, key);
      expect(conflict.status).toBe(409);
      const later = await write(1, randomUUID());
      expect(later.status).toBe(200);
      const replay = await write(2, key);
      expect(replay.status).toBe(200);
      const session = await trpcResult(await trpcQuery(ctx, 'guest.getSession', { token }));
      expect(session.assignments[0].partsByPersonId[ann.personId]).toBe(1);
    } finally {
      await ctx.dispose();
    }
  });

  test('a personal token cannot change the allocations of another person', async ({ page, browser }) => {
    const ctx = await authedContext(users.alice.email);
    const other = await browser.newContext();
    try {
      const token = await createSession(ctx);
      const ann = await joinParticipant(page, ctx, token, 'Ann');
      const cat = await joinParticipant(await other.newPage(), ctx, token, 'Cat');
      const denied = await guestBrowserMutation(page, 'guest.setReceiptItemParts', {
        token,
        personToken: ann.personToken,
        itemIndex: 0,
        changes: [{ personId: cat.personId, parts: 3 }],
        requestKey: randomUUID(),
      });
      expect(denied.status).toBe(403);
      expect(denied.body.error.json.data.code).toBe('FORBIDDEN');
      const copied = await guestBrowserMutation(page, 'guest.setReceiptItemParts', {
        token,
        personToken: cat.personToken,
        itemIndex: 0,
        changes: [{ personId: cat.personId, parts: 3 }],
        requestKey: randomUUID(),
      });
      expect(copied.status).toBe(403);
      expect(await claimsOf(ctx, token, 'Cat')).toEqual([]);
    } finally {
      await other.close();
      await ctx.dispose();
    }
  });
});

test.describe('guest.claimItems save keys (#238)', () => {
  test('a save sent again with its key is not applied again, and both of two copies sent at once answer saved', async ({
    page,
    browser,
  }) => {
    const ctx = await authedContext(users.alice.email);
    const other = await browser.newContext();
    try {
      const shareToken = await createSession(ctx);
      const annPage = await other.newPage();
      const ann = await joinParticipant(annPage, ctx, shareToken, 'Ann');
      const cat = await joinParticipant(page, ctx, shareToken, 'Cat');
      const forbidden = await guestBrowserMutation(annPage, 'guest.claimItems', {
        token: shareToken,
        personId: cat.personId,
        personToken: ann.personToken,
        addItemIndices: [2],
        saveKey: randomUUID(),
      });
      expect(forbidden.status).toBe(403);
      const forCat = (saveKey: string, changes: Record<string, number[]>) =>
        guestBrowserMutation(page, 'guest.claimItems', {
          token: shareToken,
          personId: cat.personId,
          personToken: cat.personToken,
          saveKey,
          ...changes,
        });
      const catSaves = async (claimedItemIndices: number[]) => {
        const res = await guestBrowserMutation(page, 'guest.claimItems', {
          token: shareToken,
          personId: cat.personId,
          personToken: cat.personToken,
          claimedItemIndices,
        });
        expect(res.status).toBe(200);
      };

      // Cat's own save is stored; a later edit unclaims the pie, then the original save is replayed.
      const pieKey = '99999999-9999-4999-8999-000000000001';
      expect((await forCat(pieKey, { addItemIndices: [2] })).status).toBe(200);
      await catSaves([]);
      const again = await forCat(pieKey, { addItemIndices: [2] });
      expect(again.status).toBe(200);
      expect(await claimsOf(ctx, shareToken, 'Cat')).toEqual([]);
      // The same key with other changes is refused
      expect((await forCat(pieKey, { addItemIndices: [1] })).status).toBe(409);

      // Two copies of one save at once (a smoke check: they may not overlap, and adding an item
      // twice looks like adding it once): both answer saved, and the key is kept
      const teaKey = '99999999-9999-4999-8999-000000000002';
      const both = await Promise.all([
        forCat(teaKey, { addItemIndices: [0] }),
        forCat(teaKey, { addItemIndices: [0] }),
      ]);
      for (const res of both) expect(res.status).toBe(200);
      expect(await claimsOf(ctx, shareToken, 'Cat')).toEqual(['Tea']);
      // The key was stored: once Cat unclaims the tea, sending it again doesn't bring it back
      await catSaves([]);
      expect((await forCat(teaKey, { addItemIndices: [0] })).status).toBe(200);
      expect(await claimsOf(ctx, shareToken, 'Cat')).toEqual([]);
    } finally {
      await other.close();
      await ctx.dispose();
    }
  });
});
