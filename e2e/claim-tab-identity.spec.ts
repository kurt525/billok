import { test, expect, type Page, type Route, type BrowserContext } from '@playwright/test';
import { authedContext, trpcMutation, trpcQuery, trpcResult, users } from './helpers';
import { browserGuestIdentity, guestBrowserMutation, joinBrowserGuest } from './guest-browser-api.mjs';
import { claimStorageKey } from '../src/lib/guest-session';

test.setTimeout(120_000);

// Issue #213: tabs of one browser share the stored claim identity. A join, or an accepted
// personal link, whose answer comes back after another tab became someone else must not replace
// that tab's person in storage (the later answer used to win, not the later action).

async function createSession(merchantName: string) {
  const ctx = await authedContext(users.alice.email);
  const createRes = await trpcMutation(ctx, 'guest.createClaimSession', {
    receiptData: { merchantName, subtotal: 2000, tax: 0, tip: 0, total: 2000, currency: 'RUB' },
    items: [
      { name: 'Tea', quantity: 1, unitPrice: 1000, totalPrice: 1000 },
      { name: 'Cake', quantity: 1, unitPrice: 1000, totalPrice: 1000 },
    ],
    people: ['Ann', 'Alice', 'Bob'],
    creatorName: 'Ann',
    paidByName: 'Ann',
  });
  expect(createRes.ok(), await createRes.text()).toBe(true);
  const shareToken: string = (await createRes.json()).result.data.json.shareToken;
  return { ctx, shareToken };
}

/**
 * Hold the page's next call to a guest procedure: the request reaches the server, but its answer
 * is handed to the page only once `release` is called. `answered` settles once the server has
 * answered.
 */
async function holdNextAnswer(context: BrowserContext, procedure: string) {
  let release = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  let serverAnswered = () => {};
  const answered = new Promise<void>((resolve) => (serverAnswered = resolve));
  // The actual signed network request is issued by the Service Worker for tRPC.
  await context.route(
    (url) => url.pathname.includes(procedure),
    async (route: Route) => {
      const response = await route.fetch({ maxRedirects: 0 });
      expect(response.status()).toBe(200);
      serverAnswered();
      await released;
      // The page may have closed by now
      await route.fulfill({ response }).catch(() => {});
    },
    { times: 1 },
  );
  return { answered, release };
}

async function storedToken(page: Page, shareToken: string): Promise<string | undefined> {
  const raw = await page.evaluate((key) => window.localStorage.getItem(key), claimStorageKey(shareToken));
  return raw ? (JSON.parse(raw) as { personToken: string }).personToken : undefined;
}

async function joinAs(page: Page, name: string) {
  await page.getByTestId('claim-name-input').fill(name);
  await page.getByTestId('claim-join-btn').click();
}

async function assertPerson(page: Page, shareToken: string, index: number, name: string) {
  const identity = await browserGuestIdentity(page, shareToken);
  expect(identity.name).toBe(name);
  await page.bringToFront();
  const people = page.getByTestId('claim-tab-people');
  await expect(people).toBeVisible();
  await expect
    .poll(async () => {
      if ((await people.getAttribute('aria-selected')) !== 'true') await people.click();
      return page.getByTestId('claim-people-panel').isVisible();
    })
    .toBe(true);
  await expect(page.getByTestId('guest-display-name-' + index)).toHaveText(name + ' (вы)');
  await expect(page.getByTestId('guest-display-name-' + index)).toBeVisible();
  return identity;
}

