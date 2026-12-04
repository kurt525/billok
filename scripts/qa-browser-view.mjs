// Run ONLY inside the disposable local browser QA environment.
// Real Chromium virtual CTAP2 credentials; no application auth bypass.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import {
  verifyBrowserReceiptIsolation,
  guestBrowserMutation,
  browserReceiptEvent,
  browserGuestIdentity,
  joinBrowserGuest,
} from '../e2e/guest-browser-api.mjs';

const origin = process.env.BASE_URL;
if (process.env.BILLOK_QA_FIXTURES !== '1' || !/^http:\/\/localhost:\d+$/.test(origin ?? ''))
  throw Error('Local QA only');
const fixture = JSON.parse(await readFile('/qa/fixtures.json', 'utf8'));
const browser = await chromium.launch({ args: ['--disable-dev-shm-usage'] });
const pass = (name) => console.log(name + '=PASS');
const context = await browser.newContext({ viewport: { width: 393, height: 704 }, isMobile: true, hasTouch: true });
const page = await context.newPage();
async function install(page, entry) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  await cdp.send('WebAuthn.addCredential', {
    authenticatorId,
    credential: {
      credentialId: Buffer.from(entry.id, 'base64url').toString('base64'),
      isResidentCredential: true,
      rpId: 'localhost',
      privateKey: entry.privateKey,
      signCount: 0,
      userHandle: Buffer.from(entry.handle, 'base64url').toString('base64'),
    },
  });
  return async () => {
    await cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId });
    await cdp.detach();
  };
}
async function login(page, entry) {
  await page.goto(origin + '/login');
  await page.getByTestId('passkey-login').waitFor({ state: 'visible', timeout: 30000 });
  const dispose = await install(page, entry);
  await page.getByTestId('passkey-login').click();
  await page.waitForURL(/\/dashboard(?:\?.*)?$/, { timeout: 30000 });
  return dispose;
}
async function profile(page, name) {
  await page.goto(origin + '/settings');
  await page.getByTestId('mobile-profile-form').waitFor({ state: 'visible', timeout: 30000 });
  await page.waitForFunction((n) => document.querySelector('#name')?.value === n, name, { timeout: 15000 });
}
try {
  const dispose = await login(page, fixture.first);
  await profile(page, fixture.first.name);
  const initial = await page.evaluate(async () => {
    const r = await fetch('/api/auth/session');
    return (await r.json()).billokViewScope;
  });
  assert.match(initial, /^[a-f0-9]{64}$/);
  const refreshed = await page.evaluate(async () => {
    const r = await fetch('/api/auth/session');
    return (await r.json()).billokViewScope;
  });
  assert.equal(refreshed, initial);
  pass('CHROMIUM_REAL_PASSKEY_AND_REFRESH');
  for (const width of [320, 360, 393, 412, 430, 480, 600, 720]) {
    await page.setViewportSize({ width, height: 704 });
    await page.evaluate(() => (document.documentElement.style.fontSize = '125%'));
    await page.getByTestId('mobile-profile-form').waitFor({ state: 'visible' });
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
    );
    assert.equal(overflow, false, 'horizontal overflow at ' + width);
  }
  pass('CHROMIUM_PROFILE_8_WIDTHS_FONT_125');
  const other = await context.newPage();
  await profile(other, fixture.first.name);
  await page.bringToFront();
  await page.getByTestId('mobile-profile-form').waitFor({ state: 'visible' });
  await page.getByRole('button', { name: 'Открыть меню' }).click();
  await page.getByRole('button', { name: 'Выйти', exact: true }).click();
  await page.waitForURL(/\/login(?:\?.*)?$/, { timeout: 30000 });
  await other.bringToFront();
  await other.waitForURL(/\/login(?:\?.*)?$/, { timeout: 30000 });
  assert.equal(await other.getByTestId('mobile-profile-form').count(), 0);
  pass('CHROMIUM_TWO_TAB_SIGNOUT');
  await dispose();
  const second = await login(page, fixture.second);
  await profile(page, fixture.second.name);
  await other.bringToFront();
  await profile(other, fixture.second.name);
  assert.notEqual(
    await other.evaluate(async () => {
      const r = await fetch('/api/auth/session');
      return (await r.json()).billokViewScope;
    }),
    initial,
  );
  assert.equal(await other.locator('#name').inputValue(), fixture.second.name);
  pass('CHROMIUM_ACCOUNT_SWITCH_NO_OLD_PROFILE');
  // Chromium can disable BFCache for pages with a service worker/active
  // connections. Exercise the persisted pageshow handler explicitly;
  // this is not a claim that the browser actually used BFCache.
  const reload = other.waitForEvent('load', { timeout: 15000 });
  await other.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  await reload;
  await other.getByTestId('mobile-profile-form').waitFor({ state: 'visible' });
  assert.equal(await other.locator('#name').inputValue(), fixture.second.name);
  pass('CHROMIUM_PERSISTED_PAGESHOW_HANDLER');
  // The rejected server route does not have to mount the ordinary app
  // layout. Assert a real denial while the very same account stays live.
  await page.bringToFront();
  for (const path of ['/admin', '/admin/users', '/admin/updates']) {
    const response = await page.goto(origin + path, { waitUntil: 'domcontentloaded' });
    assert.ok(response);
    const status = response.status();
    // A streaming response may already have sent its headers. Wait for
    // the localized not-found boundary after hydration, not the initial
    // DOMContentLoaded snapshot. Absence of the admin UI alone is insufficient.
    await page.getByTestId('private-page-not-found').waitFor({ state: 'visible', timeout: 30000 });
    assert.ok(status === 404 || status === 200, 'Unexpected denial HTTP status ' + status);
    assert.equal(await page.getByTestId('private-page-not-found').locator('h1').innerText(), 'Страница недоступна');
    console.log('NONOWNER_ROUTE ' + path + ' HTTP ' + status + ' LOCALIZED_DENIAL');
    for (const id of [
      'admin-system-health',
      'admin-system-version',
      'admin-system-commit',
      'owner-users-nav',
      'owner-updates-nav',
      'owner-users-page',
      'owner-updates-page',
    ]) {
      assert.equal(await page.getByTestId(id).count(), 0);
    }
    const session = await page.evaluate(async () => {
      const r = await fetch('/api/auth/session');
      return r.json();
    });
    assert.equal(session.user.email, 'second@qa.billok.ru');
  }
  // A real controlled browser with a live account must also receive
  // explicit FORBIDDEN from the corresponding admin API.
  const denied = await page.evaluate(async () => {
    const r = await fetch('/api/trpc/admin.getSystemHealth');
    const body = await r.json();
    return { status: r.status, code: body?.error?.json?.data?.code };
  });
  assert.deepEqual(denied, { status: 403, code: 'FORBIDDEN' });
  await profile(page, fixture.second.name);
  pass('CHROMIUM_NONOWNER_ADMIN_REJECTED');
  // Exercise the same real-browser helper as the migrated SSE regression.
  // All receipts are synthetic and live only in the isolated QA database.
  const receipts = [];
  const visitors = [];
  try {
    const create = async (merchantName) => {
      const response = await guestBrowserMutation(page, 'guest.createClaimSession', {
        receiptData: { merchantName, subtotal: 1234, tax: 0, tip: 0, total: 1234, currency: 'RUB' },
        items: [{ name: 'Суп', quantity: 1, unitPrice: 1234, totalPrice: 1234 }],
        guestCount: 2,
        joinCreator: true,
      });
      assert.equal(response.status, 200);
      const token = response.body.result.data.json.shareToken;
      receipts.push(token);
      return token;
    };
    const newVisitor = async () => {
      const ctx = await browser.newContext({
        baseURL: origin,
        viewport: { width: 360, height: 760 },
        isMobile: true,
        hasTouch: true,
      });
      visitors.push(ctx);
      return ctx.newPage();
    };
    const receipt = await create('QA Изоляция SSE'),
      otherReceipt = await create('QA Второй чек');
    const guest = await newVisitor();
    const identity = await verifyBrowserReceiptIsolation(guest, receipt, otherReceipt);
    pass('CHROMIUM_GUEST_SIGNED_SSE_RECEIPT_ISOLATION');
    const companion = await newVisitor();
    const companionIdentity = await joinBrowserGuest(companion, receipt, 'Борис', 2);
    assert.equal((await browserReceiptEvent(companion, receipt, identity.personToken)).status, 404);
    assert.equal((await browserReceiptEvent(companion, receipt, companionIdentity.personToken)).status, 200);
    const snapshot = await page.evaluate(async (token) => {
      const r = await fetch(
        '/api/trpc/guest.getSession?input=' + encodeURIComponent(JSON.stringify({ json: { token } })),
      );
      return { status: r.status, body: await r.json() };
    }, receipt);
    assert.equal(snapshot.status, 200);
    const people = snapshot.body.result.data.json.people;
    const personId = people.find((p) => p.name === 'Анна').id;
    // A personal link intentionally becomes available only after the
    // guest has saved a real self-edit. Preserve that existing gate.
    const early = await guestBrowserMutation(page, 'guest.getGuestPersonalLink', { token: receipt, personId });
    assert.equal(early.status, 412);
    assert.equal(early.body.error.json.data.code, 'PRECONDITION_FAILED');
    await guest.bringToFront();
    const saved = await guestBrowserMutation(guest, 'guest.claimItems', {
      token: receipt,
      personId,
      personToken: identity.personToken,
      addItemIndices: [0],
      removeItemIndices: [],
      saveKey: crypto.randomUUID(),
    });
    assert.equal(saved.status, 200);
    const tip = await guestBrowserMutation(guest, 'guest.setPersonalTip', {
      token: receipt,
      personId,
      personToken: identity.personToken,
      tipCents: 75,
    });
    assert.equal(tip.status, 200);
    await page.bringToFront();
    const readReceipt = () =>
      page.evaluate(async (token) => {
        const r = await fetch(
          '/api/trpc/guest.getSession?input=' + encodeURIComponent(JSON.stringify({ json: { token } })),
        );
        return { status: r.status, data: (await r.json()).result.data.json };
      }, receipt);
    const savedReceipt = await readReceipt();
    assert.equal(savedReceipt.status, 200);
    assert.equal(savedReceipt.data.people.find((p) => p.id === personId).personalLinkReady, true);
    assert.equal(savedReceipt.data.people.find((p) => p.id === personId).tipCents, 75);
    assert.equal(savedReceipt.data.assignments[0].partsByPersonId[personId], 1);
    const link = await guestBrowserMutation(page, 'guest.getGuestPersonalLink', { token: receipt, personId });
    assert.equal(link.status, 200);
    const oldLink = link.body.result.data.json.personToken;
    assert.equal(oldLink.length, 43);
    assert.notEqual(oldLink, identity.personToken);
    assert.ok(!JSON.stringify(snapshot.body).includes(oldLink));
    assert.ok(!JSON.stringify(snapshot.body).includes(identity.personToken));
    const replacement = await newVisitor();
    await replacement.goto('/split/' + receipt + '/claim#me=' + oldLink);
    await replacement.getByTestId('personal-link-offer').waitFor({ state: 'visible', timeout: 20000 });
    await replacement.getByTestId('personal-link-accept').click();
    const oldSession = await browserGuestIdentity(replacement, receipt);
    assert.notEqual(oldSession.personToken, identity.personToken);
    assert.equal((await browserReceiptEvent(replacement, receipt, oldSession.personToken)).status, 200);
    const rotation = await guestBrowserMutation(page, 'guest.rotateGuestPersonalLink', {
      token: receipt,
      personId,
      requestKey: crypto.randomUUID(),
    });
    assert.equal(rotation.status, 200);
    const newLink = rotation.body.result.data.json.personToken;
    assert.notEqual(newLink, oldLink);
    assert.equal((await browserReceiptEvent(replacement, receipt, oldSession.personToken)).status, 404);
    await guest.bringToFront();
    assert.equal((await browserReceiptEvent(guest, receipt, identity.personToken)).status, 404);
    await companion.bringToFront();
    assert.equal((await browserReceiptEvent(companion, receipt, companionIdentity.personToken)).status, 200);
    const fresh = await newVisitor();
    await fresh.goto('/split/' + receipt + '/claim#me=' + newLink);
    await fresh.getByTestId('personal-link-offer').waitFor({ state: 'visible', timeout: 20000 });
    await fresh.getByTestId('personal-link-accept').click();
    const freshSession = await browserGuestIdentity(fresh, receipt);
    assert.equal((await browserReceiptEvent(fresh, receipt, freshSession.personToken)).status, 200);
    await page.bringToFront();
    const after = await readReceipt();
    assert.equal(after.status, 200);
    assert.deepEqual(after.data.assignments, savedReceipt.data.assignments);
    assert.equal(after.data.people.find((p) => p.id === personId).tipCents, 75);
    assert.ok(!JSON.stringify(after.data).includes(oldLink));
    assert.ok(!JSON.stringify(after.data).includes(newLink));
    assert.ok(!JSON.stringify(after.data).includes(freshSession.personToken));
    pass('CHROMIUM_GUEST_PERSONAL_LINK_ROTATION_AND_INDEPENDENT_SESSION');
  } finally {
    for (const visitor of visitors) await visitor.close();
    for (const token of receipts)
      await guestBrowserMutation(page, 'guest.expireSession', { token }).catch(() => undefined);
  }

  await second();
  // Positive control: the verified system owner sees the actual private
  // admin screen in an independent browser context.
  const ownerContext = await browser.newContext({
    viewport: { width: 393, height: 704 },
    isMobile: true,
    hasTouch: true,
  });
  const ownerPage = await ownerContext.newPage();
  const disposeOwner = await login(ownerPage, fixture.owner);
  const adminResponse = await ownerPage.goto(origin + '/admin');
  assert.equal(adminResponse?.status(), 200);
  await ownerPage.getByTestId('admin-system-health').waitFor({ state: 'visible', timeout: 30000 });
  await ownerPage.getByTestId('admin-system-version').waitFor({ state: 'visible' });
  await ownerPage.waitForFunction(() =>
    /^v\d+\.\d+\.\d+$/.test(document.querySelector('[data-testid=admin-system-version]')?.textContent?.trim() ?? ''),
  );
  await ownerPage.getByTestId('owner-users-nav').waitFor({ state: 'visible' });
  pass('CHROMIUM_OWNER_ADMIN_POSITIVE_CONTROL');
  await disposeOwner();
  await ownerContext.close();
} finally {
  await browser.close();
}
