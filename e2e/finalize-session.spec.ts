import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { authedContext, trpcError, trpcMutation, trpcQuery, trpcResult, users } from './helpers';
import { loginWithQaZeroCounter } from './passkey-auth';
import { newQaProofContext, qaGuestMutation } from './browser-proof-api';
import { browserGuestIdentity, guestBrowserMutation } from './guest-browser-api.mjs';

test.use({ viewport: { width: 320, height: 760 }, isMobile: true, hasTouch: true });
test.setTimeout(120_000);

async function setup(name: string, prices: number[], bob = false) {
  const ctx = await authedContext(users.alice.email);
  const guest = await newQaProofContext();
  try {
    const total = prices.reduce((a, b) => a + b, 0);
    const created = await trpcMutation(ctx, 'guest.createClaimSession', {
      receiptData: { merchantName: name, subtotal: total, tax: 0, tip: 0, total, currency: 'RUB' },
      items: prices.map((price, i) => ({ name: 'Блюдо ' + (i + 1), quantity: 1, unitPrice: price, totalPrice: price })),
      people: bob ? ['Alice', 'Bob'] : ['Alice'],
      creatorName: 'Alice',
      paidByName: 'Alice',
      joinCreator: true,
    });
    expect(created.status()).toBe(200);
    const { shareToken: token, creator } = (await created.json()).result.data.json as {
      shareToken: string;
      creator: { personId: string };
    };
    async function claim(indices: number[]) {
      const result = await trpcMutation(ctx, 'guest.claimItems', {
        token,
        personId: creator.personId,
        claimedItemIndices: indices,
      });
      expect(result.status()).toBe(200);
    }
    const state = () => trpcQuery(ctx, 'guest.getSession', { token }).then(trpcResult);
    const finish = () => trpcMutation(ctx, 'guest.finalizeSession', { token });
    async function approve() {
      expect((await trpcMutation(ctx, 'guest.confirmSessionParts', { token })).status()).toBe(200);
    }
    async function open(page: Page) {
      await loginWithQaZeroCounter(page, users.alice.email);
      await page.goto('/split/' + token + '/claim');
      const identity = await browserGuestIdentity(page, token);
      expect(identity.name).toBe('Alice');
      await expect(page.getByTestId('claim-item-0')).toBeVisible();
      if ((await page.getByTestId('claim-tab-items').getAttribute('aria-selected')) !== 'true')
        await page.getByTestId('claim-tab-items').click();
    }
    async function joinBob() {
      const result = await qaGuestMutation(guest, 'guest.joinSession', { token, name: 'Bob', joinKey: randomUUID() });
      expect(result.status()).toBe(200);
      const person = (await result.json()).result.data.json as { personId: string; personToken: string };
      expect(
        (
          await qaGuestMutation(
            guest,
            'guest.claimItems',
            {
              token,
              ...person,
              claimedItemIndices: [1],
            },
            person.personToken,
          )
        ).status(),
      ).toBe(200);
      return person;
    }
    return {
      ctx,
      guest,
      token,
      creator,
      state,
      claim,
      approve,
      finish,
      open,
      joinBob,
      close: async () => {
        await ctx.dispose();
        await guest.dispose();
      },
    };
  } catch (error) {
    await ctx.dispose();
    await guest.dispose();
    throw error;
  }
}

async function ownTip(
  ctx: APIRequestContext,
  token: string,
  person: { personId: string; personToken: string },
  tipCents: number,
) {
  const response = await qaGuestMutation(
    ctx,
    'guest.setPersonalTip',
    { token, ...person, tipCents },
    person.personToken,
  );
  expect(response.status()).toBe(200);
}

