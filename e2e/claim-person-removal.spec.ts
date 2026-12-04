import { test, expect, type Page, type Browser, type BrowserContext, type APIRequestContext } from '@playwright/test';
import { authedContext, trpcMutation, trpcQuery, trpcResult, users } from './helpers';
import { claimStorageKey } from '../src/lib/guest-session';
import { loginWithQaZeroCounter } from './passkey-auth';
import {
  browserGuestIdentity,
  browserReceiptEvent,
  guestBrowserMutation,
  joinBrowserGuest,
} from './guest-browser-api.mjs';

const ITEMS = ['Tea', 'Cake', 'Pie'];
type Session = {
  people: { id: string; name: string; hasJoined: boolean }[];
  assignments: { itemIndex: number; personIndices: number[] }[];
};
const mobile = { viewport: { width: 320, height: 760 }, isMobile: true, hasTouch: true };
test.use(mobile);
test.setTimeout(150_000);

async function getSession(ctx: APIRequestContext, token: string): Promise<Session> {
  return trpcResult(await trpcQuery(ctx, 'guest.getSession', { token }));
}
function claimsByName(session: Session) {
  return Object.fromEntries(
    session.people.map((person, i) => [
      person.name,
      session.assignments
        .filter((a) => a.personIndices.includes(i))
        .map((a) => ITEMS[a.itemIndex]!)
        .sort(),
    ]),
  );
}

async function setup(browser: Browser, merchantName: string, names: string[], payer: string) {
  const ctx = await authedContext(users.alice.email);
  const devices: BrowserContext[] = [];
  let token: string | undefined;
  async function close() {
    if (token) await trpcMutation(ctx, 'guest.expireSession', { token }).catch(() => undefined);
    await Promise.all(devices.map((d) => d.close()));
    await ctx.dispose();
  }
  async function device() {
    const d = await browser.newContext(mobile);
    devices.push(d);
    return d;
  }
  try {
    const createRes = await trpcMutation(ctx, 'guest.createClaimSession', {
      receiptData: { merchantName, subtotal: 3000, tax: 0, tip: 0, total: 3000, currency: 'RUB' },
      items: ITEMS.map((name) => ({ name, quantity: 1, unitPrice: 1000, totalPrice: 1000 })),
      people: names,
      creatorName: names[0],
      paidByName: payer,
      joinCreator: true,
    });
    expect(createRes.ok(), await createRes.text()).toBe(true);
    const shareToken = (await createRes.json()).result.data.json.shareToken as string;
    token = shareToken;
    const initial = await getSession(ctx, shareToken);
    const id = (name: string) => initial.people.find((p) => p.name === name)!.id;
    const ownerPage = await (await device()).newPage();
    await loginWithQaZeroCounter(ownerPage, users.alice.email);
    await ownerPage.goto('/split/' + shareToken + '/claim');
    const author = await browserGuestIdentity(ownerPage, shareToken);
    async function join(page: Page, name: string) {
      const guest = await joinBrowserGuest(page, shareToken, name);
      expect((await getSession(ctx, shareToken)).people.find((p) => p.id === id(name))).toMatchObject({
        name,
        hasJoined: true,
      });
      return guest;
    }
    async function remove(name: string) {
      const response = await guestBrowserMutation(ownerPage, 'guest.removePerson', {
        token: shareToken,
        personToken: author.personToken,
        targetId: id(name),
      });
      expect(response.status).toBe(200);
    }
    return { ctx, token: shareToken, id, ownerPage, device, join, remove, close };
  } catch (error) {
    await close();
    throw error;
  }
}

async function fourPeople(page: Page, browser: Browser, merchantName: string) {
  const f = await setup(browser, merchantName, ['Ann', 'Bob', 'Cat', 'Dee'], 'Ann');
  try {
    const bobDevice = await f.device();
    await f.join(await bobDevice.newPage(), 'Bob');
    await bobDevice.close();
    const cat = await f.join(page, 'Cat');
    const deeDevice = await f.device();
    const deePage = await deeDevice.newPage();
    const dee = await f.join(deePage, 'Dee');
    const claimed = await guestBrowserMutation(deePage, 'guest.claimItems', {
      token: f.token,
      personId: f.id('Dee'),
      personToken: dee.personToken,
      claimedItemIndices: [1],
    });
    expect(claimed.status).toBe(200);
    await deeDevice.close();
    await page.bringToFront();
    await expect(page.getByTestId('dish-person-0-3')).toContainText('Dee');
    return { ...f, cat, dee };
  } catch (error) {
    await f.close();
    throw error;
  }
}