test.describe('claim page identity across tabs (#213)', () => {
  test("a join answered after another tab joined keeps that tab's person", async ({ browser }) => {
    const { ctx, shareToken } = await createSession('Two Tabs Diner');
    const browserCtx = await browser.newContext();
    const tabA = await browserCtx.newPage();
    const tabB = await browserCtx.newPage();
    let release: () => void = () => {};
    try {
      await tabA.goto(`/split/${shareToken}/claim`);
      await tabB.goto(`/split/${shareToken}/claim`);
      await expect(tabA.getByTestId('claim-join-form')).toBeVisible({ timeout: 15000 });
      await expect(tabB.getByTestId('claim-join-form')).toBeVisible({ timeout: 15000 });

      // Tab A joins as Alice; the server creates her, but tab A doesn't hear back yet
      const aliceJoin = await holdNextAnswer(browserCtx, 'guest.joinSession');
      release = aliceJoin.release;
      await tabA.bringToFront();
      await joinAs(tabA, 'Alice');
      await aliceJoin.answered;

      // Meanwhile tab B joins as Bob
      await tabB.bringToFront();
      await joinAs(tabB, 'Bob');
      await assertPerson(tabB, shareToken, 2, 'Bob');
      const bobsToken = await storedToken(tabB, shareToken);
      expect(bobsToken).toMatch(/^[0-9a-f-]{36}$/);

      // Tab A's answer arrives: it keeps Bob and continues as him, instead of storing Alice
      await tabA.bringToFront();
      aliceJoin.release();
      await expect(tabA.getByText('Продолжение от имени Bob')).toBeVisible({ timeout: 15000 });
      await assertPerson(tabA, shareToken, 2, 'Bob');
      expect(await storedToken(tabA, shareToken)).toBe(bobsToken);

      // After a reload this browser is still Bob
      await tabA.bringToFront();
      await tabA.reload({ waitUntil: 'domcontentloaded' });
      await assertPerson(tabA, shareToken, 2, 'Bob');
      expect(await storedToken(tabA, shareToken)).toBe(bobsToken);
    } finally {
      release();
      await browserCtx.close();
      await ctx.dispose();
    }
  });

  test('accepting a personal link answered after another tab joined asks again', async ({ browser }) => {
    const { ctx, shareToken } = await createSession('Two Tabs Link Bar');
    const original = await browser.newContext();
    const originalPage = await original.newPage();
    const alice = await joinBrowserGuest(originalPage, shareToken, 'Alice');
    const link = await guestBrowserMutation(originalPage, 'guest.getOwnGuestPersonalLink', {
      token: shareToken,
      personToken: alice.personToken,
    });
    expect(link.status).toBe(200);
    const secret = link.body.result.data.json.linkSecret as string;
    expect(secret).toHaveLength(43);
    await original.close();
    const browserCtx = await browser.newContext();
    const tabA = await browserCtx.newPage();
    const tabB = await browserCtx.newPage();
    let release: () => void = () => {};
    try {
      await tabA.goto(`/split/${shareToken}/claim#me=${secret}`);
      await expect(tabA.getByTestId('personal-link-offer')).toContainText('Alice', {
        timeout: 15000,
      });
      // Nobody is stored yet, so the card doesn't say it replaces anyone
      await expect(tabA.getByTestId('personal-link-offer-replaces')).toHaveCount(0);
      await tabB.goto(`/split/${shareToken}/claim`);
      await expect(tabB.getByTestId('claim-join-form')).toBeVisible({ timeout: 15000 });

      // Tab A accepts Alice's link; the lookup's answer is held
      const accept = await holdNextAnswer(browserCtx, '/api/guest/session/exchange');
      release = accept.release;
      await tabA.bringToFront();
      await tabA.getByTestId('personal-link-accept').click();
      await accept.answered;

      // Meanwhile tab B joins as Bob
      await tabB.bringToFront();
      await joinAs(tabB, 'Bob');
      await assertPerson(tabB, shareToken, 2, 'Bob');
      const bobsToken = await storedToken(tabB, shareToken);

      // The accept's answer arrives: tab A asks again, now saying continuing replaces Bob
      await tabA.bringToFront();
      accept.release();
      await expect(tabA.getByTestId('personal-link-offer-replaces')).toContainText(
        'Сейчас на этом устройстве вы участвуете в чеке как Bob',
        { timeout: 15000 },
      );
      expect(await storedToken(tabA, shareToken)).toBe(bobsToken);

      // Accepting again, knowing that, switches this browser to Alice
      await tabA.bringToFront();
      await tabA.getByTestId('personal-link-accept').click();
      await assertPerson(tabA, shareToken, 1, 'Alice');
      const recovered = await browserGuestIdentity(tabA, shareToken);
      expect(recovered.name).toBe('Alice');
      expect(recovered.personToken).not.toBe(alice.personToken);
      expect(recovered.personToken).not.toBe(bobsToken);
      const snapshot = await trpcResult(await trpcQuery(ctx, 'guest.getSession', { token: shareToken }));
      const resumed = await guestBrowserMutation(tabA, 'guest.resumeSession', {
        token: shareToken,
        personToken: recovered.personToken,
      });
      expect(resumed.status).toBe(200);
      expect(resumed.body.result.data.json.personId).toBe(snapshot.people[1].id);
    } finally {
      release();
      await browserCtx.close();
      await ctx.dispose();
    }
  });
});