test.describe('Finalize claim session', () => {
  test('finalize button appears after claims are saved', async ({ page }) => {
    const f = await setup('Finalize Test Cafe', [1000, 1000]);
    try {
      await f.claim([0, 1]);
      await f.open(page);
      const button = page.getByTestId('finalize-btn');
      await expect(button).toBeVisible();
      await button.scrollIntoViewIfNeeded();
      expect((await f.state()).assignments).toHaveLength(2);
    } finally {
      await f.close();
    }
  });

  test('finalize button hidden before a dish is claimed', async ({ page }) => {
    const f = await setup('Unsaved Test', [1100]);
    try {
      await f.open(page);
      await expect(page.getByTestId('finalize-btn')).toHaveCount(0);
      await expect(page.getByTestId('save-claims-btn')).toHaveCount(0);
      await page.getByTestId('dish-person-0-0').click();
      await expect(page.getByTestId('dish-person-0-0')).toHaveAttribute('aria-pressed', 'true');
      await expect(page.getByTestId('finalize-btn')).toBeVisible();
    } finally {
      await f.close();
    }
  });

  test('full finalize flow: claim items, save, finalize, see summary', async ({ page }) => {
    // The old 300 tax is included proportionally in the dish prices;
    // 400 shared tips become 200 personal tips for each participant.
    const f = await setup('Full Flow Bistro', [1650, 1650], true);
    try {
      const bob = await f.joinBob();
      await ownTip(f.guest, f.token, bob, 200);
      await f.open(page);
      await page.getByTestId('dish-person-0-0').click();
      await expect(page.getByTestId('dish-person-0-0')).toHaveAttribute('aria-pressed', 'true');
      await expect(page.getByTestId('save-claims-btn')).toHaveCount(0);
      // Use the real UI mutation so the displayed finalization revision is
      // refreshed by the normal success handler, rather than a stale snapshot.
      await page.getByTestId('personal-tip-input').fill('2,00');
      const saved = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/trpc/guest.setPersonalTip');
      await page.getByTestId('personal-tip-save').click();
      expect((await saved).status()).toBe(200);
      await expect(page.getByTestId('personal-tip-save')).toBeDisabled();
      await expect.poll(async () => (await f.state()).people[0].tipCents).toBe(200);
      // A fresh live receipt snapshot must include both tips before opening
      // the confirmation. The test still verifies the actual UI finalization.
      await page.reload({ waitUntil: 'domcontentloaded' });
      await browserGuestIdentity(page, f.token);
      await expect(page.getByTestId('personal-tip-input')).toHaveValue(/2[.,]00/);
      await expect(page.getByTestId('preview-person-name-0')).toBeVisible();
      const finalize = page.getByTestId('finalize-btn');
      await expect(finalize).toBeVisible();
      await finalize.click();
      const dialog = page.getByRole('alertdialog');
      await expect(dialog).toContainText('После завершения участники не смогут изменять распределение блюд');
      await dialog.getByRole('button', { name: 'Отмена', exact: true }).click();
      await expect(dialog).toBeHidden();
      expect((await f.state()).status).toBe('CLAIMING');
      await finalize.click();
      const completed = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/trpc/guest.finalizeSession');
      await dialog.getByRole('button', { name: 'Завершить', exact: true }).click();
      const response = await completed;
      expect(response.status(), await response.text()).toBe(200);
      await expect(page.getByTestId('finalized-bill-total')).toContainText('37,00');
      await expect(page.getByTestId('finalized-person-name-0')).toContainText('Alice');
      await expect(page.getByTestId('finalized-person-name-1')).toContainText('Bob');
      await expect(page.getByTestId('guest-view-summary-link')).toBeVisible();
      const state = await f.state();
      expect(state.status).toBe('FINALIZED');
      expect(state.summary.map((s: { total: number }) => s.total)).toEqual([1850, 1850]);
    } finally {
      await f.close();
    }
  });

  test('API: finalizeSession calculates correct per-person totals', async ({ page }) => {
    // Original 1200/800 with proportional 200 tax and 300 tips:
    // 1320/880 food and 180/120 personal tips preserve 1500/1000.
    const f = await setup('API Finalize', [1320, 880], true);
    try {
      const bob = await f.joinBob();
      await ownTip(f.guest, f.token, bob, 120);
      await f.claim([0]);
      await f.open(page);
      const identity = await browserGuestIdentity(page, f.token);
      expect(
        (
          await guestBrowserMutation(page, 'guest.setPersonalTip', {
            token: f.token,
            personId: f.creator.personId,
            personToken: identity.personToken,
            tipCents: 180,
          })
        ).status,
      ).toBe(200);
      await f.approve();
      expect((await f.finish()).status()).toBe(200);
      const state = await f.state();
      expect(state.status).toBe('FINALIZED');
      expect(state.summary).toHaveLength(2);
      expect(state.summary.reduce((sum: number, entry: { total: number }) => sum + entry.total, 0)).toBe(2500);
      expect(state.summary.find((s: { name: string }) => s.name === 'Alice').total).toBe(1500);
      expect(state.summary.find((s: { name: string }) => s.name === 'Bob').total).toBe(1000);
    } finally {
      await f.close();
    }
  });

  test('API: finalizeSession refuses while an item has nobody, then finalizes once it does (#237)', async () => {
    const f = await setup('Unclaimed Item', [1200, 800]);
    try {
      await f.claim([0]);
      const refused = await f.finish();
      expect(refused.status()).toBe(412);
      const error = await trpcError(refused);
      expect(error?.data?.code).toBe('PRECONDITION_FAILED');
      expect(error?.data?.messageKey).toBe('itemsUnassigned');
      expect((await f.state()).status).toBe('CLAIMING');
      await f.claim([0, 1]);
      const unapproved = await f.finish();
      expect(unapproved.status()).toBe(412);
      expect((await trpcError(unapproved))?.data?.messageKey).toBe('receiptPartsConfirmationRequired');
      await f.approve();
      expect((await f.finish()).status()).toBe(200);
      expect((await f.state()).status).toBe('FINALIZED');
    } finally {
      await f.close();
    }
  });
});