test.describe('Claim page — someone else removes a person listed earlier', () => {
  test("saving claims saves them for this device's person, not whoever moved into their place", async ({
    page,
    browser,
  }) => {
    const f = await fourPeople(page, browser, 'Shifted Claims Cafe');
    try {
      await f.remove('Bob');
      await expect(page.getByTestId('dish-person-0-3')).toHaveCount(0);
      await expect(page.getByTestId('dish-person-0-1')).toContainText('Cat');
      await page.getByTestId('dish-person-0-1').click();
      await expect(page.getByTestId('dish-person-0-1')).toHaveAttribute('aria-pressed', 'true');
      await expect
        .poll(async () => claimsByName(await getSession(f.ctx, f.token)))
        .toEqual({ Ann: [], Cat: ['Tea'], Dee: ['Cake'] });
      expect((await getSession(f.ctx, f.token)).people.map((p) => p.id)).toEqual([
        f.id('Ann'),
        f.id('Cat'),
        f.id('Dee'),
      ]);
    } finally {
      await f.close();
    }
  });

  test("removing the person who moved into this device's old place keeps this device as itself", async ({
    page,
    browser,
  }) => {
    const f = await fourPeople(page, browser, 'Shifted Remove Cafe');
    try {
      await f.remove('Bob');
      await expect(page.getByTestId('dish-person-0-2')).toContainText('Dee');
      await page.getByTestId('claim-tab-people').click();
      await expect(page.getByTestId('remove-person-2')).toHaveCount(0);
      const denied = await guestBrowserMutation(page, 'guest.removePerson', {
        token: f.token,
        personToken: f.cat.personToken,
        targetId: f.id('Dee'),
      });
      expect(denied.status).toBe(403);
      expect(denied.body.error.json.data.code).toBe('FORBIDDEN');
      // Only the actual authenticated author may remove another participant.
      await f.remove('Dee');
      await expect(page.getByTestId('guest-display-name-1')).toHaveText('Cat (вы)');
      await expect(page.getByTestId('guest-display-name-2')).toHaveCount(0);
      await expect(page.getByTestId('claim-join-form')).toHaveCount(0);
      expect(await browserGuestIdentity(page, f.token)).toEqual(f.cat);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await browserGuestIdentity(page, f.token);
      await page.getByTestId('claim-tab-people').click();
      await expect(page.getByTestId('guest-display-name-1')).toHaveText('Cat (вы)');
      expect((await getSession(f.ctx, f.token)).people.map((p) => p.name)).toEqual(['Ann', 'Cat']);
    } finally {
      await f.close();
    }
  });

  test('an open page whose person someone else removed goes back to the join form', async ({ page, browser }) => {
    const f = await fourPeople(page, browser, 'Removed While Open Cafe');
    try {
      await f.remove('Cat');
      await expect(page.getByTestId('claim-join-form')).toBeVisible({ timeout: 25_000 });
      await expect(page.getByText('Вас удалили из этого чека.', { exact: false }).first()).toBeVisible();
      await expect.poll(() => page.evaluate((key) => localStorage.getItem(key), claimStorageKey(f.token))).toBeNull();
      await expect(page.getByText('(вы)', { exact: false })).toHaveCount(0);
      expect((await browserReceiptEvent(page, f.token, f.cat.personToken)).status).toBe(404);
      const rejected = await guestBrowserMutation(page, 'guest.claimItems', {
        token: f.token,
        personId: f.id('Cat'),
        personToken: f.cat.personToken,
        claimedItemIndices: [0],
      });
      expect(rejected.status).toBe(403);
    } finally {
      await f.close();
    }
  });

  test("becoming someone from a stale view doesn't show a removed person's claims as theirs", async ({ browser }) => {
    // Host is the account-bound payer. Ann and Alice are separate actual guests.
    const f = await setup(browser, 'Stale Claims Bar', ['Host', 'Ann', 'Alice'], 'Host');
    let releasePolls: () => void = () => {};
    try {
      const annDevice = await f.device();
      const annPage = await annDevice.newPage();
      const ann = await f.join(annPage, 'Ann');
      const claimed = await guestBrowserMutation(annPage, 'guest.claimItems', {
        token: f.token,
        personId: f.id('Ann'),
        personToken: ann.personToken,
        claimedItemIndices: [0],
      });
      expect(claimed.status).toBe(200);
      const aliceDevice = await f.device();
      const alicePage = await aliceDevice.newPage();
      const alice = await f.join(alicePage, 'Alice');
      const link = await guestBrowserMutation(alicePage, 'guest.getOwnGuestPersonalLink', {
        token: f.token,
        personToken: alice.personToken,
      });
      expect(link.status).toBe(200);
      const secret = link.body.result.data.json.linkSecret as string;
      expect(secret).toHaveLength(43);
      expect(secret === alice.personToken).toBe(false);
      const fresh = await f.device();
      const page = await fresh.newPage();
      await page.goto('/split/' + f.token + '/claim#me=' + secret);
      await expect(page.getByTestId('personal-link-offer')).toContainText('Alice');
      await expect(page.getByTestId('invited-person-1')).toContainText('Ann');
      const held = new Promise<void>((resolve) => {
        releasePolls = resolve;
      });
      // Hold public refreshes in this browser only, including worker fetches.
      // No response is fabricated; release the real server request afterwards.
      await fresh.route(
        (url) => url.pathname.includes('guest.getSession'),
        async (route) => {
          await held;
          await route.continue().catch(() => undefined);
        },
      );
      const denied = await guestBrowserMutation(alicePage, 'guest.removePerson', {
        token: f.token,
        personToken: alice.personToken,
        targetId: f.id('Ann'),
      });
      expect(denied.status).toBe(403);
      await f.remove('Ann');
      await expect(page.getByTestId('invited-person-1')).toContainText('Ann');
      await page.getByTestId('personal-link-accept').click();
      const recovered = await browserGuestIdentity(page, f.token);
      expect(recovered.name).toBe('Alice');
      expect(recovered.personToken === alice.personToken).toBe(false);
      releasePolls();
      await expect(page.getByTestId('claim-item-0')).toBeVisible();
      await expect(page.getByTestId('dish-person-0-2')).toHaveCount(0);
      await expect(page.getByTestId('dish-person-0-1')).toContainText('Alice');
      await expect(page.getByTestId('dish-person-0-1')).toHaveAttribute('aria-pressed', 'false');
      expect(claimsByName(await getSession(f.ctx, f.token))).toEqual({ Host: [], Alice: [] });
      expect((await browserReceiptEvent(page, f.token, recovered.personToken)).status).toBe(200);
    } finally {
      releasePolls();
      await f.close();
    }
  });
});
