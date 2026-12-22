import { randomUUID } from 'node:crypto';
import { loginWithPasskey } from './passkey-auth';
import {
  browserGuestIdentity,
  browserReceiptEvent,
  guestBrowserMutation,
  joinBrowserGuest,
  prepareGuestApiJoin,
  verifyBrowserReceiptIsolation,
} from './guest-browser-api.mjs';
import { expect, test, type Page } from '@playwright/test';
import { authedContext, trpcMutation, trpcQuery, trpcError, trpcResult, users } from './helpers';

// Claim pages maintain a persistent SSE connection (3.16); waiting for
// networkidle on their navigation/reload would never settle. Assert the
// actual content/state instead of relying on transport becoming idle.
/** Signed-in creator, anonymous recipient: real persistence, no photo, OCR, or AI. */
async function fitsPhone(page: Page) {
  const { width, scrollWidth } = await page.evaluate(() => ({
    width: innerWidth,
    scrollWidth: document.documentElement.scrollWidth,
  }));
  expect(scrollWidth).toBeLessThanOrEqual(width + 1);
}

/** The color belongs to the editable participant, not to their selected state. */
async function expectDishColors(page: Page, item: number, colored: number[], count: number) {
  await ensureReceiptTab(page, 'people');
  const fills = await Promise.all(
    Array.from({ length: count }, (_, index) =>
      page
        .getByTestId('guest-color-person-' + index)
        .locator('[data-slot="avatar-fallback"]')
        .evaluate((element) => getComputedStyle(element).backgroundColor),
    ),
  );
  await ensureReceiptTab(page, 'items');
  for (let index = 0; index < count; index++) {
    const button = page.getByTestId('dish-person-' + item + '-' + index);
    if (colored.includes(index)) {
      await expect(button).toHaveCSS('background-color', fills[index]!);
    } else {
      expect(await button.evaluate((element) => (element as HTMLElement).style.backgroundColor)).toBe('');
    }
  }
}

async function expectFinalCards(page: Page, order: number[], normal: number[]) {
  const cards = page.locator('[data-testid^="finalized-person-card-"]');
  await expect(cards).toHaveCount(order.length);
  expect(
    await cards.evaluateAll((elements) =>
      elements.map((element) => Number(element.getAttribute('data-testid')!.split('-').at(-1))),
    ),
  ).toEqual(order);
  for (const index of order) {
    await expect(page.getByTestId('finalized-person-card-' + index)).toHaveCSS(
      'opacity',
      normal.includes(index) ? '1' : '0.5',
    );
  }
}

/** Only DOM structure, never private personal tokens or payment row data. */
async function payerReviewDomDiagnostic(page: Page) {
  return page.evaluate(() => {
    const mains = [...document.querySelectorAll('main')];
    const primary = mains[0];
    const reviews = [...document.querySelectorAll<HTMLElement>('[data-testid="guest-payer-payment-review"]')];
    return {
      mainCount: mains.length,
      mainChildCount: primary?.children.length ?? 0,
      finalizedTotalCount: document.querySelectorAll('[data-testid="finalized-bill-total"]').length,
      reimbursementCardCount: document.querySelectorAll('[data-testid="guest-payer-reimbursements"]').length,
      sbpFormCount: document.querySelectorAll('[data-testid="guest-payer-sbp-form"]').length,
      payerReviewCount: reviews.length,
      reviews: reviews.map((el) => {
        const path: number[] = [];
        let cursor: Element | null = el;
        while (cursor?.parentElement && cursor !== primary) {
          path.push([...cursor.parentElement.children].indexOf(cursor));
          cursor = cursor.parentElement;
        }
        return {
          mainIndex: mains.indexOf(el.closest('main')!),
          childPath: path.reverse(),
          visible: el.getClientRects().length > 0,
          reactFiberAttached: Object.keys(el).some((key) => key.startsWith('__reactFiber$')),
          reactPropsAttached: Object.keys(el).some((key) => key.startsWith('__reactProps$')),
          paymentRowCount: el.querySelectorAll('[data-testid^="guest-payer-payment-"]').length,
          verifyButtonCount: el.querySelectorAll('button').length,
        };
      }),
    };
  });
}

/**
 * Monitor every real animation frame with duplicate payer review DOM, not
 * just snapshots after Playwright actions. This is test-only instrumentation,
 * scoped to the payer's browser document and reset on every hard reload.
 */
async function monitorPayerReviewDuplicates(page: Page) {
  await page.addInitScript(() => {
    type DuplicateFrame = { count: number; mainCount: number; reactAttached: boolean[] };
    const monitored = window as Window & { __billokDuplicateReviewFrame?: DuplicateFrame };
    let scheduled = false;
    const check = () => {
      if (scheduled || monitored.__billokDuplicateReviewFrame) return;
      const panels = [...document.querySelectorAll<HTMLElement>('[data-testid="guest-payer-payment-review"]')];
      if (panels.filter((panel) => panel.getClientRects().length > 0).length <= 1) return;
      scheduled = true;
      requestAnimationFrame(() => {
        scheduled = false;
        const visible = [
          ...document.querySelectorAll<HTMLElement>('[data-testid="guest-payer-payment-review"]'),
        ].filter((panel) => panel.getClientRects().length > 0);
        if (visible.length > 1 && !monitored.__billokDuplicateReviewFrame) {
          monitored.__billokDuplicateReviewFrame = {
            count: visible.length,
            mainCount: document.querySelectorAll('main').length,
            reactAttached: visible.map((panel) => Object.keys(panel).some((key) => key.startsWith('__reactFiber$'))),
          };
        }
      });
    };
    new MutationObserver(check).observe(document, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['style', 'class', 'hidden'],
    });
  });
}

async function requireNoPaintedPayerReviewDuplicates(page: Page) {
  const duplicate = await page.evaluate(
    () =>
      (
        window as Window & {
          __billokDuplicateReviewFrame?: { count: number; mainCount: number; reactAttached: boolean[] };
        }
      ).__billokDuplicateReviewFrame ?? null,
  );
  if (duplicate) {
    const diagnostic = await payerReviewDomDiagnostic(page);
    throw new Error(
      'Multiple visible payer reviews persisted to an animation frame: ' + JSON.stringify({ duplicate, diagnostic }),
    );
  }
}

async function ensureReceiptTab(page: Page, tab: 'people' | 'items' | 'links') {
  if (!/\/split\/[^/]+\/claim(?:\?|$)/.test(new URL(page.url()).pathname + new URL(page.url()).search)) return;
  const control = page.getByTestId('claim-tab-' + tab);
  await expect(control).toBeVisible({ timeout: 20_000 });
  if ((await control.getAttribute('aria-selected')) !== 'true') await control.click();
  await expect(control).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#claim-' + tab + '-panel')).toBeVisible({ timeout: 10_000 });
}

test.use({ viewport: { width: 320, height: 800 }, isMobile: true, hasTouch: true });

test('TASK-BILLOK-002: one mobile flow keeps all dish names and expands guests after creation', async ({
  page,
  browser,
}) => {
  test.setTimeout(160_000);
  const remoteCalls: string[] = [];
  page.on('request', (request) => {
    if (/guest\.processReceipt|\/api\/upload|guest\.getUploadStatus|api\.openai/.test(request.url())) {
      remoteCalls.push(request.url());
    }
  });
  await loginWithPasskey(page, 'alice@qa.billok.ru');
  await page.goto('/split', { waitUntil: 'networkidle' });
  await expect(page.getByTestId('manual-split-title')).toContainText('Разделить чек');
  await expect(page.getByTestId('guest-count-input')).toBeVisible();
  await page.getByTestId('manual-receipt-name').fill('Ужин в кафе');
  await page.getByTestId('guest-count-input').fill('2');
  await page.locator('#invite-payer').selectOption('0');
  await page.getByTestId('next-assign-btn').click();
  await expect(page.getByTestId('manual-no-items')).toBeVisible();
  await expect(page.getByTestId('share-for-claiming-btn')).toBeDisabled();
  await fitsPhone(page);

  for (const [title, qty, price] of [
    ['Суп', '2', '90,00'],
    ['Чай', '1', '20,50'],
  ] as const) {
    await page.getByTestId('guest-add-item-btn').click();
    const form = page.getByTestId('manual-item-entry-form');
    await form.locator('input').nth(0).fill(title);
    await form.locator('input').nth(1).fill(qty);
    await form.locator('input').nth(2).fill(price);
    await page.getByTestId('guest-add-item-submit').click();
    await expect(form).toHaveCount(0);
    await expect(page.getByText(title, { exact: true })).toBeVisible();
  }
  await expect(page.getByTestId('guest-item-card-0')).toContainText('Суп');
  await expect(page.getByTestId('guest-item-card-1')).toContainText('Чай');
  await expect(page.getByTestId('guest-assign-step')).toContainText('110,50');

  // Splitting a quantity preserves both row names, exact totals, and previously added rows.
  await page.getByTestId('guest-split-btn-0').click();
  await page.getByTestId('guest-split-qty-0').fill('1');
  await page.getByTestId('guest-split-submit-0').click();
  await expect(page.getByTestId('guest-item-card-0')).toContainText('Суп');
  await expect(page.getByTestId('guest-item-card-1')).toContainText('Суп');
  await expect(page.getByTestId('guest-item-card-2')).toContainText('Чай');

  for (const width of [320, 360, 430, 480, 600, 720]) {
    await page.setViewportSize({ width, height: 640 });
    await page.addStyleTag({ content: 'html { font-size: 20px !important; }' });
    await fitsPhone(page);
    for (const index of [0, 1, 2]) {
      await ensureReceiptTab(page, 'items');
      const name = page.getByTestId('receipt-item-name-' + index);
      await expect(name).toBeVisible();
      const rect = await name.boundingBox();
      expect(rect).not.toBeNull();
      expect(rect!.x).toBeGreaterThanOrEqual(-1);
      expect(rect!.x + rect!.width).toBeLessThanOrEqual(width + 1);
    }
  }

  await page.getByTestId('share-for-claiming-btn').click();
  await expect(page).toHaveURL(/\/split\/[^/]+\/claim(?:\?.*)?$/);
  await browserGuestIdentity(page, new URL(page.url()).pathname.split('/').at(-2)!);
  await page.getByTestId('claim-tab-people').click();
  await ensureReceiptTab(page, 'people');
  await expect(page.getByTestId('creator-add-guest-place')).toBeVisible();
  await ensureReceiptTab(page, 'people');
  await expect(page.getByTestId('guest-color-person-2')).toContainText('Гость 2');

  // The obsolete "distribute immediately" form is gone. A creator can still
  // assign a dish after creating the receipt in the real claim interface.
  await page.getByTestId('claim-tab-items').click();
  await ensureReceiptTab(page, 'items');
  await expect(page.getByTestId('claim-item-0')).toBeVisible();
  await ensureReceiptTab(page, 'items');
  await page.getByTestId('dish-person-0-0').click();
  await expect(page.getByTestId('dish-person-0-0')).toHaveAttribute('aria-pressed', 'true');
  const createdShareToken = new URL(page.url()).pathname.split('/').at(-2)!;
  await expect
    .poll(async () => {
      const saved = await trpcResult(await trpcQuery(page.request, 'guest.getSession', { token: createdShareToken }));
      return (saved.assignments as { itemIndex: number; personIndices: number[] }[])
        .find((assignment) => assignment.itemIndex === 0)
        ?.personIndices.includes(0);
    })
    .toBe(true);

  await page.getByTestId('claim-tab-people').click();

  // Both initial guests join using the same public link before it is expanded.
  // The creator's SSE view must reflect each join without a page reload.
  for (const [personName, slot] of [
    ['Первый гость', 1],
    ['Второй гость', 2],
  ] as const) {
    const context = await browser.newContext({
      viewport: { width: 320, height: 800 },
      isMobile: true,
      hasTouch: true,
    });
    try {
      const visitor = await context.newPage();
      await visitor.goto(page.url());
      await expect(visitor.getByTestId('claim-join-form')).toBeVisible();
      await visitor.getByTestId('claim-name-input').fill(personName);
      await visitor.getByTestId('guest-slot-option-' + slot).click();
      await visitor.getByTestId('claim-join-btn').click();
      await expect(visitor.getByTestId('claim-join-form')).toHaveCount(0);
    } finally {
      await context.close();
    }
    await ensureReceiptTab(page, 'people');
    await expect(page.getByTestId('guest-color-person-' + slot)).toContainText(personName);
  }

  // Two original places were created for guests. Expanding never changes their
  // stable names/identities or the account-bound creator and payer.
  await ensureReceiptTab(page, 'people');
  await page.getByTestId('creator-add-guest-place').click();
  await ensureReceiptTab(page, 'people');
  await expect(page.getByTestId('guest-color-person-3')).toContainText('Гость 3');
  await ensureReceiptTab(page, 'people');
  await page.getByTestId('creator-add-guest-place').click();
  await ensureReceiptTab(page, 'people');
  await expect(page.getByTestId('guest-color-person-4')).toContainText('Гость 4');
  await ensureReceiptTab(page, 'people');
  await expect(page.getByTestId('guest-color-person-1')).toContainText('Первый гость');
  await ensureReceiptTab(page, 'people');
  await expect(page.getByTestId('guest-color-person-2')).toContainText('Второй гость');
  await fitsPhone(page);

  // The public link stays usable for all four guests; occupying one must not
  // grant permission to claim any other person's private place.
  const visitorContext = await browser.newContext({
    viewport: { width: 320, height: 800 },
    isMobile: true,
    hasTouch: true,
  });
  try {
    const visitor = await visitorContext.newPage();
    await visitor.goto(page.url(), { waitUntil: 'domcontentloaded' });
    await expect(visitor.getByTestId('claim-join-form')).toBeVisible();
    await visitor.getByTestId('claim-name-input').fill('Борис');
    await visitor.getByTestId('guest-slot-option-3').click();
    await visitor.getByTestId('claim-join-btn').click();
    await expect(visitor.getByTestId('claim-join-form')).toHaveCount(0);
    await visitor.getByTestId('claim-tab-people').click();
    await ensureReceiptTab(visitor, 'people');
    await expect(visitor.getByTestId('guest-color-person-3')).toContainText('Борис');
    await fitsPhone(visitor);
  } finally {
    await visitorContext.close();
  }
  await ensureReceiptTab(page, 'people');
  await expect(page.getByTestId('guest-color-person-3')).toContainText('Борис');
  expect(remoteCalls).toEqual([]);
});

test('TASK-BILLOK-002 23–30: compact real mobile portions 4/2/1, single-tap claim and contrast', async ({
  page,
  browser,
}) => {
  test.setTimeout(150_000);
  const owner = await authedContext(users.alice.email, users.alice.password);
  try {
    const created = await trpcMutation(owner, 'guest.createClaimSession', {
      receiptData: {
        merchantName: 'Пицца для троих',
        subtotal: 700,
        tax: 0,
        tip: 0,
        total: 700,
        currency: 'RUB',
      },
      items: [{ name: 'Пицца Маргарита с дополнительным сыром', quantity: 1, unitPrice: 700, totalPrice: 700 }],
      guestCount: 2,
      joinCreator: true,
    });
    expect(created.ok(), await created.text()).toBe(true);
    const { shareToken, creator } = (await created.json()).result.data.json;
    for (const [index, name] of ['Гость 1', 'Анна Александровна Петрова'].entries()) {
      const guestDevice = await browser.newContext({ viewport: { width: 320, height: 720 }, isMobile: true });
      try {
        await joinBrowserGuest(await guestDevice.newPage(), shareToken, name, index + 1);
      } finally {
        await guestDevice.close();
      }
    }

    await loginWithPasskey(page, users.alice.email);
    await page.setViewportSize({ width: 320, height: 720 });
    await page.goto('/split/' + shareToken + '/claim');
    await browserGuestIdentity(page, shareToken);
    await ensureReceiptTab(page, 'items');
    await expect(page.getByTestId('claim-item-0')).toBeVisible();
    await ensureReceiptTab(page, 'items');
    await expect(page.getByTestId('dish-people-0')).toBeVisible();
    await expect(page.getByTestId('group-size-input')).toHaveCount(0);
    await expect(page.locator('[data-testid^="group-badge-"]')).toHaveCount(0);
    await expect(page.getByTestId('guest-claimed-parts-progress-0')).not.toBeVisible();
    await ensureReceiptTab(page, 'items');
    await expect(page.getByTestId('dish-people-0').locator('button')).toHaveCount(3);
    // Enter on a nested pencil must open the editor without inadvertently
    // selecting the entire dish via the parent role=button keyboard handler.
    await ensureReceiptTab(page, 'items');
    await page.getByTestId('dish-parts-open-0').focus();
    await page.keyboard.press('Enter');
    await ensureReceiptTab(page, 'items');
    await expect(page.getByTestId('dish-parts-editor-0')).toBeVisible();
    await ensureReceiptTab(page, 'items');
    await expect(page.getByTestId('dish-person-0-0')).toHaveAttribute('aria-pressed', 'false');
    await ensureReceiptTab(page, 'items');
    await page.getByTestId('dish-parts-open-0').click();
    await ensureReceiptTab(page, 'items');
    await expect(page.getByTestId('dish-parts-editor-0')).toHaveCount(0);
    await ensureReceiptTab(page, 'items');
    await expect(page.getByTestId('dish-parts-count-0-0')).toHaveCount(0);
    await ensureReceiptTab(page, 'items');
    await expect(page.getByTestId('dish-parts-count-0-1')).toHaveCount(0);

    await ensureReceiptTab(page, 'items');
    await page.getByTestId('dish-parts-open-0').click();
    await ensureReceiptTab(page, 'items');
    await expect(page.getByTestId('dish-parts-editor-0')).toBeVisible();
    for (const [i, count] of ['4', '2', '1'].entries()) {
      await ensureReceiptTab(page, 'items');
      await page.getByTestId('dish-parts-input-0-' + i).fill(count);
    }
    await ensureReceiptTab(page, 'items');
    await page.getByTestId('dish-parts-save-0').click();
    for (const [i, count] of ['4', '2', '1'].entries()) {
      await ensureReceiptTab(page, 'items');
      await expect(page.getByTestId('dish-parts-count-0-' + i)).toHaveText(count);
    }
    const parts = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token: shareToken }));
    expect(parts.assignments).toHaveLength(1);
    expect(parts.assignments[0].partsByPersonId).toMatchObject({
      [creator.personId]: 4,
      [parts.people[1].id]: 2,
      [parts.people[2].id]: 1,
    });

    // Single-tap only removes a 1-part claimant. Larger counts stay protected
    // until the user opens the pencil editor again.
    await expect(page.getByTestId('dish-person-0-1')).toBeDisabled();
    await page.getByTestId('dish-person-0-2').click();
    await ensureReceiptTab(page, 'items');
    await expect(page.getByTestId('dish-parts-count-0-2')).toHaveCount(0);
    await page.getByTestId('dish-person-0-2').click();
    await ensureReceiptTab(page, 'items');
    await expect(page.getByTestId('dish-parts-count-0-2')).toHaveText('1');
    await ensureReceiptTab(page, 'people');
    await expect(page.getByTestId('account-status-registered').first()).toBeVisible();
    const contrast = await page
      .getByTestId('account-status-registered')
      .first()
      .evaluate((element) => {
        const style = getComputedStyle(element);
        return { color: style.color, background: style.backgroundColor };
      });
    expect(contrast.color).not.toEqual(contrast.background);
    expect(contrast.background).not.toBe('rgba(0, 0, 0, 0)');

    // Superscripts are discrete badges, not appended digits in the name.
    await ensureReceiptTab(page, 'items');
    const countBadge = page.getByTestId('dish-parts-count-0-1');
    const guestText = page.getByTestId('dish-person-0-1').locator('span').first();
    const textBounds = await guestText.boundingBox();
    const badgeBounds = await countBadge.boundingBox();
    expect(textBounds).not.toBeNull();
    expect(badgeBounds).not.toBeNull();
    expect(badgeBounds!.x).toBeGreaterThanOrEqual(textBounds!.x + textBounds!.width);

    await page.addStyleTag({ content: 'html { font-size: 20px !important; }' });
    for (const width of [320, 360, 375, 393, 412, 430, 480, 600, 720]) {
      await page.setViewportSize({ width, height: 720 });
      await fitsPhone(page);
      for (let index = 0; index < 3; index++) {
        await expect(page.getByTestId('dish-person-0-' + index)).toBeVisible();
      }
    }
  } finally {
    await owner.dispose();
  }
});

test('TASK-BILLOK-002 20–22: new receipt keeps visible items, edits, deletions, totals and long mobile names', async ({
  page,
}) => {
  test.setTimeout(160_000);
  await loginWithPasskey(page, 'alice@qa.billok.ru');
  await page.goto('/split');
  await page.getByTestId('manual-receipt-name').fill('Чек с редактированием позиций');
  await page.getByTestId('guest-count-input').fill('0');
  await page.getByTestId('next-assign-btn').click();
  await expect(page.getByTestId('guest-assign-step')).toBeVisible();
  await expect(page.getByTestId('manual-no-items')).toBeVisible();

  const addItem = async (name: string, quantity: string, totalPrice: string) => {
    await page.getByTestId('guest-add-item-btn').click();
    await page.getByTestId('new-receipt-item-name').fill(name);
    await page.getByTestId('new-receipt-item-quantity').fill(quantity);
    await page.getByTestId('new-receipt-item-price').fill(totalPrice);
    await page.getByTestId('guest-add-item-submit').click();
    await expect(page.getByTestId('manual-item-entry-form')).toHaveCount(0);
  };
  const amountCents = async () => {
    const text = (await page.getByTestId('receipt-creation-total').textContent()) ?? '';
    return Number(text.replace(/[^0-9]/g, ''));
  };
  const item = (index: number) => page.getByTestId('guest-item-card-' + index);

  // The names and exact amounts must remain visible after each addition, not
  // only the calculated total at the top of the former invite-only flow.
  await addItem('Пицца Маргарита', '1', '800,00');
  await ensureReceiptTab(page, 'items');
  await expect(page.getByTestId('receipt-item-name-0')).toHaveText('Пицца Маргарита');
  await ensureReceiptTab(page, 'items');
  await expect(page.getByTestId('receipt-item-quantity-0')).toHaveText('×1');
  await ensureReceiptTab(page, 'items');
  await expect(page.getByTestId('receipt-item-price-0')).toContainText('800,00');
  expect(await amountCents()).toBe(80_000);
  await addItem('Чай', '1', '300,00');
  await expect(item(0)).toContainText('Пицца Маргарита');
  await expect(item(1)).toContainText('Чай');
  await ensureReceiptTab(page, 'items');
  await expect(page.getByTestId('receipt-item-quantity-1')).toHaveText('×1');
  await ensureReceiptTab(page, 'items');
  await expect(page.getByTestId('receipt-item-price-1')).toContainText('300,00');
  expect(await amountCents()).toBe(110_000);

  // The mobile editor changes the actual name, quantity and entire line price
  // without deleting the other row or losing a kopeck.
  await page.getByTestId('edit-receipt-item-0').click();
  await expect(page.getByTestId('guest-edit-item-form')).toBeVisible();
  await page.getByTestId('edit-receipt-item-name').fill('Пицца Маргарита с дополнительным сыром');
  await page.getByTestId('edit-receipt-item-quantity').fill('2');
  await page.getByTestId('edit-receipt-item-price').fill('900,00');
  await page.getByTestId('save-receipt-item-edit').click();
  await expect(page.getByTestId('guest-edit-item-form')).toHaveCount(0);
  await ensureReceiptTab(page, 'items');
  await expect(page.getByTestId('receipt-item-name-0')).toHaveText('Пицца Маргарита с дополнительным сыром');
  await ensureReceiptTab(page, 'items');
  await expect(page.getByTestId('receipt-item-quantity-0')).toHaveText('×2');
  await ensureReceiptTab(page, 'items');
  await expect(page.getByTestId('receipt-item-price-0')).toContainText('900,00');
  await ensureReceiptTab(page, 'items');
  await expect(page.getByTestId('receipt-item-name-1')).toHaveText('Чай');
  expect(await amountCents()).toBe(120_000);

  const longName = 'Домашний пирог с очень длинным названием, томатами, базиликом и сыром по семейному рецепту';
  await addItem(longName, '1', '100,00');
  await expect(page.getByTestId('receipt-items-list').locator('[data-testid^="guest-item-card-"]')).toHaveCount(3);
  for (const [index, name] of ['Пицца Маргарита с дополнительным сыром', 'Чай', longName].entries()) {
    await ensureReceiptTab(page, 'items');
    await expect(page.getByTestId('receipt-item-name-' + index)).toHaveText(name);
  }
  expect(await amountCents()).toBe(130_000);

  // Confirm that the third entry is genuinely editable/removable on a phone,
  // and that earlier names and the total survive deletion and re-addition.
  await page.getByTestId('delete-receipt-item-2').click();
  await expect(page.getByTestId('receipt-items-list').locator('[data-testid^="guest-item-card-"]')).toHaveCount(2);
  expect(await amountCents()).toBe(120_000);
  await addItem(longName, '1', '100,00');
  expect(await amountCents()).toBe(130_000);

  // Test both narrow and wide phones, with a larger accessibility font. A
  // long name must wrap in its own row; no horizontal clipping/overlap with
  // the amount, the top header or the fixed creation footer is acceptable.
  await page.addStyleTag({ content: 'html { font-size: 20px !important; }' });
  for (const width of [320, 360, 375, 393, 412, 430, 480, 600, 720]) {
    await page.setViewportSize({ width, height: 720 });
    await fitsPhone(page);
    for (let index = 0; index < 3; index++) {
      const card = item(index);
      await ensureReceiptTab(page, 'items');
      const label = page.getByTestId('receipt-item-name-' + index);
      await expect(label).toBeVisible();
      const cardBox = await card.boundingBox();
      const labelBox = await label.boundingBox();
      await ensureReceiptTab(page, 'items');
      const priceBox = await page.getByTestId('receipt-item-price-' + index).boundingBox();
      expect(cardBox).not.toBeNull();
      expect(labelBox).not.toBeNull();
      expect(priceBox).not.toBeNull();
      expect(cardBox!.x).toBeGreaterThanOrEqual(-1);
      expect(cardBox!.x + cardBox!.width).toBeLessThanOrEqual(width + 1);
      expect(labelBox!.x).toBeGreaterThanOrEqual(cardBox!.x - 1);
      expect(labelBox!.x + labelBox!.width).toBeLessThanOrEqual(cardBox!.x + cardBox!.width + 1);
      if (labelBox!.y < priceBox!.y + priceBox!.height && priceBox!.y < labelBox!.y + labelBox!.height) {
        expect(labelBox!.x + labelBox!.width).toBeLessThanOrEqual(priceBox!.x + 1);
      }
    }
    await ensureReceiptTab(page, 'items');
    const longLabel = page.getByTestId('receipt-item-name-2');
    const wrap = await longLabel.evaluate((element) => {
      const style = getComputedStyle(element);
      return {
        actualHeight: element.getBoundingClientRect().height,
        lineHeight: parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.2,
        text: element.textContent,
      };
    });
    expect(wrap.text).toBe(longName);
    expect(wrap.actualHeight, 'Long name should wrap at ' + width + ' CSS px').toBeGreaterThan(wrap.lineHeight);
    await fitsPhone(page);
  }

  // The saved receipt contains exactly these edited rows, not just a
  // temporary client-side list: the previous tea name is preserved.
  await page.getByTestId('share-for-claiming-btn').click();
  await expect(page).toHaveURL(/\/split\/[^/]+\/claim(?:\?.*)?$/);
  const shareToken = new URL(page.url()).pathname.split('/').at(-2)!;
  const saved = await trpcResult(await trpcQuery(page.request, 'guest.getSession', { token: shareToken }));
  expect(
    saved.items.map((entry: { name: string; quantity: number; totalPrice: number }) => ({
      name: entry.name,
      quantity: entry.quantity,
      totalPrice: entry.totalPrice,
    })),
  ).toEqual([
    // createClaimSession intentionally expands quantity=2 into independent
    // claimable parts, retaining the edited name and distributing kopecks.
    { name: 'Пицца Маргарита с дополнительным сыром', quantity: 1, totalPrice: 45_000 },
    { name: 'Пицца Маргарита с дополнительным сыром', quantity: 1, totalPrice: 45_000 },
    { name: 'Чай', quantity: 1, totalPrice: 30_000 },
    { name: longName, quantity: 1, totalPrice: 10_000 },
  ]);
  expect(saved.receiptData.total).toBe(130_000);

  // TASK-BILLOK-026: reopen the same saved active receipt; the edit action is
  // immediately accessible and adding positions never recreates the receipt.
  await page.goto('/split/' + shareToken + '/claim');
  await ensureReceiptTab(page, 'items');
  await expect(page.getByTestId('receipt-item-edit-0')).toBeVisible();
  await page.getByTestId('receipt-item-edit-0').click();
  await page.getByTestId('receipt-item-price-0').fill('460,00');
  await page.getByTestId('receipt-item-save-0').click();
  await expect(page.getByTestId('claim-item-0')).toContainText('460,00');
  await page.getByTestId('saved-receipt-add-item').click();
  await page.getByTestId('saved-receipt-new-name').fill('Десерт');
  await page.getByTestId('saved-receipt-new-quantity').fill('2');
  await page.getByTestId('saved-receipt-new-price').fill('301,01');
  await page.getByTestId('saved-receipt-new-save').click();
  await expect(page.getByTestId('claim-item-4')).toContainText('150,51');
  await expect(page.getByTestId('claim-item-5')).toContainText('150,50');
  const updated = await trpcResult(await trpcQuery(page.request, 'guest.getSession', { token: shareToken }));
  expect(updated.id).toBe(saved.id);
  expect(updated.receiptData.total).toBe(161_101);
  expect(updated.people).toEqual(saved.people);
  expect(updated.assignments).toEqual(saved.assignments);
});

test('TASK-BILLOK-002 10–15: one public link auto-expands after two occupied slots and keeps prior people', async ({
  page,
  browser,
}) => {
  test.setTimeout(190_000);
  await loginWithPasskey(page, 'alice@qa.billok.ru');
  await page.goto('/split');
  await page.getByTestId('manual-receipt-name').fill('Общий чек с новыми гостями');
  await page.getByTestId('guest-count-input').fill('2');
  await page.getByTestId('next-assign-btn').click();
  await page.getByTestId('guest-add-item-btn').click();
  const form = page.getByTestId('manual-item-entry-form');
  await form.locator('input').nth(0).fill('Пицца');
  await form.locator('input').nth(1).fill('1');
  await form.locator('input').nth(2).fill('1100,00');
  await page.getByTestId('guest-add-item-submit').click();
  await page.getByTestId('share-for-claiming-btn').click();
  await expect(page).toHaveURL(/\/split\/[^/]+\/claim(?:\?.*)?$/);
  const url = page.url();
  const shareToken = new URL(url).pathname.split('/').at(-2)!;
  const readSession = () => trpcQuery(page.request, 'guest.getSession', { token: shareToken }).then(trpcResult);

  // A guest merely opening the link does not create any person.
  const contexts = [] as Awaited<ReturnType<typeof browser.newContext>>[];
  async function guestBrowser() {
    const context = await browser.newContext({
      baseURL: new URL(url).origin,
      viewport: { width: 320, height: 800 },
      isMobile: true,
      hasTouch: true,
    });
    contexts.push(context);
    return { context, guest: await context.newPage() };
  }
  try {
    const preview = await guestBrowser();
    await preview.guest.goto(url);
    await expect(preview.guest.getByTestId('claim-join-form')).toBeVisible();
    await expect(preview.guest.getByTestId('guest-slot-option-2')).toContainText('Гость 2');
    expect((await readSession()).people).toHaveLength(3);
    await prepareGuestApiJoin(preview.guest);

    const joinApi = async (name: string, key = randomUUID()) => {
      const { guest } = await guestBrowser();
      await guest.goto(url);
      await expect(guest.getByTestId('claim-join-form')).toBeVisible();
      await prepareGuestApiJoin(guest);
      const response = await guestBrowserMutation(guest, 'guest.joinGuestSlot', {
        token: shareToken,
        name,
        joinKey: key,
      });
      expect(response.status).toBe(200);
      const joined = response.body.result.data.json as {
        personId: string;
        personToken: string;
        name: string;
        personIndex: number;
      };
      return { joined, guest, key };
    };

    await page.getByTestId('claim-tab-people').click();
    const first = await joinApi('Лена');
    const second = await joinApi('Павел');
    expect([first.joined.personIndex, second.joined.personIndex]).toEqual([1, 2]);
    await ensureReceiptTab(page, 'people');
    await expect(page.getByTestId('guest-color-person-1')).toContainText('Лена');
    await ensureReceiptTab(page, 'people');
    await expect(page.getByTestId('guest-color-person-2')).toContainText('Павел');
    expect((await readSession()).people).toHaveLength(3);

    // With no free original slots the next visitor simply enters a name and
    // confirms: the server must create a new place without creator approval.
    const third = await guestBrowser();
    await third.guest.goto(url);
    await expect(third.guest.getByTestId('no-free-guest-slots')).toBeVisible();
    await third.guest.getByTestId('claim-name-input').fill('Мария');
    await expect(third.guest.getByTestId('claim-join-btn')).toBeEnabled();
    await third.guest.getByTestId('claim-join-btn').click();
    await expect(third.guest.getByTestId('claim-join-form')).toHaveCount(0);
    await ensureReceiptTab(page, 'people');
    await expect(page.getByTestId('guest-color-person-3')).toContainText('Мария');

    const fourth = await guestBrowser();
    await fourth.guest.goto(url);
    await fourth.guest.getByTestId('claim-name-input').fill('Никита');
    await fourth.guest.getByTestId('claim-join-btn').click();
    await expect(fourth.guest.getByTestId('claim-join-form')).toHaveCount(0);
    await ensureReceiptTab(page, 'people');
    await expect(page.getByTestId('guest-color-person-4')).toContainText('Никита');
    const afterFour = await readSession();
    expect(afterFour.people).toHaveLength(5);
    expect(afterFour.receiptData.guestCount).toBe(4);
    await fitsPhone(third.guest);
    await fitsPhone(fourth.guest);

    // Two arrivals compete for the same once-full shared receipt. Their
    // transactions must serialize into distinct cryptographic identities.
    const [fifth, sixth] = await Promise.all([joinApi('Таня'), joinApi('Саша')]);
    expect(fifth.joined.personId).not.toBe(sixth.joined.personId);
    expect(fifth.joined.personToken).not.toBe(sixth.joined.personToken);
    expect(new Set([fifth.joined.personIndex, sixth.joined.personIndex]).size).toBe(2);
    const full = await readSession();
    expect(full.people).toHaveLength(7);
    expect(full.receiptData.guestCount).toBe(6);
    expect(full.people.map((person: { name: string }) => person.name)).toContain('Мария');
    expect(full.people.map((person: { name: string }) => person.name)).toContain('Никита');

    // A lost response replay cannot insert an eighth guest or return someone
    // else's secret. An old personal link still resumes its original holder.
    const retry = await guestBrowserMutation(fifth.guest, 'guest.joinGuestSlot', {
      token: shareToken,
      name: ' ТАНЯ ',
      joinKey: fifth.key,
    });
    expect(retry.status).toBe(200);
    const retried = retry.body.result.data.json;
    expect(retried.personId).toBe(fifth.joined.personId);
    expect(retried.personToken).toBe(fifth.joined.personToken);
    const copied = await guestBrowserMutation(preview.guest, 'guest.joinGuestSlot', {
      token: shareToken,
      name: 'Таня',
      joinKey: fifth.key,
    });
    expect(copied.status).toBe(403);
    expect((await browserReceiptEvent(preview.guest, shareToken, fifth.joined.personToken)).status).toBe(404);
    expect((await browserReceiptEvent(fifth.guest, shareToken, fifth.joined.personToken)).status).toBe(200);
    expect((await readSession()).people).toHaveLength(7);
    const resumed = await guestBrowserMutation(first.guest, 'guest.resumeSession', {
      token: shareToken,
      personToken: first.joined.personToken,
    });
    expect(resumed.status).toBe(200);
    expect(resumed.body.result.data.json.personId).toBe(first.joined.personId);

    // Creator addition coexists with auto-join without moving earlier people.
    const added = await guestBrowserMutation(page, 'guest.addGuestPlace', {
      token: shareToken,
      requestKey: randomUUID(),
    });
    expect(added.status).toBe(200);
    const invited = await joinApi('Валера');
    expect(invited.joined.personId).toBe(added.body.result.data.json.personId);
    expect((await readSession()).people).toHaveLength(8);

    // Empty names, duplicate names, and a closed receipt must not expand.
    for (const badName of ['', ' Лена ']) {
      const bad = await guestBrowserMutation(preview.guest, 'guest.joinGuestSlot', {
        token: shareToken,
        name: badName,
        joinKey: randomUUID(),
      });
      expect(bad.status, 'Invalid or duplicate name must fail: ' + badName).toBe(badName ? 409 : 400);
    }
    expect((await readSession()).people).toHaveLength(8);
    const ended = await guestBrowserMutation(page, 'guest.expireSession', { token: shareToken });
    expect(ended.status).toBe(200);
    const tooLate = await guestBrowserMutation(preview.guest, 'guest.joinGuestSlot', {
      token: shareToken,
      name: 'Поздний гость',
      joinKey: randomUUID(),
    });
    expect(tooLate.status).toBe(404);
  } finally {
    await Promise.all(contexts.map((ctx) => ctx.close()));
  }
});

test('TASK-BILLOK-002: obsolete create API is closed while existing finalized summary reader works', async () => {
  const owner = await authedContext(users.alice.email, users.alice.password);
  try {
    // A logged-in user cannot revive the removed direct-finalized endpoint.
    const denied = await trpcMutation(owner, 'guest.createSplit', {
      receiptData: {
        merchantName: 'Заблокированный путь',
        subtotal: 1000,
        tax: 0,
        tip: 0,
        total: 1000,
        currency: 'RUB',
      },
      items: [{ name: 'Блюдо', quantity: 1, unitPrice: 1000, totalPrice: 1000 }],
      people: [{ name: 'Илья' }],
      assignments: [{ itemIndex: 0, personIndices: [0] }],
    });
    expect((await trpcError(denied))?.data?.code).toBe('NOT_FOUND');

    // The only supported creation method is a claim session with an
    // account-bound creator. The finalized read route must remain available.
    const created = await trpcMutation(owner, 'guest.createClaimSession', {
      receiptData: { merchantName: 'Чек после очистки', subtotal: 1000, tax: 0, tip: 0, total: 1000, currency: 'RUB' },
      items: [{ name: 'Блюдо', quantity: 1, unitPrice: 1000, totalPrice: 1000 }],
      guestCount: 0,
      joinCreator: true,
    });
    expect(created.ok(), await created.text()).toBe(true);
    const { shareToken, creator } = (await created.json()).result.data.json;
    for (const [operation, payload] of [
      [
        'guest.claimItems',
        {
          token: shareToken,
          personId: creator.personId,
          claimedItemIndices: [0],
        },
      ],
      ['guest.confirmSessionParts', { token: shareToken }],
      ['guest.finalizeSession', { token: shareToken }],
    ] as const) {
      const response = await trpcMutation(owner, operation, payload);
      expect(response.ok(), operation + ': ' + (await response.text())).toBe(true);
    }
    const finalized = await trpcResult(await trpcQuery(owner, 'guest.getSplit', { token: shareToken }));
    expect(finalized.receiptData.merchantName).toBe('Чек после очистки');
    expect(finalized.receiptData.total).toBe(1000);
    expect(finalized.summary).toHaveLength(1);
    expect(finalized.summary[0].total).toBe(1000);
  } finally {
    await owner.dispose();
  }
});

test('anonymous participant chooses only own voluntary tips on mobile', async ({ page, browser }) => {
  test.setTimeout(115_000);
  const owner = await authedContext(users.alice.email, users.alice.password);
  const created = await trpcMutation(owner, 'guest.createClaimSession', {
    receiptData: { merchantName: 'Кафе чаевые', subtotal: 1050, tax: 0, tip: 0, total: 1050, currency: 'RUB' },
    items: [{ name: 'Чай', quantity: 1, unitPrice: 1050, totalPrice: 1050 }],
    people: ['Анна', 'Борис', 'Организатор'],
    creatorName: 'Организатор',
    paidByName: 'Анна',
  });
  const raw = await created.text();
  expect(created.ok(), raw).toBe(true);
  const token = JSON.parse(raw).result.data.json.shareToken as string;

  const second = await browser.newContext({
    viewport: { width: 320, height: 460 },
    isMobile: true,
    hasTouch: true,
  });
  try {
    await page.setViewportSize({ width: 320, height: 460 });
    await page.goto('/split/' + token + '/claim');
    await expect(page.getByTestId('claim-join-form')).toBeVisible();
    await expect(page.getByTestId('personal-tip-card')).toHaveCount(0);

    await page.getByTestId('rejoin-person-0').click();
    await browserGuestIdentity(page, token);
    await expect(page.getByTestId('personal-tip-card')).toBeVisible({ timeout: 15_000 });
    const amount = page.getByTestId('personal-tip-input');
    const save = page.getByTestId('personal-tip-save');
    await expect(amount).toHaveValue('0.00');
    await expect(save).toBeDisabled();
    await amount.fill('1,235');
    await expect(save).toBeDisabled();
    await amount.fill('1,25');
    await expect(save).toBeEnabled();
    await save.click();
    await expect(amount).toHaveValue('1.25', { timeout: 15_000 });
    await expect(save).toBeDisabled();
    await fitsPhone(page);

    // An ordinary guest cannot switch to somebody else's dish assignments.
    // Their own voluntary tip remains editable independently of other guests.
    await ensureReceiptTab(page, 'items');
    await expect(page.getByTestId('dish-person-0-0')).toBeEnabled();
    await ensureReceiptTab(page, 'items');
    await expect(page.getByTestId('dish-person-0-1')).toBeDisabled();
    await expect(page.getByTestId('dish-person-0-2')).toBeDisabled();
    await expect(amount).toHaveValue('1.25');
    await amount.fill('0');
    await save.click();
    await expect(amount).toHaveValue('0.00', { timeout: 15_000 });
    await expect(save).toBeDisabled();

    const visitor = await second.newPage();
    await visitor.goto('/split/' + token + '/claim');
    await visitor.getByTestId('rejoin-person-1').click();
    await browserGuestIdentity(visitor, token);
    const visitorTip = visitor.getByTestId('personal-tip-input');
    await expect(visitorTip).toHaveValue('0.00', { timeout: 15_000 });
    await visitorTip.fill('3,50');
    await visitor.getByTestId('personal-tip-save').click();
    await expect(visitorTip).toHaveValue('3.50', { timeout: 15_000 });
    await expect(visitor.getByTestId('personal-tip-save')).toBeDisabled();
    await visitor.reload({ waitUntil: 'domcontentloaded' });
    await expect(visitorTip).toHaveValue('3.50', { timeout: 15_000 });

    // The minimum positive tip is one kopeck. Editing Boris's amount from
    // another mobile device must never change Anna's saved zero tip.
    await visitorTip.fill('0,01');
    await expect(visitor.getByTestId('personal-tip-save')).toBeEnabled();
    await visitor.getByTestId('personal-tip-save').click();
    await expect(visitorTip).toHaveValue('0.01', { timeout: 15_000 });
    await visitor.reload({ waitUntil: 'domcontentloaded' });
    await expect(visitorTip).toHaveValue('0.01', { timeout: 15_000 });
    await fitsPhone(visitor);

    const state = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    expect(state.people.map((person: { name: string; tipCents: number }) => [person.name, person.tipCents])).toEqual([
      ['Анна', 0],
      ['Борис', 1],
      ['Организатор', 0],
    ]);
    await page.reload();
    await expect(page.getByTestId('personal-tip-input')).toHaveValue('0.00', { timeout: 15_000 });
    await fitsPhone(page);

    // 1.4.15.11.5.1: a shortened viewport approximates the space left
    // when the Android keyboard is open, while large font is enabled.
    // Both the editor and the sticky action bar must stay usable by touch.
    await page.addStyleTag({ content: 'html { font-size: 20px !important; }' });
    for (const [width, value, savedValue] of [
      [320, '0,01', '0.01'],
      [360, '0,02', '0.02'],
    ] as const) {
      await page.setViewportSize({ width, height: 320 });
      const tipInput = page.getByTestId('personal-tip-input');
      const tipSave = page.getByTestId('personal-tip-save');
      await tipInput.fill(value);
      await expect(tipInput).toBeFocused();
      await expect(tipSave).toBeEnabled();
      // 2.19.2.2: the creator-approval hint must not enlarge the fixed
      // action panel and intercept the tip save button on keyboard-sized screens.

      await ensureReceiptTab(page, 'items');

      for (const testId of ['personal-tip-input', 'personal-tip-save', 'dish-person-0-0', 'dish-parts-open-0']) {
        const bounds = await page.getByTestId(testId).evaluate((element) => {
          const rect = element.getBoundingClientRect();
          return { left: rect.left, right: rect.right, height: rect.height };
        });
        expect(bounds.left, testId + ' left at ' + width + 'px').toBeGreaterThanOrEqual(0);
        expect(bounds.right, testId + ' right at ' + width + 'px').toBeLessThanOrEqual(width);
        expect(bounds.height, testId + ' touch height at ' + width + 'px').toBeGreaterThanOrEqual(44);
      }
      await fitsPhone(page);
      await tipSave.click();
      await expect(tipInput).toHaveValue(savedValue, { timeout: 15_000 });
      await expect(tipSave).toBeDisabled();
      await fitsPhone(page);
    }
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('personal-tip-input')).toHaveValue('0.02', { timeout: 15_000 });
    const afterKeyboard = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    expect(
      afterKeyboard.people.map((person: { name: string; tipCents: number }) => [person.name, person.tipCents]),
    ).toEqual([
      ['Анна', 2],
      ['Борис', 1],
      ['Организатор', 0],
    ]);
  } finally {
    await second.close();
    await owner.dispose();
  }
});

// Recover an account-bound creator's legitimate personal link on a fresh
// anonymous browser, without transferring their account session or private key.
async function openAnonymousCreator(page: Page, authenticated: Page, token: string) {
  const identity = await browserGuestIdentity(authenticated, token);
  const link = await guestBrowserMutation(authenticated, 'guest.getOwnGuestPersonalLink', {
    token,
    personToken: identity.personToken,
  });
  expect(link.status).toBe(200);
  const secret = link.body.result.data.json.linkSecret as string;
  expect(secret).toHaveLength(43);
  await page.bringToFront();
  await page.goto('/split/' + token + '/claim#me=' + secret);
  await expect(page.getByTestId('personal-link-offer')).toBeVisible({ timeout: 20_000 });
  await page.getByTestId('personal-link-accept').click();
  const recovered = await browserGuestIdentity(page, token);
  expect(recovered.name).toBe(identity.name);
  expect(recovered.personToken === identity.personToken).toBe(false);
  await expect(page.getByTestId('claim-join-form')).toHaveCount(0, { timeout: 20_000 });
  return recovered;
}

test('Issue 2.14 / 2.20.3: guest unknown and known original portions, real mobile approval, exact RUB', async ({
  page,
  browser,
}) => {
  test.setTimeout(180_000);
  const owner = await authedContext(users.alice.email, users.alice.password);
  const second = await browser.newContext({ viewport: { width: 320, height: 520 }, isMobile: true, hasTouch: true });
  const creatorDevice = await browser.newContext({
    viewport: { width: 320, height: 520 },
    isMobile: true,
    hasTouch: true,
  });
  try {
    const response = await trpcMutation(owner, 'guest.createClaimSession', {
      receiptData: { merchantName: 'Пицца на двоих', subtotal: 800, tax: 0, tip: 0, total: 800, currency: 'RUB' },
      items: [{ name: 'Пицца', quantity: 1, unitPrice: 800, totalPrice: 800 }],
      people: ['Анна', 'Борис'],
      creatorName: 'Анна',
      paidByName: 'Борис',
      joinCreator: true,
    });
    const body = await response.text();
    expect(response.ok(), body).toBe(true);
    const created = JSON.parse(body).result.data.json as {
      shareToken: string;
      creator: { personId: string; personToken: string; name: string };
    };
    const token = created.shareToken;
    const initial = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    const authenticated = await creatorDevice.newPage();
    await loginWithPasskey(authenticated, users.alice.email);
    await authenticated.goto('/split/' + token + '/claim');
    const recovered = await openAnonymousCreator(page, authenticated, token);
    await creatorDevice.close();
    const anna = { personId: created.creator.personId, personToken: recovered.personToken };
    const bobPage = await second.newPage();
    const bobIdentity = await joinBrowserGuest(bobPage, token, 'Борис');
    const boris = { personId: initial.people[1].id as string, personToken: bobIdentity.personToken };
    await page.bringToFront();

    // Restoration is async: wait for the joined view, not the public guest
    // preview that uses the same URL and has no allocation progress.
    await page.goto('/split/' + token + '/claim', { waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('dish-people-0')).toBeVisible({ timeout: 25_000 });
    await expect(page.getByTestId('guest-claimed-parts-progress-0')).toContainText('Всего заявлено частей: 0');
    await expect(page.getByTestId('unclaimed-total')).toContainText('8,00');
    await expect(page.getByTestId('guest-parts-preliminary')).toBeVisible();
    // 2.20.3: the optional original is meaningful even at zero claims.
    const emptyKnown = await trpcMutation(owner, 'guest.setKnownItemParts', {
      token,
      itemIndex: 0,
      totalParts: 8,
    });
    expect(emptyKnown.ok(), await emptyKnown.text()).toBe(true);
    await expect(page.getByTestId('guest-claimed-parts-progress-0')).toContainText(
      'Осталось нераспределённых частей: 8',
      { timeout: 15_000 },
    );
    const unknownAgain = await trpcMutation(owner, 'guest.setKnownItemParts', {
      token,
      itemIndex: 0,
      totalParts: null,
    });
    expect(unknownAgain.ok(), await unknownAgain.text()).toBe(true);
    await expect(page.getByTestId('guest-claimed-parts-progress-0')).toContainText('Исходное количество неизвестно', {
      timeout: 15_000,
    });

    for (const guest of [anna, boris]) {
      const guestPage = guest.personId === anna.personId ? page : bobPage;
      const res = await guestBrowserMutation(guestPage, 'guest.claimItems', {
        token,
        personId: guest.personId,
        personToken: guest.personToken,
        claimedItemIndices: [0],
      });
      expect(res.status).toBe(200);
    }

    const alicePage = page;
    await alicePage.goto('/split/' + token + '/claim', { waitUntil: 'domcontentloaded' });
    await bobPage.goto('/split/' + token + '/claim', { waitUntil: 'domcontentloaded' });
    await expect(alicePage.getByTestId('dish-people-0')).toBeVisible({ timeout: 25_000 });
    await expect(bobPage.getByTestId('dish-people-0')).toBeVisible({ timeout: 25_000 });
    await ensureReceiptTab(alicePage, 'items');
    await alicePage.getByTestId('dish-parts-open-0').click();
    await ensureReceiptTab(bobPage, 'items');
    await bobPage.getByTestId('dish-parts-open-0').click();
    await ensureReceiptTab(alicePage, 'items');
    const aliceInput = alicePage.getByTestId('dish-parts-input-0-0');
    await ensureReceiptTab(bobPage, 'items');
    const bobInput = bobPage.getByTestId('dish-parts-input-0-1');
    await expect(alicePage.getByTestId('guest-parts-preliminary')).toContainText('Предварительный расчёт');
    await expect(alicePage.getByTestId('guest-claimed-parts-progress-0')).toContainText('Всего заявлено частей: 2');
    await expect(bobPage.getByTestId('guest-claimed-parts-progress-0')).not.toContainText('Осталось');
    await expect(aliceInput).toHaveValue('1', { timeout: 15_000 });
    await expect(bobInput).toHaveValue('1', { timeout: 15_000 });
    await aliceInput.fill('-1');
    await ensureReceiptTab(alicePage, 'items');
    await expect(alicePage.getByTestId('dish-parts-save-0')).toBeDisabled();
    await aliceInput.fill('3');
    await bobInput.fill('5');
    await ensureReceiptTab(alicePage, 'items');
    await alicePage.getByTestId('dish-parts-save-0').click();
    await ensureReceiptTab(bobPage, 'items');
    await bobPage.getByTestId('dish-parts-save-0').click();
    await expect(alicePage.getByTestId('dish-parts-count-0-0')).toHaveText('3', { timeout: 15_000 });
    await expect(bobPage.getByTestId('dish-parts-count-0-1')).toHaveText('5', { timeout: 15_000 });

    await expect
      .poll(
        async () => {
          const stored = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
          return stored.assignments[0].partsByPersonId;
        },
        { timeout: 15_000 },
      )
      .toEqual({ [anna.personId]: 3, [boris.personId]: 5 });
    const snapshot = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    expect(snapshot.items[0].totalPrice).toBe(800);
    await expect(alicePage.getByTestId('guest-claimed-parts-progress-0')).toContainText('Всего заявлено частей: 8', {
      timeout: 15_000,
    });
    await expect(bobPage.getByTestId('guest-claimed-parts-progress-0')).toContainText(
      'Исходное количество неизвестно',
      { timeout: 15_000 },
    );

    // 2.20.2: the original count is optional. The logged-in creator may set
    // it by API; both anonymous personal-link devices see the exact remainder.
    await expect(alicePage.getByTestId('guest-known-parts-editor-0')).toHaveCount(0);
    const knownTen = await trpcMutation(owner, 'guest.setKnownItemParts', {
      token,
      itemIndex: 0,
      totalParts: 10,
    });
    expect(knownTen.ok(), await knownTen.text()).toBe(true);
    await expect(alicePage.getByTestId('guest-claimed-parts-progress-0')).toContainText(
      'Осталось нераспределённых частей: 2',
      { timeout: 15_000 },
    );
    await expect(bobPage.getByTestId('guest-claimed-parts-progress-0')).toContainText(
      'Осталось нераспределённых частей: 2',
      { timeout: 15_000 },
    );
    const overLimit = await guestBrowserMutation(bobPage, 'guest.setMyItemParts', {
      token,
      personId: boris.personId,
      personToken: boris.personToken,
      itemIndex: 0,
      parts: 8,
    });
    expect(overLimit.status).toBe(412);
    const knownEight = await trpcMutation(owner, 'guest.setKnownItemParts', {
      token,
      itemIndex: 0,
      totalParts: 8,
    });
    expect(knownEight.ok(), await knownEight.text()).toBe(true);
    await expect(alicePage.getByTestId('guest-claimed-parts-progress-0')).toContainText(
      'Осталось нераспределённых частей: 0',
      { timeout: 15_000 },
    );
    const invalidOriginal = await trpcMutation(owner, 'guest.setKnownItemParts', {
      token,
      itemIndex: 0,
      totalParts: 7,
    });
    expect(invalidOriginal.ok()).toBe(false);
    const clearedKnown = await trpcMutation(owner, 'guest.setKnownItemParts', {
      token,
      itemIndex: 0,
      totalParts: null,
    });
    expect(clearedKnown.ok(), await clearedKnown.text()).toBe(true);
    await expect(bobPage.getByTestId('guest-claimed-parts-progress-0')).toContainText(
      'Исходное количество неизвестно',
      { timeout: 15_000 },
    );
    const storedAfterKnown = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    expect(storedAfterKnown.assignments[0].partsByPersonId).toEqual({ [anna.personId]: 3, [boris.personId]: 5 });
    expect(storedAfterKnown.receiptData.knownPartsByItem).toEqual({});

    // Both devices can write the same session concurrently. The row-level
    // transaction retry must preserve both changes rather than last-write-wins.
    const simultaneous = await Promise.all([
      guestBrowserMutation(alicePage, 'guest.setMyItemParts', {
        token,
        personId: anna.personId,
        personToken: anna.personToken,
        itemIndex: 0,
        parts: 4,
      }),
      guestBrowserMutation(bobPage, 'guest.setMyItemParts', {
        token,
        personId: boris.personId,
        personToken: boris.personToken,
        itemIndex: 0,
        parts: 6,
      }),
    ]);
    for (const response of simultaneous) expect(response.status).toBe(200);
    await expect
      .poll(
        async () => {
          const stored = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
          return stored.assignments[0].partsByPersonId;
        },
        { timeout: 15_000 },
      )
      .toEqual({ [anna.personId]: 4, [boris.personId]: 6 });
    const restoreAnna = await guestBrowserMutation(alicePage, 'guest.setMyItemParts', {
      token,
      personId: anna.personId,
      personToken: anna.personToken,
      itemIndex: 0,
      parts: 3,
    });
    expect(restoreAnna.status).toBe(200);
    const restoreBoris = await guestBrowserMutation(bobPage, 'guest.setMyItemParts', {
      token,
      personId: boris.personId,
      personToken: boris.personToken,
      itemIndex: 0,
      parts: 5,
    });
    expect(restoreBoris.status).toBe(200);
    await expect
      .poll(
        async () => {
          const stored = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
          return stored.assignments[0].partsByPersonId;
        },
        { timeout: 15_000 },
      )
      .toEqual({ [anna.personId]: 3, [boris.personId]: 5 });
    // The per-dish editor closes after a successful save. Reopen it for
    // geometry diagnostics at every mobile width, without changing saved parts.
    await ensureReceiptTab(alicePage, 'items');
    await alicePage.getByTestId('dish-parts-open-0').click();
    await expect(aliceInput).toHaveValue('3', { timeout: 15_000 });
    const otherInput = alicePage.getByTestId('dish-parts-input-0-1');
    await expect(otherInput).toHaveValue('5');
    await aliceInput.fill('2');
    const remoteUpdate = await guestBrowserMutation(bobPage, 'guest.setMyItemParts', {
      token,
      personId: boris.personId,
      personToken: boris.personToken,
      itemIndex: 0,
      parts: 6,
    });
    expect(remoteUpdate.status).toBe(200);
    await expect(otherInput).toHaveValue('6', { timeout: 15_000 });
    await expect(aliceInput).toHaveValue('2');
    // Untouched field reflects the concurrent write; it is not included
    // in the local save. Restore the remote value for the existing flow.
    const remoteRestore = await guestBrowserMutation(bobPage, 'guest.setMyItemParts', {
      token,
      personId: boris.personId,
      personToken: boris.personToken,
      itemIndex: 0,
      parts: 5,
    });
    expect(remoteRestore.status).toBe(200);
    await expect(otherInput).toHaveValue('5', { timeout: 15_000 });
    await expect(aliceInput).toHaveValue('2');
    await aliceInput.fill('3');
    await expect(alicePage.getByTestId('dish-parts-save-0')).toBeDisabled();
    for (const width of [320, 360, 393, 412, 430, 480, 600, 720]) {
      await alicePage.setViewportSize({ width, height: 520 });
      await aliceInput.scrollIntoViewIfNeeded();
      const bounds = await aliceInput.boundingBox();
      expect(bounds, 'Personal parts input at ' + width + 'px').not.toBeNull();
      expect(bounds!.x).toBeGreaterThanOrEqual(-1);
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width + 1);
      expect(bounds!.height).toBeGreaterThanOrEqual(44);
      await fitsPhone(alicePage);
    }
    await expect(alicePage.getByTestId('person-total-0')).toContainText('3,00', { timeout: 15_000 });
    await expect(alicePage.getByTestId('person-total-1')).toContainText('5,00', { timeout: 15_000 });

    // Knowing a different guest's personId is not enough to edit their count.
    const forbidden = await guestBrowserMutation(bobPage, 'guest.setMyItemParts', {
      token,
      personId: anna.personId,
      personToken: boris.personToken,
      itemIndex: 0,
      parts: 99,
    });
    expect(forbidden.status).toBe(403);
    const unchanged = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    expect(unchanged.assignments[0].partsByPersonId).toEqual({ [anna.personId]: 3, [boris.personId]: 5 });

    // The editor remains open across viewport checks; do not close it by
    // pressing its toggle again before changing the person's own value.
    // A personal correction and finalization must retain exactly one payer and all 800 kopecks.
    await ensureReceiptTab(alicePage, 'items');
    await expect(aliceInput).toBeVisible();
    await aliceInput.fill('2');
    await alicePage.getByTestId('dish-parts-save-0').click();
    await expect
      .poll(
        async () => {
          const stored = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
          return stored.assignments[0].partsByPersonId[anna.personId];
        },
        { timeout: 15_000 },
      )
      .toBe(2);
    // A server-side poll can see the new value before the in-flight browser
    // mutation has refreshed its local cache. Wait for the actual displayed
    // allocation (3 + 5 -> 2 + 5), not only an HTTP GET from a second context.
    await expect(alicePage.getByTestId('guest-claimed-parts-progress-0')).toContainText('Всего заявлено частей: 7', {
      timeout: 15_000,
    });
    await expect(alicePage.getByTestId('dish-parts-count-0-0')).toHaveText('2', { timeout: 15_000 });
    await ensureReceiptTab(alicePage, 'items');
    await alicePage.getByTestId('dish-parts-open-0').click();
    const portionSave = alicePage.getByTestId('dish-parts-save-0');
    await expect(portionSave).toBeDisabled();
    await aliceInput.fill('3');
    await expect(portionSave).toBeEnabled({ timeout: 15_000 });
    await portionSave.click();
    // The controlled input changes before the mutation is committed. Never
    // finalize based only on the visible draft: wait for the personal token's
    // durable server value, which is what finalization actually uses.
    await expect
      .poll(
        async () => {
          const stored = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
          return stored.assignments[0].partsByPersonId[anna.personId];
        },
        { timeout: 15_000 },
      )
      .toBe(3);
    await expect(alicePage.getByTestId('dish-parts-count-0-0')).toHaveText('3', { timeout: 15_000 });

    // 2.20.3: creator enters the original count in the mobile UI.

    await loginWithPasskey(alicePage, users.alice.email);
    await alicePage.goto('/split/' + token + '/claim', { waitUntil: 'domcontentloaded' });
    await ensureReceiptTab(alicePage, 'items');
    await alicePage.getByTestId('dish-parts-open-0').click();
    const original = alicePage.getByTestId('guest-known-parts-input-0');
    const saveOriginal = alicePage.getByTestId('guest-known-parts-save-0');
    await expect(original).toBeVisible();
    await expect(bobPage.getByTestId('guest-known-parts-editor-0')).toHaveCount(0);
    await original.fill('10');
    await saveOriginal.click();
    await expect(alicePage.getByTestId('guest-claimed-parts-progress-0')).toContainText(
      'Осталось нераспределённых частей: 2',
      { timeout: 15_000 },
    );
    await expect(bobPage.getByTestId('guest-claimed-parts-progress-0')).toContainText(
      'Осталось нераспределённых частей: 2',
      { timeout: 15_000 },
    );
    // A known remainder prevents both creator approval and direct API finalization.
    await expect(alicePage.getByTestId('guest-confirm-parts-btn')).toHaveCount(0);
    const premature = await trpcMutation(owner, 'guest.confirmSessionParts', { token });
    expect(premature.ok()).toBe(false);
    const unfinished = await trpcMutation(owner, 'guest.finalizeSession', { token });
    expect(unfinished.ok()).toBe(false);
    await original.fill('8');
    await saveOriginal.click();
    await expect(alicePage.getByTestId('guest-claimed-parts-progress-0')).toContainText(
      'Осталось нераспределённых частей: 0',
      { timeout: 15_000 },
    );
    // An extra slice cannot be saved by another device when all 8 are taken.
    const exceed = await guestBrowserMutation(bobPage, 'guest.setMyItemParts', {
      token,
      personId: boris.personId,
      personToken: boris.personToken,
      itemIndex: 0,
      parts: 6,
    });
    expect(exceed.status).toBe(412);
    const stillEight = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    expect(stillEight.assignments[0].partsByPersonId).toEqual({ [anna.personId]: 3, [boris.personId]: 5 });
    for (const width of [320, 360, 430, 480, 600, 720]) {
      await alicePage.setViewportSize({ width, height: 520 });
      await original.scrollIntoViewIfNeeded();
      const rect = await original.boundingBox();
      expect(rect, 'Known original input at ' + width).not.toBeNull();
      expect(rect!.x).toBeGreaterThanOrEqual(-1);
      expect(rect!.x + rect!.width).toBeLessThanOrEqual(width + 1);
      await fitsPhone(alicePage);
    }
    const finish = alicePage.getByTestId('finalize-btn');
    await expect(finish).toBeVisible();
    await finish.click();
    const finalizeDialog = alicePage.getByRole('alertdialog');
    await expect(finalizeDialog).toBeVisible();
    await finalizeDialog.getByRole('button', { name: 'Отмена', exact: true }).click();
    await expect(finalizeDialog).toBeHidden();
    expect((await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }))).status).toBe('CLAIMING');

    await finish.click();
    const oldRevision = (await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }))).finalizationRevision;
    const change = await trpcMutation(owner, 'guest.setKnownItemParts', { token, itemIndex: 0, totalParts: 9 });
    expect(change.ok(), await change.text()).toBe(true);
    await finalizeDialog.getByRole('button', { name: 'Завершить', exact: true }).click();
    await expect(alicePage.getByTestId('guest-claimed-parts-progress-0')).toContainText(
      'Осталось нераспределённых частей: 1',
    );
    expect((await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }))).status).toBe('CLAIMING');
    await expect(finish).toHaveCount(0);
    const stale = await trpcMutation(owner, 'guest.finalizeSession', { token, expectedRevision: oldRevision });
    expect(stale.ok()).toBe(false);
    await original.fill('8');
    await saveOriginal.click();
    await expect(finish).toBeVisible();
    await finish.click();
    await finalizeDialog.getByRole('button', { name: 'Завершить', exact: true }).click();
    await expect(alicePage.getByTestId('finalized-bill-total')).toContainText('8,00', { timeout: 20_000 });
    const finalized = await trpcResult(await trpcQuery(owner, 'guest.getSplit', { token }));
    expect(finalized.summary.map((entry: { itemTotal: number }) => entry.itemTotal)).toEqual([300, 500]);
    expect(finalized.summary.reduce((sum: number, entry: { total: number }) => sum + entry.total, 0)).toBe(800);
    expect(finalized.assignments[0].portions).toEqual([3, 5]);
  } finally {
    await creatorDevice.close();
    await second.close();
    await owner.dispose();
  }
});

test('Issue 2.16.3: nine one-kopeck guest dishes balance 3:3:3 in preview, final result and six mobile widths', async ({
  page,
  browser,
}) => {
  test.setTimeout(180_000);
  const owner = await authedContext(users.alice.email, users.alice.password);
  const otherDevice = await browser.newContext({
    viewport: { width: 320, height: 520 },
    isMobile: true,
    hasTouch: true,
  });
  const thirdDevice = await browser.newContext({ viewport: { width: 360, height: 520 }, isMobile: true });
  try {
    const inputItems = Array.from({ length: 9 }, (_, index) => ({
      name: 'Блюдо ' + (index + 1),
      quantity: 1,
      unitPrice: 1,
      totalPrice: 1,
    }));
    const creation = await trpcMutation(owner, 'guest.createClaimSession', {
      receiptData: { merchantName: 'Девять копеек', subtotal: 9, tax: 0, tip: 0, total: 9, currency: 'RUB' },
      items: inputItems,
      people: ['Анна', 'Борис', 'Виктор'],
      creatorName: 'Анна',
      paidByName: 'Борис',
      joinCreator: true,
    });
    const creationBody = await creation.text();
    expect(creation.ok(), creationBody).toBe(true);
    const created = JSON.parse(creationBody).result.data.json as {
      shareToken: string;
      creator: { personId: string; personToken: string; name: string };
    };
    const token = created.shareToken;
    const initial = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    const borisPage = await otherDevice.newPage();
    const victorPage = await thirdDevice.newPage();
    await joinBrowserGuest(borisPage, token, 'Борис');
    await joinBrowserGuest(victorPage, token, 'Виктор');
    await loginWithPasskey(page, users.alice.email);
    await page.goto('/split/' + token + '/claim');
    await browserGuestIdentity(page, token);
    for (const participant of initial.people) {
      const response = await trpcMutation(owner, 'guest.claimItems', {
        token,
        personId: participant.id,
        claimedItemIndices: inputItems.map((_, index) => index),
      });
      expect(response.ok(), await response.text()).toBe(true);
    }
    const stored = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    expect(stored.receiptData.roundingBalanced).toBe(true);
    expect(stored.items.map((entry: { totalPrice: number }) => entry.totalPrice)).toEqual(Array(9).fill(1));
    expect(stored.assignments).toHaveLength(9);

    await page.goto('/split/' + token + '/claim', { waitUntil: 'domcontentloaded' });
    for (const index of [0, 1, 2]) {
      await expect(page.getByTestId('person-total-' + index)).toContainText('0,03', { timeout: 15_000 });
    }
    await expect(page.getByTestId('unclaimed-total')).toHaveCount(0);
    // A fully balanced nine-dish receipt must not show a fictitious correction.
    await expect(page.locator('[data-testid^="guest-preview-rounding-correction-"]')).toHaveCount(0);

    for (const width of [320, 360, 430, 480, 600, 720]) {
      await page.setViewportSize({ width, height: 520 });
      const card = page.getByTestId('person-total-0');
      await card.scrollIntoViewIfNeeded();
      const bounds = await card.boundingBox();
      expect(bounds, 'Guest rounding preview at ' + width).not.toBeNull();
      expect(bounds!.x).toBeGreaterThanOrEqual(-1);
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width + 1);
      await fitsPhone(page);
    }

    const approved = await trpcMutation(owner, 'guest.confirmSessionParts', { token });
    expect(approved.ok(), await approved.text()).toBe(true);
    const finish = await trpcMutation(owner, 'guest.finalizeSession', { token });
    expect(finish.ok(), await finish.text()).toBe(true);
    const result = await trpcResult(await trpcQuery(owner, 'guest.getSplit', { token }));
    expect(result.receiptData.total).toBe(9);
    expect(result.summary.map((entry: { itemTotal: number }) => entry.itemTotal)).toEqual([3, 3, 3]);
    expect(result.summary.reduce((sum: number, entry: { total: number }) => sum + entry.total, 0)).toBe(9);
    expect(
      result.summary.every((entry: { itemTotal: number; total: number }) => entry.itemTotal >= 0 && entry.total >= 0),
    ).toBe(true);

    await page.goto('/split/' + token, { waitUntil: 'networkidle' });
    await expect(page.getByTestId('split-result')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('split-result-total')).toContainText('0,09');
    await expect(page.locator('[data-testid^="guest-result-rounding-correction-"]')).toHaveCount(0);
    for (const width of [320, 360, 430, 480, 600, 720]) {
      await page.setViewportSize({ width, height: 520 });
      for (const index of [0, 1, 2]) {
        const card = page.getByTestId('person-card-' + index);
        await expect(card.getByTestId('person-total-' + index)).toContainText('0,03');
        const lines = await card.getByTestId('line-amount').allTextContents();
        expect(lines).toHaveLength(9);
        const totalLines = lines.reduce((sum, value) => {
          const cents = Number(value.replace(/[^\d,]/g, '').replace(',', '.')) * 100;
          expect(Number.isInteger(cents)).toBe(true);
          expect(cents).toBeGreaterThanOrEqual(0);
          return sum + cents;
        }, 0);
        expect(totalLines).toBe(3);
        await card.scrollIntoViewIfNeeded();
        const bounds = await card.boundingBox();
        expect(bounds, 'Finalized guest card ' + index + ' at ' + width).not.toBeNull();
        expect(bounds!.x).toBeGreaterThanOrEqual(-1);
        expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width + 1);
      }
      await fitsPhone(page);
    }
  } finally {
    await thirdDevice.close();
    await otherDevice.close();
    await owner.dispose();
  }
});

test('mobile guest finalization reconciles personal tips for three dining participants', async ({ page, browser }) => {
  test.setTimeout(150_000);
  // Capture only HTTP status codes, not private person tokens or links.
  const paymentReadFailures: number[] = [];
  page.on('response', (response) => {
    if (response.url().includes('/api/trpc/guest.getMyPaymentDeclaration') && response.status() >= 400) {
      paymentReadFailures.push(response.status());
    }
  });
  const owner = await authedContext(users.alice.email, users.alice.password);
  const otherDevice = await browser.newContext({
    viewport: { width: 320, height: 560 },
    isMobile: true,
    hasTouch: true,
  });
  const creatorDevice = await browser.newContext({
    viewport: { width: 320, height: 560 },
    isMobile: true,
    hasTouch: true,
  });
  const thirdDevice = await browser.newContext({
    viewport: { width: 320, height: 560 },
    isMobile: true,
    hasTouch: true,
  });
  try {
    const response = await trpcMutation(owner, 'guest.createClaimSession', {
      receiptData: { merchantName: 'Ужин без налога', subtotal: 1001, tax: 0, tip: 0, total: 1001, currency: 'RUB' },
      items: [{ name: 'Ужин', quantity: 1, unitPrice: 1001, totalPrice: 1001 }],
      people: ['Анна', 'Борис', 'Виктор'],
      creatorName: 'Анна',
      paidByName: 'Борис',
      joinCreator: true,
    });
    const body = await response.text();
    expect(response.ok(), body).toBe(true);
    const created = JSON.parse(body).result.data.json as {
      shareToken: string;
      creator: { personId: string; personToken: string; name: string };
    };
    const token = created.shareToken;
    const initial = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    const creatorPage = await creatorDevice.newPage();
    await loginWithPasskey(creatorPage, users.alice.email);
    await creatorPage.goto('/split/' + token + '/claim');
    const recovered = await openAnonymousCreator(page, creatorPage, token);
    await creatorDevice.close();
    const anna = { personId: created.creator.personId, personToken: recovered.personToken };
    const otherPage = await otherDevice.newPage();
    const payerIdentity = await joinBrowserGuest(otherPage, token, 'Борис');
    const boris = { personId: initial.people[1].id as string, personToken: payerIdentity.personToken };
    const victorPage = await thirdDevice.newPage();
    const victorIdentity = await joinBrowserGuest(victorPage, token, 'Виктор');
    const victor = { personId: initial.people[2].id as string, personToken: victorIdentity.personToken };
    for (const [guestPage, guest] of [
      [page, anna],
      [otherPage, boris],
      [victorPage, victor],
    ] as const) {
      const claimed = await guestBrowserMutation(guestPage, 'guest.claimItems', {
        token,
        personId: guest.personId,
        personToken: guest.personToken,
        claimedItemIndices: [0],
      });
      expect(claimed.status).toBe(200);
    }
    await page.bringToFront();

    // Anna voluntarily tips 1.25 RUB via the actual mobile editor. Boris leaves
    // zero by default, and Victor tips 0.75 RUB for his shared portion.
    await page.goto('/split/' + token + '/claim', { waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('personal-tip-input')).toHaveValue('0.00', { timeout: 15_000 });
    await page.getByTestId('personal-tip-input').fill('1,25');
    await page.getByTestId('personal-tip-save').click();
    await expect(page.getByTestId('personal-tip-input')).toHaveValue('1.25', { timeout: 15_000 });
    const victorTip = await guestBrowserMutation(victorPage, 'guest.setPersonalTip', {
      token,
      personId: victor.personId,
      personToken: victor.personToken,
      tipCents: 75,
    });
    expect(victorTip.status).toBe(200);
    await thirdDevice.close();

    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('finalize-btn')).toHaveCount(0);

    // The anonymous personal-link page cannot approve for the registered creator.
    await expect(page.getByTestId('guest-confirm-parts-btn')).toHaveCount(0);
    const approved = await trpcMutation(owner, 'guest.confirmSessionParts', { token });
    expect(approved.ok(), await approved.text()).toBe(true);
    // A live poll updates the guest's open page without a reload.

    // 3.4: the original personal token on this anonymous device does NOT
    // authorize finalization. Only the logged-in creator may finish by API.
    await expect(page.getByTestId('finalize-btn')).toHaveCount(0);
    const unauthorized = await guestBrowserMutation(page, 'guest.finalizeSession', {
      token,
      personId: anna.personId,
      personToken: anna.personToken,
    });
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.body.error.json.data.code).toBe('UNAUTHORIZED');
    const finishedByCreator = await trpcMutation(owner, 'guest.finalizeSession', { token });
    expect(finishedByCreator.ok(), await finishedByCreator.text()).toBe(true);

    await expect(page.getByText('Расчёт завершён')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('finalized-person-total-0')).toContainText('4,59');
    await expect(page.getByTestId('finalized-person-total-1')).toContainText('3,34');
    await expect(page.getByTestId('finalized-person-total-2')).toContainText('4,08');
    await expect(page.getByTestId('finalized-food-total')).toContainText('10,01');
    await expect(page.getByTestId('finalized-waiter-tip-total')).toContainText('2,00');
    await expect(page.getByText('Всего чаевых официанту')).toBeVisible();
    await expect(page.getByTestId('finalized-bill-total')).toContainText('12,01');
    // Anna is the creator, not the payer: this breakdown belongs to Boris.
    await expect(page.getByTestId('guest-payer-reimbursements')).toHaveCount(0);
    await expect(page.getByTestId('guest-payer-sbp-form')).toHaveCount(0);
    await expect(page.getByTestId('guest-personal-reimbursement')).toBeVisible();
    await expect(page.getByTestId('guest-personal-reimbursement')).toContainText('Борис');
    await expect(page.getByTestId('guest-personal-reimbursement-amount')).toContainText('4,59');

    // 5.12: an anonymous Android guest has the opt-in Web Push panel,
    // but persistent 5.11 on-site notifications do not require browser Push.
    const pushPanel = page.getByTestId('guest-web-push-controls');
    await expect(pushPanel).toBeVisible({ timeout: 15_000 });
    await expect(pushPanel).toContainText('Уведомления сохраняются в BillOK');
    // QA has no deployment VAPID keys: do not request permission or register
    // a browser push endpoint before production has been explicitly enabled.
    await expect(pushPanel.getByTestId('guest-web-push-unavailable')).toBeVisible({
      timeout: 15_000,
    });
    await expect(pushPanel.getByTestId('guest-web-push-enable')).toHaveCount(0);
    await expect(pushPanel).not.toContainText('Web Push');
    await expect(page.getByTestId('guest-personal-reimbursement')).not.toContainText(
      'подтверждение поступления пока недоступны',
    );
    await expect(page.getByTestId('guest-personal-reimbursement')).toContainText(
      'Плательщик проверит поступление денег.',
    );

    // The public summary must not replace this guest's private settlement.
    // Navigation in both directions preserves their own total and payer.
    await page.getByRole('link', { name: 'Посмотреть итоги' }).click();
    await expect(page.getByTestId('split-result')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('split-result-total')).toContainText('12,01');
    await expect(page.getByTestId('split-result-food-total')).toContainText('10,01');
    await expect(page.getByTestId('split-result-personal-tips')).toContainText('2,00');
    const backToClaim = page.getByTestId('split-result-back-to-claim');
    await expect(backToClaim).toBeVisible();
    expect((await backToClaim.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await backToClaim.click();
    await expect(page.getByTestId('guest-personal-reimbursement-amount')).toContainText('4,59', {
      timeout: 15_000,
    });
    await expect(page.getByTestId('guest-personal-reimbursement')).toContainText('Борис');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('finalized-bill-total')).toContainText('12,01', { timeout: 15_000 });
    await expect(page.getByTestId('guest-personal-reimbursement-amount')).toContainText('4,59');
    await fitsPhone(page);

    // 1.4.15.11.5.2: mobile end-to-end acceptance for the finalized receipt.
    // Hard reload at each width avoids carrying stale mobile viewport offsets.
    for (const width of [320, 360, 430, 480, 600, 720]) {
      await page.setViewportSize({ width, height: 300 });
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.addStyleTag({ content: 'html { font-size: 20px !important; }' });
      await expect(page.getByTestId('finalized-bill-total')).toContainText('12,01', { timeout: 15_000 });
      await expect(page.getByTestId('finalized-food-total')).toContainText('10,01');
      await expect(page.getByTestId('finalized-waiter-tip-total')).toContainText('2,00');
      await expect(page.getByTestId('guest-personal-reimbursement-amount')).toContainText('4,59');
      await expect(page.getByTestId('guest-personal-reimbursement')).toContainText('Борис');
      await expect(page.locator('#settle-amount')).toHaveCount(0);
      await expect(page.getByTestId('guest-mark-paid')).toBeVisible({ timeout: 15000 });
      for (const id of ['guest-personal-reimbursement-amount', 'guest-copy-reimbursement-amount', 'guest-mark-paid']) {
        const target = page.getByTestId(id);
        await target.scrollIntoViewIfNeeded();
        const box = await target.boundingBox();
        expect(box!.x, id + ' left at ' + width).toBeGreaterThanOrEqual(-1);
        expect(box!.x + box!.width, id + ' right at ' + width).toBeLessThanOrEqual(width + 1);
        if (id !== 'guest-personal-reimbursement-amount')
          expect(box!.height, id + ' touch height at ' + width).toBeGreaterThanOrEqual(44);
      }
      await fitsPhone(page);
      for (const testId of ['guest-view-summary-link', 'copy-link-btn', 'personal-link-btn']) {
        await ensureReceiptTab(page, testId === 'guest-view-summary-link' ? 'items' : 'links');
        const bounds = await page.getByTestId(testId).evaluate((element) => {
          const rect = element.getBoundingClientRect();
          return { left: rect.left, right: rect.right, height: rect.height };
        });
        expect(bounds.left, testId + ' left at ' + width + 'px').toBeGreaterThanOrEqual(0);
        expect(bounds.right, testId + ' right at ' + width + 'px').toBeLessThanOrEqual(width);
        expect(bounds.height, testId + ' touch height at ' + width + 'px').toBeGreaterThanOrEqual(44);
      }

      await ensureReceiptTab(page, 'items');
      await page.getByTestId('guest-view-summary-link').click();
      await expect(page.getByTestId('split-result')).toBeVisible({ timeout: 15_000 });
      await page.addStyleTag({ content: 'html { font-size: 20px !important; }' });
      await expect(page.getByTestId('split-result-total')).toContainText('12,01');
      await expect(page.getByTestId('split-result-food-total')).toContainText('10,01');
      await expect(page.getByTestId('split-result-personal-tips')).toContainText('2,00');
      await fitsPhone(page);
      for (const testId of ['split-result-back-to-claim', 'copy-link-btn', 'share-btn']) {
        if (testId !== 'split-result-back-to-claim') await page.getByTestId('claim-tab-links').click();
        const bounds = await page.getByTestId(testId).evaluate((element) => {
          const rect = element.getBoundingClientRect();
          return { left: rect.left, right: rect.right, height: rect.height };
        });
        expect(bounds.left, testId + ' left at ' + width + 'px').toBeGreaterThanOrEqual(0);
        expect(bounds.right, testId + ' right at ' + width + 'px').toBeLessThanOrEqual(width);
        expect(bounds.height, testId + ' touch height at ' + width + 'px').toBeGreaterThanOrEqual(44);
      }
      const backToClaim = page.getByTestId('split-result-back-to-claim');
      await backToClaim.scrollIntoViewIfNeeded();
      const hit = await backToClaim.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        const centerX = rect.left + rect.width / 2;
        const centerY = rect.top + rect.height / 2;
        const target = document.elementFromPoint(centerX, centerY);
        const footer = document.querySelector('[data-testid="split-result-actions"]');
        return {
          centerY,
          buttonTop: rect.top,
          footerPosition: footer ? getComputedStyle(footer).position : 'missing',
          coveringElement: target?.tagName ?? 'none',
          coveringTestId: target?.getAttribute('data-testid') ?? null,
          clickable: target === element || element.contains(target),
        };
      });
      expect(hit.footerPosition, 'Footer at ' + width + 'px: ' + JSON.stringify(hit)).toBe('static');
      expect(hit.clickable, 'Back to receipt blocked at ' + width + 'px: ' + JSON.stringify(hit)).toBe(true);
      await backToClaim.click();
      await expect(page.getByTestId('guest-personal-reimbursement-amount')).toContainText('4,59', {
        timeout: 15_000,
      });
      await expect(page.getByTestId('guest-personal-reimbursement')).toContainText('Борис');
      await fitsPhone(page);
    }
    // Restore a normal font before testing the remaining payment workflow.
    await page.reload({ waitUntil: 'domcontentloaded' });

    // A participant can copy the exact RUB amount (with comma and kopecks)
    // to paste into their bank app; this does not report a payment.
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async (value: string) => {
            (window as Window & { __billokCopiedAmount?: string }).__billokCopiedAmount = value;
          },
        },
      });
    });
    await page.getByTestId('guest-copy-reimbursement-amount').click();
    await expect
      .poll(() => page.evaluate(() => (window as Window & { __billokCopiedAmount?: string }).__billokCopiedAmount))
      .toBe('4,59');
    await expect(page.getByText('Итого с чаевыми')).toBeVisible();
    await fitsPhone(page);

    const session = await trpcResult(await trpcQuery(otherDevice.request, 'guest.getSession', { token }));
    expect(session.status).toBe('FINALIZED');
    expect(session.receiptData).toMatchObject({ subtotal: 1001, tax: 0, tip: 0, total: 1001 });
    expect(session.summary).toEqual([
      { personIndex: 0, name: 'Анна', itemTotal: 334, tax: 0, tip: 125, total: 459 },
      { personIndex: 1, name: 'Борис', itemTotal: 334, tax: 0, tip: 0, total: 334 },
      { personIndex: 2, name: 'Виктор', itemTotal: 333, tax: 0, tip: 75, total: 408 },
    ]);
    expect(session.summary.reduce((sum: number, person: { total: number }) => sum + person.total, 0)).toBe(1201);

    await otherPage.bringToFront();
    await monitorPayerReviewDuplicates(otherPage);
    await otherPage.goto('/split/' + token + '/claim', { waitUntil: 'domcontentloaded' });
    await expect(otherPage.getByTestId('finalized-bill-total')).toContainText('12,01', { timeout: 15_000 });
    // Boris pays but did not create the receipt: his 3.34 RUB is not reimbursed.
    // Anna's 4.59 + Victor's 4.08 = 8.67 RUB owed to Boris.
    await expect(otherPage.getByTestId('guest-payer-reimbursements')).toBeVisible({ timeout: 15_000 });
    await expect(otherPage.getByTestId('guest-personal-reimbursement')).toHaveCount(0);
    await expect(otherPage.getByTestId('guest-copy-reimbursement-amount')).toHaveCount(0);
    await expect(otherPage.getByTestId('guest-payer-reimbursement-0')).toContainText('4,59');
    await expect(otherPage.getByTestId('guest-payer-reimbursement-2')).toContainText('4,08');
    await expect(otherPage.getByTestId('guest-payer-reimbursement-1')).toHaveCount(0);
    await expect(otherPage.getByTestId('guest-payer-own-share')).toContainText('3,34');
    await expect(otherPage.getByTestId('guest-payer-reimbursement-total')).toContainText('8,67');

    // Only Boris's personal device can edit the payer's SBP destination.
    const payerForm = otherPage.getByTestId('guest-payer-sbp-form');
    await expect(payerForm).toBeVisible();
    await expect(payerForm).toContainText('Изменение номера или банка в профиле не меняет их здесь');
    const payerPhone = otherPage.getByTestId('guest-payer-sbp-phone');
    await expect(payerPhone).toBeVisible({ timeout: 15_000 });
    await payerPhone.fill('89991234567');
    await payerPhone.press('9');
    await expect(payerPhone).toHaveValue('89991234567');
    await payerPhone.press('3');
    await expect(payerPhone).toHaveValue('89991234567');
    await expect(otherPage.getByTestId('guest-payer-sbp-phone-validation')).toContainText('11 цифр');
    await payerPhone.fill('79991234567');
    await payerPhone.fill('+79991234567');
    await payerPhone.press('8');
    await expect(payerPhone).toHaveValue('+79991234567');
    await payerPhone.fill('89991234567');
    await payerPhone.evaluate((el) => {
      const target = el as HTMLInputElement;
      target.setSelectionRange(0, target.value.length);
      const clipboard = new DataTransfer();
      clipboard.setData('text', '8 (999) 123-45-67');
      target.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: clipboard }));
    });
    await expect(payerPhone).toHaveValue('89991234567');
    await expect(otherPage.getByTestId('guest-payer-sbp-phone-validation')).toContainText('вставка отклонены');
    await payerPhone.fill('8999123456');
    await expect(otherPage.getByTestId('guest-payer-sbp-save')).toBeDisabled();
    await payerPhone.fill('89991234567');
    await otherPage.getByTestId('guest-payer-sbp-search').fill('Озон Банк');

    // The payer can choose a bank and save SBP details on Galaxy S23 and
    // unfolded Android widths even with enlarged text and a short viewport.
    await otherPage.addStyleTag({ content: 'html { font-size: 20px !important; }' });
    const sbpBank = otherPage.getByTestId('guest-payer-sbp-bank-100000000273');
    for (const width of [360, 430, 480, 600, 720]) {
      await otherPage.setViewportSize({ width, height: 380 });
      await fitsPhone(otherPage);
      for (const target of [
        payerPhone,
        otherPage.getByTestId('guest-payer-sbp-search'),
        sbpBank,
        otherPage.getByTestId('guest-payer-sbp-save'),
        otherPage.getByTestId('guest-payer-sbp-clear'),
      ]) {
        await target.scrollIntoViewIfNeeded();
        const bounds = await target.boundingBox();
        expect(bounds, 'SBP action at ' + width + 'px').not.toBeNull();
        expect(bounds!.height).toBeGreaterThanOrEqual(44);
        expect(bounds!.x).toBeGreaterThanOrEqual(0);
        expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
      }
    }
    await otherPage.setViewportSize({ width: 320, height: 800 });
    const ozonBankLogo = sbpBank.locator('img');
    await expect(ozonBankLogo).toHaveAttribute('src', '/banks/nspk/100000000273.webp');
    await expect.poll(() => ozonBankLogo.evaluate((img) => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
    await sbpBank.click();
    await expect(sbpBank.locator('input')).toBeChecked();
    const selectedGuestBank = otherPage.getByTestId('guest-payer-sbp-selected-bank');
    await expect(selectedGuestBank).toContainText('Озон Банк');
    await expect(selectedGuestBank.locator('img')).toHaveAttribute('src', '/banks/nspk/100000000273.webp');
    await fitsPhone(otherPage);
    await otherPage.getByTestId('guest-payer-sbp-save').click();
    await expect(otherPage.getByText('Реквизиты сохранены')).toBeVisible();

    // Anna joined as herself and owes Boris 4.59 RUB; her personal token is
    // required to fetch Boris's destination. It is absent from public getSession.
    const publicView = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    expect(JSON.stringify(publicView)).not.toContain('+79991234567');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('guest-sbp-reimbursement-details')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('guest-sbp-reimbursement-payer-name')).toContainText('Борис');
    const payerDestinationBank = page.getByTestId('guest-sbp-reimbursement-bank');
    await expect(payerDestinationBank).toContainText('Озон Банк');
    await expect(payerDestinationBank.locator('img')).toHaveAttribute('src', '/banks/nspk/100000000273.webp');
    await expect
      .poll(() => payerDestinationBank.locator('img').evaluate((img) => (img as HTMLImageElement).naturalWidth))
      .toBeGreaterThan(0);
    await expect(page.getByTestId('guest-sbp-reimbursement-phone')).toHaveText('+7 (999) 123-45-67');
    await expect(page.getByTestId('guest-sbp-reimbursement-phone')).toHaveCSS('user-select', 'text');
    await expect(page.getByTestId('guest-personal-reimbursement-amount')).toHaveCSS('user-select', 'text');
    await expect(page.getByTestId('guest-sbp-manual-instructions')).toContainText(
      'Выберите перевод по номеру телефона через СБП.',
    );
    await expect(page.getByTestId('guest-sbp-manual-instructions')).toContainText(
      'Проверьте имя получателя, сумму и возможную комиссию.',
    );
    await expect(page.getByTestId('guest-personal-reimbursement').locator('button[data-testid*="copy"]')).toHaveCount(
      2,
    );
    // 4.7: SBP reimbursement never exposes a payment link, QR or bank-app redirect.
    const sbpDetails = page.getByTestId('guest-sbp-reimbursement-details');
    await expect(sbpDetails.locator('a[href], canvas, [data-testid*="qr"], [data-testid*="payment-link"]')).toHaveCount(
      0,
    );
    await expect(sbpDetails.locator('button')).toHaveCount(1);
    await fitsPhone(page);
    await expect(page.getByTestId('guest-payer-sbp-form')).toHaveCount(0);
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async (value: string) => {
            (window as Window & { __billokCopiedPhone?: string }).__billokCopiedPhone = value;
          },
        },
      });
    });
    await page.getByTestId('guest-sbp-copy-phone').click();
    await expect
      .poll(() => page.evaluate(() => (window as Window & { __billokCopiedPhone?: string }).__billokCopiedPhone))
      .toBe('9991234567');
    // Failure from both clipboard strategies must not be reported as success.
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async () => {
            throw new Error('Clipboard blocked');
          },
        },
      });
      Object.defineProperty(document, 'execCommand', {
        configurable: true,
        value: () => false,
      });
    });
    await page.getByTestId('guest-sbp-copy-phone').click();
    await expect(page.getByText('Не удалось скопировать номер')).toBeVisible();

    // Boris's review must already have its baseline, or a fresh page
    // should not toast about declarations that existed before it loaded.
    const livePayerReview = otherPage.getByTestId('guest-payer-payment-review').filter({ visible: true });
    await expect(livePayerReview).toHaveCount(1, { timeout: 15_000 });
    await requireNoPaintedPayerReviewDuplicates(otherPage);
    await expect(livePayerReview.getByTestId('guest-payer-payment-' + anna.personId)).toContainText(
      'Ожидается сообщение об оплате',
    );
    // 5.6: only the payer sees three private, expandable status groups.
    const unpaidGroup = livePayerReview.getByTestId('guest-payer-group-unpaid');
    // 5.20: the original finalized debt is fixed. Any future correction must
    // be explicit and reconcile past reports; current final receipts are immutable.
    await expect(livePayerReview.getByTestId('guest-payer-settlement-locked')).toContainText(
      'Суммы возмещений закреплены при завершении чека.',
    );
    await expect(page.getByTestId('guest-payment-settlement-locked')).toContainText(
      'Сумма зафиксирована при завершении чека.',
    );
    const awaitingGroup = livePayerReview.getByTestId('guest-payer-group-awaiting');
    const verifiedGroup = livePayerReview.getByTestId('guest-payer-group-verified');
    await expect(unpaidGroup.locator('summary')).toContainText('Не оплатили');
    await expect(awaitingGroup.locator('summary')).toContainText('Сообщения об оплате — ожидают проверки');
    await expect(verifiedGroup.locator('summary')).toContainText('Поступление подтверждено');
    await expect(unpaidGroup.getByTestId('guest-payer-payment-' + anna.personId)).toHaveCount(1);
    await expect(unpaidGroup.getByTestId('guest-payer-payment-' + victor.personId)).toHaveCount(1);
    await expect(awaitingGroup.getByTestId('guest-payer-payment-' + anna.personId)).toHaveCount(0);
    await expect(verifiedGroup.getByTestId('guest-payer-payment-' + anna.personId)).toHaveCount(0);
    await expect(livePayerReview.getByTestId('guest-payer-payment-' + boris.personId)).toHaveCount(0);

    // 5.7: payer-only exact reconciliation in kopecks, excluding Boris's 3.34 RUB.
    const initialSummary = livePayerReview.getByTestId('guest-payer-payment-summary');
    await expect(initialSummary.getByTestId('guest-payer-summary-total')).toContainText('8,67');
    await expect(initialSummary.getByTestId('guest-payer-summary-verified')).toContainText('0,00');
    await expect(initialSummary.getByTestId('guest-payer-summary-awaiting')).toContainText('0,00');
    await expect(initialSummary.getByTestId('guest-payer-summary-unpaid')).toContainText('8,67');
    await expect(initialSummary.getByTestId('guest-payer-summary-outstanding')).toContainText('8,67');
    await expect(initialSummary).toContainText('Всего должны вернуть');
    await expect(initialSummary).toContainText('Осталось получить / подтвердить');

    // A debtor's declaration is not a bank transaction or payer verification.
    const declareButton = page.getByTestId('guest-mark-paid');
    try {
      await expect(declareButton).toBeVisible({ timeout: 15_000 });
    } catch (error) {
      // 5.9 regression diagnostic: describe only public DOM state, never
      // personal links, tokens, payment secrets or network payloads.
      const diagnostic = await page.evaluate(() => ({
        status: document.querySelector('[data-testid="guest-payment-declaration-loading"]')?.textContent ?? null,
        declarationCount: document.querySelectorAll('[data-testid="guest-payment-declaration"]').length,
        declaredCount: document.querySelectorAll('[data-testid="guest-payment-declared"]').length,
        verifiedCount: document.querySelectorAll('[data-testid="guest-payment-verified"]').length,
        awaitingCount: document.querySelectorAll('[data-testid="guest-payment-awaiting"]').length,
        readonlyCount: document.querySelectorAll('[data-testid="guest-group-payment-readonly"]').length,
        personalReimbursementCount: document.querySelectorAll('[data-testid="guest-personal-reimbursement"]').length,
      }));
      throw new Error(
        'Missing sender payment action: ' +
          JSON.stringify({ ...diagnostic, paymentReadFailureStatuses: paymentReadFailures.slice(-16) }) +
          '\\n' +
          String(error),
      );
    }
    await expect(declareButton).toHaveClass(/text-red-700/);
    await expect(declareButton).toHaveText('Сообщить об оплате');
    // 5.17: a second anonymous phone/tab is ALREADY open before the sender
    // presses "I paid"; both guest copies and the payer's independent device
    // must update from the committed server state without a manual reload.
    const debtorSecondTab = await page.context().newPage();
    await debtorSecondTab.goto(page.url(), { waitUntil: 'domcontentloaded' });
    await expect(debtorSecondTab.getByTestId('guest-mark-paid')).toBeVisible({ timeout: 15_000 });
    await declareButton.click();
    await expect(page.getByTestId('guest-payment-declared')).toHaveText('Об оплате сообщено');
    await expect(page.getByTestId('guest-payment-declared')).toHaveClass(/text-green-700/);
    // 5.19: green "Об оплате сообщено" is the sender's CLAIM only, not bank clearance.
    await expect(page.getByTestId('guest-payment-not-bank-confirmed')).toHaveText(
      'Сообщение об оплате отправлено. Зачисление ещё не проверено плательщиком.',
    );
    await expect(page.getByTestId('guest-payment-declared-amount')).toContainText('Сумма заявленного перевода:');
    await expect(page.getByTestId('guest-payment-declared-amount')).toContainText(
      (await page.getByTestId('guest-personal-reimbursement-amount').textContent())!.trim(),
    );
    await expect(declareButton).toHaveCount(0);
    // The same SSE revision must invalidate ALL subscribed views while the
    // 12-second fallback has not yet fired. Query every painted view within
    // one 10-second wall-clock window, instead of sequential 10s waits.
    await expect
      .poll(
        async () => {
          const [firstGuest, secondGuest, payer] = await Promise.all([
            page.evaluate(
              () => document.querySelector('[data-testid="guest-payment-declared"]')?.textContent?.trim() ?? '',
            ),
            debtorSecondTab.evaluate(
              () => document.querySelector('[data-testid="guest-payment-declared"]')?.textContent?.trim() ?? '',
            ),
            Promise.all([
              livePayerReview.getByTestId('guest-payer-summary-awaiting').textContent(),
              livePayerReview.getByTestId('guest-payer-summary-unpaid').textContent(),
              livePayerReview.getByTestId('guest-payer-summary-outstanding').textContent(),
            ]).then(([awaiting, unpaid, outstanding]) => ({
              awaiting: (awaiting ?? '').replace(/\s+/g, ' ').trim(),
              unpaid: (unpaid ?? '').replace(/\s+/g, ' ').trim(),
              outstanding: (outstanding ?? '').replace(/\s+/g, ' ').trim(),
            })),
          ]);
          return { firstGuest, secondGuest, payer };
        },
        { timeout: 10_000, intervals: [250, 500, 750, 1000] },
      )
      .toEqual({
        firstGuest: 'Об оплате сообщено',
        secondGuest: 'Об оплате сообщено',
        payer: { awaiting: '4,59 ₽', unpaid: '4,08 ₽', outstanding: '8,67 ₽' },
      });
    // No API error, stale snapshot, or phantom bank confirmation should
    // cause the same debt to be reported twice.
    await expect(initialSummary.getByTestId('guest-payer-summary-total')).toContainText('8,67');
    await expect(initialSummary.getByTestId('guest-payer-summary-verified')).toContainText('0,00');
    await expect(debtorSecondTab.getByTestId('guest-payment-awaiting')).toHaveText('Ожидается проверка поступления');
    // A private live notification reaches the payer on their already-open page.
    const payerNotice = otherPage.getByText('Сообщение об оплате от участника «Анна»: 4,59 ₽. Проверьте поступление.');
    // The finalized payer's SSE channel refreshes the private payment review
    // promptly; the 12-second fallback poll must not be needed for this event.
    await expect(payerNotice).toHaveCount(1, { timeout: 10_000 });
    await expect(payerNotice).toBeVisible();
    await expect(awaitingGroup.getByTestId('guest-payer-payment-' + anna.personId)).toHaveCount(1);
    await expect(unpaidGroup.getByTestId('guest-payer-payment-' + anna.personId)).toHaveCount(0);
    await expect(initialSummary.getByTestId('guest-payer-summary-total')).toContainText('8,67');
    await expect(initialSummary.getByTestId('guest-payer-summary-awaiting')).toContainText('4,59');
    await expect(initialSummary.getByTestId('guest-payer-summary-unpaid')).toContainText('4,08');
    await expect(initialSummary.getByTestId('guest-payer-summary-outstanding')).toContainText('8,67');
    // Only the payer's explicit bank check can change this amber status to
    // "Поступление подтверждено"; BillOK has no automatic bank integration.
    await expect(livePayerReview.getByTestId('guest-payer-payment-status-' + anna.personId)).toHaveText(
      'Об оплате сообщено — ожидается проверка',
      { timeout: 10_000 },
    );
    await expect(livePayerReview.getByTestId('guest-payer-payment-status-' + anna.personId)).toHaveClass(
      /text-amber-800/,
    );
    await expect(livePayerReview).toContainText('BillOK не получает сведений о поступлениях из банков');
    await expect(livePayerReview.getByTestId('guest-payer-verified-' + anna.personId)).toHaveCount(0);
    await expect(page.getByTestId('guest-payment-awaiting')).toHaveText('Ожидается проверка поступления');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('guest-payment-declared')).toHaveText('Об оплате сообщено', { timeout: 15_000 });
    await expect(page.getByTestId('guest-payment-settlement-locked')).toBeVisible();
    await expect(page.getByTestId('guest-mark-paid')).toHaveCount(0);
    await expect(page.getByTestId('guest-payment-awaiting')).toHaveText('Ожидается проверка поступления');
    await expect(page.getByTestId('guest-payment-not-bank-confirmed')).toBeVisible();
    await expect(page.getByTestId('guest-payer-sbp-form')).toHaveCount(0);
    // A different already-open tab also retains the same persisted state
    // across reload, not merely a local toast.
    await debtorSecondTab.reload({ waitUntil: 'domcontentloaded' });
    await expect(debtorSecondTab.getByTestId('guest-payment-declared')).toHaveText('Об оплате сообщено', {
      timeout: 15_000,
    });
    await expect(debtorSecondTab.getByTestId('guest-payment-awaiting')).toHaveText('Ожидается проверка поступления');

    // 5.3: the debtor retracts a mistaken declaration before the payer confirms receipt.
    await expect(page.getByTestId('guest-unmark-paid')).toHaveText('Отозвать сообщение об оплате');
    await page.getByTestId('guest-unmark-paid').click();
    // 5.18: an independent, already-open payer phone receives the explicit
    // cancellation notice and recalculates the same 8.67 ₽ debt without a
    // duplicate entry or waiting for the 12-second polling fallback.
    // Sonner toast may expire before a delayed browser assertion; verify the
    // durable private payer notice instead (also visible after reconnect).
    const revokedNotice = livePayerReview.getByTestId('guest-payer-unmarked-notice-' + anna.personId);
    await expect(revokedNotice).toHaveText(
      /^Сообщение об оплате 4,59\s+₽ от участника «Анна» отозвано\. Сумма снова числится неоплаченной\.$/,
      { timeout: 10_000 },
    );
    await expect(initialSummary.getByTestId('guest-payer-summary-awaiting')).toContainText('0,00', {
      timeout: 10_000,
    });
    await expect(initialSummary.getByTestId('guest-payer-summary-unpaid')).toContainText('8,67');
    await expect(initialSummary.getByTestId('guest-payer-summary-total')).toContainText('8,67');
    await expect(livePayerReview.getByTestId('guest-payer-payment-' + anna.personId)).toHaveCount(1);
    await expect(page.getByTestId('guest-mark-paid')).toBeVisible();
    await expect(page.getByTestId('guest-mark-paid')).toHaveText('Сообщить об оплате');
    await expect(page.getByTestId('guest-mark-paid')).toHaveClass(/text-red-700/);
    await expect(page.getByTestId('guest-payment-declared')).toHaveCount(0);
    await expect(unpaidGroup.getByTestId('guest-payer-payment-' + anna.personId)).toHaveCount(1, {
      timeout: 25_000,
    });
    await expect(initialSummary.getByTestId('guest-payer-summary-awaiting')).toContainText('0,00');
    await expect(initialSummary.getByTestId('guest-payer-summary-unpaid')).toContainText('8,67');
    await debtorSecondTab.reload({ waitUntil: 'domcontentloaded' });
    await expect(debtorSecondTab.getByTestId('guest-mark-paid')).toBeVisible({ timeout: 15_000 });
    await expect(livePayerReview.getByTestId('guest-payer-payment-status-' + anna.personId)).toContainText(
      'Ожидается сообщение об оплате',
      { timeout: 25_000 },
    );
    // Sending a real transfer later can be declared again. There is still one debt.
    await page.getByTestId('guest-mark-paid').click();
    await expect(page.getByTestId('guest-payment-declared')).toHaveText('Об оплате сообщено');
    await expect(page.getByTestId('guest-unmark-paid')).toBeVisible();
    await expect(awaitingGroup.getByTestId('guest-payer-payment-' + anna.personId)).toHaveCount(1, {
      timeout: 25_000,
    });
    await expect(initialSummary.getByTestId('guest-payer-summary-awaiting')).toContainText('4,59');
    await expect(initialSummary.getByTestId('guest-payer-summary-unpaid')).toContainText('4,08');
    await expect(revokedNotice).toHaveCount(0);

    await otherPage.reload({ waitUntil: 'domcontentloaded' });
    await expect(otherPage.getByTestId('guest-mark-paid')).toHaveCount(0);
    await expect(otherPage.getByTestId('guest-payment-declared')).toHaveCount(0);
    // Only Boris's personal payer token can inspect and verify Annа's transfer.
    // Next.js may retain an inactive route tree in the DOM across a reload.
    // Strictly require ONE visible review, not merely the first matching node:
    // two visible payer reviews would still fail this regression.
    const payerReview = otherPage.getByTestId('guest-payer-payment-review').filter({ visible: true });
    try {
      await expect(payerReview).toHaveCount(1, { timeout: 15_000 });
    } catch (error) {
      // Diagnose retained Next.js route trees without relaxing the requirement
      // of exactly one visible private review. Do not log personal access tokens.
      const diagnostic = await payerReviewDomDiagnostic(otherPage);
      throw new Error('Multiple payer review DOM nodes: ' + JSON.stringify(diagnostic) + '\\n' + String(error));
    }
    await expect(payerReview).toBeVisible();
    const annaPayment = payerReview.getByTestId('guest-payer-payment-' + anna.personId);
    await expect(annaPayment).toContainText('4,59');
    await expect(annaPayment.getByTestId('guest-payer-payment-status-' + anna.personId)).toHaveText(
      'Об оплате сообщено — ожидается проверка',
    );
    const victorPayment = payerReview.getByTestId('guest-payer-payment-' + victor.personId);
    await expect(victorPayment).toContainText('Ожидается сообщение об оплате');
    // 5.14: the payer can attest an actually received transfer even before
    // Victor marks it paid; the unpaid status must remain until that click.
    await expect(payerReview.getByTestId('guest-payer-verify-' + victor.personId)).toBeVisible();
    await expect(payerReview.getByTestId('guest-payer-verified-' + victor.personId)).toHaveCount(0);

    // Stress a second full reload before confirmation: intermittently a new
    // hydrated payer review coexists with an older route's visible card.
    await otherPage.reload({ waitUntil: 'domcontentloaded' });
    try {
      await expect(payerReview).toHaveCount(1, { timeout: 15_000 });
    } catch (error) {
      const diagnostic = await payerReviewDomDiagnostic(otherPage);
      throw new Error(
        'Duplicate payer review on repeated pre-verification reload: ' +
          JSON.stringify(diagnostic) +
          '\\n' +
          String(error),
      );
    }
    await expect(payerReview.getByTestId('guest-payer-payment-status-' + anna.personId)).toHaveText(
      'Об оплате сообщено — ожидается проверка',
    );

    // A real payer must be able to verify a declared transfer on a wide
    // Android display or Galaxy S23 with enlarged text and a short viewport.
    await otherPage.addStyleTag({ content: 'html { font-size: 20px !important; }' });
    const verifyAnna = payerReview.getByTestId('guest-payer-verify-' + anna.personId);
    await expect(verifyAnna).toHaveText('Подтвердить поступление');
    await expect(verifyAnna).toBeEnabled();
    for (const width of [360, 430, 720]) {
      await otherPage.setViewportSize({ width, height: 380 });
      await expect(payerReview).toHaveCount(1);
      await fitsPhone(otherPage);
      const amountSummary = payerReview.getByTestId('guest-payer-payment-summary');
      await amountSummary.scrollIntoViewIfNeeded();
      const summaryBounds = await amountSummary.boundingBox();
      expect(summaryBounds, 'payer summary missing at ' + width).not.toBeNull();
      expect(summaryBounds!.x, 'payer summary left at ' + width).toBeGreaterThanOrEqual(0);
      expect(summaryBounds!.x + summaryBounds!.width, 'payer summary right at ' + width).toBeLessThanOrEqual(width + 1);
      const reviewBounds = await payerReview.boundingBox();
      expect(reviewBounds).not.toBeNull();
      expect(reviewBounds!.x).toBeGreaterThanOrEqual(0);
      expect(reviewBounds!.x + reviewBounds!.width).toBeLessThanOrEqual(width);
      await verifyAnna.scrollIntoViewIfNeeded();
      await expect(verifyAnna).toBeInViewport();
      const buttonBounds = await verifyAnna.boundingBox();
      expect(buttonBounds).not.toBeNull();
      expect(buttonBounds!.height).toBeGreaterThanOrEqual(44);
      expect(buttonBounds!.x).toBeGreaterThanOrEqual(0);
      expect(buttonBounds!.x + buttonBounds!.width).toBeLessThanOrEqual(width);
    }
    await verifyAnna.click();
    // 5.9: a private push invalidation reaches the actual sender's already-open
    // guest page, independently of the payer's confirmation UI, before fallback polling.
    const debtorNotice = page
      .locator('[data-sonner-toast]')
      .getByText('Поступление вашего перевода 4,59 ₽ по чеку «Ужин без налога» подтверждено получателем «Борис»');
    await expect(debtorNotice).toHaveCount(1, { timeout: 10_000 });
    await expect(debtorNotice).toBeVisible();
    const confirmationTime = page.getByTestId('guest-payment-confirmation-time');
    await expect(confirmationTime).toHaveCount(1);
    await expect(confirmationTime).toHaveAttribute('datetime', /^20\d{2}-\d{2}-\d{2}T/);
    const confirmationLink = page.getByTestId('guest-payment-confirmation-link');
    await expect(confirmationLink).toHaveText('Открыть чек');
    await expect(confirmationLink).toHaveAttribute('href', '/split/' + token + '/claim');
    // 5.11: the confirmed transfer is also an unread server-backed list item.
    const senderNotificationList = page.getByTestId('guest-payment-notifications');
    await expect(senderNotificationList).toBeVisible({ timeout: 10_000 });
    await expect(senderNotificationList.locator('li')).toHaveCount(1);
    await expect(senderNotificationList.getByTestId('guest-payment-notification-status')).toHaveText(
      'Новое уведомление',
    );
    await expect(senderNotificationList.getByTestId('guest-payment-unread-count')).toHaveText('Непрочитано: 1');
    await expect(senderNotificationList.getByTestId('guest-payment-notification-text')).toHaveText(
      'Поступление вашего перевода 4,59 ₽ по чеку «Ужин без налога» подтверждено получателем «Борис»',
    );
    await expect(senderNotificationList.getByTestId('guest-payment-notification-link')).toHaveAttribute(
      'href',
      '/split/' + token + '/claim',
    );
    // Notification cards must remain entirely inside the Android viewport.
    for (const width of [320, 430, 720]) {
      await page.setViewportSize({ width, height: 560 });
      await fitsPhone(page);
      const bounds = await senderNotificationList.boundingBox();
      expect(bounds, 'notification list missing at ' + width + 'px').not.toBeNull();
      expect(bounds!.x, 'notification list left at ' + width + 'px').toBeGreaterThanOrEqual(0);
      expect(bounds!.x + bounds!.width, 'notification list right at ' + width + 'px').toBeLessThanOrEqual(width + 1);
    }
    await expect(otherPage.getByTestId('guest-payment-notifications')).toHaveCount(0);
    await expect(
      otherPage.getByText(
        'Поступление вашего перевода 4,59 ₽ по чеку «Ужин без налога» подтверждено получателем «Борис»',
      ),
    ).toHaveCount(0);
    await expect(annaPayment).toContainText('Поступление подтверждено');
    const verifiedButton = payerReview.getByTestId('guest-payer-verified-' + anna.personId);
    await expect(verifiedButton).toHaveText('Поступление подтверждено');
    await expect(payerReview.getByTestId('guest-payer-payment-status-' + anna.personId)).toHaveText(
      'Поступление подтверждено',
    );
    await expect(payerReview.getByTestId('guest-payer-payment-status-' + anna.personId)).toHaveClass(/text-green-700/);
    await expect(verifiedButton).toBeDisabled();
    await expect(verifiedButton).toHaveClass(/border-green-600/);
    const confirmedAudit = payerReview.getByTestId('guest-payer-verified-audit-' + anna.personId);
    await expect(confirmedAudit).toContainText('Подтверждено получателем «Борис»', { timeout: 15_000 });
    await expect(confirmedAudit).toContainText('20');
    const confirmedSummary = payerReview.getByTestId('guest-payer-payment-summary');
    await expect(confirmedSummary.getByTestId('guest-payer-summary-total')).toContainText('8,67');
    await expect(confirmedSummary.getByTestId('guest-payer-summary-verified')).toContainText('4,59');
    await expect(confirmedSummary.getByTestId('guest-payer-summary-awaiting')).toContainText('0,00');
    await expect(confirmedSummary.getByTestId('guest-payer-summary-unpaid')).toContainText('4,08');
    await expect(confirmedSummary.getByTestId('guest-payer-summary-outstanding')).toContainText('4,08');
    await expect(
      payerReview.getByTestId('guest-payer-group-verified').getByTestId('guest-payer-payment-' + anna.personId),
    ).toHaveCount(1);
    await expect(
      payerReview.getByTestId('guest-payer-group-awaiting').getByTestId('guest-payer-payment-' + anna.personId),
    ).toHaveCount(0);
    // Native details/summary must remain operable with a finger-sized target.
    const groupHeader = payerReview.getByTestId('guest-payer-group-verified').locator('summary');
    await groupHeader.scrollIntoViewIfNeeded();
    await groupHeader.click();
    await expect(payerReview.getByTestId('guest-payer-group-verified')).not.toHaveAttribute('open', '');
    await groupHeader.click();
    await expect(payerReview.getByTestId('guest-payer-group-verified')).toHaveAttribute('open', '');
    await expect(payerReview.getByTestId('guest-payer-verify-' + anna.personId)).toHaveCount(0);
    // The debtor learns the independent payer verification without reloading.
    await expect(page.getByTestId('guest-unmark-paid')).toHaveCount(0);
    await expect(page.getByTestId('guest-payment-verified')).toHaveText('Поступление подтверждено', {
      timeout: 25_000,
    });
    await expect(page.getByTestId('guest-payment-verified')).toHaveClass(/text-green-700/);
    await expect(page.getByTestId('guest-payment-not-bank-confirmed')).toHaveCount(0);
    await expect(debtorSecondTab.getByTestId('guest-payment-verified')).toHaveText('Поступление подтверждено', {
      timeout: 25_000,
    });
    await debtorSecondTab.reload({ waitUntil: 'domcontentloaded' });
    await expect(debtorSecondTab.getByTestId('guest-payment-verified')).toHaveText('Поступление подтверждено', {
      timeout: 15_000,
    });
    await expect(debtorSecondTab.getByTestId('guest-mark-paid')).toHaveCount(0);
    await expect(debtorSecondTab.getByTestId('guest-unmark-paid')).toHaveCount(0);
    // A fresh/reopened personal page receives the persisted unread entry,
    // even though the one-off toast is deliberately not repeated on first load.
    const restoredNotifications = debtorSecondTab.getByTestId('guest-payment-notifications');
    await expect(restoredNotifications).toBeVisible({ timeout: 15_000 });
    await expect(restoredNotifications.getByTestId('guest-payment-notification-status')).toHaveText(
      'Новое уведомление',
    );
    await expect(restoredNotifications.getByTestId('guest-payment-notification-text')).toContainText(
      'Поступление вашего перевода 4,59 ₽',
    );
    const readAction = restoredNotifications.getByTestId('guest-payment-notification-mark-read');
    await expect(readAction).toBeEnabled();
    await readAction.click();
    await expect(restoredNotifications.getByTestId('guest-payment-notification-status')).toHaveText('Прочитано');
    await debtorSecondTab.reload({ waitUntil: 'domcontentloaded' });
    await expect(debtorSecondTab.getByTestId('guest-payment-notification-status')).toHaveText('Прочитано', {
      timeout: 15_000,
    });
    await expect(debtorSecondTab.getByTestId('guest-payment-unread-count')).toHaveCount(0);
    await expect(debtorSecondTab.getByTestId('guest-payment-notification-mark-read')).toHaveCount(0);
    await debtorSecondTab.close();
    await otherPage.reload({ waitUntil: 'domcontentloaded' });
    try {
      await expect(payerReview).toHaveCount(1, { timeout: 15_000 });
    } catch (error) {
      // The second payer review failure used to bypass the initial DOM
      // diagnostic. Capture safe structural data, never session credentials.
      const diagnostic = await payerReviewDomDiagnostic(otherPage);
      throw new Error(
        'Duplicate payer review after verification reload: ' + JSON.stringify(diagnostic) + '\\n' + String(error),
      );
    }
    await expect(payerReview.getByTestId('guest-payer-payment-' + anna.personId)).toContainText(
      'Поступление подтверждено',
      {
        timeout: 15_000,
      },
    );
    // A second reload must not reintroduce a stale payer review after the
    // receipt confirmation was already persisted on the server.
    await otherPage.reload({ waitUntil: 'domcontentloaded' });
    try {
      await expect(payerReview).toHaveCount(1, { timeout: 15_000 });
    } catch (error) {
      const diagnostic = await payerReviewDomDiagnostic(otherPage);
      throw new Error(
        'Duplicate payer review on repeated verified reload: ' + JSON.stringify(diagnostic) + '\\n' + String(error),
      );
    }
    await expect(payerReview.getByTestId('guest-payer-payment-' + anna.personId)).toContainText(
      'Поступление подтверждено',
    );
    await requireNoPaintedPayerReviewDuplicates(otherPage);
    await expect(page.getByTestId('guest-payer-payment-review')).toHaveCount(0);
    const publicStatus = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    expect(JSON.stringify(publicStatus)).not.toContain('paymentVerifiedAt');
    expect(JSON.stringify(publicStatus)).not.toContain('paymentReceiptNotification');
    await expect(otherPage.getByTestId('guest-payer-sbp-phone')).toHaveValue('+79991234567', { timeout: 15_000 });
    await otherPage.getByTestId('guest-payer-sbp-search').fill('Озон Банк');
    await expect(otherPage.getByTestId('guest-payer-sbp-bank-100000000273').locator('input')).toBeChecked();
    // A payer may also revoke this receipt-specific destination.
    await otherPage.getByTestId('guest-payer-sbp-clear').click();
    await otherPage.getByTestId('guest-payer-sbp-save').click();
    await otherPage.reload({ waitUntil: 'domcontentloaded' });
    await expect(otherPage.getByTestId('guest-payer-sbp-phone')).toHaveValue('', { timeout: 15_000 });
    // Revocation takes effect on the server, not just in the payer's UI.
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('guest-sbp-not-configured')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('guest-sbp-reimbursement-phone')).toHaveCount(0);
    // 5.13: only the payer revokes the manual confirmation, then the guest
    // sees a NEW private cancellation event and reverted status without reload.
    const cancelAction = otherPage.getByTestId('guest-payer-cancel-' + anna.personId);
    await expect(cancelAction).toBeVisible({ timeout: 15_000 });
    await otherPage.setViewportSize({ width: 320, height: 560 });
    await fitsPhone(otherPage);
    await cancelAction.scrollIntoViewIfNeeded();
    expect((await cancelAction.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    otherPage.once('dialog', async (dialog) => {
      expect(dialog.type()).toBe('confirm');
      await dialog.accept();
    });
    await cancelAction.click();
    await expect(
      payerReview.getByTestId('guest-payer-group-awaiting').getByTestId('guest-payer-payment-' + anna.personId),
    ).toHaveCount(1, { timeout: 15_000 });
    await expect(payerReview.getByTestId('guest-payer-verify-' + anna.personId)).toBeVisible();
    await expect(page.getByTestId('guest-payment-verified')).toHaveCount(0, { timeout: 25_000 });
    await expect(page.getByTestId('guest-payment-cancellation-text')).toContainText(
      'Подтверждение поступления вашего перевода 4,59 ₽',
      { timeout: 25_000 },
    );
    await expect(page.getByTestId('guest-payment-cancellation-status')).toHaveText('Новое уведомление');
    await expect(otherPage.getByTestId('guest-payment-cancellation-text')).toHaveCount(0);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('guest-payment-cancellation-text')).toContainText(
      'Подтверждение поступления вашего перевода 4,59 ₽',
      { timeout: 15_000 },
    );
    await page.getByTestId('guest-payment-cancellation-mark-read').click();
    await expect(page.getByTestId('guest-payment-cancellation-status')).toHaveText('Прочитано');
    await fitsPhone(otherPage);
    await otherPage.goto('/split/' + token, { waitUntil: 'networkidle' });
    await expect(otherPage.getByTestId('split-result-total')).toContainText('12,01');
    await expect(otherPage.getByTestId('split-result-food-total')).toContainText('10,01');
    await expect(otherPage.getByTestId('split-result-personal-tips')).toContainText('2,00');
    await expect(otherPage.getByText('Всего чаевых официанту')).toBeVisible();
    await expect(otherPage.getByText('Итого с чаевыми')).toBeVisible();
    await fitsPhone(otherPage);

    const lateTip = await guestBrowserMutation(otherPage, 'guest.setPersonalTip', {
      token,
      personId: boris.personId,
      personToken: boris.personToken,
      tipCents: 100,
    });
    expect(lateTip.status).toBe(400);
    const after = await trpcResult(await trpcQuery(otherDevice.request, 'guest.getSession', { token }));
    expect(after.summary).toEqual(session.summary);
  } finally {
    await thirdDevice.close();
    await creatorDevice.close();
    await otherDevice.close();
    await owner.dispose();
  }
});

test('5.14: payer confirms an undeclared receipt without an invented sender payment', async ({ page, browser }) => {
  test.setTimeout(180_000);
  const owner = await authedContext(users.alice.email, users.alice.password);
  const payerDevice = await browser.newContext({
    viewport: { width: 320, height: 640 },
    isMobile: true,
    hasTouch: true,
  });
  try {
    const createdResponse = await trpcMutation(owner, 'guest.createClaimSession', {
      receiptData: { merchantName: 'Без отметки оплаты', subtotal: 1000, tax: 0, tip: 0, total: 1000, currency: 'RUB' },
      items: [{ name: 'Обед', quantity: 1, unitPrice: 1000, totalPrice: 1000 }],
      people: ['Анна', 'Борис'],
      creatorName: 'Анна',
      paidByName: 'Борис',
      joinCreator: true,
    });
    const createdBody = await createdResponse.text();
    expect(createdResponse.ok(), createdBody).toBe(true);
    const created = JSON.parse(createdBody);
    const { shareToken: token, creator: anna } = created.result.data.json as {
      shareToken: string;
      creator: { personId: string; personToken: string; name: string };
    };
    const snapshot = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    const payerPage = await payerDevice.newPage();
    await joinBrowserGuest(payerPage, token, 'Борис');
    await loginWithPasskey(page, users.alice.email);
    await page.goto('/split/' + token + '/claim');
    const identity = await browserGuestIdentity(page, token);
    expect(identity.personToken).not.toBe(anna.personToken);
    for (const participant of snapshot.people) {
      const claimed = await trpcMutation(owner, 'guest.claimItems', {
        token,
        personId: participant.id,
        claimedItemIndices: [0],
      });
      expect(claimed.ok(), await claimed.text()).toBe(true);
    }
    const confirmed = await trpcMutation(owner, 'guest.confirmSessionParts', { token });
    expect(confirmed.ok(), await confirmed.text()).toBe(true);
    const finalized = await trpcMutation(owner, 'guest.finalizeSession', { token });
    expect(finalized.ok(), await finalized.text()).toBe(true);

    await page.setViewportSize({ width: 320, height: 640 });
    await page.goto('/split/' + token + '/claim', { waitUntil: 'domcontentloaded' });
    await payerPage.goto('/split/' + token + '/claim', { waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('guest-mark-paid')).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId('guest-payment-declared')).toHaveCount(0);
    const review = payerPage.getByTestId('guest-payer-payment-review');
    await expect(review).toBeVisible({ timeout: 20_000 });
    const verify = review.getByTestId('guest-payer-verify-' + anna.personId);
    await expect(verify).toBeVisible({ timeout: 15_000 });
    await expect(
      review.getByTestId('guest-payer-group-unpaid').getByTestId('guest-payer-payment-' + anna.personId),
    ).toHaveCount(1);
    await fitsPhone(page);
    await fitsPhone(payerPage);
    const bounds = await verify.boundingBox();
    expect(bounds).not.toBeNull();
    expect(bounds!.height).toBeGreaterThanOrEqual(44);
    expect(bounds!.x).toBeGreaterThanOrEqual(0);
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(320);

    await verify.click();
    await expect(page.getByTestId('guest-payment-verified')).toHaveText('Поступление подтверждено', {
      timeout: 25_000,
    });
    await expect(page.getByTestId('guest-mark-paid')).toHaveCount(0);
    await expect(page.getByTestId('guest-payment-declared')).toHaveCount(0);
    await expect(page.getByTestId('guest-payment-notification-text')).toContainText('5,00 ₽', {
      timeout: 15_000,
    });
    await expect(
      review.getByTestId('guest-payer-group-verified').getByTestId('guest-payer-payment-' + anna.personId),
    ).toHaveCount(1);
    await expect(
      review.getByTestId('guest-payer-group-unpaid').getByTestId('guest-payer-payment-' + anna.personId),
    ).toHaveCount(0);
    const summary = review.getByTestId('guest-payer-payment-summary');
    await expect(summary.getByTestId('guest-payer-summary-total')).toContainText('5,00');
    await expect(summary.getByTestId('guest-payer-summary-verified')).toContainText('5,00');
    await expect(summary.getByTestId('guest-payer-summary-unpaid')).toContainText('0,00');
    await expect(summary.getByTestId('guest-payer-summary-outstanding')).toContainText('0,00');

    const status = await guestBrowserMutation(page, 'guest.getMyPaymentDeclaration', {
      token,
      personId: anna.personId,
      personToken: identity.personToken,
    });
    expect(status.status).toBe(200);
    // Mutations return a single tRPC object; trpcResult only decodes batched
    // GET queries. Decode exactly the mutation envelope here.
    const privateStatus = status.body.result.data.json;
    expect(privateStatus.declaredPaidAt).toBeNull();
    expect(privateStatus.declaredAmountCents).toBeNull();
    expect(privateStatus.verifiedAt).toBeTruthy();
    const lateDeclaration = await guestBrowserMutation(page, 'guest.markMyPayment', {
      token,
      personId: anna.personId,
      personToken: identity.personToken,
    });
    expect(lateDeclaration.status).toBe(200);
    expect(lateDeclaration.body.result.data.json).toEqual({
      declaredPaidAt: null,
      declaredAmountCents: null,
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await payerPage.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('guest-payment-verified')).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId('guest-payment-declared')).toHaveCount(0);
    await expect(payerPage.getByTestId('guest-payer-summary-verified')).toContainText('5,00', { timeout: 20_000 });
    await fitsPhone(page);
    await fitsPhone(payerPage);
    // TASK-BILLOK-026: reopen the original, already paid receipt with the
    // creator's existing identity. The same personal links remain valid.
    const originalFinal = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    await page.getByTestId('reopen-receipt').click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Вернуть в редактирование' }).click();
    await expect(page.getByTestId('editing-previous-received')).toContainText('5,00', { timeout: 20_000 });
    await expect(payerPage.getByTestId('editing-receipt-payment-summary')).toBeVisible({ timeout: 25_000 });
    await expect(payerPage.getByTestId('guest-payer-payment-review')).toHaveCount(0);
    await ensureReceiptTab(page, 'items');
    await page.getByTestId('receipt-item-edit-0').click();
    await page.getByTestId('receipt-item-price-0').fill('16,00');
    await page.getByTestId('receipt-item-save-0').click();
    await expect(page.getByTestId('claim-item-0')).toContainText('16,00');
    const changed = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    expect(changed.id).toBe(originalFinal.id);
    expect(changed.assignments).toEqual(originalFinal.assignments);
    expect(changed.people.map((person: { id: string }) => person.id)).toEqual(
      originalFinal.people.map((person: { id: string }) => person.id),
    );
    const approve = await trpcMutation(owner, 'guest.confirmSessionParts', { token });
    expect(approve.ok(), await approve.text()).toBe(true);
    const ready = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    const finish = await trpcMutation(owner, 'guest.finalizeSession', {
      token,
      expectedRevision: ready.finalizationRevision,
    });
    expect(finish.ok(), await finish.text()).toBe(true);
    await expect(page.getByTestId('guest-sender-received')).toContainText('5,00', { timeout: 25_000 });
    await expect(page.getByTestId('guest-sender-outstanding')).toContainText('3,00');
    await expect(page.getByTestId('guest-mark-paid')).toBeEnabled();
    await expect(review.getByTestId('guest-payer-summary-outstanding')).toContainText('3,00', { timeout: 25_000 });
    await expect(review.getByTestId('guest-payer-verify-' + anna.personId)).toBeDisabled();
    await page.addStyleTag({ content: 'html { font-size: 20px !important; }' });
    await payerPage.addStyleTag({ content: 'html { font-size: 20px !important; }' });
    for (const width of [320, 360, 393, 412, 430, 480, 600, 720]) {
      await page.setViewportSize({ width, height: 640 });
      await payerPage.setViewportSize({ width, height: 640 });
      await fitsPhone(page);
      await fitsPhone(payerPage);
    }
    await page.getByTestId('guest-mark-paid').click();
    await expect(page.getByTestId('guest-payment-declared-amount')).toContainText('3,00');
    await review.getByTestId('guest-payer-received-input-' + anna.personId).fill('3,00');
    await review.getByTestId('guest-payer-verify-' + anna.personId).click();
    await expect(page.getByTestId('guest-sender-received')).toContainText('8,00', { timeout: 25_000 });
    await expect(page.getByTestId('guest-payment-verified')).toBeVisible();
    await expect(page.getByTestId('guest-sender-outstanding')).toHaveCount(0);
  } finally {
    await payerDevice.close();
    await owner.dispose();
  }
});

test('anonymous mobile participant can join a long-name slot and edit it with touch controls', async ({ page }) => {
  test.setTimeout(90_000);
  const longName = 'Алексей'.repeat(5) + '12345';
  expect(longName).toHaveLength(40);
  const owner = await authedContext(users.alice.email, users.alice.password);
  let token: string | undefined;
  try {
    const created = await trpcMutation(owner, 'guest.createClaimSession', {
      receiptData: { merchantName: 'Мобильный чек', subtotal: 1500, tax: 0, tip: 0, total: 1500, currency: 'RUB' },
      items: [{ name: 'Кофе', quantity: 1, unitPrice: 1500, totalPrice: 1500 }],
      creatorName: 'Илья',
      paidByName: 'Илья',
      people: [longName, 'Илья'],
    });
    const response = await created.json();
    expect(created.ok(), JSON.stringify(response)).toBe(true);
    token = response.result.data.json.shareToken;

    await page.goto('/split/' + token + '/claim', { waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('claim-join-form')).toBeVisible();
    await page.setViewportSize({ width: 320, height: 460 });
    await fitsPhone(page);
    const nameInput = page.getByTestId('claim-name-input');
    expect(await nameInput.getAttribute('maxlength')).toBe('40');
    expect((await nameInput.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await expect(page.getByTestId('group-size-input')).toHaveCount(0);
    const joinButton = page.getByTestId('claim-join-btn');
    expect((await joinButton.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    const freePerson = page.getByTestId('rejoin-person-0');
    await expect(freePerson).toContainText(longName);
    const freeBox = await freePerson.boundingBox();
    expect(freeBox!.height).toBeGreaterThanOrEqual(44);
    expect(freeBox!.x + freeBox!.width).toBeLessThanOrEqual(320);
    await fitsPhone(page);

    await freePerson.click();
    await expect(page.locator('[data-testid^="claim-item-"]').first()).toBeVisible({ timeout: 15_000 });
    await ensureReceiptTab(page, 'people');
    const edit = page.getByTestId('edit-person-0');
    await edit.scrollIntoViewIfNeeded();
    expect((await edit.boundingBox())!.width).toBeGreaterThanOrEqual(44);
    await edit.click();
    const nameEdit = page.getByTestId('edit-name-input-0');
    await expect(nameEdit).toHaveValue(longName);
    expect((await nameEdit.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await fitsPhone(page);

    // The unclaimed remainder has to fit even when the system font is large,
    // before this participant assigns any share of the receipt.
    await page.addStyleTag({ content: 'html { font-size: 20px !important; }' });
    await ensureReceiptTab(page, 'items');
    const unclaimedTotal = page.getByTestId('unclaimed-total');
    for (const width of [360, 430, 720]) {
      await page.setViewportSize({ width, height: 380 });
      await expect(unclaimedTotal).toBeVisible();
      const rect = await unclaimedTotal.boundingBox();
      expect(rect, 'Unclaimed remainder at ' + width + 'px').not.toBeNull();
      expect(rect!.x).toBeGreaterThanOrEqual(0);
      expect(rect!.x + rect!.width).toBeLessThanOrEqual(width);
      const contentOverflow = await unclaimedTotal.evaluate((element) => element.scrollWidth - element.clientWidth);
      expect(contentOverflow).toBeLessThanOrEqual(1);
      await fitsPhone(page);
    }

    // The save action contains the full 40-character name. With Android text
    // scaling it must wrap rather than extending beyond the phone viewport.
    await ensureReceiptTab(page, 'items');
    const personChip = page.getByTestId('dish-person-0-0');
    await expect(personChip).toContainText(longName);
    for (const width of [360, 430, 720]) {
      await page.setViewportSize({ width, height: 380 });
      await ensureReceiptTab(page, 'people');
      const editForm = nameEdit.locator('xpath=ancestor::form');
      await expect(nameEdit).toHaveValue(longName);
      const editControls = [nameEdit, editForm.locator('button').nth(0), editForm.locator('button').nth(1)];
      for (const control of editControls) {
        await control.scrollIntoViewIfNeeded();
        const rect = await control.boundingBox();
        expect(rect, 'Claim name editor control at ' + width + 'px').not.toBeNull();
        expect(rect!.height).toBeGreaterThanOrEqual(44);
        expect(rect!.x).toBeGreaterThanOrEqual(0);
        expect(rect!.x + rect!.width).toBeLessThanOrEqual(width);
      }
      await ensureReceiptTab(page, 'items');
      await personChip.scrollIntoViewIfNeeded();
      await expect(personChip).toBeInViewport();
      const bounds = await personChip.boundingBox();
      expect(bounds).not.toBeNull();
      expect(bounds!.height).toBeGreaterThanOrEqual(44);
      expect(bounds!.x).toBeGreaterThanOrEqual(0);
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
      const overflow = await personChip.evaluate((element) => element.scrollWidth - element.clientWidth);
      expect(overflow).toBeLessThanOrEqual(1);
      await fitsPhone(page);
    }
  } finally {
    if (token) await trpcMutation(owner, 'guest.expireSession', { token });
    await owner.dispose();
  }
});

test('anonymous mobile guest selects a partial portion and keeps it after reopening', async ({ page }) => {
  test.setTimeout(95_000);
  const owner = await authedContext(users.alice.email, users.alice.password);
  let token: string | undefined;
  try {
    const created = await trpcMutation(owner, 'guest.createClaimSession', {
      receiptData: { merchantName: 'Пицца на компанию', subtotal: 900, tax: 0, tip: 0, total: 900, currency: 'RUB' },
      items: [{ name: 'Пицца', quantity: 3, unitPrice: 300, totalPrice: 900 }],
      people: ['Анна', 'Илья'],
      creatorName: 'Анна',
      paidByName: 'Анна',
    });
    const body = await created.text();
    expect(created.ok(), body).toBe(true);
    token = JSON.parse(body).result.data.json.shareToken as string;

    await page.setViewportSize({ width: 320, height: 460 });
    await page.goto('/split/' + token + '/claim', { waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('claim-join-form')).toBeVisible();
    await page.getByTestId('rejoin-person-1').click();
    await ensureReceiptTab(page, 'items');
    await expect(page.getByTestId('claim-item-0')).toBeVisible({ timeout: 15_000 });
    await ensureReceiptTab(page, 'items');
    await expect(page.getByTestId('claim-item-0')).toContainText('Пицца');
    // createClaimSession expands quantity=3 into three independent claimable
    // rows. Guests select exactly the portion they consumed; the split
    // control is intentionally hidden once each row has quantity=1.
    const afterSplit = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    expect(afterSplit.items).toHaveLength(3);
    for (const [index, item] of afterSplit.items.entries()) {
      expect(item).toMatchObject({ name: 'Пицца', quantity: 1, totalPrice: 300 });
      await ensureReceiptTab(page, 'items');
      await expect(page.getByTestId('claim-item-' + index)).toBeVisible();
      await ensureReceiptTab(page, 'items');
      await expect(page.getByTestId('dish-person-' + index + '-1')).toHaveAttribute('aria-pressed', 'false');
      await expect(page.getByTestId('split-claim-item-' + index)).toHaveCount(0);
    }

    const ownPart = 0;
    await ensureReceiptTab(page, 'items');
    await page.getByTestId('dish-person-' + ownPart + '-1').click();
    await ensureReceiptTab(page, 'items');
    await expect(page.getByTestId('dish-person-' + ownPart + '-1')).toHaveAttribute('aria-pressed', 'true');
    for (const otherPart of [1, 2]) {
      await ensureReceiptTab(page, 'items');
      await expect(page.getByTestId('dish-person-' + otherPart + '-1')).toHaveAttribute('aria-pressed', 'false');
    }
    await page.reload({ waitUntil: 'domcontentloaded' });
    await ensureReceiptTab(page, 'items');
    await expect(page.getByTestId('dish-person-' + ownPart + '-1')).toHaveAttribute('aria-pressed', 'true', {
      timeout: 15_000,
    });
    for (const otherPart of [1, 2]) {
      await ensureReceiptTab(page, 'items');
      await expect(page.getByTestId('dish-person-' + otherPart + '-1')).toHaveAttribute('aria-pressed', 'false');
    }
    const saved = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    const guestIndex = saved.people.findIndex((person: { name: string }) => person.name === 'Илья');
    expect(guestIndex).toBeGreaterThanOrEqual(0);
    expect(saved.assignments.filter((a: { personIndices: number[] }) => a.personIndices.includes(guestIndex))).toEqual([
      {
        itemIndex: ownPart,
        personIndices: [guestIndex],
        partsByPersonId: { [saved.people[guestIndex].id]: 1 },
      },
    ]);

    // Treat each viewport as a fresh phone launch. Resizing an already
    // scrolled mobile-emulated page can retain a visual-viewport offset
    // which makes Playwright boundingBox report false negative x values.
    for (const width of [320, 360, 430, 480, 600, 720]) {
      await page.setViewportSize({ width, height: 360 });
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.addStyleTag({ content: 'html { font-size: 20px !important; }' });
      await ensureReceiptTab(page, 'items');
      // The card is deliberately not selectable. Its personal chip retains
      // the accessibility state across reopens.
      const card = page.getByTestId('claim-item-' + ownPart);
      await expect(page.getByTestId('dish-person-' + ownPart + '-1')).toHaveAttribute('aria-pressed', 'true', {
        timeout: 15_000,
      });
      await fitsPhone(page);

      // The DOM rectangle is measured against the actual visual viewport,
      // rather than mixing Playwright's mobile boundingBox coordinate space
      // with the page's CSS-layout viewport.
      const geometry = await card.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        const visual = window.visualViewport;
        const visibleLeft = visual?.offsetLeft ?? 0;
        const visibleWidth = visual?.width ?? document.documentElement.clientWidth;
        return {
          cardLeft: rect.left,
          cardRight: rect.right,
          cardHeight: rect.height,
          visibleLeft,
          visibleRight: visibleLeft + visibleWidth,
          visualScale: visual?.scale ?? 1,
          documentWidth: document.documentElement.scrollWidth,
          viewportWidth: document.documentElement.clientWidth,
          scrollX: window.scrollX,
          mainLeft: element.closest('main')?.getBoundingClientRect().left ?? null,
          // Structural diagnostics only: no labels, URLs, tokens or user data.
          overflowingElements: [...document.querySelectorAll<HTMLElement>('body *')]
            .filter((node) => {
              const bounds = node.getBoundingClientRect();
              return bounds.width > 0 && bounds.right > document.documentElement.clientWidth + 1;
            })
            .slice(0, 12)
            .map((node) => ({
              tag: node.tagName,
              testId: node.getAttribute('data-testid'),
              sonner: node.hasAttribute('data-sonner-toaster') || node.hasAttribute('data-sonner-toast'),
              x: Math.round(node.getBoundingClientRect().x),
              right: Math.round(node.getBoundingClientRect().right),
              width: Math.round(node.getBoundingClientRect().width),
            })),
        };
      });
      expect(geometry.cardHeight, 'Touch height at ' + width + 'px').toBeGreaterThanOrEqual(44);
      expect(
        geometry.cardLeft - geometry.visibleLeft,
        'Card is clipped at left on ' + width + 'px: ' + JSON.stringify(geometry),
      ).toBeGreaterThanOrEqual(0);
      expect(
        geometry.visibleRight - geometry.cardRight,
        'Card is clipped at right on ' + width + 'px: ' + JSON.stringify(geometry),
      ).toBeGreaterThanOrEqual(0);
      for (const testId of ['personal-link-btn', 'dish-person-0-1']) {
        await ensureReceiptTab(page, testId === 'personal-link-btn' ? 'links' : 'items');
        const bounds = await page.getByTestId(testId).evaluate((element) => {
          const rect = element.getBoundingClientRect();
          return { left: rect.left, right: rect.right, height: rect.height };
        });
        expect(bounds.left, testId + ' left at ' + width + 'px').toBeGreaterThanOrEqual(0);
        expect(bounds.right, testId + ' right at ' + width + 'px').toBeLessThanOrEqual(width);
        expect(bounds.height, testId + ' touch height at ' + width + 'px').toBeGreaterThanOrEqual(44);
      }
      expect(
        geometry.documentWidth,
        'Document overflow on ' + width + 'px: ' + JSON.stringify(geometry),
      ).toBeLessThanOrEqual(geometry.viewportWidth + 1);
      await fitsPhone(page);
    }
  } finally {
    if (token) await trpcMutation(owner, 'guest.expireSession', { token });
    await owner.dispose();
  }
});

test('Issue 2.19.3: guest personal links count 0, 3, 8 portions and cannot finalize unapproved RUB claims', async ({
  page,
  browser,
}) => {
  test.setTimeout(180_000);
  const owner = await authedContext(users.alice.email, users.alice.password);
  const second = await browser.newContext({
    viewport: { width: 320, height: 520 },
    isMobile: true,
    hasTouch: true,
  });
  try {
    const creation = await trpcMutation(owner, 'guest.createClaimSession', {
      receiptData: {
        merchantName: 'Приёмка 2.19.3',
        subtotal: 1001,
        tax: 0,
        tip: 0,
        total: 1001,
        currency: 'RUB',
      },
      items: [
        { name: 'Пицца', quantity: 1, unitPrice: 800, totalPrice: 800 },
        { name: 'Вода', quantity: 1, unitPrice: 201, totalPrice: 201 },
      ],
      people: ['Анна', 'Борис'],
      creatorName: 'Анна',
      paidByName: 'Борис',
      joinCreator: true,
    });
    const raw = await creation.text();
    expect(creation.ok(), raw).toBe(true);
    const created = JSON.parse(raw).result.data.json as {
      shareToken: string;
      creator: { personId: string; personToken: string; name: string };
    };
    const token = created.shareToken;
    const anna = created.creator;
    const initialPeople = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    const guest = await joinBrowserGuest(page, token, 'Борис');
    const boris = { personId: initialPeople.people[1].id as string, personToken: guest.personToken };
    const creatorPage = await second.newPage();
    await loginWithPasskey(creatorPage, users.alice.email);
    await creatorPage.goto('/split/' + token + '/claim');
    const creatorIdentity = await browserGuestIdentity(creatorPage, token);
    await page.bringToFront();
    const pizzaProgress = page.getByTestId('guest-claimed-parts-progress-0');
    const waterProgress = page.getByTestId('guest-claimed-parts-progress-1');
    await expect(pizzaProgress).toContainText('Всего заявлено частей: 0');
    await expect(waterProgress).toContainText('Всего заявлено частей: 0');
    await expect(page.getByTestId('unclaimed-total')).toContainText('10,01');
    await expect(page.getByTestId('guest-parts-preliminary')).toContainText('Предварительный расчёт');
    await expect(page.getByTestId('finalize-btn')).toHaveCount(0);
    const earlyApproval = await trpcMutation(owner, 'guest.confirmSessionParts', { token });
    expect(earlyApproval.ok()).toBe(false);
    const earlyFinish = await trpcMutation(owner, 'guest.finalizeSession', { token });
    expect(earlyFinish.ok()).toBe(false);
    const initial = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    expect(initial.status).toBe('CLAIMING');
    expect(initial.partsConfirmed).toBe(false);
    expect(initial.items.map((entry: { totalPrice: number }) => entry.totalPrice)).toEqual([800, 201]);

    const annaClaim = await guestBrowserMutation(creatorPage, 'guest.claimItems', {
      token,
      personId: anna.personId,
      personToken: creatorIdentity.personToken,
      claimedItemIndices: [0],
    });
    expect(annaClaim.status).toBe(200);
    const three = await guestBrowserMutation(creatorPage, 'guest.setMyItemParts', {
      token,
      personId: anna.personId,
      personToken: creatorIdentity.personToken,
      itemIndex: 0,
      parts: 3,
    });
    expect(three.status).toBe(200);
    await expect(pizzaProgress).toContainText('Всего заявлено частей: 3', { timeout: 15_000 });
    await expect(waterProgress).toContainText('Всего заявлено частей: 0');
    await expect(pizzaProgress).toContainText('Исходное количество неизвестно');
    await expect(page.getByTestId('finalize-btn')).toHaveCount(0);

    const borisClaim = await guestBrowserMutation(page, 'guest.claimItems', {
      token,
      personId: boris.personId,
      personToken: boris.personToken,
      claimedItemIndices: [0, 1],
    });
    expect(borisClaim.status).toBe(200);
    const five = await guestBrowserMutation(page, 'guest.setMyItemParts', {
      token,
      personId: boris.personId,
      personToken: boris.personToken,
      itemIndex: 0,
      parts: 5,
    });
    expect(five.status).toBe(200);
    await expect(pizzaProgress).toContainText('Всего заявлено частей: 8', { timeout: 15_000 });
    await expect(waterProgress).toContainText('Всего заявлено частей: 1');
    await expect(pizzaProgress).not.toContainText('Осталось');

    await expect(page.getByTestId('finalize-btn')).toHaveCount(0);
    await expect(page.getByTestId('person-total-0')).toContainText('3,00');
    await expect(page.getByTestId('person-total-1')).toContainText('7,01');

    // Two real devices: the guest's anonymous link never approves the receipt
    // for the signed-in creator, but both see the saved counts and provisional amount.
    const guestPage = await page.context().newPage();
    await guestPage.goto('/split/' + token + '/claim', { waitUntil: 'domcontentloaded' });
    await browserGuestIdentity(guestPage, token);
    await expect(guestPage.getByTestId('guest-claimed-parts-progress-0')).toContainText('Всего заявлено частей: 8');
    await expect(guestPage.getByTestId('guest-confirm-parts-btn')).toHaveCount(0);
    await page.bringToFront();
    for (const width of [320, 360, 393, 412, 430, 480, 600, 720]) {
      await page.setViewportSize({ width, height: 360 });
      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(page.getByTestId('guest-claimed-parts-progress-0')).toContainText('Всего заявлено частей: 8', {
        timeout: 15_000,
      });

      const geometry = await page.getByTestId('guest-claimed-parts-progress-0').evaluate((element) => {
        const bounds = element.getBoundingClientRect();
        return {
          left: bounds.left,
          right: bounds.right,
          viewportWidth: document.documentElement.clientWidth,
          documentWidth: document.documentElement.scrollWidth,
        };
      });
      expect(geometry.viewportWidth, 'Viewport ' + width).toBe(width);
      expect(geometry.documentWidth, 'Overflow ' + width).toBeLessThanOrEqual(width + 1);
      expect(geometry.left, 'Progress left at ' + width).toBeGreaterThanOrEqual(-1);
      expect(geometry.right, 'Progress right at ' + width).toBeLessThanOrEqual(width + 1);
      await fitsPhone(page);
    }

    const approval = await trpcMutation(owner, 'guest.confirmSessionParts', { token });
    expect(approval.ok(), await approval.text()).toBe(true);
    await expect
      .poll(async () => (await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }))).partsConfirmed)
      .toBe(true);
    // 3.4: a personal guest link alone never confers creator permissions.
    await expect(page.getByTestId('finalize-btn')).toHaveCount(0);
    const noGuestFinalization = await guestBrowserMutation(page, 'guest.finalizeSession', {
      token,
      personId: boris.personId,
      personToken: boris.personToken,
    });
    expect(noGuestFinalization.status).toBe(401);
    expect(noGuestFinalization.body.error.json.data.code).toBe('UNAUTHORIZED');

    // Any further claim change invalidates even a previously approved receipt.
    const modified = await guestBrowserMutation(page, 'guest.setMyItemParts', {
      token,
      personId: boris.personId,
      personToken: boris.personToken,
      itemIndex: 0,
      parts: 6,
    });
    expect(modified.status).toBe(200);
    await expect
      .poll(async () => (await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }))).partsConfirmed)
      .toBe(false);
    await expect(page.getByTestId('finalize-btn')).toHaveCount(0, { timeout: 15_000 });
    const staleFinish = await trpcMutation(owner, 'guest.finalizeSession', { token });
    expect(staleFinish.ok()).toBe(false);
    const stillClaiming = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    expect(stillClaiming.status).toBe('CLAIMING');
    const restore = await guestBrowserMutation(page, 'guest.setMyItemParts', {
      token,
      personId: boris.personId,
      personToken: boris.personToken,
      itemIndex: 0,
      parts: 5,
    });
    expect(restore.status).toBe(200);
    await expect(page.getByTestId('guest-claimed-parts-progress-0')).toContainText('Всего заявлено частей: 8', {
      timeout: 15_000,
    });
    const approvedAgain = await trpcMutation(owner, 'guest.confirmSessionParts', { token });
    expect(approvedAgain.ok(), await approvedAgain.text()).toBe(true);
    const finish = await trpcMutation(owner, 'guest.finalizeSession', { token });
    expect(finish.ok(), await finish.text()).toBe(true);
    const result = await trpcResult(await trpcQuery(owner, 'guest.getSplit', { token }));
    expect(result.receiptData.total).toBe(1001);
    expect(result.items.map((entry: { totalPrice: number }) => entry.totalPrice)).toEqual([800, 201]);
    expect(result.summary.map((entry: { itemTotal: number }) => entry.itemTotal)).toEqual([300, 701]);
    expect(result.summary.reduce((sum: number, entry: { total: number }) => sum + entry.total, 0)).toBe(1001);
    expect(result.summary.every((entry: { tip: number }) => entry.tip === 0)).toBe(true);
  } finally {
    await second.close();
    await owner.dispose();
  }
});

test('Issue 3.3: guest joins by name without account or email, shares a dish and cannot create bills', async ({
  page,
}) => {
  test.setTimeout(150_000);
  const owner = await authedContext(users.alice.email, users.alice.password);
  try {
    const create = await trpcMutation(owner, 'guest.createClaimSession', {
      receiptData: {
        merchantName: 'Общий чек 3.3',
        subtotal: 1001,
        tax: 0,
        tip: 0,
        total: 1001,
        currency: 'RUB',
      },
      items: [
        { name: 'Общая пицца', quantity: 1, unitPrice: 800, totalPrice: 800 },
        { name: 'Личный чай', quantity: 1, unitPrice: 201, totalPrice: 201 },
      ],
      creatorName: 'Анна',
      paidByName: 'Анна',
      joinCreator: true,
    });
    const createdBody = await create.text();
    expect(create.ok(), createdBody).toBe(true);
    const created = JSON.parse(createdBody).result.data.json as {
      shareToken: string;
      creator: { personId: string; personToken: string; name: string };
    };
    const token = created.shareToken;

    // The registered creator already has a portion of the *same* pizza.
    const creatorClaim = await trpcMutation(owner, 'guest.claimItems', {
      token,
      personId: created.creator.personId,
      claimedItemIndices: [0],
    });
    expect(creatorClaim.ok(), await creatorClaim.text()).toBe(true);

    // This browser has no session, email or registration form.
    const authBefore = await trpcResult(await trpcQuery(page.request, 'auth.getSession'));
    expect(authBefore?.user?.id).toBeFalsy();
    await page.goto('/split/' + token + '/claim', { waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('claim-join-form')).toBeVisible();
    await expect(page.locator('input[type=email]')).toHaveCount(0);
    await page.getByTestId('claim-name-input').fill('Борис');
    await page.getByTestId('claim-join-btn').click();
    await ensureReceiptTab(page, 'items');
    await expect(page.getByTestId('claim-item-0')).toBeVisible({ timeout: 15_000 });
    await ensureReceiptTab(page, 'items');
    await expect(page.getByTestId('claim-item-1')).toBeVisible();
    await expect(page.getByTestId('claim-join-form')).toHaveCount(0);

    // The guest may claim an already selected *shared* dish and their own tea.
    await ensureReceiptTab(page, 'items');
    await page.getByTestId('dish-person-0-1').click();
    await expect(page.getByTestId('dish-person-0-1')).toHaveAttribute('aria-pressed', 'true');
    await ensureReceiptTab(page, 'items');
    await page.getByTestId('dish-person-1-1').click();
    await expect(page.getByTestId('dish-person-1-1')).toHaveAttribute('aria-pressed', 'true');
    await expect
      .poll(
        async () => {
          const state = await trpcResult(await trpcQuery(page.request, 'guest.getSession', { token }));
          return state.assignments
            .map((a: { itemIndex: number; personIndices: number[] }) => ({
              itemIndex: a.itemIndex,
              personIndices: [...a.personIndices].sort((a, b) => a - b),
            }))
            .sort((a: { itemIndex: number }, b: { itemIndex: number }) => a.itemIndex - b.itemIndex);
        },
        { timeout: 15_000 },
      )
      .toEqual([
        { itemIndex: 0, personIndices: [0, 1] },
        { itemIndex: 1, personIndices: [1] },
      ]);
    await expect(page.getByTestId('person-total-0')).toContainText('4,00', { timeout: 15_000 });
    await expect(page.getByTestId('person-total-1')).toContainText('6,01', { timeout: 15_000 });
    await expect(page.getByTestId('guest-parts-preliminary')).toBeVisible();
    for (const width of [320, 360, 393, 412, 720]) {
      await page.setViewportSize({ width, height: 520 });
      const personalResult = page.getByTestId('person-total-1');
      await personalResult.scrollIntoViewIfNeeded();
      const rect = await personalResult.boundingBox();
      expect(rect, 'Guest result at ' + width).not.toBeNull();
      expect(rect!.x, 'Guest result left at ' + width).toBeGreaterThanOrEqual(-1);
      expect(rect!.x + rect!.width, 'Guest result right at ' + width).toBeLessThanOrEqual(width + 1);
      await fitsPhone(page);
    }
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('claim-join-form')).toHaveCount(0);
    await expect(page.getByTestId('person-total-1')).toContainText('6,01', { timeout: 15_000 });
    const authAfter = await trpcResult(await trpcQuery(page.request, 'auth.getSession'));
    expect(authAfter?.user?.id).toBeFalsy();

    // The guest token grants only access to this claim; it never turns an
    // anonymous browser into an authenticated receipt/group creator.
    for (const [proc, input] of [
      [
        'guest.createClaimSession',
        {
          receiptData: { subtotal: 100, total: 100, tax: 0, tip: 0, currency: 'RUB' },
          items: [{ name: 'Чай', quantity: 1, unitPrice: 100, totalPrice: 100 }],
          guestCount: 0,
        },
      ],
      ['groups.create', { name: 'Недоступная группа' }],
      ['receipts.createManual', { groupId: 'not-a-member' }],
    ] as const) {
      const denied = await trpcMutation(page.request, proc, input);
      if (proc === 'guest.createClaimSession') {
        expect(denied.status(), proc).toBe(403);
        expect(await denied.json()).toEqual({ error: 'Не удалось подтвердить ключ браузера.' });
        const enrolledGuest = await guestBrowserMutation(page, proc, input);
        expect(enrolledGuest.status).toBe(403);
        expect(enrolledGuest.body).toEqual({ error: 'Не удалось подтвердить ключ браузера.' });
      } else {
        expect(denied.status(), proc).toBe(401);
        const error = await trpcError(denied);
        expect(error?.data?.code, proc).toBe('UNAUTHORIZED');
      }
    }

    // TASK-BILLOK-002 16–19: the obsolete direct-finalized creation
    // procedure must not exist, even for an authenticated user.
    const removedLegacyCreate = await trpcMutation(owner, 'guest.createSplit', {
      receiptData: { subtotal: 100, total: 100, tax: 0, tip: 0, currency: 'RUB' },
      items: [{ name: 'Чай', quantity: 1, unitPrice: 100, totalPrice: 100 }],
      people: [{ name: 'Борис' }],
      assignments: [{ itemIndex: 0, personIndices: [0] }],
    });
    expect((await trpcError(removedLegacyCreate))?.data?.code).toBe('NOT_FOUND');
  } finally {
    await owner.dispose();
  }
});

test('Issue 3.11: account binding, not guest token or name, controls mobile Registered vs Guest labels', async ({
  page,
  browser,
}) => {
  test.setTimeout(150_000);
  const creator = await authedContext(users.alice.email, users.alice.password);
  const anonymousDevice = await browser.newContext({ viewport: { width: 320, height: 740 }, isMobile: true });
  const registeredDevice = await browser.newContext({ viewport: { width: 360, height: 740 }, isMobile: true });
  let token: string | undefined;
  try {
    const created = await trpcMutation(creator, 'guest.createClaimSession', {
      receiptData: {
        merchantName: 'Проверка 3.11',
        subtotal: 2000,
        tax: 0,
        tip: 0,
        total: 2000,
        currency: 'RUB',
      },
      items: [{ name: 'Пицца', quantity: 1, unitPrice: 2000, totalPrice: 2000 }],
      guestCount: 2,
      joinCreator: true,
    });
    expect(created.ok(), await created.text()).toBe(true);
    token = (JSON.parse(await created.text()).result.data.json as { shareToken: string }).shareToken;
    const initial = await trpcResult(await trpcQuery(creator, 'guest.getSession', { token }));
    expect(initial.people.map((p: { isRegistered: boolean }) => p.isRegistered)).toEqual([true, false, false]);
    expect(initial.people[0].name).toBe(users.alice.name);

    // A real anonymous key-bound session does not establish registration.
    const anonymousPage = await anonymousDevice.newPage();
    const anonymous = await joinBrowserGuest(anonymousPage, token, 'Гость с токеном', 1);
    const anonymousToken = anonymous.personToken;
    const registeredPage = await registeredDevice.newPage();
    await loginWithPasskey(registeredPage, users.bob.email);
    await joinBrowserGuest(registeredPage, token, 'Борис', 2);
    await page.bringToFront();

    const serverView = await trpcResult(await trpcQuery(page.request, 'guest.getSession', { token }));
    expect(serverView.people.map((p: { isRegistered: boolean }) => p.isRegistered)).toEqual([true, false, true]);
    expect(serverView.people.map((p: { hasJoined: boolean }) => p.hasJoined)).toEqual([true, true, true]);
    expect(JSON.stringify(serverView).includes(anonymousToken)).toBe(false);
    expect(JSON.stringify(serverView)).not.toContain('accountUserId');

    await page.goto('/split/' + token + '/claim');
    await ensureReceiptTab(page, 'people');
    const creatorRow = page.getByTestId('invited-person-0');
    await ensureReceiptTab(page, 'people');
    const anonymousRow = page.getByTestId('invited-person-1');
    await ensureReceiptTab(page, 'people');
    const registeredRow = page.getByTestId('invited-person-2');
    await expect(creatorRow.getByTestId('account-status-registered')).toContainText('Зарегистрирован', {
      timeout: 20_000,
    });
    await expect(creatorRow.getByTestId('receipt-role-creator')).toContainText('Автор чека');
    await expect(creatorRow.getByTestId('receipt-role-payer')).toContainText('Плательщик');
    await expect(anonymousRow.getByTestId('account-status-guest')).toContainText('Гость');
    await expect(anonymousRow.getByTestId('receipt-roles')).toHaveCount(0);
    await expect(registeredRow.getByTestId('account-status-registered')).toContainText('Зарегистрирован');
    await expect(registeredRow.getByTestId('receipt-roles')).toHaveCount(0);
    // A creator can change a guest's label, but cannot change their account
    // binding or copy registration status from the new name.
    const rename = await trpcMutation(creator, 'guest.editPersonName', {
      token,
      targetId: initial.people[1].id,
      newName: 'Борис Незарегистрированный',
    });
    expect(rename.ok(), await rename.text()).toBe(true);
    await anonymousPage.bringToFront();
    await ensureReceiptTab(anonymousPage, 'people');
    await expect(anonymousPage.getByTestId('guest-display-name-1')).toContainText('Борис Незарегистрированный', {
      timeout: 15_000,
    });
    await page.bringToFront();
    await expect(anonymousRow).toContainText('Борис Незарегистрированный', { timeout: 25_000 });
    await expect(anonymousRow.getByTestId('account-status-guest')).toBeVisible();
    await page.reload();
    await ensureReceiptTab(page, 'people');
    await expect(page.getByTestId('invited-person-1').getByTestId('account-status-guest')).toBeVisible();
    await ensureReceiptTab(page, 'people');
    await expect(page.getByTestId('invited-person-2').getByTestId('account-status-registered')).toBeVisible();
    for (const width of [320, 412, 720]) {
      await page.setViewportSize({ width, height: 740 });
      await fitsPhone(page);
    }
    const final = await trpcResult(await trpcQuery(creator, 'guest.getSession', { token }));
    expect(final.people.map((p: { id: string }) => p.id)).toEqual(initial.people.map((p: { id: string }) => p.id));
    expect(final.people.map((p: { isRegistered: boolean }) => p.isRegistered)).toEqual([true, false, true]);
  } finally {
    if (token) await trpcMutation(creator, 'guest.expireSession', { token }).catch(() => undefined);
    await anonymousDevice.close();
    await registeredDevice.close();
    await creator.dispose();
  }
});

test('Issue 3.10: receipt creator and the one payer have independent visible roles on mobile', async ({ page }) => {
  test.setTimeout(150_000);
  const creator = await authedContext(users.alice.email, users.alice.password);
  const receipts: string[] = [];
  try {
    for (const paidByGuestSlot of [0, 2]) {
      const created = await trpcMutation(creator, 'guest.createClaimSession', {
        receiptData: {
          merchantName: 'Роли чека',
          subtotal: 2000,
          total: 2000,
          tax: 0,
          tip: 0,
          currency: 'RUB',
        },
        items: [{ name: 'Сок', quantity: 1, unitPrice: 2000, totalPrice: 2000 }],
        guestCount: 2,
        ...(paidByGuestSlot ? { paidByGuestSlot } : {}),
        joinCreator: true,
      });
      expect(created.ok(), await created.text()).toBe(true);
      const token = (JSON.parse(await created.text()).result.data.json as { shareToken: string }).shareToken;
      receipts.push(token);
      const session = await trpcResult(await trpcQuery(creator, 'guest.getSession', { token }));
      expect(session.people).toHaveLength(3);
      expect(session.receiptData.organizerPersonId).toBe(session.people[0].id);
      expect(session.paidByIndex).toBe(paidByGuestSlot);
      await page.goto('/split/' + token + '/claim');
      await ensureReceiptTab(page, 'people');
      const creatorRow = page.getByTestId('invited-person-0');
      await ensureReceiptTab(page, 'people');
      const guestOneRow = page.getByTestId('invited-person-1');
      await ensureReceiptTab(page, 'people');
      const guestTwoRow = page.getByTestId('invited-person-2');
      await expect(creatorRow.getByTestId('receipt-role-creator')).toContainText('Автор чека');
      await expect(creatorRow.getByTestId('receipt-role-creator')).toContainText('👑');
      await expect(guestOneRow.getByTestId('receipt-roles')).toHaveCount(0);
      if (paidByGuestSlot === 0) {
        await expect(creatorRow.getByTestId('receipt-role-payer')).toContainText('💵');
        await expect(creatorRow.getByTestId('receipt-role-payer')).toContainText('Плательщик');
        await expect(guestTwoRow.getByTestId('receipt-roles')).toHaveCount(0);
      } else {
        await expect(creatorRow.getByTestId('receipt-role-payer')).toHaveCount(0);
        await expect(guestTwoRow.getByTestId('receipt-role-payer')).toContainText('Плательщик');
        await expect(guestTwoRow.getByTestId('receipt-role-payer')).toContainText('💵');
        await expect(page.getByTestId('guest-slot-option-2').getByTestId('receipt-role-payer')).toBeVisible();
      }
      await page.reload();
      await ensureReceiptTab(page, 'people');
      await expect(page.getByTestId('invited-person-0').getByTestId('receipt-role-creator')).toBeVisible();
      for (const width of [320, 412, 720]) {
        await page.setViewportSize({ width, height: 730 });
        await fitsPhone(page);
      }
    }
  } finally {
    for (const token of receipts) {
      await trpcMutation(creator, 'guest.expireSession', { token }).catch(() => undefined);
    }
    await creator.dispose();
  }
});

test('Issue 3.9: mobile participant color stays with the person after rename and reload', async ({ page }) => {
  test.setTimeout(120_000);
  const creator = await authedContext(users.alice.email, users.alice.password);
  let token: string | undefined;
  try {
    const created = await trpcMutation(creator, 'guest.createClaimSession', {
      receiptData: { merchantName: 'Цвета гостей', subtotal: 1500, total: 1500, tax: 0, tip: 0, currency: 'RUB' },
      items: [{ name: 'Чай', quantity: 1, unitPrice: 1500, totalPrice: 1500 }],
      guestCount: 2,
      joinCreator: true,
    });
    expect(created.ok(), await created.text()).toBe(true);
    token = (JSON.parse(await created.text()).result.data.json as { shareToken: string }).shareToken;
    const initial = await trpcResult(await trpcQuery(creator, 'guest.getSession', { token }));
    expect(initial.people.map((p: { visualColorId: number }) => p.visualColorId)).toEqual([
      1_000_000, 1_000_001, 1_000_002,
    ]);
    const targetId = initial.people[1].id as string;

    await loginWithPasskey(page, users.alice.email);
    await page.goto('/split/' + token + '/claim');
    // The creator's server-bound place is restored asynchronously after the
    // public join preview. Do not select the preview tab as if it were final.
    await expect(page.getByTestId('claim-people-panel')).toBeAttached({ timeout: 20_000 });
    const colorOf = async (index: number) =>
      page.getByTestId('guest-color-person-' + index).evaluate((element) => getComputedStyle(element).borderLeftColor);
    await ensureReceiptTab(page, 'people');
    await expect(page.getByTestId('guest-color-person-1')).toBeVisible({ timeout: 20_000 });
    const before = [await colorOf(0), await colorOf(1), await colorOf(2)];
    expect(new Set(before).size).toBe(3);

    const rename = await trpcMutation(creator, 'guest.editPersonName', {
      token,
      targetId,
      newName: 'Андрей П.',
    });
    expect(rename.ok(), await rename.text()).toBe(true);
    await ensureReceiptTab(page, 'people');
    await expect(page.getByTestId('guest-color-person-1')).toContainText('Андрей П.', { timeout: 20_000 });
    expect(await colorOf(1)).toBe(before[1]);
    await page.reload();
    await expect(page.getByTestId('claim-people-panel')).toBeAttached({ timeout: 20_000 });
    await ensureReceiptTab(page, 'people');
    await expect(page.getByTestId('guest-color-person-1')).toContainText('Андрей П.', { timeout: 20_000 });
    expect([await colorOf(0), await colorOf(1), await colorOf(2)]).toEqual(before);
    await page.addStyleTag({ content: 'html { font-size: 20px !important; }' });
    for (const width of [320, 360, 393, 412, 430, 480, 600, 720]) {
      await page.setViewportSize({ width, height: 720 });
      for (const index of [0, 1, 2]) {
        const marker = page.getByTestId('guest-color-person-' + index);
        const bounds = await marker.boundingBox();
        expect(bounds && bounds.x >= -1 && bounds.x + bounds.width <= width + 1).toBeTruthy();
      }
      await fitsPhone(page);
    }
    const after = await trpcResult(await trpcQuery(creator, 'guest.getSession', { token }));
    expect(after.people.map((p: { id: string }) => p.id)).toEqual(initial.people.map((p: { id: string }) => p.id));
    expect(after.people.map((p: { visualColorId: number }) => p.visualColorId)).toEqual([
      1_000_000, 1_000_001, 1_000_002,
    ]);
  } finally {
    if (token) await trpcMutation(creator, 'guest.expireSession', { token }).catch(() => undefined);
    await creator.dispose();
  }
});

test('Issue 3.8.3: a clean Android browser restores exactly one guest, saved dishes and tip', async ({
  browser,
  page,
}) => {
  test.setTimeout(150_000);
  const creator = await authedContext(users.alice.email, users.alice.password);
  const fresh = await browser.newContext({ viewport: { width: 320, height: 720 }, isMobile: true, hasTouch: true });
  const switching = await browser.newContext({ viewport: { width: 412, height: 760 }, isMobile: true, hasTouch: true });
  let token: string | undefined;
  try {
    const res = await trpcMutation(creator, 'guest.createClaimSession', {
      receiptData: {
        merchantName: 'Восстановление гостя',
        subtotal: 2300,
        tax: 0,
        tip: 0,
        total: 2300,
        currency: 'RUB',
      },
      items: [{ name: 'Суп', quantity: 1, unitPrice: 2300, totalPrice: 2300 }],
      guestCount: 2,
      joinCreator: true,
    });
    expect(res.ok(), await res.text()).toBe(true);
    token = (JSON.parse(await res.text()).result.data.json as { shareToken: string }).shareToken;
    const initial = await trpcResult(await trpcQuery(creator, 'guest.getSession', { token }));
    const guestId = initial.people[1].id as string;
    const secondId = initial.people[2].id as string;
    const joined = await joinBrowserGuest(page, token, 'Андрей', 1);
    const switchPage = await switching.newPage();
    const second = await joinBrowserGuest(switchPage, token, 'Сергей', 2);
    await page.bringToFront();
    const saved = await guestBrowserMutation(page, 'guest.claimItems', {
      token,
      personId: guestId,
      personToken: joined.personToken,
      addItemIndices: [0],
      removeItemIndices: [],
      saveKey: '123e4567-e89b-42d3-a456-426614174083',
    });
    expect(saved.status).toBe(200);
    const tipped = await guestBrowserMutation(page, 'guest.setPersonalTip', {
      token,
      personId: guestId,
      personToken: joined.personToken,
      tipCents: 175,
    });
    expect(tipped.status).toBe(200);
    const before = await trpcResult(await trpcQuery(creator, 'guest.getSession', { token }));
    expect(before.people).toHaveLength(3);
    expect(before.people[1]).toMatchObject({ id: guestId, personalLinkReady: true, tipCents: 175 });
    expect(before.assignments).toEqual([{ itemIndex: 0, personIndices: [1], partsByPersonId: { [guestId]: 1 } }]);

    const secret = await trpcMutation(creator, 'guest.getGuestPersonalLink', { token, personId: guestId });
    expect(secret.ok(), await secret.text()).toBe(true);
    const recoveryToken = (JSON.parse(await secret.text()).result.data.json as { personToken: string }).personToken;
    expect(recoveryToken).toHaveLength(43);
    expect(recoveryToken).not.toBe(joined.personToken);
    const cleanPage = await fresh.newPage();
    await cleanPage.goto('/split/' + token + '/claim#me=' + recoveryToken);
    expect(await cleanPage.evaluate((key) => localStorage.getItem(key), 'sharetab-claim:' + token)).toBeNull();
    await expect(cleanPage.getByTestId('personal-link-offer')).toContainText('Андрей', { timeout: 20_000 });
    await expect(cleanPage.getByTestId('personal-link-offer-replaces')).toHaveCount(0);
    await expect.poll(() => cleanPage.url()).not.toContain('#me=');
    await cleanPage.getByTestId('personal-link-accept').click();
    await expect(cleanPage.getByTestId('claim-join-form')).toHaveCount(0, { timeout: 20_000 });
    const persisted = await browserGuestIdentity(cleanPage, token);
    expect(persisted.name).toBe('Андрей');
    expect(persisted.personToken).not.toBe(joined.personToken);
    expect(JSON.stringify(persisted)).not.toContain(recoveryToken);
    expect((await browserReceiptEvent(cleanPage, token, persisted.personToken)).status).toBe(200);
    await expect(cleanPage.getByTestId('personal-tip-input')).toHaveValue(/1[.,]75/);
    await fitsPhone(cleanPage);

    // Closing and reopening a browser tab still uses the same saved identity.
    await cleanPage.close();
    const reopened = await fresh.newPage();
    await reopened.goto('/split/' + token + '/claim');
    await expect(reopened.getByTestId('claim-join-form')).toHaveCount(0, { timeout: 20_000 });
    await expect(reopened.getByTestId('personal-link-offer')).toHaveCount(0);
    expect(await browserGuestIdentity(reopened, token)).toEqual(persisted);
    await expect(reopened.getByTestId('personal-tip-input')).toHaveValue(/1[.,]75/);
    const after = await trpcResult(await trpcQuery(creator, 'guest.getSession', { token }));
    expect(after.people.map((p: { id: string }) => p.id)).toEqual(before.people.map((p: { id: string }) => p.id));
    expect(after.people[1]).toMatchObject({ id: guestId, tipCents: 175 });
    expect(after.assignments).toEqual(before.assignments);
    await page.bringToFront();
    const illegal = await guestBrowserMutation(page, 'guest.joinGuestSlot', {
      token,
      slotId: guestId,
      name: 'Ещё один гость',
    });
    expect(illegal.status).toBe(409);
    expect(illegal.body.error.json.data.code).toBe('CONFLICT');

    // The second person was actually enrolled on this browser. No copied
    // selector can grant their identity to a new device.
    await switchPage.bringToFront();
    expect((await browserReceiptEvent(switchPage, token, second.personToken)).status).toBe(200);
    expect((await browserReceiptEvent(switchPage, token, persisted.personToken)).status).toBe(404);
    await switchPage.goto('about:blank');
    await switchPage.goto('/split/' + token + '/claim#me=' + recoveryToken);
    await expect(switchPage.getByTestId('personal-link-offer-replaces')).toContainText('Сергей', {
      timeout: 20_000,
    });
    const originallyStored = await switchPage.evaluate((key) => localStorage.getItem(key), 'sharetab-claim:' + token);
    expect(originallyStored).toContain(second.personToken);
    await switchPage.getByTestId('personal-link-decline').click();
    await expect(switchPage.getByTestId('personal-link-offer')).toHaveCount(0);
    expect(await switchPage.evaluate((key) => localStorage.getItem(key), 'sharetab-claim:' + token)).toContain(
      second.personToken,
    );
    await switchPage.goto('/split/' + token + '/claim#me=' + recoveryToken);
    await expect(switchPage.getByTestId('personal-link-offer-replaces')).toContainText('Сергей', {
      timeout: 20_000,
    });
    await switchPage.getByTestId('personal-link-accept').click();
    await expect(switchPage.getByTestId('claim-join-form')).toHaveCount(0, { timeout: 20_000 });
    const receiptToken = token;
    await expect
      .poll(async () => (await browserGuestIdentity(switchPage, receiptToken)).name, { timeout: 20000 })
      .toBe('Андрей');
    const switched = await browserGuestIdentity(switchPage, token);
    expect(switched.name).toBe('Андрей');
    expect(switched.personToken).not.toBe(second.personToken);
    expect(switched.personToken).not.toBe(persisted.personToken);
    expect(JSON.stringify(switched)).not.toContain(recoveryToken);
    await fitsPhone(switchPage);

    // Explicit local switching does not merge or revoke the other person.
    const secondResume = await guestBrowserMutation(switchPage, 'guest.resumeSession', {
      token,
      personToken: second.personToken,
    });
    expect(secondResume.status).toBe(200);
    expect(secondResume.body.result.data.json.personId).toBe(secondId);
    const final = await trpcResult(await trpcQuery(creator, 'guest.getSession', { token }));
    expect(final.people.map((p: { id: string }) => p.id)).toEqual(before.people.map((p: { id: string }) => p.id));
    expect(final.assignments).toEqual(before.assignments);
    expect(final.people[1].tipCents).toBe(175);
  } finally {
    if (token) await trpcMutation(creator, 'guest.expireSession', { token }).catch(() => undefined);
    await fresh.close();
    await switching.close();
    await creator.dispose();
  }
});

test('Issue 3.8.3: mobile recovery survives first-load outage and failed personal-link lookup', async ({
  browser,
  page,
}) => {
  test.setTimeout(150_000);
  const creator = await authedContext(users.alice.email, users.alice.password);
  const clean = await browser.newContext({ viewport: { width: 360, height: 720 }, isMobile: true, hasTouch: true });
  let token: string | undefined;
  try {
    const res = await trpcMutation(creator, 'guest.createClaimSession', {
      receiptData: { merchantName: 'Сетевая ошибка', subtotal: 1500, tax: 0, tip: 0, total: 1500, currency: 'RUB' },
      items: [{ name: 'Чай', quantity: 1, unitPrice: 1500, totalPrice: 1500 }],
      guestCount: 1,
      joinCreator: true,
    });
    expect(res.ok(), await res.text()).toBe(true);
    token = (JSON.parse(await res.text()).result.data.json as { shareToken: string }).shareToken;
    const info = await trpcResult(await trpcQuery(creator, 'guest.getSession', { token }));
    const id = info.people[1].id as string;
    const joined = await joinBrowserGuest(page, token, 'Олег', 1);
    const saved = await guestBrowserMutation(page, 'guest.editPersonName', {
      token,
      targetId: id,
      personToken: joined.personToken,
      newName: 'Олег П.',
    });
    expect(saved.status).toBe(200);
    const link = await trpcMutation(creator, 'guest.getGuestPersonalLink', { token, personId: id });
    expect(link.ok(), await link.text()).toBe(true);
    const recoveryToken = (await link.json()).result.data.json.personToken as string;
    expect(recoveryToken).toHaveLength(43);
    expect(recoveryToken).not.toBe(joined.personToken);

    const guest = await clean.newPage();
    const failsSession = (url: URL) => url.pathname.includes('guest.getSession');
    const failsPreview = (url: URL) => url.pathname === '/api/guest/session/exchange';
    await clean.route(failsSession, (route) => route.fulfill({ status: 503, body: 'temporarily unavailable' }));
    await guest.goto('/split/' + token + '/claim#me=' + recoveryToken);
    await expect(guest.getByTestId('claim-network-retry')).toBeVisible({ timeout: 30_000 });
    await expect(guest.getByTestId('claim-retry-load')).toBeVisible();
    expect(guest.url()).toContain('#me=' + recoveryToken);
    await clean.unroute(failsSession);
    await clean.route(failsPreview, (route) => route.fulfill({ status: 503, body: 'temporarily unavailable' }));
    await guest.getByTestId('claim-retry-load').click();
    await expect(guest.getByTestId('personal-link-retry')).toBeVisible({ timeout: 30_000 });
    expect(guest.url()).toContain('#me=' + recoveryToken);
    await clean.unroute(failsPreview);
    await guest.getByTestId('personal-link-retry-btn').click();
    await expect(guest.getByTestId('personal-link-offer')).toContainText('Олег П.', { timeout: 20_000 });
    await guest.getByTestId('personal-link-accept').click();
    await expect(guest.getByTestId('claim-join-form')).toHaveCount(0, { timeout: 20_000 });
    const recovered = await browserGuestIdentity(guest, token);
    expect(recovered.name).toBe('Олег П.');
    expect(recovered.personToken).not.toBe(joined.personToken);
    expect(JSON.stringify(recovered)).not.toContain(recoveryToken);
    expect((await browserReceiptEvent(guest, token, recovered.personToken)).status).toBe(200);
    await fitsPhone(guest);
    const after = await trpcResult(await trpcQuery(creator, 'guest.getSession', { token }));
    expect(after.people).toHaveLength(2);
    expect(after.people[1]).toMatchObject({ id, name: 'Олег П.' });
  } finally {
    if (token) await trpcMutation(creator, 'guest.expireSession', { token }).catch(() => undefined);
    await clean.close();
    await creator.dispose();
  }
});

test('Issue 3.8.2: only a receipt creator can reveal and copy a saved guest link on mobile', async ({
  browser,
  page,
}) => {
  test.setTimeout(240_000);
  const creator = await authedContext(users.alice.email, users.alice.password);
  const creatorBrowser = await browser.newContext({
    viewport: { width: 320, height: 740 },
    isMobile: true,
    hasTouch: true,
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  const recoveryBrowser = await browser.newContext({
    viewport: { width: 320, height: 740 },
    isMobile: true,
    hasTouch: true,
  });
  let token: string | undefined;
  try {
    const response = await trpcMutation(creator, 'guest.createClaimSession', {
      receiptData: { merchantName: 'Личная ссылка гостя', subtotal: 900, tax: 0, tip: 0, total: 900, currency: 'RUB' },
      items: [{ name: 'Чай', quantity: 1, unitPrice: 900, totalPrice: 900 }],
      guestCount: 1,
      joinCreator: true,
    });
    expect(response.ok(), await response.text()).toBe(true);
    token = (JSON.parse(await response.text()).result.data.json as { shareToken: string }).shareToken;
    const initial = await trpcResult(await trpcQuery(creator, 'guest.getSession', { token }));
    const guestId = initial.people[1].id as string;
    const joined = await joinBrowserGuest(page, token, 'Андрей', 1);
    expect((await browserReceiptEvent(page, token, joined.personToken)).status).toBe(200);

    const tooEarly = await trpcMutation(creator, 'guest.getGuestPersonalLink', { token, personId: guestId });
    expect(tooEarly.ok()).toBe(false);
    expect((await trpcError(tooEarly))?.data?.code).toBe('PRECONDITION_FAILED');
    const anonymous = await guestBrowserMutation(page, 'guest.getGuestPersonalLink', { token, personId: guestId });
    expect(anonymous.status).toBe(401);
    expect(anonymous.body.error.json.data.code).toBe('UNAUTHORIZED');

    const selfSave = await guestBrowserMutation(page, 'guest.editPersonName', {
      token,
      targetId: guestId,
      personToken: joined.personToken,
      newName: 'Андрей П.',
    });
    expect(selfSave.status).toBe(200);
    const after = await trpcResult(await trpcQuery(creator, 'guest.getSession', { token }));
    expect(after.people[1]).toMatchObject({ id: guestId, personalLinkReady: true, name: 'Андрей П.' });
    expect(JSON.stringify(after)).not.toContain(joined.personToken);

    const ownerPage = await creatorBrowser.newPage();

    await loginWithPasskey(ownerPage, users.alice.email);
    await ownerPage.goto('/split/' + token + '/claim');
    // The public invitation preview has a separate tab state. Wait for the
    // creator's restored identity before selecting the member-only People tab.
    await expect(ownerPage.getByTestId('claim-people-panel')).toBeAttached({ timeout: 20_000 });
    await expect(ownerPage.getByTestId('claim-tab-items')).toHaveAttribute('aria-selected', 'true', {
      timeout: 20_000,
    });
    await ensureReceiptTab(ownerPage, 'links');
    await expect(ownerPage.getByTestId('creator-guest-link-open-1')).toBeVisible({ timeout: 20_000 });
    await ensureReceiptTab(ownerPage, 'links');
    await ownerPage.getByTestId('creator-guest-link-open-1').click();
    await ensureReceiptTab(ownerPage, 'links');
    const revealed = ownerPage.getByTestId('creator-guest-link-url-1');
    await expect(revealed).toBeVisible();
    const personalUrl = await revealed.inputValue();
    expect(personalUrl).toContain('/split/' + token + '/claim#me=');
    const linkSecret = new URL(personalUrl).hash.slice('#me='.length);
    expect(linkSecret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(linkSecret).not.toBe(joined.personToken);
    const creatorLink = await trpcMutation(creator, 'guest.getGuestPersonalLink', { token, personId: guestId });
    expect(creatorLink.ok()).toBe(true);
    expect((await creatorLink.json()).result.data.json.personToken).toBe(linkSecret);
    await ensureReceiptTab(ownerPage, 'links');
    await ownerPage.getByTestId('creator-guest-link-copy-1').click();
    await expect(ownerPage.getByText('Персональная ссылка гостя скопирована.')).toBeVisible();
    expect(await ownerPage.evaluate(() => navigator.clipboard.readText())).toBe(personalUrl);
    await fitsPhone(ownerPage);

    // TASK-BILLOK-006: keep the same ready credential after finalization,
    // even when the author is not the payer. No implicit rotation or financial mutation.
    const payer = await trpcMutation(creator, 'guest.changePayer', {
      token,
      personId: guestId,
      expectedRevision: after.payerRevision,
    });
    expect(payer.ok(), await payer.text()).toBe(true);
    const assigned = await trpcMutation(creator, 'guest.setReceiptItemParts', {
      token,
      itemIndex: 0,
      requestKey: randomUUID(),
      changes: [
        { personId: initial.people[0].id, parts: 1 },
        { personId: guestId, parts: 1 },
      ],
    });
    expect(assigned.ok(), await assigned.text()).toBe(true);
    const confirmed = await trpcMutation(creator, 'guest.confirmSessionParts', { token });
    expect(confirmed.ok(), await confirmed.text()).toBe(true);
    const finalized = await trpcMutation(creator, 'guest.finalizeSession', { token });
    expect(finalized.ok(), await finalized.text()).toBe(true);
    const snapshot = await trpcResult(await trpcQuery(creator, 'guest.getSplit', { token }));
    await ownerPage.reload({ waitUntil: 'domcontentloaded' });
    await expect(ownerPage.getByTestId('finalized-bill-total')).toBeVisible({ timeout: 20_000 });
    await expect(ownerPage.getByTestId('creator-guest-link-open-1')).toBeHidden();
    await ensureReceiptTab(ownerPage, 'links');
    await expect(ownerPage.getByTestId('finalized-bill-total')).toBeHidden();
    await ownerPage.getByTestId('creator-guest-link-open-1').click();
    await expect(ownerPage.getByTestId('creator-guest-link-url-1')).toHaveValue(personalUrl);
    await ownerPage.getByTestId('creator-guest-link-copy-1').click();
    expect(await ownerPage.evaluate(() => navigator.clipboard.readText())).toBe(personalUrl);
    await ownerPage.getByTestId('copy-link-btn').click();
    expect(await ownerPage.evaluate(() => navigator.clipboard.readText())).toBe(
      new URL('/split/' + token, ownerPage.url()).toString(),
    );
    await ownerPage.addStyleTag({ content: 'html { font-size: 20px !important; }' });
    for (const width of [320, 360, 393, 412, 430, 480, 600, 720]) {
      await ownerPage.setViewportSize({ width, height: 740 });
      await fitsPhone(ownerPage);
      await expect(ownerPage.getByTestId('creator-guest-link-copy-1')).toBeVisible();
    }
    await ownerPage.getByTestId('claim-tab-links').press('Home');
    await expect(ownerPage.getByTestId('claim-tab-items')).toHaveAttribute('aria-selected', 'true');
    await ownerPage.getByTestId('claim-tab-items').press('End');
    await expect(ownerPage.getByTestId('claim-tab-links')).toHaveAttribute('aria-selected', 'true');
    const recoveredPage = await recoveryBrowser.newPage();
    await recoveredPage.goto(personalUrl);
    await expect(recoveredPage.getByTestId('personal-link-offer')).toBeVisible({ timeout: 20_000 });
    await recoveredPage.getByTestId('personal-link-accept').click();
    await expect(recoveredPage.getByTestId('finalized-bill-total')).toBeVisible();
    const recovered = await browserGuestIdentity(recoveredPage, token);
    expect(recovered.name).toBe('Андрей П.');
    expect(recovered.personToken).not.toBe(joined.personToken);
    expect(recovered.personToken).not.toBe(linkSecret);
    await ensureReceiptTab(recoveredPage, 'links');
    await expect(recoveredPage.getByTestId('personal-link-btn')).toBeVisible();
    await expect(recoveredPage.getByTestId('creator-personal-links')).toHaveCount(0);
    const unchanged = await trpcResult(await trpcQuery(creator, 'guest.getSplit', { token }));
    expect(unchanged.summary).toEqual(snapshot.summary);
    expect(unchanged.assignments).toEqual(snapshot.assignments);
    expect(unchanged.people).toEqual(snapshot.people);
    // Partial and fully received payments (author is a debtor, guest is the payer).
    const debt = snapshot.summary.find((row: { personIndex: number }) => row.personIndex === 0).total;
    expect(debt).toBeGreaterThan(1);
    const payment = { token, personId: guestId, personToken: recovered.personToken, debtorId: initial.people[0].id };
    const amounts = [1, debt - 1];
    for (const receivedAmountCents of amounts) {
      await recoveredPage.bringToFront();
      const transfer = await guestBrowserMutation(recoveredPage, 'guest.recordGuestPaymentReceived', {
        ...payment,
        requestId: randomUUID(),
        receivedAmountCents,
      });
      expect(transfer.status).toBe(200);
      const review = await guestBrowserMutation(recoveredPage, 'guest.getMyPayerPaymentReview', {
        token,
        personId: guestId,
        personToken: recovered.personToken,
      });
      expect(review.status).toBe(200);
      expect(review.body.result.data.json.payments).toBeInstanceOf(Array);
      await ownerPage.reload({ waitUntil: 'domcontentloaded' });
      await expect(ownerPage.getByTestId('finalized-bill-total')).toBeVisible({ timeout: 20_000 });
      await ensureReceiptTab(ownerPage, 'links');
      await ownerPage.getByTestId('creator-guest-link-open-1').click();
      await expect(ownerPage.getByTestId('creator-guest-link-url-1')).toHaveValue(personalUrl);
      await recoveredPage.bringToFront();
      const again = await guestBrowserMutation(recoveredPage, 'guest.getMyPayerPaymentReview', {
        token,
        personId: guestId,
        personToken: recovered.personToken,
      });
      expect(again.status).toBe(200);
      expect(again.body.result.data.json).toEqual(review.body.result.data.json);
    }
    await ownerPage.goto('/splits');
    const card = ownerPage.getByTestId('split-card-' + snapshot.id);
    await expect(card).toBeVisible({ timeout: 20_000 });
    await card.locator('a').first().click();
    await expect(ownerPage.getByTestId('finalized-bill-total')).toBeVisible({ timeout: 20_000 });
    await ensureReceiptTab(ownerPage, 'links');
    await ownerPage.getByTestId('creator-guest-link-open-1').click();
    await expect(ownerPage.getByTestId('creator-guest-link-url-1')).toHaveValue(personalUrl);
  } finally {
    if (token) await trpcMutation(creator, 'guest.expireSession', { token }).catch(() => undefined);
    await recoveryBrowser.close();
    await creatorBrowser.close();
    await creator.dispose();
  }
});

test('Issue 3.7.3: mobile invite flow creates N+1 seats and guests select distinct available slots', async ({
  page,
  browser,
}) => {
  test.setTimeout(150_000);
  const guestContext = await browser.newContext({
    viewport: { width: 320, height: 730 },
    isMobile: true,
    hasTouch: true,
  });
  const secondContext = await browser.newContext({
    viewport: { width: 720, height: 780 },
    isMobile: true,
    hasTouch: true,
  });
  let token: string | undefined;
  try {
    await loginWithPasskey(page, users.alice.email);
    await page.goto('/split');
    await expect(page.getByTestId('guest-count-form')).toBeVisible();
    await expect(page.getByTestId('person-input-0')).toHaveCount(0);
    await expect(page.getByTestId('invite-creator-name')).toContainText(users.alice.name);
    await page.getByTestId('guest-count-input').fill('2');
    await page.getByTestId('invite-payer').selectOption('2');
    await page.getByTestId('manual-receipt-name').fill('Ужин с друзьями');
    await fitsPhone(page);
    await page.getByTestId('next-assign-btn').click();
    await page.getByTestId('guest-add-item-btn').click();
    const fields = page.getByTestId('guest-add-item-submit').locator('xpath=ancestor::form').locator('input');
    await fields.nth(0).fill('Пицца');
    await fields.nth(1).fill('1');
    await fields.nth(2).fill('240,00');
    await page.getByTestId('guest-add-item-submit').click();
    await page.getByTestId('share-for-claiming-btn').click();
    await expect(page).toHaveURL(/\/split\/[^/]+\/claim/);
    token = page.url().split('/split/')[1]?.split('/claim')[0];
    expect(token).toBeTruthy();
    const initial = await trpcResult(await trpcQuery(page.request, 'guest.getSession', { token }));
    expect(initial.people.map((p: { hasJoined: boolean }) => p.hasJoined)).toEqual([true, false, false]);
    expect(initial.paidByIndex).toBe(2);
    expect(initial.receiptData.total).toBe(24000);
    const guest = await guestContext.newPage();
    await guest.goto('/split/' + token + '/claim');
    await expect(guest.getByTestId('guest-slot-option-1')).toBeVisible();
    await expect(guest.getByTestId('guest-slot-option-2')).toBeVisible();
    await expect(guest.getByTestId('claim-join-btn')).toBeDisabled();
    await guest.getByTestId('guest-slot-option-1').click();
    await guest.getByTestId('claim-name-input').fill('Андрей');
    await guest.getByTestId('claim-join-btn').click();
    await expect(guest.getByTestId('claim-join-form')).toHaveCount(0, { timeout: 15000 });
    await fitsPhone(guest);
    const after = await trpcResult(await trpcQuery(page.request, 'guest.getSession', { token }));
    expect(after.people).toHaveLength(3);
    expect(after.people[1].name).toBe('Андрей');
    expect(after.people[1].id).toBe(initial.people[1].id);
    expect(after.people[2].hasJoined).toBe(false);
    expect(after.paidByIndex).toBe(2);

    const second = await secondContext.newPage();
    await second.goto('/split/' + token + '/claim');
    await expect(second.getByTestId('guest-slot-option-1')).toBeDisabled();
    await second.getByTestId('guest-slot-option-2').click();
    await second.getByTestId('claim-name-input').fill('Сергей');
    await second.getByTestId('claim-join-btn').click();
    await expect(second.getByTestId('claim-join-form')).toHaveCount(0, { timeout: 15000 });
    await fitsPhone(second);
    const complete = await trpcResult(await trpcQuery(page.request, 'guest.getSession', { token }));
    expect(complete.people.map((p: { name: string }) => p.name)).toEqual([users.alice.name, 'Андрей', 'Сергей']);
    expect(complete.people.map((p: { id: string }) => p.id)).toEqual(initial.people.map((p: { id: string }) => p.id));
    expect(complete.people.every((p: { hasJoined: boolean }) => p.hasJoined)).toBe(true);
    expect(complete.paidByIndex).toBe(2);
    expect(complete.receiptData.total).toBe(24000);
    for (const width of [320, 412, 720]) {
      await page.setViewportSize({ width, height: 720 });
      await fitsPhone(page);
    }
  } finally {
    if (token) await trpcMutation(page.request, 'guest.expireSession', { token }).catch(() => undefined);
    await guestContext.close();
    await secondContext.close();
  }
});

test('Issue 3.7.2: parallel devices reserve one fixed guest slot once; others keep their places', async ({
  page,
  browser,
}) => {
  test.setTimeout(150_000);
  const creator = await authedContext(users.alice.email, users.alice.password);
  const other = await browser.newContext({ viewport: { width: 360, height: 640 }, isMobile: true, hasTouch: true });
  let token: string | undefined;
  try {
    const createdRes = await trpcMutation(creator, 'guest.createClaimSession', {
      receiptData: { merchantName: 'Места 3.7.2', subtotal: 1201, tax: 0, tip: 0, total: 1201, currency: 'RUB' },
      items: [{ name: 'Суп', quantity: 1, unitPrice: 1201, totalPrice: 1201 }],
      guestCount: 2,
      paidByGuestSlot: 2,
      joinCreator: true,
    });
    const createdText = await createdRes.text();
    expect(createdRes.ok(), createdText).toBe(true);
    const created = JSON.parse(createdText).result.data.json as {
      shareToken: string;
      creator: { personId: string; personToken: string };
    };
    token = created.shareToken;

    const before = await trpcResult(await trpcQuery(creator, 'guest.getSession', { token }));
    expect(before.people).toHaveLength(3);
    expect(before.people.map((person: { guestSlotNumber?: number }) => person.guestSlotNumber)).toEqual([
      undefined,
      1,
      2,
    ]);
    expect(before.people.map((person: { hasJoined: boolean }) => person.hasJoined)).toEqual([true, false, false]);
    expect(before.receiptData.total).toBe(1201);
    expect(before.paidByIndex).toBe(2);
    expect(before.people[0].id).toBe(created.creator.personId);
    const slot1 = before.people[1].id as string;
    const slot2 = before.people[2].id as string;

    const otherPage = await other.newPage();
    await Promise.all(
      [page, otherPage].map(async (device) => {
        await device.goto('/split/' + token + '/claim');
        await expect(device.getByTestId('claim-join-form')).toBeVisible();
        await prepareGuestApiJoin(device);
      }),
    );
    const proposals = [
      { device: page, name: 'Андрей', key: '123e4567-e89b-42d3-a456-426614174001' },
      { device: otherPage, name: 'Борис', key: '123e4567-e89b-42d3-a456-426614174002' },
    ];
    const attempts = await Promise.all(
      proposals.map((entry) =>
        guestBrowserMutation(entry.device, 'guest.joinGuestSlot', {
          token,
          slotId: slot1,
          name: entry.name,
          joinKey: entry.key,
        }),
      ),
    );
    const successes = attempts
      .map((result, index) => (result.status === 200 ? index : -1))
      .filter((index) => index >= 0);
    expect(successes).toHaveLength(1);
    const winner = successes[0]!;
    const loser = 1 - winner;
    const refused = attempts[loser]!.body.error.json;
    expect(refused?.data?.code).toBe('CONFLICT');

    const winnerJoined = attempts[winner]!.body.result.data.json as {
      personId: string;
      personToken: string;
      name: string;
    };
    expect(winnerJoined.personId).toBe(slot1);
    expect(winnerJoined.name).toBe(proposals[winner]!.name);
    expect(winnerJoined.personToken).toMatch(/^[a-f0-9-]{36}$/);
    const sameKey = await guestBrowserMutation(proposals[winner]!.device, 'guest.joinGuestSlot', {
      token,
      slotId: slot1,
      name: proposals[winner]!.name,
      joinKey: proposals[winner]!.key,
    });
    expect(sameKey.status).toBe(200);
    expect(sameKey.body.result.data.json).toEqual(winnerJoined);
    const copiedJoin = await guestBrowserMutation(proposals[loser]!.device, 'guest.joinGuestSlot', {
      token,
      slotId: slot1,
      name: proposals[winner]!.name,
      joinKey: proposals[winner]!.key,
    });
    expect(copiedJoin.status).toBe(403);
    expect((await browserReceiptEvent(proposals[winner]!.device, token, winnerJoined.personToken)).status).toBe(200);
    expect((await browserReceiptEvent(proposals[loser]!.device, token, winnerJoined.personToken)).status).toBe(404);

    // Losing the competition for Guest 1 does not block Guest 2.
    const loserRes = await guestBrowserMutation(proposals[loser]!.device, 'guest.joinGuestSlot', {
      token,
      slotId: slot2,
      name: proposals[loser]!.name,
    });
    expect(loserRes.status).toBe(200);
    const loserJoined = loserRes.body.result.data.json as {
      personId: string;
      personToken: string;
      name: string;
    };
    expect(loserJoined.personId).toBe(slot2);

    // A returning guest retains the first personId even when choosing a
    // different slot in the request (the bearer cannot create a second row).
    const repeatedRes = await guestBrowserMutation(proposals[winner]!.device, 'guest.joinGuestSlot', {
      token,
      slotId: slot2,
      name: 'Другое',
      personToken: winnerJoined.personToken,
    });
    expect(repeatedRes.status).toBe(200);
    const repeated = repeatedRes.body.result.data.json;
    expect(repeated.personId).toBe(slot1);
    expect(repeated.personToken).toBe(winnerJoined.personToken);

    // The creator already owns the creator row by account id and must not
    // accidentally occupy another guest slot while opening the shared link.
    const creatorRes = await trpcMutation(creator, 'guest.joinGuestSlot', {
      token,
      slotId: slot1,
      name: 'Случайное имя',
    });
    expect(creatorRes.ok(), await creatorRes.text()).toBe(true);
    expect(JSON.parse(await creatorRes.text()).result.data.json.personId).toBe(created.creator.personId);

    const after = await trpcResult(await trpcQuery(creator, 'guest.getSession', { token }));
    expect(after.people).toHaveLength(3);
    expect(after.people.map((person: { id: string }) => person.id)).toEqual(
      before.people.map((person: { id: string }) => person.id),
    );
    expect(after.people.map((person: { hasJoined: boolean }) => person.hasJoined)).toEqual([true, true, true]);
    expect(after.people[1].name).toBe(winnerJoined.name);
    expect(after.people[2].name).toBe(loserJoined.name);
    expect(after.receiptData.total).toBe(1201);
    expect(after.paidByIndex).toBe(2);
    expect(JSON.stringify(after.people)).not.toContain('personToken');
    expect(JSON.stringify(after.people)).not.toContain('accountUserId');

    const legacy = await guestBrowserMutation(page, 'guest.joinSession', { token, name: 'Лишний' });
    expect(legacy.status).toBe(400);
    expect(legacy.body.error.json.data.code).toBe('BAD_REQUEST');
  } finally {
    if (token) await trpcMutation(creator, 'guest.expireSession', { token }).catch(() => undefined);
    await other.close();
    await creator.dispose();
  }
});

test('Issue 3.6.2: creator renames unjoined guests on mobile; guests can edit only themselves', async ({
  page,
  browser,
}) => {
  test.setTimeout(150_000);
  const owner = await authedContext(users.alice.email, users.alice.password);
  const ownerBrowser = await browser.newContext({
    viewport: { width: 320, height: 700 },
    isMobile: true,
    hasTouch: true,
  });
  let token: string | undefined;
  try {
    const createdRes = await trpcMutation(owner, 'guest.createClaimSession', {
      receiptData: { merchantName: 'Имена 3.6.2', subtotal: 1001, tax: 0, tip: 0, total: 1001, currency: 'RUB' },
      items: [{ name: 'Чай', quantity: 1, unitPrice: 1001, totalPrice: 1001 }],
      people: ['Создатель', 'Гость 1', 'Гость 2'],
      creatorName: 'Создатель',
      paidByName: 'Создатель',
      // Do not join the creator's personal place: the account alone must
      // allow fixing guest names even when nobody else uses BillOK.
      joinCreator: false,
    });
    const raw = await createdRes.text();
    expect(createdRes.ok(), raw).toBe(true);
    token = (JSON.parse(raw).result.data.json as { shareToken: string }).shareToken;
    const before = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    const guestId = before.people[1].id as string;

    const ownerPage = await ownerBrowser.newPage();

    await loginWithPasskey(ownerPage, users.alice.email);
    await ownerPage.goto('/split/' + token + '/claim', { waitUntil: 'domcontentloaded' });
    // Account-only authority also works before any browser guest selector is recovered.
    const accountRename = await trpcMutation(owner, 'guest.editPersonName', {
      token,
      targetId: guestId,
      newName: 'Андрей',
    });
    expect(accountRename.ok(), await accountRename.text()).toBe(true);
    await browserGuestIdentity(ownerPage, token);
    await ensureReceiptTab(ownerPage, 'people');
    await expect(ownerPage.getByTestId('guest-display-name-1')).toContainText('Андрей');
    await ownerPage.getByTestId('edit-person-1').click();
    await ownerPage.getByTestId('edit-name-input-1').fill('Андрей П.');
    await ownerPage
      .getByTestId('edit-name-input-1')
      .locator('xpath=ancestor::form')
      .getByRole('button', { name: 'Сохранить имя' })
      .click();
    await expect(ownerPage.getByTestId('guest-display-name-1')).toContainText('Андрей П.');
    await fitsPhone(ownerPage);

    const after = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    expect(after.people[1]).toMatchObject({ id: guestId, name: 'Андрей П.', hasJoined: false });
    expect(after.assignments).toEqual(before.assignments);
    expect(after.receiptData.total).toBe(1001);

    // The shared link never grants permission to rename anyone.
    await page.goto('/split/' + token + '/claim', { waitUntil: 'domcontentloaded' });
    await ensureReceiptTab(page, 'people');
    await expect(page.getByTestId('creator-edit-person-1')).toHaveCount(0);
    const denied = await trpcMutation(page.request, 'guest.editPersonName', {
      token,
      targetId: guestId,
      newName: 'Чужое',
    });
    expect(denied.ok()).toBe(false);
    expect((await trpcError(denied))?.data?.code).toBe('FORBIDDEN');

    const joined = await joinBrowserGuest(page, token, 'Андрей П.');
    const joinedState = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    expect(joinedState.people[1]).toMatchObject({ id: guestId, hasJoined: true });
    const deniedForeign = await guestBrowserMutation(page, 'guest.editPersonName', {
      token,
      personToken: joined.personToken,
      targetId: before.people[2].id,
      newName: 'Чужое',
    });
    expect(deniedForeign.status).toBe(403);
    expect(deniedForeign.body.error.json.data.code).toBe('FORBIDDEN');
    // The guest's own edit controls live only in the restored member view.
    await expect(page.getByTestId('claim-people-panel')).toBeAttached({ timeout: 20_000 });
    await expect(page.getByTestId('claim-join-form')).toHaveCount(0);
    await ensureReceiptTab(page, 'people');
    await expect(page.getByTestId('edit-person-0')).toHaveCount(0);
    await ensureReceiptTab(page, 'people');
    await expect(page.getByTestId('edit-person-1')).toBeVisible();

    // Creator can still correct the claimed guest's name. The guest keeps
    // their personId/token and sees the update without refreshing.
    await ownerPage.bringToFront();
    await ensureReceiptTab(ownerPage, 'people');
    await ownerPage.getByTestId('edit-person-1').click();
    await ownerPage.getByTestId('edit-name-input-1').fill('Андрей Иванов');
    await ownerPage
      .getByTestId('edit-name-input-1')
      .locator('xpath=ancestor::form')
      .getByRole('button', { name: 'Сохранить имя' })
      .click();
    await expect(ownerPage.getByTestId('guest-display-name-1')).toContainText('Андрей Иванов');
    await page.bringToFront();
    await expect(page.getByText('Ваше имя в этом чеке изменено: Андрей Иванов')).toBeVisible({ timeout: 25_000 });
    const finalState = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    expect(finalState.people[1]).toMatchObject({ id: guestId, name: 'Андрей Иванов', hasJoined: true });
    expect(finalState.assignments).toEqual(before.assignments);
    await fitsPhone(page);
  } finally {
    if (token) await trpcMutation(owner, 'guest.expireSession', { token }).catch(() => undefined);
    await ownerBrowser.close();
    await owner.dispose();
  }
});

test('Issue 3.6: simultaneous mobile guests cannot claim the same Unicode-normalized receipt name', async ({
  page,
  browser,
}) => {
  test.setTimeout(120_000);
  const owner = await authedContext(users.alice.email, users.alice.password);
  const second = await browser.newContext({
    viewport: { width: 360, height: 640 },
    isMobile: true,
    hasTouch: true,
  });
  let token: string | undefined;
  try {
    const duplicateCreation = await trpcMutation(owner, 'guest.createClaimSession', {
      receiptData: { merchantName: 'Имена 3.6', subtotal: 1001, tax: 0, tip: 0, total: 1001, currency: 'RUB' },
      items: [{ name: 'Пицца', quantity: 1, unitPrice: 1001, totalPrice: 1001 }],
      people: ['Анна', ' Алексей ', 'алексей'],
      creatorName: 'Анна',
      paidByName: 'Анна',
    });
    expect(duplicateCreation.ok()).toBe(false);
    expect((await trpcError(duplicateCreation))?.data?.messageKey).toBe('nameTaken');

    const createdRes = await trpcMutation(owner, 'guest.createClaimSession', {
      receiptData: { merchantName: 'Имена 3.6', subtotal: 1001, tax: 0, tip: 0, total: 1001, currency: 'RUB' },
      items: [{ name: 'Пицца', quantity: 1, unitPrice: 1001, totalPrice: 1001 }],
      people: ['Анна', 'Алексей', 'Иван'],
      creatorName: 'Анна',
      paidByName: 'Анна',
      joinCreator: true,
    });
    const raw = await createdRes.text();
    expect(createdRes.ok(), raw).toBe(true);
    const created = JSON.parse(raw).result.data.json as { shareToken: string };
    token = created.shareToken;

    // Two independent devices race to occupy the *same* pre-seeded person.
    // The single GuestSplit-row transaction must grant one token, not two.
    const secondPage = await second.newPage();
    await Promise.all(
      [page, secondPage].map(async (device) => {
        await device.goto('/split/' + token + '/claim');
        await expect(device.getByTestId('claim-join-form')).toBeVisible();
        await prepareGuestApiJoin(device);
      }),
    );
    const attempts = await Promise.all([
      guestBrowserMutation(page, 'guest.joinSession', { token, name: ' Алексей ' }),
      guestBrowserMutation(secondPage, 'guest.joinSession', { token, name: 'алексей' }),
    ]);
    expect(attempts.filter((response) => response.status === 200)).toHaveLength(1);
    const denied = attempts.find((response) => response.status !== 200)!;
    expect(denied.body.error.json.data.messageKey).toBe('joinNameTaken');

    const ivanPage = attempts[0]!.status === 200 ? secondPage : page;
    const joinIvan = await guestBrowserMutation(ivanPage, 'guest.joinSession', { token, name: 'Иван' });
    expect(joinIvan.status).toBe(200);
    const ivan = joinIvan.body.result.data.json as { personId: string; personToken: string };

    const renameCollision = await guestBrowserMutation(ivanPage, 'guest.editPersonName', {
      token,
      targetId: ivan.personId,
      personToken: ivan.personToken,
      newName: ' аЛЕксЕЙ ',
    });
    expect(renameCollision.status).toBe(409);
    expect(renameCollision.body.error.json.data.messageKey).toBe('nameTaken');

    const data = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    expect(data.people.map((person: { name: string }) => person.name)).toEqual(['Анна', 'Алексей', 'Иван']);
    expect(
      data.people.filter(
        (person: { name: string; hasJoined: boolean }) => person.name === 'Алексей' && person.hasJoined,
      ),
    ).toHaveLength(1);
    expect(data.receiptData.total).toBe(1001);

    // A longer qualifying name is distinct and may be assigned in this receipt.
    const renamed = await guestBrowserMutation(ivanPage, 'guest.editPersonName', {
      token,
      targetId: ivan.personId,
      personToken: ivan.personToken,
      newName: 'Алексей П.',
    });
    expect(renamed.status).toBe(200);
    await page.goto('/split/' + token + '/claim', { waitUntil: 'domcontentloaded' });
    await expect(page.getByText('Алексей П.').first()).toBeVisible({ timeout: 15_000 });
    await fitsPhone(page);
  } finally {
    if (token) await trpcMutation(owner, 'guest.expireSession', { token }).catch(() => undefined);
    await second.close();
    await owner.dispose();
  }
});

test('Issue 3.12: two guest devices count as one; joins, name changes and roles update without reload', async ({
  page,
  browser,
}) => {
  test.setTimeout(175_000);
  const owner = await authedContext(users.alice.email, users.alice.password);
  const creatorDevice = await browser.newContext({
    viewport: { width: 320, height: 700 },
    isMobile: true,
    hasTouch: true,
  });
  const secondGuestDevice = await browser.newContext({
    viewport: { width: 360, height: 700 },
    isMobile: true,
    hasTouch: true,
  });
  let token: string | undefined;
  try {
    const createdRes = await trpcMutation(owner, 'guest.createClaimSession', {
      receiptData: {
        merchantName: 'Синхронизация 3.12',
        subtotal: 2500,
        total: 2500,
        tax: 0,
        tip: 0,
        currency: 'RUB',
      },
      items: [{ name: 'Блюдо', quantity: 1, unitPrice: 2500, totalPrice: 2500 }],
      guestCount: 2,
      paidByGuestSlot: 2,
      joinCreator: true,
    });
    expect(createdRes.ok(), await createdRes.text()).toBe(true);
    const created = JSON.parse(await createdRes.text()).result.data.json as {
      shareToken: string;
      creator: { personId: string; personToken: string; name: string };
    };
    token = created.shareToken;
    const initial = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    const firstId = initial.people[1].id as string;
    const secondId = initial.people[2].id as string;
    expect(initial.paidByIndex).toBe(2);

    const ownerPage = await creatorDevice.newPage();

    await loginWithPasskey(ownerPage, users.alice.email);
    await ownerPage.goto('/split/' + token + '/claim');
    // A public invitation preview has its own default People tab. Wait for the
    // authenticated organizer's view before checking the presence counters.
    await expect(ownerPage.getByTestId('claim-people-panel')).toBeAttached({ timeout: 20_000 });
    await ensureReceiptTab(ownerPage, 'people');
    const counters = ownerPage.getByTestId('organizer-presence-counters');
    await expect(counters).toBeVisible({ timeout: 20_000 });
    const count = (name: string) => counters.getByTestId('presence-count-' + name + '-value');
    await expect(count('invited')).toHaveText('2');
    await expect(count('waiting')).toHaveText('2');
    await expect(count('joined')).toHaveText('0');
    await expect(count('online')).toHaveText('0');
    await ensureReceiptTab(ownerPage, 'people');
    await expect(ownerPage.getByTestId('guest-color-person-2').getByTestId('receipt-role-payer')).toContainText(
      'Плательщик',
    );

    const first = await joinBrowserGuest(page, token, 'Борис', 1);
    await expect(count('waiting')).toHaveText('1', { timeout: 25_000 });
    await expect(count('joined')).toHaveText('1', { timeout: 25_000 });
    await expect(ownerPage.getByTestId('presence-person-' + firstId)).toContainText('Борис');
    const saved = await guestBrowserMutation(page, 'guest.claimItems', {
      token,
      personId: firstId,
      personToken: first.personToken,
      addItemIndices: [0],
    });
    expect(saved.status).toBe(200);
    const link = await trpcMutation(owner, 'guest.getGuestPersonalLink', { token, personId: firstId });
    expect(link.ok()).toBe(true);
    const secret = (await link.json()).result.data.json.personToken as string;
    expect(secret).toHaveLength(43);
    expect(secret).not.toBe(first.personToken);
    const otherGuestPage = await secondGuestDevice.newPage();
    await otherGuestPage.goto('/split/' + token + '/claim#me=' + secret);
    await expect(otherGuestPage.getByTestId('personal-link-offer')).toBeVisible({ timeout: 20_000 });
    await otherGuestPage.getByTestId('personal-link-accept').click();
    await expect(otherGuestPage.getByTestId('claim-item-0')).toBeVisible({ timeout: 20_000 });
    const recovered = await browserGuestIdentity(otherGuestPage, token);
    expect(recovered.personToken).not.toBe(first.personToken);
    expect((await browserReceiptEvent(otherGuestPage, token, first.personToken)).status).toBe(404);
    expect((await browserReceiptEvent(otherGuestPage, token, recovered.personToken)).status).toBe(200);
    await expect(count('online')).toHaveText('1', { timeout: 25_000 });
    // Both browsers have separate device heartbeats but one immutable personId.
    await expect(count('joined')).toHaveText('1');
    await expect(count('invited')).toHaveText('2');

    const rename = await trpcMutation(owner, 'guest.editPersonName', {
      token,
      targetId: firstId,
      newName: 'Борис П.',
    });
    expect(rename.ok(), await rename.text()).toBe(true);
    await expect(ownerPage.getByTestId('presence-person-' + firstId)).toContainText('Борис П.', {
      timeout: 25_000,
    });
    await ensureReceiptTab(page, 'people');
    await expect(page.getByText('Борис П.').first()).toBeVisible({ timeout: 25_000 });
    await ensureReceiptTab(otherGuestPage, 'people');
    await expect(otherGuestPage.getByText('Борис П.').first()).toBeVisible({ timeout: 25_000 });

    // Third independent device joins without a mounted member view or heartbeat.
    const third = await browser.newContext({ viewport: { width: 360, height: 700 }, isMobile: true });
    try {
      const thirdPage = await third.newPage();
      await thirdPage.goto('/split/' + token + '/claim');
      await expect(thirdPage.getByTestId('claim-join-form')).toBeVisible();
      await prepareGuestApiJoin(thirdPage);
      const joinTwo = await guestBrowserMutation(thirdPage, 'guest.joinGuestSlot', {
        token,
        slotId: secondId,
        name: 'Сергей',
      });
      expect(joinTwo.status).toBe(200);
      expect(joinTwo.body.result.data.json.personId).toBe(secondId);
    } finally {
      await third.close();
    }
    await expect(count('invited')).toHaveText('2', { timeout: 25_000 });
    await expect(count('waiting')).toHaveText('0', { timeout: 25_000 });
    await expect(count('joined')).toHaveText('2', { timeout: 25_000 });
    await expect(count('online')).toHaveText('1', { timeout: 25_000 });
    await ensureReceiptTab(ownerPage, 'people');
    await expect(ownerPage.getByTestId('guest-color-person-2').getByTestId('receipt-role-payer')).toBeVisible();
    await expect(ownerPage.getByTestId('presence-person-' + secondId)).toContainText('Сергей');

    const publicState = await trpcResult(await trpcQuery(page.request, 'guest.getSession', { token }));
    expect(publicState.presence).toBeNull();
    expect(JSON.stringify(publicState)).not.toContain(first.personToken);
    expect(publicState.people).toHaveLength(3);
    await fitsPhone(ownerPage);
    await fitsPhone(page);
    await fitsPhone(otherGuestPage);
  } finally {
    if (token) await trpcMutation(owner, 'guest.expireSession', { token }).catch(() => undefined);
    await secondGuestDevice.close();
    await creatorDevice.close();
    await owner.dispose();
  }
});

test('Issue 3.15: receipt corrections recalculate claims and known pieces on three mobile screens', async ({
  browser,
  page,
}) => {
  test.setTimeout(180_000);
  const owner = await authedContext(users.alice.email, users.alice.password);
  const creatorDevice = await browser.newContext({
    viewport: { width: 320, height: 760 },
    isMobile: true,
    hasTouch: true,
  });
  const guestDevice = await browser.newContext({
    viewport: { width: 360, height: 760 },
    isMobile: true,
    hasTouch: true,
  });
  let token: string | undefined;
  try {
    const response = await trpcMutation(owner, 'guest.createClaimSession', {
      receiptData: {
        merchantName: 'Коррекция общего чека',
        subtotal: 800,
        total: 800,
        tax: 0,
        tip: 0,
        currency: 'RUB',
      },
      items: [
        { name: 'Салат', quantity: 1, unitPrice: 300, totalPrice: 300 },
        { name: 'Суп', quantity: 1, unitPrice: 500, totalPrice: 500 },
      ],
      guestCount: 2,
      joinCreator: true,
    });
    expect(response.ok(), await response.text()).toBe(true);
    const created = JSON.parse(await response.text()).result.data.json as {
      shareToken: string;
      creator: { personId: string; personToken: string; name: string };
    };
    token = created.shareToken;
    const initial = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    await page.setViewportSize({ width: 393, height: 760 });
    const guestPage = await guestDevice.newPage();
    const a = await joinBrowserGuest(page, token, 'Анна', 1);
    const b = await joinBrowserGuest(guestPage, token, 'Борис', 2);
    const anna = { personId: initial.people[1].id as string, personToken: a.personToken };
    const boris = { personId: initial.people[2].id as string, personToken: b.personToken };
    const creatorPage = await creatorDevice.newPage();
    await loginWithPasskey(creatorPage, users.alice.email);
    await creatorPage.goto('/split/' + token + '/claim');
    for (const viewer of [creatorPage, page, guestPage]) {
      await ensureReceiptTab(viewer, 'items');
      await expect(viewer.getByTestId('claim-allocation-summary')).toBeVisible({ timeout: 25_000 });
      await expect(viewer.getByTestId('claim-allocated-total')).toContainText('0,00');
      await expect(viewer.getByTestId('claim-unallocated-total')).toContainText('8,00');
      await expect(viewer.getByTestId('claim-distributed-total')).toContainText('8,00');
      await expect(viewer.getByTestId('claim-distribution-status')).toContainText('ещё никто не выбрал');
    }
    const aSave = await guestBrowserMutation(page, 'guest.claimItems', {
      token,
      personId: anna.personId,
      personToken: anna.personToken,
      addItemIndices: [0],
    });
    expect(aSave.status).toBe(200);
    for (const viewer of [creatorPage, page, guestPage]) {
      await expect(viewer.getByTestId('claim-allocated-total')).toContainText('3,00', { timeout: 25_000 });
      await expect(viewer.getByTestId('claim-unallocated-total')).toContainText('5,00');
      await expect(viewer.getByTestId('person-total-1')).toContainText('3,00');
    }
    const bSave = await guestBrowserMutation(guestPage, 'guest.claimItems', {
      token,
      personId: boris.personId,
      personToken: boris.personToken,
      addItemIndices: [1],
    });
    expect(bSave.status).toBe(200);
    for (const viewer of [creatorPage, page, guestPage]) {
      await expect(viewer.getByTestId('claim-allocated-total')).toContainText('8,00', { timeout: 25_000 });
      await expect(viewer.getByTestId('claim-unallocated-total')).toContainText('0,00');
      await expect(viewer.getByTestId('person-total-2')).toContainText('5,00');
      await expect(viewer.getByTestId('claim-distribution-status')).toContainText('Все позиции распределены');
    }
    // A direct tap commits immediately and updates every device; there is no second save.
    await ensureReceiptTab(guestPage, 'items');
    await guestPage.getByTestId('dish-person-1-2').click();
    await expect(guestPage.getByTestId('dish-person-1-2')).toHaveAttribute('aria-pressed', 'false');
    await expect(guestPage.getByTestId('claim-allocated-total')).toContainText('3,00', { timeout: 25_000 });
    await expect(creatorPage.getByTestId('claim-unallocated-total')).toContainText('5,00', { timeout: 25_000 });
    await guestPage.getByTestId('dish-person-1-2').click();
    await expect(guestPage.getByTestId('dish-person-1-2')).toHaveAttribute('aria-pressed', 'true');
    await expect(creatorPage.getByTestId('claim-allocated-total')).toContainText('8,00', { timeout: 25_000 });

    const approved = await trpcMutation(owner, 'guest.confirmSessionParts', { token });
    expect(approved.ok(), await approved.text()).toBe(true);
    for (const viewer of [creatorPage, page, guestPage]) {
      await expect(viewer.getByTestId('claim-distribution-status')).toContainText('Все позиции распределены.');
      await expect(viewer.getByTestId('guest-confirm-parts-btn')).toHaveCount(0);
    }
    await ensureReceiptTab(guestPage, 'items');
    await expect(guestPage.getByTestId('receipt-item-edit-0')).toHaveCount(0);
    await ensureReceiptTab(creatorPage, 'items');
    await creatorPage.getByTestId('dish-parts-open-0').click();
    await ensureReceiptTab(creatorPage, 'items');
    const correctionAction = creatorPage.getByTestId('receipt-item-edit-0');
    // Diagnoses the actual touch target; never mask a mobile overlay with force:true.
    await expect(correctionAction).toBeVisible();
    const correctionHit = await correctionAction.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return {
        clickable: Boolean(hit && element.contains(hit)),
        bounds: { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right },
        viewport: { width: innerWidth, height: innerHeight },
        intercepting: hit?.getAttribute('data-testid') ?? hit?.tagName ?? null,
      };
    });
    expect(correctionHit.clickable, JSON.stringify(correctionHit)).toBe(true);
    await correctionAction.click();
    await ensureReceiptTab(creatorPage, 'items');
    await creatorPage.getByTestId('receipt-item-name-0').fill('Салат исправленный');
    await ensureReceiptTab(creatorPage, 'items');
    await creatorPage.getByTestId('receipt-item-qty-0').fill('2');
    await ensureReceiptTab(creatorPage, 'items');
    await creatorPage.getByTestId('receipt-item-price-0').fill('2,50');
    await ensureReceiptTab(creatorPage, 'items');
    await creatorPage.getByTestId('receipt-item-save-0').click();
    for (const viewer of [creatorPage, page, guestPage]) {
      await ensureReceiptTab(viewer, 'items');
      await expect(viewer.getByTestId('claim-item-0')).toContainText('Салат исправленный', { timeout: 25_000 });
      await ensureReceiptTab(viewer, 'items');
      await expect(viewer.getByTestId('claim-item-0')).toContainText('x2');
      await expect(viewer.getByTestId('claim-allocated-total')).toContainText('10,00');
      await expect(viewer.getByTestId('claim-unallocated-total')).toContainText('0,00');
      await expect(viewer.getByTestId('claim-distributed-total')).toContainText('10,00');
      await expect(viewer.getByTestId('person-total-1')).toContainText('5,00');
      await expect(viewer.getByTestId('person-total-2')).toContainText('5,00');
      await expect(viewer.getByTestId('claim-distribution-status')).toContainText('Все позиции распределены');
    }
    const corrected = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    expect(corrected.items.map((row: { totalPrice: number }) => row.totalPrice)).toEqual([500, 500]);
    expect(corrected.receiptData.total).toBe(1000);
    expect(corrected.receiptData.subtotal).toBe(1000);
    expect(corrected.receiptData.tax).toBe(0);
    expect(corrected.receiptData.tip).toBe(0);
    expect(corrected.partsConfirmed).toBe(false);
    // Another person starts sharing the corrected item. Their share of
    // the same receipt amount changes; no second charge or extra receipt.
    const share = await guestBrowserMutation(guestPage, 'guest.claimItems', {
      token,
      personId: boris.personId,
      personToken: boris.personToken,
      addItemIndices: [0],
    });
    expect(share.status).toBe(200);
    const known = await trpcMutation(owner, 'guest.setKnownItemParts', { token, itemIndex: 0, totalParts: 10 });
    expect(known.ok(), await known.text()).toBe(true);
    const aParts = await guestBrowserMutation(page, 'guest.setMyItemParts', {
      token,
      personId: anna.personId,
      personToken: anna.personToken,
      itemIndex: 0,
      parts: 3,
    });
    expect(aParts.status).toBe(200);
    const bParts = await guestBrowserMutation(guestPage, 'guest.setMyItemParts', {
      token,
      personId: boris.personId,
      personToken: boris.personToken,
      itemIndex: 0,
      parts: 5,
    });
    expect(bParts.status).toBe(200);
    for (const viewer of [creatorPage, page, guestPage]) {
      const parts = viewer.getByTestId('guest-claimed-parts-progress-0');
      await expect(parts).toContainText('Всего заявлено частей: 8', { timeout: 25_000 });
      await expect(parts).toContainText('Осталось нераспределённых частей: 2');
      await expect(viewer.getByTestId('claim-allocated-total')).toContainText('10,00');
      await expect(viewer.getByTestId('claim-unallocated-total')).toContainText('0,00');
      await expect(viewer.getByTestId('person-total-1')).not.toContainText('5,00');
      await expect(viewer.getByTestId('person-total-2')).not.toContainText('5,00');
    }
    const unknown = await trpcMutation(owner, 'guest.setKnownItemParts', {
      token,
      itemIndex: 0,
      totalParts: null,
    });
    expect(unknown.ok(), await unknown.text()).toBe(true);
    for (const viewer of [creatorPage, page, guestPage]) {
      const parts = viewer.getByTestId('guest-claimed-parts-progress-0');
      await expect(parts).toContainText('Исходное количество неизвестно', { timeout: 25_000 });
      await expect(parts).not.toContainText('Осталось нераспределённых частей');
    }
    const renamed = await trpcMutation(owner, 'guest.editPersonName', {
      token,
      targetId: initial.people[2].id,
      newName: 'Борис П.',
    });
    expect(renamed.ok(), await renamed.text()).toBe(true);
    for (const viewer of [creatorPage, page, guestPage]) {
      await expect(viewer.getByTestId('person-total-2')).toContainText('Борис П.', { timeout: 25_000 });
      await fitsPhone(viewer);
    }
    const final = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    expect(final.people).toHaveLength(3);
    expect(final.receiptData.total).toBe(1000);
    expect(final.assignments.find((entry: { itemIndex: number }) => entry.itemIndex === 0)?.personIndices).toEqual([
      1, 2,
    ]);
    expect(final.assignments.find((entry: { itemIndex: number }) => entry.itemIndex === 1)?.personIndices).toEqual([2]);
  } finally {
    if (token) await trpcMutation(owner, 'guest.expireSession', { token }).catch(() => undefined);
    await guestDevice.close();
    await creatorDevice.close();
    await owner.dispose();
  }
});

test('Issue 3.20: duplicate personal portion saves are not applied again after a lost answer', async ({ page }) => {
  test.setTimeout(120_000);
  const owner = await authedContext(users.alice.email, users.alice.password);
  let token: string | undefined;
  try {
    const create = await trpcMutation(owner, 'guest.createClaimSession', {
      receiptData: {
        merchantName: 'Повторное сохранение',
        subtotal: 501,
        total: 501,
        tax: 0,
        tip: 0,
        currency: 'RUB',
      },
      items: [{ name: 'Пицца', quantity: 1, unitPrice: 501, totalPrice: 501 }],
      guestCount: 1,
      joinCreator: true,
    });
    expect(create.ok(), await create.text()).toBe(true);
    token = (JSON.parse(await create.text()).result.data.json as { shareToken: string }).shareToken;
    const initial = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    const identity = await joinBrowserGuest(page, token, 'Анна', 1);
    const anna = { personId: initial.people[1].id as string, personToken: identity.personToken };
    await page.setViewportSize({ width: 393, height: 760 });
    await ensureReceiptTab(page, 'items');
    await expect(page.getByTestId('claim-item-0')).toBeVisible({ timeout: 25_000 });
    const claim = await guestBrowserMutation(page, 'guest.claimItems', {
      token,
      personId: anna.personId,
      personToken: anna.personToken,
      addItemIndices: [0],
    });
    expect(claim.status).toBe(200);
    const known = await trpcMutation(owner, 'guest.setKnownItemParts', {
      token,
      itemIndex: 0,
      totalParts: 10,
    });
    expect(known.ok(), await known.text()).toBe(true);
    const first = {
      token,
      personId: anna.personId,
      personToken: anna.personToken,
      itemIndex: 0,
      parts: 3,
      saveKey: crypto.randomUUID(),
    };
    const simultaneous = await Promise.all([
      guestBrowserMutation(page, 'guest.setMyItemParts', first),
      guestBrowserMutation(page, 'guest.setMyItemParts', first),
    ]);
    for (const res of simultaneous) {
      expect(res.status).toBe(200);
      expect(res.body.result.data.json).toMatchObject({
        success: true,
        parts: 3,
        remainingParts: 7,
      });
    }
    const newer = await guestBrowserMutation(page, 'guest.setMyItemParts', {
      ...first,
      parts: 4,
      saveKey: crypto.randomUUID(),
    });
    expect(newer.status).toBe(200);
    const replay = await guestBrowserMutation(page, 'guest.setMyItemParts', first);
    expect(replay.status).toBe(200);
    expect(replay.body.result.data.json).toMatchObject({
      success: true,
      parts: 3,
      remainingParts: 6,
    });
    const stored = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    expect(stored.assignments[0].partsByPersonId).toEqual({ [anna.personId]: 4 });
    const reused = await guestBrowserMutation(page, 'guest.setMyItemParts', { ...first, parts: 6 });
    expect(reused.status).toBe(409);
    expect(reused.body.error.json.data.code).toBe('CONFLICT');
    await expect(page.getByTestId('guest-claimed-parts-progress-0')).toContainText(
      'Осталось нераспределённых частей: 6',
      { timeout: 25_000 },
    );
    await fitsPhone(page);
  } finally {
    if (token) await trpcMutation(owner, 'guest.expireSession', { token }).catch(() => undefined);
    await owner.dispose();
  }
});

test('Issue 3.18: PostgreSQL concurrent personal parts writes are absolute, bounded only by declared original', async ({
  browser,
  page,
}) => {
  test.setTimeout(170_000);
  const owner = await authedContext(users.alice.email, users.alice.password);
  const secondDevice = await browser.newContext({
    viewport: { width: 360, height: 760 },
    isMobile: true,
    hasTouch: true,
  });
  let token: string | undefined;
  try {
    const response = await trpcMutation(owner, 'guest.createClaimSession', {
      receiptData: {
        merchantName: 'Конкурентные части',
        subtotal: 801,
        total: 801,
        tax: 0,
        tip: 0,
        currency: 'RUB',
      },
      items: [{ name: 'Пицца', quantity: 1, unitPrice: 801, totalPrice: 801 }],
      guestCount: 2,
      joinCreator: true,
    });
    expect(response.ok(), await response.text()).toBe(true);
    const created = JSON.parse(await response.text()).result.data.json as { shareToken: string };
    token = created.shareToken;
    const initial = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    const a = await joinBrowserGuest(page, token, 'Анна', 1);
    const borisPage = await secondDevice.newPage();
    const b = await joinBrowserGuest(borisPage, token, 'Борис', 2);
    const anna = { personId: initial.people[1].id as string, personToken: a.personToken };
    const boris = { personId: initial.people[2].id as string, personToken: b.personToken };
    await page.setViewportSize({ width: 393, height: 760 });
    for (const viewer of [page, borisPage]) {
      await ensureReceiptTab(viewer, 'items');
      await expect(viewer.getByTestId('claim-item-0')).toBeVisible({ timeout: 25_000 });
    }
    const claims = await Promise.all([
      guestBrowserMutation(page, 'guest.claimItems', {
        token,
        personId: anna.personId,
        personToken: anna.personToken,
        addItemIndices: [0],
      }),
      guestBrowserMutation(borisPage, 'guest.claimItems', {
        token,
        personId: boris.personId,
        personToken: boris.personToken,
        addItemIndices: [0],
      }),
    ]);
    for (const claim of claims) expect(claim.status).toBe(200);
    const setKnown = await trpcMutation(owner, 'guest.setKnownItemParts', {
      token,
      itemIndex: 0,
      totalParts: 10,
    });
    expect(setKnown.ok(), await setKnown.text()).toBe(true);

    const setParts = (ctx: Page, person: typeof anna, parts: number) =>
      guestBrowserMutation(ctx, 'guest.setMyItemParts', {
        token,
        personId: person.personId,
        personToken: person.personToken,
        itemIndex: 0,
        parts,
      });
    const firstWrites = await Promise.all([setParts(page, anna, 3), setParts(borisPage, boris, 5)]);
    for (const result of firstWrites) {
      expect(result.status).toBe(200);
      const saved = result.body.result.data.json;
      expect(saved.success).toBe(true);
      expect(saved.remainingParts).toBeGreaterThanOrEqual(2);
      expect(saved.remainingParts).toBeLessThanOrEqual(6);
    }
    let stored = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    expect(stored.assignments[0].partsByPersonId).toEqual({
      [anna.personId]: 3,
      [boris.personId]: 5,
    });
    for (const viewer of [page, borisPage]) {
      await expect(viewer.getByTestId('guest-claimed-parts-progress-0')).toContainText(
        'Осталось нераспределённых частей: 2',
        { timeout: 25_000 },
      );
    }
    // Retrying the same absolute target must not add three more portions.
    const replay = await setParts(page, anna, 3);
    expect(replay.status).toBe(200);
    expect(replay.body.result.data.json).toMatchObject({
      success: true,
      parts: 3,
      remainingParts: 2,
    });
    const overLimit = await setParts(page, anna, 6);
    expect(overLimit.status).toBe(412);
    const refused = overLimit.body.error.json;
    expect(refused?.data?.code).toBe('PRECONDITION_FAILED');
    expect(refused?.data?.remainingParts).toBe(2);

    // Two independent updates can fill the remaining two parts, however
    // the database orders the transactions and retries serialization failures.
    const finalWrites = await Promise.all([setParts(page, anna, 4), setParts(borisPage, boris, 6)]);
    for (const result of finalWrites) expect(result.status).toBe(200);
    stored = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    expect(stored.assignments[0].partsByPersonId).toEqual({
      [anna.personId]: 4,
      [boris.personId]: 6,
    });
    for (const viewer of [page, borisPage]) {
      await expect(viewer.getByTestId('guest-claimed-parts-progress-0')).toContainText(
        'Осталось нераспределённых частей: 0',
        { timeout: 25_000 },
      );
    }

    // A missing original total removes the bound; it is not reconstructed
    // from item quantity, price, group size or previous saved portions.
    const unknown = await trpcMutation(owner, 'guest.setKnownItemParts', {
      token,
      itemIndex: 0,
      totalParts: null,
    });
    expect(unknown.ok(), await unknown.text()).toBe(true);
    const unlimited = await Promise.all([setParts(page, anna, 9_999), setParts(borisPage, boris, 7_777)]);
    for (const result of unlimited) {
      expect(result.status).toBe(200);
      expect(result.body.result.data.json.remainingParts).toBeNull();
    }
    stored = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    expect(stored.assignments[0].partsByPersonId).toEqual({
      [anna.personId]: 9_999,
      [boris.personId]: 7_777,
    });
    expect(stored.receiptData.knownPartsByItem).toEqual({});
    for (const viewer of [page, borisPage]) {
      await expect(viewer.getByTestId('guest-claimed-parts-progress-0')).toContainText(
        'Исходное количество неизвестно',
        { timeout: 25_000 },
      );
    }
  } finally {
    if (token) await trpcMutation(owner, 'guest.expireSession', { token }).catch(() => undefined);
    await secondDevice.close();
    await owner.dispose();
  }
});

test('Issue 3.17: concurrent guests preserve each others claims and all open screens agree', async ({
  page,
  browser,
}) => {
  test.setTimeout(160_000);
  const owner = await authedContext(users.alice.email, users.alice.password);
  const secondDevice = await browser.newContext({
    viewport: { width: 360, height: 760 },
    isMobile: true,
    hasTouch: true,
  });
  const creatorDevice = await browser.newContext({
    viewport: { width: 320, height: 720 },
    isMobile: true,
    hasTouch: true,
  });
  let token: string | undefined;
  try {
    const createdResponse = await trpcMutation(owner, 'guest.createClaimSession', {
      receiptData: {
        merchantName: 'Параллельный чек',
        subtotal: 901,
        total: 901,
        tax: 0,
        tip: 0,
        currency: 'RUB',
      },
      items: [
        { name: 'Пицца', quantity: 1, unitPrice: 301, totalPrice: 301 },
        { name: 'Чай', quantity: 1, unitPrice: 200, totalPrice: 200 },
        { name: 'Салат', quantity: 1, unitPrice: 400, totalPrice: 400 },
      ],
      guestCount: 2,
      joinCreator: true,
    });
    expect(createdResponse.ok(), await createdResponse.text()).toBe(true);
    const created = JSON.parse(await createdResponse.text()).result.data.json as {
      shareToken: string;
      creator: { personId: string; personToken: string; name: string };
    };
    token = created.shareToken;
    const initial = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    await page.setViewportSize({ width: 393, height: 760 });
    const borisPage = await secondDevice.newPage();
    const a = await joinBrowserGuest(page, token, 'Анна', 1);
    const b = await joinBrowserGuest(borisPage, token, 'Борис', 2);
    const anna = { personId: initial.people[1].id as string, personToken: a.personToken };
    const boris = { personId: initial.people[2].id as string, personToken: b.personToken };
    const creatorPage = await creatorDevice.newPage();
    await loginWithPasskey(creatorPage, users.alice.email);
    await creatorPage.goto('/split/' + token + '/claim');
    const viewers = [creatorPage, page, borisPage];
    for (const viewer of viewers) {
      await ensureReceiptTab(viewer, 'items');
      await expect(viewer.getByTestId('claim-allocation-summary')).toBeVisible({ timeout: 25_000 });
      await ensureReceiptTab(viewer, 'items');
      await expect(viewer.getByTestId('claim-allocation-summary')).toHaveAttribute('data-sync-mode', 'sse', {
        timeout: 25_000,
      });
    }

    // Two actual browsers issue independent saves together, not two sequential
    // requests and not an in-memory mock of transaction conflict handling.
    const firstSaves = await Promise.all([
      guestBrowserMutation(page, 'guest.claimItems', {
        token,
        personId: anna.personId,
        personToken: anna.personToken,
        addItemIndices: [0, 1],
        saveKey: crypto.randomUUID(),
      }),
      guestBrowserMutation(borisPage, 'guest.claimItems', {
        token,
        personId: boris.personId,
        personToken: boris.personToken,
        addItemIndices: [0],
        saveKey: crypto.randomUUID(),
      }),
    ]);
    for (const result of firstSaves) expect(result.status).toBe(200);
    const bothSaved = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    expect(bothSaved.receiptData.knownPartsByItem ?? {}).toEqual({});
    expect(new Set(bothSaved.assignments.find((a: { itemIndex: number }) => a.itemIndex === 0)?.personIndices)).toEqual(
      new Set([1, 2]),
    );
    expect(bothSaved.assignments.find((a: { itemIndex: number }) => a.itemIndex === 1)?.personIndices).toEqual([1]);
    expect(bothSaved.assignments.some((a: { itemIndex: number }) => a.itemIndex === 2)).toBe(false);
    for (const viewer of viewers) {
      await expect(viewer.getByTestId('claim-allocated-total')).toContainText('5,01', { timeout: 25_000 });
      await expect(viewer.getByTestId('claim-unallocated-total')).toContainText('4,00');
      await expect(viewer.getByTestId('guest-claimed-parts-progress-0')).toContainText(
        'Исходное количество неизвестно',
      );
      await expect(viewer.getByTestId('guest-claimed-parts-progress-0')).not.toContainText(
        'Осталось нераспределённых частей',
      );
    }

    // Each person has an independent real-time chip, with no global claimant
    // and no duplicate "Also claimed by" panel.
    await ensureReceiptTab(creatorPage, 'items');
    await expect(creatorPage.getByTestId('claim-item-0')).toContainText('Анна');
    await ensureReceiptTab(creatorPage, 'items');
    await expect(creatorPage.getByTestId('claim-item-0')).toContainText('Борис');
    await ensureReceiptTab(page, 'items');
    await expect(page.getByTestId('dish-person-0-1')).toHaveAttribute('aria-pressed', 'true');
    await ensureReceiptTab(page, 'items');
    await expect(page.getByTestId('claim-item-0')).toContainText('Борис');
    await ensureReceiptTab(borisPage, 'items');
    await expect(borisPage.getByTestId('dish-person-0-2')).toHaveAttribute('aria-pressed', 'true');
    await ensureReceiptTab(borisPage, 'items');
    await expect(borisPage.getByTestId('claim-item-0')).toContainText('Анна');

    // Now each guest changes a different position while the same shared
    // position is released by Anna; Boriss assignment must not disappear.
    const secondSaves = await Promise.all([
      guestBrowserMutation(page, 'guest.claimItems', {
        token,
        personId: anna.personId,
        personToken: anna.personToken,
        removeItemIndices: [0],
        saveKey: crypto.randomUUID(),
      }),
      guestBrowserMutation(borisPage, 'guest.claimItems', {
        token,
        personId: boris.personId,
        personToken: boris.personToken,
        addItemIndices: [2],
        saveKey: crypto.randomUUID(),
      }),
    ]);
    for (const result of secondSaves) expect(result.status).toBe(200);
    const final = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    expect(final.assignments.find((a: { itemIndex: number }) => a.itemIndex === 0)?.personIndices).toEqual([2]);
    expect(final.assignments.find((a: { itemIndex: number }) => a.itemIndex === 1)?.personIndices).toEqual([1]);
    expect(final.assignments.find((a: { itemIndex: number }) => a.itemIndex === 2)?.personIndices).toEqual([2]);
    expect(final.receiptData.total).toBe(901);
    for (const viewer of viewers) {
      await expect(viewer.getByTestId('claim-allocated-total')).toContainText('9,01', { timeout: 25_000 });
      await expect(viewer.getByTestId('claim-unallocated-total')).toContainText('0,00');
      await expect(viewer.getByTestId('person-total-1')).toContainText('2,00');
      await expect(viewer.getByTestId('person-total-2')).toContainText('7,01');
      // All participants remain visible as chips after Issue #10 26.
      // An unassigned diner must have neither an active chip nor a parts badge.
      await expect(viewer.getByTestId('dish-person-0-1')).toHaveAttribute('aria-pressed', 'false');
      await ensureReceiptTab(viewer, 'items');
      await expect(viewer.getByTestId('dish-parts-count-0-1')).toHaveCount(0);
      await fitsPhone(viewer);
    }
    // Boris is the only claimant now: other devices name him and his own
    // mobile card stays selected instead of redundantly showing his name.
    await ensureReceiptTab(creatorPage, 'items');
    await expect(creatorPage.getByTestId('claim-item-0')).toContainText('Борис');
    await ensureReceiptTab(page, 'items');
    await expect(page.getByTestId('claim-item-0')).toContainText('Борис');
    await ensureReceiptTab(borisPage, 'items');
    await expect(borisPage.getByTestId('dish-person-0-2')).toHaveAttribute('aria-pressed', 'true');

    // The creator now specifies exactly one original piece for the shared
    // pizza. A new simultaneous claim for it must be refused without
    // undoing Boris's independent valid edit of another dish.
    const known = await trpcMutation(owner, 'guest.setKnownItemParts', {
      token,
      itemIndex: 0,
      totalParts: 1,
    });
    expect(known.ok(), await known.text()).toBe(true);
    const constrained = await Promise.all([
      guestBrowserMutation(page, 'guest.claimItems', {
        token,
        personId: anna.personId,
        personToken: anna.personToken,
        addItemIndices: [0],
        saveKey: crypto.randomUUID(),
      }),
      guestBrowserMutation(borisPage, 'guest.claimItems', {
        token,
        personId: boris.personId,
        personToken: boris.personToken,
        removeItemIndices: [2],
        saveKey: crypto.randomUUID(),
      }),
    ]);
    expect(constrained[0]!.status).toBe(412);
    expect(constrained[0]!.body.error.json.data.code).toBe('PRECONDITION_FAILED');
    expect(constrained[1]!.status).toBe(200);
    const bounded = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    expect(bounded.assignments.find((a: { itemIndex: number }) => a.itemIndex === 0)?.personIndices).toEqual([2]);
    expect(bounded.assignments.find((a: { itemIndex: number }) => a.itemIndex === 1)?.personIndices).toEqual([1]);
    expect(bounded.assignments.some((a: { itemIndex: number }) => a.itemIndex === 2)).toBe(false);
    expect(bounded.receiptData.knownPartsByItem).toEqual({ 0: 1 });
    for (const viewer of viewers) {
      await expect(viewer.getByTestId('claim-allocated-total')).toContainText('5,01', { timeout: 25_000 });
      await expect(viewer.getByTestId('claim-unallocated-total')).toContainText('4,00');
      await expect(viewer.getByTestId('guest-claimed-parts-progress-0')).toContainText(
        'Осталось нераспределённых частей: 0',
      );
      await fitsPhone(viewer);
    }
  } finally {
    if (token) await trpcMutation(owner, 'guest.expireSession', { token }).catch(() => undefined);
    await secondDevice.close();
    await creatorDevice.close();
    await owner.dispose();
  }
});

test('Issue 3.21: a signed guest SSE connection cannot stream another receipt', async ({ page }) => {
  test.setTimeout(120_000);
  const owner = await authedContext(users.alice.email, users.alice.password);
  const created: string[] = [];
  try {
    const create = async (merchantName: string) => {
      const res = await trpcMutation(owner, 'guest.createClaimSession', {
        receiptData: { merchantName, subtotal: 300, total: 300, tax: 0, tip: 0, currency: 'RUB' },
        items: [{ name: 'Чай', quantity: 1, unitPrice: 300, totalPrice: 300 }],
        guestCount: 1,
        joinCreator: true,
      });
      expect(res.ok(), await res.text()).toBe(true);
      const token = (JSON.parse(await res.text()).result.data.json as { shareToken: string }).shareToken;
      created.push(token);
      return token;
    };
    const a = await create('Чек А');
    const b = await create('Чек Б');
    await page.setViewportSize({ width: 360, height: 760 });
    await verifyBrowserReceiptIsolation(page, a, b);
    await fitsPhone(page);
  } finally {
    for (const token of created) await trpcMutation(owner, 'guest.expireSession', { token }).catch(() => undefined);
    await owner.dispose();
  }
});

test('Issue 3.16: SSE delivers receipt edits and reconnects after a real mobile network outage', async ({
  page,
  browser,
}) => {
  test.setTimeout(140_000);
  const owner = await authedContext(users.alice.email, users.alice.password);
  const secondDevice = await browser.newContext({
    viewport: { width: 360, height: 760 },
    isMobile: true,
    hasTouch: true,
  });
  let token: string | undefined;
  try {
    const create = await trpcMutation(owner, 'guest.createClaimSession', {
      receiptData: { merchantName: 'SSE receipt', subtotal: 300, total: 300, tax: 0, tip: 0, currency: 'RUB' },
      items: [{ name: 'Салат', quantity: 1, unitPrice: 300, totalPrice: 300 }],
      guestCount: 2,
      joinCreator: true,
    });
    expect(create.ok(), await create.text()).toBe(true);
    const created = JSON.parse(await create.text()).result.data.json as { shareToken: string };
    token = created.shareToken;
    await page.setViewportSize({ width: 320, height: 760 });
    await joinBrowserGuest(page, token, 'Анна', 1);
    const otherPage = await secondDevice.newPage();
    await joinBrowserGuest(otherPage, token, 'Борис', 2);
    for (const viewer of [page, otherPage]) {
      await viewer.bringToFront();
      await ensureReceiptTab(viewer, 'items');
      const total = viewer.getByTestId('claim-allocation-summary');
      await expect(total).toBeVisible({ timeout: 25_000 });
      await expect(total).toHaveAttribute('data-sync-mode', 'sse', { timeout: 25_000 });
      await expect(viewer.getByTestId('claim-distributed-total')).toContainText('3,00');
    }

    const saved = await trpcMutation(owner, 'guest.updateClaimReceiptItem', {
      token,
      itemIndex: 0,
      name: 'Обновлённый салат',
      quantity: 1,
      unitPrice: 450,
    });
    expect(saved.ok(), await saved.text()).toBe(true);
    for (const viewer of [page, otherPage]) {
      await viewer.bringToFront();
      await expect(viewer.getByTestId('claim-distributed-total')).toContainText('4,50', { timeout: 15_000 });
    }

    // Simulate a real dropped connection, change the saved receipt on the server,
    // then let the signed fetch stream reconnect and verify the latest state without reload.
    await page.context().setOffline(true);
    const offlineUpdate = await trpcMutation(owner, 'guest.updateClaimReceiptItem', {
      token,
      itemIndex: 0,
      name: 'После восстановления связи',
      quantity: 1,
      unitPrice: 650,
    });
    expect(offlineUpdate.ok(), await offlineUpdate.text()).toBe(true);
    await otherPage.bringToFront();
    await expect(otherPage.getByTestId('claim-distributed-total')).toContainText('6,50', { timeout: 15_000 });
    await page.context().setOffline(false);
    await page.bringToFront();
    await ensureReceiptTab(page, 'items');
    await expect(page.getByTestId('claim-allocation-summary')).toHaveAttribute('data-sync-mode', 'sse', {
      timeout: 25_000,
    });
    await expect(page.getByTestId('claim-distributed-total')).toContainText('6,50', { timeout: 25_000 });
    await ensureReceiptTab(page, 'items');
    await expect(page.getByTestId('claim-item-0')).toContainText('После восстановления связи');
    for (const viewer of [page, otherPage]) {
      await viewer.bringToFront();
      await fitsPhone(viewer);
    }

    const missing = await owner.get('/api/guest/not-a-real-receipt/events');
    expect(missing.status()).toBe(404);
  } finally {
    await page.context().setOffline(false);
    if (token) await trpcMutation(owner, 'guest.expireSession', { token }).catch(() => undefined);
    await secondDevice.close();
    await owner.dispose();
  }
});

test('Issue 3.14: claims and shared positions reach every open mobile receipt', async ({ page, browser }) => {
  test.setTimeout(170_000);
  const owner = await authedContext(users.alice.email, users.alice.password);
  const creatorDevice = await browser.newContext({
    viewport: { width: 320, height: 720 },
    isMobile: true,
    hasTouch: true,
  });
  const guestDevice = await browser.newContext({
    viewport: { width: 360, height: 720 },
    isMobile: true,
    hasTouch: true,
  });
  let token: string | undefined;
  try {
    const res = await trpcMutation(owner, 'guest.createClaimSession', {
      receiptData: { merchantName: 'Синхронизация блюд', subtotal: 2300, total: 2300, tax: 0, tip: 0, currency: 'RUB' },
      items: [
        { name: 'Салат', quantity: 1, unitPrice: 800, totalPrice: 800 },
        { name: 'Суп', quantity: 1, unitPrice: 900, totalPrice: 900 },
        { name: 'Чай', quantity: 1, unitPrice: 600, totalPrice: 600 },
      ],
      guestCount: 2,
      joinCreator: true,
    });
    expect(res.ok(), await res.text()).toBe(true);
    const created = JSON.parse(await res.text()).result.data.json as {
      shareToken: string;
      creator: { personId: string; personToken: string; name: string };
    };
    token = created.shareToken;
    const initial = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    await page.setViewportSize({ width: 393, height: 740 });
    const guestPage = await guestDevice.newPage();
    await joinBrowserGuest(page, token, 'Андрей', 1);
    await joinBrowserGuest(guestPage, token, 'Борис', 2);
    const creatorPage = await creatorDevice.newPage();
    await loginWithPasskey(creatorPage, users.alice.email);
    await creatorPage.goto('/split/' + token + '/claim');
    for (const viewer of [creatorPage, page, guestPage]) {
      await ensureReceiptTab(viewer, 'items');
      await expect(viewer.getByTestId('claim-item-0')).toBeVisible({ timeout: 25_000 });
    }
    // Each mobile chip writes immediately; the other phones see the authoritative allocation.
    await ensureReceiptTab(guestPage, 'items');
    await guestPage.getByTestId('dish-person-2-2').click();
    await expect(guestPage.getByTestId('dish-person-2-2')).toHaveAttribute('aria-pressed', 'true');
    await ensureReceiptTab(page, 'items');
    const claimButton = page.getByTestId('dish-person-0-1');
    // Diagnose the actual touch target, without the obsolete sticky Save panel.
    await claimButton.scrollIntoViewIfNeeded();
    const target = await claimButton.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return {
        clickable: Boolean(hit && element.contains(hit)),
        left: rect.left,
        right: rect.right,
        height: rect.height,
        viewport: window.innerWidth,
      };
    });
    expect(target.clickable, JSON.stringify(target)).toBe(true);
    expect(target.left).toBeGreaterThanOrEqual(0);
    expect(target.right).toBeLessThanOrEqual(target.viewport);
    expect(target.height).toBeGreaterThanOrEqual(44);
    await claimButton.click();
    await expect(claimButton).toHaveAttribute('aria-pressed', 'true');
    await ensureReceiptTab(creatorPage, 'items');
    await expect(creatorPage.getByTestId('dish-person-0-1')).toHaveAttribute('aria-pressed', 'true', {
      timeout: 25_000,
    });
    await ensureReceiptTab(guestPage, 'items');
    await expect(guestPage.getByTestId('dish-person-0-1')).toHaveAttribute('aria-pressed', 'true', { timeout: 25_000 });
    await expect(guestPage.getByTestId('dish-person-2-2')).toHaveAttribute('aria-pressed', 'true');
    const firstSave = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    expect(firstSave.assignments.find((row: { itemIndex: number }) => row.itemIndex === 0)?.personIndices).toEqual([1]);
    expect(firstSave.assignments.find((row: { itemIndex: number }) => row.itemIndex === 2)?.personIndices).toEqual([2]);

    // The amount actually consumed is published, without inventing a total.
    await ensureReceiptTab(page, 'items');
    await page.getByTestId('dish-parts-open-0').click();
    await ensureReceiptTab(page, 'items');
    await expect(page.getByTestId('dish-parts-editor-0')).toBeVisible({ timeout: 25_000 });
    await ensureReceiptTab(page, 'items');
    await page.getByTestId('dish-parts-input-0-1').fill('3');
    await page.getByTestId('dish-parts-save-0').click();
    await expect(creatorPage.getByTestId('guest-claimed-parts-progress-0')).toContainText('Всего заявлено частей: 3', {
      timeout: 25_000,
    });
    await expect(guestPage.getByTestId('guest-claimed-parts-progress-0')).toContainText('Всего заявлено частей: 3', {
      timeout: 25_000,
    });
    // B joins A's salad and saves tea; owner sees both saved names.
    await guestPage.bringToFront();
    await ensureReceiptTab(guestPage, 'items');
    const borisChip = guestPage.getByTestId('dish-person-0-2');
    await expect(borisChip).toBeEnabled();
    const savedResponse = guestPage.waitForResponse(
      (res) =>
        new URL(res.url()).pathname === '/api/trpc/guest.setReceiptItemParts' && res.request().method() === 'POST',
      { timeout: 25_000 },
    );
    await borisChip.click();
    const answer = await savedResponse;
    expect(answer.status(), 'Signed allocation HTTP status').toBe(200);
    expect((await answer.json()).result.data.json.success).toBe(true);
    const persisted = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    expect(persisted.assignments.find((a: { itemIndex: number }) => a.itemIndex === 0)?.personIndices).toEqual([1, 2]);
    await expect(guestPage.getByTestId('dish-person-0-2')).toHaveAttribute('aria-pressed', 'true');
    await ensureReceiptTab(page, 'items');
    await expect(page.getByTestId('claim-item-0')).toContainText('Борис', { timeout: 25_000 });
    await ensureReceiptTab(creatorPage, 'items');
    await expect(creatorPage.getByTestId('claim-item-0')).toContainText('Борис', { timeout: 25_000 });
    await ensureReceiptTab(creatorPage, 'items');
    await expect(creatorPage.getByTestId('claim-item-0')).toContainText('Андрей');
    await expect(page.getByTestId('guest-claimed-parts-progress-0')).toContainText('Всего заявлено частей: 4', {
      timeout: 25_000,
    });
    const shared = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    expect(
      new Set(shared.assignments.find((row: { itemIndex: number }) => row.itemIndex === 0)?.personIndices),
    ).toEqual(new Set([1, 2]));
    expect(shared.assignments.find((row: { itemIndex: number }) => row.itemIndex === 2)?.personIndices).toEqual([2]);

    // A withdraws from the shared position; B's portion must remain.
    await ensureReceiptTab(page, 'items');
    // Andrew has three parts: the chip is intentionally non-clickable to avoid accidental removal.
    await expect(page.getByTestId('dish-person-0-1')).toBeDisabled();
    await page.getByTestId('dish-parts-open-0').click();
    await page.getByTestId('dish-parts-input-0-1').fill('0');
    await page.getByTestId('dish-parts-save-0').click();
    // All diners remain listed by design; the departed diner has no active
    // allocation chip or superscript, while Boris's allocated part survives.
    await expect(creatorPage.getByTestId('dish-person-0-1')).toHaveAttribute('aria-pressed', 'false', {
      timeout: 25_000,
    });
    await ensureReceiptTab(creatorPage, 'items');
    await expect(creatorPage.getByTestId('dish-parts-count-0-1')).toHaveCount(0);
    await expect(creatorPage.getByTestId('dish-person-0-2')).toHaveAttribute('aria-pressed', 'true');
    await ensureReceiptTab(creatorPage, 'items');
    await expect(creatorPage.getByTestId('dish-parts-count-0-2')).toHaveText('1');
    await ensureReceiptTab(guestPage, 'items');
    await expect(guestPage.getByTestId('dish-person-0-2')).toHaveAttribute('aria-pressed', 'true');
    await expect(guestPage.getByTestId('guest-claimed-parts-progress-0')).toContainText('Всего заявлено частей: 1', {
      timeout: 25_000,
    });
    const final = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    expect(final.assignments.find((row: { itemIndex: number }) => row.itemIndex === 0)?.personIndices).toEqual([2]);
    expect(final.assignments.find((row: { itemIndex: number }) => row.itemIndex === 2)?.personIndices).toEqual([2]);
    expect(final.people.map((row: { id: string }) => row.id)).toEqual(
      initial.people.map((row: { id: string }) => row.id),
    );
    for (const viewer of [creatorPage, page, guestPage]) await fitsPhone(viewer);
  } finally {
    if (token) await trpcMutation(owner, 'guest.expireSession', { token }).catch(() => undefined);
    await guestDevice.close();
    await creatorDevice.close();
    await owner.dispose();
  }
});

test('Issue 3.5: organizer sees joined, live, lost and reconnected mobile guests without refresh', async ({
  page,
  browser,
}) => {
  test.setTimeout(180_000);
  const owner = await authedContext(users.alice.email, users.alice.password);
  const organizerBrowser = await browser.newContext({
    viewport: { width: 320, height: 680 },
    isMobile: true,
    hasTouch: true,
  });
  let token: string | undefined;
  try {
    const createdRes = await trpcMutation(owner, 'guest.createClaimSession', {
      receiptData: { merchantName: 'Присутствие 3.5', subtotal: 1001, total: 1001, tax: 0, tip: 0, currency: 'RUB' },
      items: [{ name: 'Блюдо', quantity: 1, unitPrice: 1001, totalPrice: 1001 }],
      creatorName: 'Анна',
      paidByName: 'Анна',
      people: ['Анна', 'Борис', 'Виктор'],
      joinCreator: true,
    });
    const createdBody = await createdRes.text();
    expect(createdRes.ok(), createdBody).toBe(true);
    const created = JSON.parse(createdBody).result.data.json as {
      shareToken: string;
      creator: { personId: string; personToken: string; name: string };
    };
    token = created.shareToken;
    const ownerPage = await organizerBrowser.newPage();

    await loginWithPasskey(ownerPage, users.alice.email);
    await ownerPage.goto('/split/' + token + '/claim', { waitUntil: 'domcontentloaded' });
    await browserGuestIdentity(ownerPage, token);

    const ownerSession = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    const creatorId = ownerSession.people[0].id as string;
    const borisId = ownerSession.people[1].id as string;
    const victorId = ownerSession.people[2].id as string;
    await expect(ownerPage.getByTestId('claim-people-panel')).toBeAttached({ timeout: 20_000 });
    await ensureReceiptTab(ownerPage, 'people');
    const presence = ownerPage.getByTestId('organizer-presence');
    await expect(presence).toBeVisible({ timeout: 15_000 });
    const creatorStatus = presence.getByTestId('presence-status-' + creatorId);
    const borisStatus = presence.getByTestId('presence-status-' + borisId);
    const victorStatus = presence.getByTestId('presence-status-' + victorId);
    await expect(creatorStatus).toHaveText('Сейчас на странице', { timeout: 25_000 });
    await expect(borisStatus).toHaveText('Ещё не присоединился');
    await expect(victorStatus).toHaveText('Ещё не присоединился');
    await fitsPhone(ownerPage);

    await page.setViewportSize({ width: 360, height: 620 });
    await page.goto('/split/' + token + '/claim', { waitUntil: 'domcontentloaded' });
    await ensureReceiptTab(page, 'people');
    await expect(page.getByTestId('organizer-presence')).toHaveCount(0);
    await page.getByTestId('rejoin-person-1').click();
    await browserGuestIdentity(page, token);
    await ensureReceiptTab(page, 'items');
    await expect(page.getByTestId('claim-item-0')).toBeVisible({ timeout: 15_000 });
    await expect(borisStatus).toHaveText('Сейчас на странице', { timeout: 25_000 });
    await expect(victorStatus).toHaveText('Ещё не присоединился');

    const publicView = await trpcResult(await trpcQuery(page.request, 'guest.getSession', { token }));
    expect(publicView.presence).toBeNull();
    expect(publicView.people[1].hasJoined).toBe(true);

    // Network loss does not remove a joined participant. Server TTL, rather
    // than a client-supplied 'offline' flag, is the authority for presence.
    await ensureReceiptTab(page, 'people');
    await page.context().setOffline(true);
    await expect(page.getByTestId('presence-connection-lost')).toBeVisible({ timeout: 15_000 });
    await ownerPage.bringToFront();
    await expect(borisStatus).toHaveText('Не в сети — был подключён ранее', { timeout: 68_000 });
    await expect(victorStatus).toHaveText('Ещё не присоединился');
    await page.bringToFront();
    await page.context().setOffline(false);
    await expect(page.getByTestId('presence-connection-lost')).toHaveCount(0, { timeout: 25_000 });
    await expect(borisStatus).toHaveText('Сейчас на странице', { timeout: 25_000 });

    for (const width of [320, 360, 430, 720]) {
      await ownerPage.setViewportSize({ width, height: 620 });
      await ensureReceiptTab(ownerPage, 'people');
      const card = presence.getByTestId('presence-person-' + borisId);
      await card.scrollIntoViewIfNeeded();
      const bounds = await card.boundingBox();
      expect(bounds, 'Presence row on ' + width + ' px').not.toBeNull();
      expect(bounds!.x).toBeGreaterThanOrEqual(-1);
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width + 1);
      await fitsPhone(ownerPage);
    }
  } finally {
    if (token) await trpcMutation(owner, 'guest.expireSession', { token }).catch(() => undefined);
    await organizerBrowser.close();
    await owner.dispose();
  }
});

test('Issue 3.4: mobile creator explicitly delegates approval and finalization, payer and guest cannot', async ({
  page,
  browser,
}) => {
  test.setTimeout(210_000);
  const owner = await authedContext(users.alice.email, users.alice.password);
  const payerAccount = await authedContext(users.bob.email, users.bob.password);
  const payerDevice = await browser.newContext({ viewport: { width: 360, height: 680 }, isMobile: true });
  const organizerBrowser = await browser.newContext({
    viewport: { width: 360, height: 680 },
    isMobile: true,
    hasTouch: true,
  });
  const delegateBrowser = await browser.newContext({
    viewport: { width: 320, height: 680 },
    isMobile: true,
    hasTouch: true,
  });
  try {
    const create = await trpcMutation(owner, 'guest.createClaimSession', {
      receiptData: {
        merchantName: 'Проверка прав 3.4',
        subtotal: 1001,
        total: 1001,
        tax: 0,
        tip: 0,
        currency: 'RUB',
      },
      items: [
        { name: 'Пицца', quantity: 1, unitPrice: 800, totalPrice: 800 },
        { name: 'Чай', quantity: 1, unitPrice: 201, totalPrice: 201 },
      ],
      people: ['Анна', 'Борис', 'Виктор'],
      creatorName: 'Анна',
      paidByName: 'Борис',
      joinCreator: true,
    });
    const body = await create.text();
    expect(create.ok(), body).toBe(true);
    const created = JSON.parse(body).result.data.json as {
      shareToken: string;
      creator: { personId: string; personToken: string; name: string };
    };
    const token = created.shareToken;
    const anna = created.creator;

    // The registered payer and anonymous third participant use independent keys.
    const initial = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    const payerPage = await payerDevice.newPage();
    await loginWithPasskey(payerPage, users.bob.email);
    await joinBrowserGuest(payerPage, token, 'Борис');
    await expect(payerPage.getByTestId('finalize-btn')).toHaveCount(0);
    await expect(payerPage.getByTestId('guest-confirm-parts-btn')).toHaveCount(0);
    await payerPage.close();
    const borisId = initial.people[1].id as string;
    const guest = await joinBrowserGuest(page, token, 'Виктор');
    const guestId = initial.people[2].id as string;
    for (const [personId, indices] of [
      [anna.personId, [0]],
      [borisId, [0, 1]],
    ] as const) {
      const result = await trpcMutation(owner, 'guest.claimItems', { token, personId, claimedItemIndices: indices });
      expect(result.ok(), await result.text()).toBe(true);
    }
    await ensureReceiptTab(page, 'items');
    await expect(page.getByTestId('claim-item-0')).toBeVisible();
    await expect(page.getByTestId('finalize-btn')).toHaveCount(0);
    await expect(page.getByTestId('guest-confirm-parts-btn')).toHaveCount(0);
    const rejectedGuest = await guestBrowserMutation(page, 'guest.finalizeSession', {
      token,
      personId: guestId,
      personToken: guest.personToken,
    });
    expect(rejectedGuest.status).toBe(401);
    expect(rejectedGuest.body.error.json.data.code).toBe('UNAUTHORIZED');

    const rejectedPayer = await trpcMutation(payerAccount, 'guest.finalizeSession', { token });
    expect((await trpcError(rejectedPayer))?.data?.code).toBe('FORBIDDEN');

    const ownerPage = await organizerBrowser.newPage();

    await ownerPage.bringToFront();
    await loginWithPasskey(ownerPage, users.alice.email);
    await ownerPage.goto('/split/' + token + '/claim', { waitUntil: 'domcontentloaded' });
    await browserGuestIdentity(ownerPage, token);
    await expect(ownerPage.getByTestId('claim-people-panel')).toBeAttached({ timeout: 20_000 });
    await ensureReceiptTab(ownerPage, 'people');
    const panel = ownerPage.getByTestId('finalization-organizer-panel');
    await expect(panel).toBeVisible({ timeout: 15_000 });
    await panel.getByTestId('finalization-organizer-email').fill(users.charlie.email);
    await panel.getByTestId('finalization-organizer-appoint').click();
    await expect(panel.getByTestId('finalization-organizer-active')).toBeVisible({ timeout: 15_000 });

    const delegatePage = await delegateBrowser.newPage();

    await delegatePage.bringToFront();
    await loginWithPasskey(delegatePage, users.charlie.email);
    await delegatePage.goto('/split/' + token + '/claim', { waitUntil: 'domcontentloaded' });
    // The co-organizer did not eat: no fictitious guest or personal token.
    await expect(delegatePage.getByTestId('finalization-organizer-panel')).toHaveCount(0);
    await expect(delegatePage.getByTestId('finalization-organizer-no-claim')).toBeVisible();
    await expect(delegatePage.getByTestId('claim-join-form')).toBeVisible();
    await expect(delegatePage.getByTestId('guest-confirm-parts-btn')).toHaveCount(0);
    await expect(delegatePage.getByTestId('finalize-btn')).toBeVisible({ timeout: 15_000 });
    await fitsPhone(delegatePage);

    // A payer or guest cannot bypass the creator/delegate check even after approval.
    const forbiddenAfter = await trpcMutation(payerAccount, 'guest.finalizeSession', { token });
    expect((await trpcError(forbiddenAfter))?.data?.code).toBe('FORBIDDEN');
    await expect(page.getByTestId('finalize-btn')).toHaveCount(0);
    await expect(delegatePage.getByTestId('finalize-btn')).toBeVisible({ timeout: 15_000 });

    await delegatePage.getByTestId('finalize-btn').click();
    const finalizeDialog = delegatePage.getByRole('alertdialog');
    await expect(finalizeDialog).toBeVisible();
    await finalizeDialog.getByRole('button', { name: 'Завершить', exact: true }).click();
    await expect(delegatePage.getByTestId('finalized-bill-total')).toContainText('10,01', { timeout: 20_000 });
    const result = await trpcResult(await trpcQuery(owner, 'guest.getSplit', { token }));
    expect(result.receiptData.total).toBe(1001);
    expect(result.summary.reduce((sum: number, member: { total: number }) => sum + member.total, 0)).toBe(1001);
  } finally {
    await organizerBrowser.close();
    await delegateBrowser.close();
    await payerDevice.close();
    await payerAccount.dispose();
    await owner.dispose();
  }
});

test('Issue 3.22: registered groups retain exact debts, payments and history', async () => {
  test.setTimeout(130_000);
  const alice = await authedContext(users.alice.email, users.alice.password);
  const bob = await authedContext(users.bob.email, users.bob.password);
  const other = await authedContext(users.charlie.email, users.charlie.password);
  let groupId: string | undefined;
  try {
    const created = await trpcMutation(alice, 'groups.create', {
      name: '3.22 history ' + Date.now(),
      currency: 'RUB',
    });
    expect(created.ok(), await created.text()).toBe(true);
    groupId = (await created.json()).result.data.json.id as string;
    const invite = await trpcMutation(alice, 'groups.createInvite', { groupId });
    expect(invite.ok(), await invite.text()).toBe(true);
    const join = await trpcMutation(bob, 'groups.joinByInvite', {
      token: (await invite.json()).result.data.json.token,
    });
    expect(join.ok(), await join.text()).toBe(true);
    const group = await trpcResult(await trpcQuery(alice, 'groups.get', { groupId }));
    const memberId = (email: string): string =>
      group.members.find((m: { user: { email: string } }) => m.user.email === email).user.id;
    const aliceId = memberId(users.alice.email);
    const bobId = memberId(users.bob.email);

    // Exactly one paid receipt, distributed as 4.01 + 6.00 RUB.
    const spend = await trpcMutation(alice, 'expenses.create', {
      groupId,
      title: '3.22 Dinner',
      amount: 1001,
      currency: 'RUB',
      paidById: aliceId,
      splitMode: 'EXACT',
      shares: [
        { userId: aliceId, amount: 401 },
        { userId: bobId, amount: 600 },
      ],
    });
    expect(spend.ok(), await spend.text()).toBe(true);
    const expenseId = (await spend.json()).result.data.json.id as string;
    const debts = async () =>
      (await trpcResult(await trpcQuery(bob, 'balances.getSimplifiedDebts', { groupId }))).debts;
    expect(await debts()).toEqual([{ from: bobId, to: aliceId, amount: 600 }]);

    const declarationId = randomUUID();
    const declared = await trpcMutation(bob, 'settlements.declare', { groupId, toId: aliceId, id: declarationId });
    expect(declared.ok(), await declared.text()).toBe(true);
    expect(await debts()).toEqual([{ from: bobId, to: aliceId, amount: 600 }]);
    const bypass = await trpcMutation(bob, 'settlements.create', { groupId, toId: aliceId, amount: 250 });
    expect((await trpcError(bypass))?.data?.code).toBe('FORBIDDEN');
    const payment = await trpcMutation(alice, 'settlements.confirm', {
      groupId,
      fromId: bobId,
      id: randomUUID(),
      declarationId,
      amount: 250,
    });
    expect(payment.ok(), await payment.text()).toBe(true);
    const paymentId = (await payment.json()).result.data.json.id as string;
    expect(await debts()).toEqual([{ from: bobId, to: aliceId, amount: 350 }]);
    const expenses = await trpcResult(await trpcQuery(alice, 'expenses.list', { groupId }));
    expect(expenses.expenses.some((e: { id: string }) => e.id === expenseId)).toBe(true);
    const settlements = await trpcResult(await trpcQuery(bob, 'settlements.list', { groupId }));
    expect(settlements.items.some((e: { id: string }) => e.id === paymentId)).toBe(true);
    const activity = await trpcResult(await trpcQuery(alice, 'activity.getGroupActivity', { groupId }));
    expect(activity.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'EXPENSE_CREATED', entityId: expenseId }),
        expect.objectContaining({ type: 'SETTLEMENT_CREATED', entityId: paymentId }),
      ]),
    );
    // Signed-in strangers must not read another group's money or history,
    // even when given the correct permanent group identifier.
    for (const proc of [
      'groups.get',
      'expenses.list',
      'settlements.list',
      'balances.getGroupBalances',
      'activity.getGroupActivity',
    ]) {
      const response = await trpcQuery(other, proc, { groupId });
      expect((await trpcError(response))?.data?.code, proc).toBe('FORBIDDEN');
    }
    // An open 3.50 RUB debt must not vanish when archiving the group.
    const premature = await trpcMutation(alice, 'groups.archive', { groupId });
    expect(premature.ok()).toBe(false);
    expect((await trpcError(premature))?.data?.code).toBe('PRECONDITION_FAILED');

    const final = await trpcMutation(alice, 'settlements.confirm', {
      groupId,
      fromId: bobId,
      id: randomUUID(),
      amount: 350,
    });
    expect(final.ok(), await final.text()).toBe(true);
    const finalId = (await final.json()).result.data.json.id as string;
    expect(await debts()).toEqual([]);

    const archived = await trpcMutation(alice, 'groups.archive', { groupId });
    expect(archived.ok(), await archived.text()).toBe(true);
    expect(
      (await trpcResult(await trpcQuery(bob, 'groups.listArchived'))).some((g: { id: string }) => g.id === groupId),
    ).toBe(true);
    const history = await trpcResult(await trpcQuery(bob, 'activity.getGroupActivity', { groupId }));
    expect(history.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'EXPENSE_CREATED', entityId: expenseId }),
        expect.objectContaining({ type: 'SETTLEMENT_CREATED', entityId: paymentId }),
        expect.objectContaining({ type: 'SETTLEMENT_CREATED', entityId: finalId }),
        expect.objectContaining({ type: 'GROUP_ARCHIVED' }),
      ]),
    );
    expect(
      (await trpcResult(await trpcQuery(alice, 'expenses.list', { groupId }))).expenses.some(
        (e: { id: string }) => e.id === expenseId,
      ),
    ).toBe(true);

    // History survives archive/unarchive, a fresh login and further reads.
    const restore = await trpcMutation(alice, 'groups.unarchive', { groupId });
    expect(restore.ok(), await restore.text()).toBe(true);
    const refreshed = await authedContext(users.bob.email, users.bob.password);
    try {
      expect(
        (await trpcResult(await trpcQuery(refreshed, 'groups.list'))).some((g: { id: string }) => g.id === groupId),
      ).toBe(true);
      expect((await trpcResult(await trpcQuery(refreshed, 'settlements.list', { groupId }))).items).toHaveLength(2);
      expect((await trpcResult(await trpcQuery(refreshed, 'balances.getSimplifiedDebts', { groupId }))).debts).toEqual(
        [],
      );
    } finally {
      await refreshed.dispose();
    }
  } finally {
    if (groupId) await trpcMutation(alice, 'groups.delete', { groupId }).catch(() => undefined);
    await other.dispose();
    await bob.dispose();
    await alice.dispose();
  }
});

test('Issue 3.2: a registered owner independently creates groups, receipts and expenses; other account is isolated', async () => {
  test.setTimeout(180_000);
  const owner = await authedContext(users.alice.email, users.alice.password);
  const outsider = await authedContext(users.bob.email, users.bob.password);
  const createdIds: string[] = [];
  const unique = String(Date.now());
  try {
    for (const index of [1, 2]) {
      const created = await trpcMutation(owner, 'groups.create', { name: '3.2 Own group ' + unique + '-' + index });
      expect(created.ok(), await created.text()).toBe(true);
      const group = (await created.json()).result.data.json as { id: string };
      createdIds.push(group.id);
      const detail = await trpcResult(await trpcQuery(owner, 'groups.get', { groupId: group.id }));
      const creatorId = detail.members.find(
        (member: { user: { email: string } }) => member.user.email === users.alice.email,
      )?.user.id as string | undefined;
      expect(creatorId).toBeTruthy();

      // Every new group permits its own manual receipt and exact RUB expense.
      const receiptResponse = await trpcMutation(owner, 'receipts.createManual', { groupId: group.id });
      expect(receiptResponse.ok(), await receiptResponse.text()).toBe(true);
      const receiptId = (await receiptResponse.json()).result.data.json.receiptId as string;
      const ownReceipt = await trpcQuery(owner, 'receipts.getReceiptItems', { receiptId });
      expect(ownReceipt.ok(), await ownReceipt.text()).toBe(true);

      const amount = 100 + index;
      const expenseResponse = await trpcMutation(owner, 'expenses.create', {
        groupId: group.id,
        title: '3.2 expense ' + index,
        amount,
        currency: 'RUB',
        paidById: creatorId,
        splitMode: 'EQUAL',
        shares: [{ userId: creatorId, amount }],
      });
      expect(expenseResponse.ok(), await expenseResponse.text()).toBe(true);
      const expenseId = (await expenseResponse.json()).result.data.json.id as string;
      const ownExpense = await trpcResult(
        await trpcQuery(owner, 'expenses.get', {
          groupId: group.id,
          expenseId,
        }),
      );
      expect(ownExpense.amount).toBe(amount);
      expect(ownExpense.currency).toBe('RUB');

      // Knowing a group, receipt or expense ID never confers membership.
      for (const foreignQuery of [
        trpcQuery(outsider, 'groups.get', { groupId: group.id }),
        trpcQuery(outsider, 'receipts.getReceiptItems', { receiptId }),
        trpcQuery(outsider, 'expenses.get', { groupId: group.id, expenseId }),
        trpcQuery(outsider, 'expenses.list', { groupId: group.id }),
      ]) {
        const response = await foreignQuery;
        const error = await trpcError(response);
        expect(error?.data?.code).toBe('FORBIDDEN');
      }
      for (const forbiddenCreate of [
        trpcMutation(outsider, 'receipts.createManual', { groupId: group.id }),
        trpcMutation(outsider, 'expenses.create', {
          groupId: group.id,
          title: 'Unauthorized',
          amount: 1,
          paidById: creatorId,
          splitMode: 'EQUAL',
          shares: [{ userId: creatorId, amount: 1 }],
        }),
      ]) {
        const response = await forbiddenCreate;
        expect(response.ok(), await response.text()).toBe(false);
      }
    }
    const ownGroups = await trpcResult(await trpcQuery(owner, 'groups.list'));
    const outsiderGroups = await trpcResult(await trpcQuery(outsider, 'groups.list'));
    for (const id of createdIds) {
      expect(ownGroups.some((group: { id: string }) => group.id === id)).toBe(true);
      expect(outsiderGroups.some((group: { id: string }) => group.id === id)).toBe(false);
    }
  } finally {
    for (const groupId of createdIds) {
      await trpcMutation(owner, 'groups.delete', { groupId }).catch(() => undefined);
    }
    await outsider.dispose();
    await owner.dispose();
  }
});

test('Issue 3.24.1.5: mobile family selects separate meals, one grouped transfer and one payer confirmation', async ({
  page,
  browser,
}) => {
  test.setTimeout(210_000);
  const owner = await authedContext(users.alice.email, users.alice.password);
  const organizerDevice = await browser.newContext({
    viewport: { width: 360, height: 730 },
    isMobile: true,
    hasTouch: true,
  });
  const memberDevice = await browser.newContext({
    viewport: { width: 320, height: 760 },
    isMobile: true,
    hasTouch: true,
  });
  let token: string | undefined;
  try {
    const create = await trpcMutation(owner, 'guest.createClaimSession', {
      receiptData: {
        merchantName: 'Семейный ужин 3.24',
        subtotal: 951,
        total: 951,
        tax: 0,
        tip: 0,
        currency: 'RUB',
      },
      items: [
        { name: 'Суп', quantity: 1, unitPrice: 321, totalPrice: 321 },
        { name: 'Пицца', quantity: 1, unitPrice: 380, totalPrice: 380 },
        { name: 'Десерт', quantity: 1, unitPrice: 250, totalPrice: 250 },
      ],
      people: ['Жена', 'Муж', 'Ребёнок'],
      creatorName: 'Плательщик',
      paidByName: 'Плательщик',
      joinCreator: true,
    });
    const createdBody = await create.text();
    expect(create.ok(), createdBody).toBe(true);
    const created = JSON.parse(createdBody).result.data.json as {
      shareToken: string;
      creator: { personId: string; personToken: string; name: string };
    };
    token = created.shareToken;
    const initial = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    const id = (name: string) =>
      (initial.people as { id: string; name: string }[]).find((person) => person.name === name)!.id;
    const wifeId = id('Жена');
    const husbandId = id('Муж');
    const childId = id('Ребёнок');

    const creatorPage = await organizerDevice.newPage();

    await loginWithPasskey(creatorPage, users.alice.email);
    await creatorPage.goto('/split/' + token + '/claim', { waitUntil: 'domcontentloaded' });
    const payerIdentity = await browserGuestIdentity(creatorPage, token);
    await creatorPage.getByTestId('claim-tab-people').click();
    await ensureReceiptTab(creatorPage, 'people');
    const editor = creatorPage.getByTestId('receipt-payment-groups-editor');
    await expect(editor).toBeVisible({ timeout: 20_000 });
    await editor.getByTestId('people-subtab-create').click();
    await editor.getByTestId('payment-group-leader-select').selectOption(wifeId);
    await editor
      .getByTestId('payment-group-member-' + husbandId)
      .locator('input')
      .check();
    await editor
      .getByTestId('payment-group-member-' + childId)
      .locator('input')
      .check();
    await editor.getByTestId('payment-group-create').click();
    await expect(editor.getByTestId('receipt-payment-group-0')).toContainText('Жена', { timeout: 20_000 });
    const groups = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    expect(
      (groups.people as { id: string; paymentGroupRepresentativeId?: string }[])
        .filter((person) => [wifeId, husbandId, childId].includes(person.id))
        .every((person) => person.paymentGroupRepresentativeId === wifeId),
    ).toBe(true);
    await fitsPhone(creatorPage);

    await page.setViewportSize({ width: 320, height: 760 });
    await joinBrowserGuest(page, token, 'Жена');
    await ensureReceiptTab(page, 'items');
    await expect(page.getByTestId('claim-item-0')).toBeVisible({ timeout: 20_000 });
    await ensureReceiptTab(page, 'people');
    await expect(page.getByTestId('receipt-payment-groups-editor')).toBeVisible();
    await expect(page.getByTestId('people-subtab-create')).toHaveCount(0);
    const wifeIndex = initial.people.findIndex((person: { id: string }) => person.id === wifeId);
    const husbandIndex = initial.people.findIndex((person: { id: string }) => person.id === husbandId);
    const childIndex = initial.people.findIndex((person: { id: string }) => person.id === childId);
    await ensureReceiptTab(page, 'items');
    const payerIndex = initial.people.findIndex((person: { id: string }) => person.id === created.creator.personId);
    const memberPage = await memberDevice.newPage();
    await joinBrowserGuest(memberPage, token, 'Муж');
    await expect(memberPage.getByTestId('guest-display-name-' + husbandIndex)).toHaveText('Муж (вы)');
    await expectDishColors(memberPage, 2, [husbandIndex], 4);
    await expectDishColors(creatorPage, 2, [payerIndex, wifeIndex, husbandIndex, childIndex], 4);
    await expectDishColors(page, 2, [wifeIndex, husbandIndex, childIndex], 4);
    const childButton = page.getByTestId('dish-person-2-' + childIndex);
    const fillBefore = await childButton.evaluate((el) => getComputedStyle(el).backgroundColor);
    await expect(page.getByTestId('dish-person-2-' + childIndex)).toBeEnabled();
    await page.getByTestId('dish-person-2-' + childIndex).click();
    await expect(page.getByTestId('dish-person-2-' + childIndex)).toHaveAttribute('aria-pressed', 'true');
    await expect(childButton).toHaveCSS('background-color', fillBefore);
    await expect
      .poll(
        async () => {
          const state = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
          return state.assignments
            .find((row: { itemIndex: number }) => row.itemIndex === 2)
            ?.personIndices.includes(childIndex);
        },
        { timeout: 20_000 },
      )
      .toBe(true);

    // The same representative records the child eating two parts, without
    // requiring the child to log in or possess a personal device.
    await ensureReceiptTab(page, 'items');
    await page.getByTestId('dish-parts-open-2').click();
    await ensureReceiptTab(page, 'items');
    await expect(page.getByTestId('dish-parts-editor-2')).toBeVisible({ timeout: 20_000 });
    await ensureReceiptTab(page, 'items');
    await page.getByTestId('dish-parts-input-2-' + childIndex).fill('2');
    await ensureReceiptTab(page, 'items');
    await page.getByTestId('dish-parts-save-2').click();
    await expect
      .poll(
        async () => {
          const state = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
          return (
            state.assignments.find(
              (row: { itemIndex: number; partsByPersonId?: Record<string, number> }) => row.itemIndex === 2,
            )?.partsByPersonId?.[childId] ?? null
          );
        },
        { timeout: 20_000 },
      )
      .toBe(2);

    await expect(childButton).toBeDisabled();
    await expect(childButton).toHaveCSS('background-color', fillBefore);
    await page.getByTestId('personal-tip-target').selectOption(childId);
    await page.getByTestId('personal-tip-input').fill('0,50');
    await page.getByTestId('personal-tip-save').click();
    await expect
      .poll(
        async () => {
          const state = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
          return state.people[childIndex]?.tipCents;
        },
        { timeout: 20_000 },
      )
      .toBe(50);

    await ensureReceiptTab(page, 'items');
    await page.getByTestId('dish-person-1-' + husbandIndex).click();
    await expect(page.getByTestId('dish-person-1-' + husbandIndex)).toHaveAttribute('aria-pressed', 'true');
    await expect
      .poll(
        async () => {
          const state = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
          return state.assignments
            .find((row: { itemIndex: number }) => row.itemIndex === 1)
            ?.personIndices.includes(husbandIndex);
        },
        { timeout: 20_000 },
      )
      .toBe(true);
    await ensureReceiptTab(page, 'items');
    await page.getByTestId('dish-person-0-' + wifeIndex).click();
    await expect(page.getByTestId('dish-person-0-' + wifeIndex)).toHaveAttribute('aria-pressed', 'true');
    await expect
      .poll(
        async () => {
          const state = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
          return state.assignments
            .find((row: { itemIndex: number }) => row.itemIndex === 0)
            ?.personIndices.includes(wifeIndex);
        },
        { timeout: 20_000 },
      )
      .toBe(true);
    for (const width of [320, 393, 720]) {
      await page.setViewportSize({ width, height: 760 });
      await fitsPhone(page);
    }

    const confirm = await trpcMutation(owner, 'guest.confirmSessionParts', { token });
    expect(confirm.ok(), await confirm.text()).toBe(true);
    const finalize = await trpcMutation(owner, 'guest.finalizeSession', { token });
    expect(finalize.ok(), await finalize.text()).toBe(true);
    const finalized = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    expect(finalized.status).toBe('FINALIZED');
    expect(finalized.summary.reduce((sum: number, person: { total: number }) => sum + person.total, 0)).toBe(1001);
    expect(finalized.summary.find((person: { personIndex: number }) => person.personIndex === childIndex)?.tip).toBe(
      50,
    );

    await page.reload({ waitUntil: 'domcontentloaded' });
    const familyView = page.getByTestId('guest-group-reimbursement-detail');
    await expect(familyView).toBeVisible({ timeout: 20_000 });
    const savedOrder = finalized.summary.map((entry: { personIndex: number }) => entry.personIndex) as number[];
    const groupIndices = [wifeIndex, husbandIndex, childIndex];
    await expectFinalCards(
      page,
      [
        wifeIndex,
        ...groupIndices.filter((i) => i !== wifeIndex).sort((a, b) => a - b),
        ...savedOrder.filter((i) => !groupIndices.includes(i)),
      ],
      groupIndices,
    );
    await memberPage.bringToFront();
    await memberPage.reload({ waitUntil: 'domcontentloaded' });
    await expect(memberPage.getByTestId('finalized-person-name-' + husbandIndex)).toHaveText('Муж (вы)');
    await expectFinalCards(
      memberPage,
      [husbandIndex, ...savedOrder.filter((i) => !groupIndices.includes(i)), wifeIndex, childIndex],
      [husbandIndex],
    );
    for (const viewer of [page, memberPage]) {
      await viewer.bringToFront();
      await viewer.addStyleTag({ content: 'html { font-size: 20px !important; }' });
      for (const width of [320, 360, 393, 412, 430, 480, 600, 720]) {
        await viewer.setViewportSize({ width, height: 760 });
        for (const index of savedOrder) {
          const card = viewer.getByTestId('finalized-person-card-' + index);
          const rect = await card.boundingBox();
          expect(rect && rect.x >= -1 && rect.x + rect.width <= width + 1).toBeTruthy();
        }
        await fitsPhone(viewer);
      }
      await viewer.addStyleTag({ content: 'html { font-size: 16px !important; }' });
      await viewer.setViewportSize({ width: 320, height: 760 });
    }

    await expect(familyView).toContainText('Жена');
    await expect(familyView).toContainText('Муж');
    await expect(familyView).toContainText('Ребёнок');
    await expect(page.getByTestId('guest-personal-reimbursement-amount')).toContainText('10,01');
    // The responsible group member gets one total; missing payer bank details
    // must not trigger a fake payment destination or a second payer.
    await expect(page.getByTestId('guest-sbp-not-configured')).toContainText('Попросите его заполнить свои реквизиты', {
      timeout: 15_000,
    });
    await expect(page.getByTestId('guest-mark-paid')).toBeVisible({ timeout: 20_000 });
    await fitsPhone(page);
    await page.getByTestId('guest-mark-paid').click();
    await expect(page.getByTestId('guest-payment-declared')).toBeVisible({ timeout: 20_000 });

    await creatorPage.bringToFront();
    await creatorPage.reload({ waitUntil: 'domcontentloaded' });
    const review = creatorPage.getByTestId('guest-payer-payment-review');
    await expect(review).toBeVisible({ timeout: 25_000 });
    await expect(review.getByTestId('guest-payer-payment-' + wifeId)).toHaveCount(1);
    await expect(
      review.getByTestId('guest-payer-group-awaiting').getByTestId('guest-payer-payment-' + wifeId),
    ).toHaveCount(1);
    await expect(review.getByTestId('guest-payer-payment-' + husbandId)).toHaveCount(0);
    await expect(review.getByTestId('guest-payer-payment-' + childId)).toHaveCount(0);
    const amount = review.getByTestId('guest-payer-payment-amount');
    await expect(amount).toContainText('10,01');
    const groupSummary = review.getByTestId('guest-payer-payment-summary');
    await expect(groupSummary.getByTestId('guest-payer-summary-total')).toContainText('10,01');
    await expect(groupSummary.getByTestId('guest-payer-summary-awaiting')).toContainText('10,01');
    await expect(groupSummary.getByTestId('guest-payer-summary-unpaid')).toContainText('0,00');
    const verify = creatorPage.getByTestId('guest-payer-verify-' + wifeId);
    await expect(verify).toBeVisible();
    await expect(verify).toHaveText('Подтвердить поступление');
    await verify.click();
    await expect(review.getByTestId('guest-payer-verified-' + wifeId)).toBeDisabled();
    // 5.19.1: grouped transfers use the same gender-neutral manual bank
    // confirmation audit label as individual transfers.
    await expect(review.getByTestId('guest-payer-verified-audit-' + wifeId)).toContainText(
      'Подтверждено получателем «Плательщик»',
    );
    await expect(
      review.getByTestId('guest-payer-group-verified').getByTestId('guest-payer-payment-' + wifeId),
    ).toHaveCount(1);
    await expect(groupSummary.getByTestId('guest-payer-summary-total')).toContainText('10,01');
    await expect(groupSummary.getByTestId('guest-payer-summary-verified')).toContainText('10,01');
    await expect(groupSummary.getByTestId('guest-payer-summary-outstanding')).toContainText('0,00');
    await expect(creatorPage.getByTestId('guest-payer-payment-status-' + wifeId)).toContainText(
      'Поступление подтверждено',
      { timeout: 20_000 },
    );
    const reviewResult = await guestBrowserMutation(creatorPage, 'guest.getMyPayerPaymentReview', {
      token,
      personId: created.creator.personId,
      personToken: payerIdentity.personToken,
    });
    expect(reviewResult.status).toBe(200);
    const payments = reviewResult.body.result.data.json.payments as {
      personId: string;
      amount: number;
      verifiedAt: string | null;
    }[];
    expect(payments).toHaveLength(1);
    expect(payments[0]).toMatchObject({ personId: wifeId, amount: 1001, verifiedAt: expect.any(String) });
    await fitsPhone(creatorPage);
  } finally {
    if (token) await trpcMutation(owner, 'guest.expireSession', { token }).catch(() => undefined);
    await memberDevice.close();
    await organizerDevice.close();
    await owner.dispose();
  }
});

test('Issue 3.25.2.4: mobile personal link rotation revokes old REST and SSE without changing saved guest shares', async ({
  page,
  browser,
}) => {
  test.setTimeout(180_000);
  const creator = await authedContext(users.alice.email, users.alice.password);
  const oldPhone = await browser.newContext({ viewport: { width: 320, height: 720 }, isMobile: true, hasTouch: true });
  const yuriPhone = await browser.newContext({ viewport: { width: 360, height: 760 }, isMobile: true, hasTouch: true });
  const newPhone = await browser.newContext({ viewport: { width: 393, height: 760 }, isMobile: true, hasTouch: true });
  let token: string | undefined;
  try {
    const createdRes = await trpcMutation(creator, 'guest.createClaimSession', {
      receiptData: { merchantName: 'Защищённые ссылки', subtotal: 1234, tax: 0, tip: 0, total: 1234, currency: 'RUB' },
      items: [{ name: 'Суп', quantity: 1, unitPrice: 1234, totalPrice: 1234 }],
      guestCount: 2,
      paidByGuestSlot: 2,
      joinCreator: true,
    });
    expect(createdRes.ok(), await createdRes.text()).toBe(true);
    token = (JSON.parse(await createdRes.text()).result.data.json as { shareToken: string }).shareToken;
    const initial = await trpcResult(await trpcQuery(creator, 'guest.getSession', { token }));
    const andreyId = initial.people[1].id as string;
    const yuriId = initial.people[2].id as string;
    const andrey = await joinBrowserGuest(page, token, 'Андрей', 1);
    const yuriPage = await yuriPhone.newPage();
    const yuri = await joinBrowserGuest(yuriPage, token, 'Юрий', 2);
    expect(andrey.personToken).toMatch(/^[a-f0-9-]{36}$/);
    expect(yuri.personToken).toMatch(/^[a-f0-9-]{36}$/);
    await page.bringToFront();
    const savedName = await guestBrowserMutation(page, 'guest.editPersonName', {
      token,
      targetId: andreyId,
      personToken: andrey.personToken,
      newName: 'Андрей П.',
    });
    expect(savedName.status).toBe(200);
    const savedParts = await guestBrowserMutation(page, 'guest.claimItems', {
      token,
      personId: andreyId,
      personToken: andrey.personToken,
      addItemIndices: [0],
      removeItemIndices: [],
      saveKey: '123e4567-e89b-42d3-a456-426614174096',
    });
    expect(savedParts.status).toBe(200);
    const savedTip = await guestBrowserMutation(page, 'guest.setPersonalTip', {
      token,
      personId: andreyId,
      personToken: andrey.personToken,
      tipCents: 75,
    });
    expect(savedTip.status).toBe(200);

    const before = await trpcResult(await trpcQuery(creator, 'guest.getSession', { token }));
    expect(before.people[1]).toMatchObject({ id: andreyId, name: 'Андрей П.', personalLinkReady: true, tipCents: 75 });
    const originalAssignments = before.assignments;
    const savedLinkRes = await trpcMutation(creator, 'guest.getGuestPersonalLink', { token, personId: andreyId });
    expect(savedLinkRes.ok(), await savedLinkRes.text()).toBe(true);
    const oldToken = (JSON.parse(await savedLinkRes.text()).result.data.json as { personToken: string }).personToken;
    expect(oldToken).toHaveLength(43);
    expect(oldToken).not.toBe(andrey.personToken);
    const deniedDisclosure = await trpcMutation(page.request, 'guest.getGuestPersonalLink', {
      token,
      personId: andreyId,
    });
    expect(deniedDisclosure.ok()).toBe(false);

    const oldPage = await oldPhone.newPage();
    await oldPage.goto('/split/' + token + '/claim#me=' + oldToken);
    await expect(oldPage.getByTestId('personal-link-offer')).toContainText('Андрей П.', { timeout: 20_000 });
    await oldPage.getByTestId('personal-link-accept').click();
    await expect(oldPage.getByTestId('claim-join-form')).toHaveCount(0, { timeout: 20_000 });
    const oldIdentity = await browserGuestIdentity(oldPage, token);
    expect(oldIdentity.personToken).not.toBe(andrey.personToken);
    expect((await browserReceiptEvent(oldPage, token, oldIdentity.personToken)).status).toBe(200);

    const requestKey = '123e4567-e89b-42d3-a456-426614174097';
    const rotatedRes = await trpcMutation(creator, 'guest.rotateGuestPersonalLink', {
      token,
      personId: andreyId,
      requestKey,
    });
    expect(rotatedRes.ok(), await rotatedRes.text()).toBe(true);
    const rotated = JSON.parse(await rotatedRes.text()).result.data.json as {
      personId: string;
      personToken: string;
      rotationCount: number;
    };
    expect(rotated.personId).toBe(andreyId);
    expect(rotated.personToken.length).toBe(43);
    expect(rotated.personToken !== oldToken).toBe(true);
    expect(rotated.rotationCount).toBe(1);
    const retried = await trpcMutation(creator, 'guest.rotateGuestPersonalLink', {
      token,
      personId: andreyId,
      requestKey,
    });
    expect(retried.ok(), await retried.text()).toBe(true);
    const replay = JSON.parse(await retried.text()).result.data.json as { personToken: string; rotationCount: number };
    expect(replay.personToken === rotated.personToken).toBe(true);
    expect(replay.rotationCount).toBe(1);

    const deniedOldResume = await guestBrowserMutation(oldPage, 'guest.resumeSession', {
      token,
      personToken: oldIdentity.personToken,
    });
    expect(deniedOldResume.status).toBe(200);
    expect(deniedOldResume.body.result.data.json ?? null).toBeNull();
    const deniedOldTip = await guestBrowserMutation(oldPage, 'guest.setPersonalTip', {
      token,
      personId: andreyId,
      personToken: oldIdentity.personToken,
      tipCents: 150,
    });
    expect(deniedOldTip.status).toBe(403);
    expect(deniedOldTip.body.error.json.data.code).toBe('FORBIDDEN');
    expect((await browserReceiptEvent(oldPage, token, oldIdentity.personToken)).status).toBe(404);
    await page.bringToFront();
    expect((await browserReceiptEvent(page, token, andrey.personToken)).status).toBe(404);
    expect((await browserReceiptEvent(page, token, rotated.personToken)).status).toBe(404);

    const currentLink = await trpcMutation(creator, 'guest.getGuestPersonalLink', {
      token,
      personId: andreyId,
    });
    expect(currentLink.ok(), await currentLink.text()).toBe(true);
    const currentToken = (JSON.parse(await currentLink.text()).result.data.json as { personToken: string }).personToken;
    expect(currentToken === rotated.personToken).toBe(true);
    const newPage = await newPhone.newPage();
    await newPage.goto('/split/' + token + '/claim#me=' + currentToken);
    await expect(newPage.getByTestId('personal-link-offer')).toContainText('Андрей П.', { timeout: 20_000 });
    await newPage.getByTestId('personal-link-accept').click();
    await expect(newPage.getByTestId('claim-join-form')).toHaveCount(0, { timeout: 20_000 });
    await expect(newPage.getByTestId('personal-tip-input')).toHaveValue(/0[.,]75/, { timeout: 15_000 });
    for (const width of [320, 360, 393, 412, 720]) {
      await newPage.setViewportSize({ width, height: 760 });
      await fitsPhone(newPage);
    }
    const newIdentity = await browserGuestIdentity(newPage, token);
    expect(newIdentity.personToken).not.toBe(oldIdentity.personToken);
    expect((await browserReceiptEvent(newPage, token, newIdentity.personToken)).status).toBe(200);
    await yuriPage.bringToFront();
    const otherGuest = await guestBrowserMutation(yuriPage, 'guest.resumeSession', {
      token,
      personToken: yuri.personToken,
    });
    expect(otherGuest.status).toBe(200);
    expect(otherGuest.body.result.data.json.personId).toBe(yuriId);
    expect((await browserReceiptEvent(yuriPage, token, yuri.personToken)).status).toBe(200);
    const after = await trpcResult(await trpcQuery(creator, 'guest.getSession', { token }));
    expect(after.people).toHaveLength(3);
    expect(after.people[1]).toMatchObject({ id: andreyId, name: 'Андрей П.', tipCents: 75 });
    expect(after.assignments).toEqual(originalAssignments);
    expect(JSON.stringify(after).includes(oldToken)).toBe(false);
    expect(JSON.stringify(after).includes(currentToken)).toBe(false);
  } finally {
    if (token) await trpcMutation(creator, 'guest.expireSession', { token }).catch(() => undefined);
    await oldPhone.close();
    await yuriPhone.close();
    await newPhone.close();
    await creator.dispose();
  }
});

test('Issue 3.25.3.1: guest cannot remove a different participant by ID on mobile or REST', async ({
  page,
  browser,
}) => {
  test.setTimeout(130_000);
  const creator = await authedContext(users.alice.email, users.alice.password);
  const other = await browser.newContext({ viewport: { width: 360, height: 760 }, isMobile: true });
  const ownerDevice = await browser.newContext({ viewport: { width: 320, height: 760 }, isMobile: true });
  let token: string | undefined;
  try {
    const created = await trpcMutation(creator, 'guest.createClaimSession', {
      receiptData: { merchantName: 'Права участников', subtotal: 500, total: 500, tax: 0, tip: 0, currency: 'RUB' },
      items: [{ name: 'Суп', quantity: 1, unitPrice: 500, totalPrice: 500 }],
      creatorName: 'Илья',
      paidByName: 'Илья',
      people: ['Илья', 'Андрей', 'Борис'],
      joinCreator: true,
    });
    expect(created.ok(), await created.text()).toBe(true);
    const setup = JSON.parse(await created.text()).result.data.json as {
      shareToken: string;
      creator: { personToken: string };
    };
    token = setup.shareToken;
    const snapshot = await trpcResult(await trpcQuery(creator, 'guest.getSession', { token }));
    const first = await joinBrowserGuest(page, token, 'Андрей');
    const otherPage = await other.newPage();
    const second = await joinBrowserGuest(otherPage, token, 'Борис');
    const andrey = { personId: snapshot.people[1].id as string, personToken: first.personToken };
    const boris = { personId: snapshot.people[2].id as string, personToken: second.personToken };
    await page.bringToFront();
    await expect(page.getByTestId('claim-join-form')).toHaveCount(0, { timeout: 20_000 });
    await expect(page.getByTestId('claim-people-panel')).toBeAttached({ timeout: 20_000 });
    await ensureReceiptTab(page, 'people');
    await expect(page.getByTestId('remove-person-1')).toBeVisible();
    await expect(page.getByTestId('remove-person-0')).toHaveCount(0);
    await expect(page.getByTestId('remove-person-2')).toHaveCount(0);
    await fitsPhone(page);

    const illegal = await guestBrowserMutation(page, 'guest.removePerson', {
      token,
      personToken: andrey.personToken,
      targetId: boris.personId,
    });
    expect(illegal.status).toBe(403);
    expect(illegal.body.error.json.data.code).toBe('FORBIDDEN');
    const copied = await guestBrowserMutation(page, 'guest.removePerson', {
      token,
      personToken: boris.personToken,
      targetId: boris.personId,
    });
    expect(copied.status).toBe(403);
    const afterRefusal = await trpcResult(await trpcQuery(creator, 'guest.getSession', { token }));
    expect(afterRefusal.people).toHaveLength(3);
    expect(afterRefusal.people[2].id).toBe(boris.personId);

    const creatorPage = await ownerDevice.newPage();
    await loginWithPasskey(creatorPage, users.alice.email);
    await creatorPage.goto('/split/' + token + '/claim');
    const creatorIdentity = await browserGuestIdentity(creatorPage, token);
    expect(creatorIdentity.personToken).not.toBe(setup.creator.personToken);
    const authorized = await guestBrowserMutation(creatorPage, 'guest.removePerson', {
      token,
      personToken: creatorIdentity.personToken,
      targetId: boris.personId,
    });
    expect(authorized.status).toBe(200);
    const afterCreator = await trpcResult(await trpcQuery(creator, 'guest.getSession', { token }));
    expect(afterCreator.people).toHaveLength(2);
    expect(afterCreator.people[1].id).toBe(andrey.personId);
    expect(afterCreator.people[1].name).toBe('Андрей');
    await expect(page.getByTestId('remove-person-2')).toHaveCount(0);
    await fitsPhone(page);
  } finally {
    if (token) await trpcMutation(creator, 'guest.expireSession', { token }).catch(() => undefined);
    await other.close();
    await ownerDevice.close();
    await creator.dispose();
  }
});

test('Issue 3.25.3.2: known personId cannot authorize foreign dish claims', async ({ page, browser }) => {
  test.setTimeout(130_000);
  const creator = await authedContext(users.alice.email, users.alice.password);
  const other = await browser.newContext({ viewport: { width: 360, height: 760 }, isMobile: true });
  let token: string | undefined;
  try {
    const created = await trpcMutation(creator, 'guest.createClaimSession', {
      receiptData: { merchantName: 'Личные доли', subtotal: 800, total: 800, tax: 0, tip: 0, currency: 'RUB' },
      items: [
        { name: 'Суп', quantity: 1, unitPrice: 400, totalPrice: 400 },
        { name: 'Чай', quantity: 1, unitPrice: 400, totalPrice: 400 },
      ],
      people: ['Создатель', 'Анна', 'Борис'],
      creatorName: 'Создатель',
      paidByName: 'Создатель',
      joinCreator: true,
    });
    expect(created.ok(), await created.text()).toBe(true);
    const setup = JSON.parse(await created.text()).result.data.json as {
      shareToken: string;
      creator: { personToken: string };
    };
    token = setup.shareToken;
    const snapshot = await trpcResult(await trpcQuery(creator, 'guest.getSession', { token }));
    const a = await joinBrowserGuest(page, token, 'Анна');
    const otherPage = await other.newPage();
    const b = await joinBrowserGuest(otherPage, token, 'Борис');
    const anna = { personId: snapshot.people[1].id as string, personToken: a.personToken };
    const boris = { personId: snapshot.people[2].id as string, personToken: b.personToken };
    await page.bringToFront();
    await expect(page.getByTestId('claim-join-form')).toHaveCount(0, { timeout: 20_000 });
    await ensureReceiptTab(page, 'items');
    await expect(page.getByTestId('dish-person-0-1')).toBeEnabled();
    await ensureReceiptTab(page, 'items');
    await expect(page.getByTestId('dish-person-0-0')).toBeDisabled();
    await ensureReceiptTab(page, 'items');
    await expect(page.getByTestId('dish-person-0-2')).toBeDisabled();
    await fitsPhone(page);

    const attack = await guestBrowserMutation(page, 'guest.claimItems', {
      token,
      personId: boris.personId,
      personToken: anna.personToken,
      addItemIndices: [0],
      removeItemIndices: [],
    });
    expect(attack.status).toBe(403);
    expect(attack.body.error.json.data.code).toBe('FORBIDDEN');
    const copied = await guestBrowserMutation(page, 'guest.claimItems', {
      token,
      personId: boris.personId,
      personToken: boris.personToken,
      addItemIndices: [0],
    });
    expect(copied.status).toBe(403);
    const before = await trpcResult(await trpcQuery(creator, 'guest.getSession', { token }));
    expect(before.assignments).toEqual([]);

    const self = await guestBrowserMutation(page, 'guest.claimItems', {
      token,
      personId: anna.personId,
      personToken: anna.personToken,
      addItemIndices: [0],
      removeItemIndices: [],
    });
    expect(self.status).toBe(200);
    const creatorAction = await trpcMutation(creator, 'guest.claimItems', {
      token,
      personId: boris.personId,
      addItemIndices: [1],
      removeItemIndices: [],
    });
    expect(creatorAction.ok(), await creatorAction.text()).toBe(true);
    const after = await trpcResult(await trpcQuery(creator, 'guest.getSession', { token }));
    expect(after.assignments).toHaveLength(2);
    expect(after.assignments.find((entry: { itemIndex: number }) => entry.itemIndex === 0).personIndices).toEqual([1]);
    expect(after.assignments.find((entry: { itemIndex: number }) => entry.itemIndex === 1).personIndices).toEqual([2]);
    for (const width of [320, 360, 412, 720]) {
      await page.setViewportSize({ width, height: 730 });
      await fitsPhone(page);
    }
  } finally {
    if (token) await trpcMutation(creator, 'guest.expireSession', { token }).catch(() => undefined);
    await other.close();
    await creator.dispose();
  }
});

test('Issue 3.25.3.3: cross-receipt secrets, group changes and racing shares', async ({ page, browser }) => {
  test.setTimeout(150_000);
  const owner = await authedContext(users.alice.email, users.alice.password);
  const tokens: string[] = [];
  const devices: Awaited<ReturnType<typeof browser.newContext>>[] = [];
  const make = async (merchantName: string, names: string[]) => {
    const response = await trpcMutation(owner, 'guest.createClaimSession', {
      receiptData: { merchantName, subtotal: 900, total: 900, tax: 0, tip: 0, currency: 'RUB' },
      items: [
        { name: 'Чай', quantity: 1, unitPrice: 400, totalPrice: 400 },
        { name: 'Суп', quantity: 1, unitPrice: 500, totalPrice: 500 },
      ],
      creatorName: 'Плательщик',
      paidByName: 'Плательщик',
      people: ['Плательщик', ...names],
      joinCreator: true,
    });
    expect(response.ok(), await response.text()).toBe(true);
    const data = JSON.parse(await response.text()).result.data.json as { shareToken: string };
    tokens.push(data.shareToken);
    return data.shareToken;
  };
  const join = async (device: Page, token: string, name: string) => {
    const snapshot = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    const identity = await joinBrowserGuest(device, token, name);
    const personId = snapshot.people.find((p: { name: string }) => p.name === name).id as string;
    return { personId, personToken: identity.personToken, device };
  };
  const newDevice = async () => {
    const context = await browser.newContext({ viewport: { width: 360, height: 760 }, isMobile: true });
    devices.push(context);
    return context.newPage();
  };
  const deny = async (device: Page, procedure: string, data: Record<string, unknown>, code = 'FORBIDDEN') => {
    const response = await guestBrowserMutation(device, procedure, data);
    expect(response.status).toBe(code === 'NOT_FOUND' ? 404 : code === 'BAD_REQUEST' ? 400 : 403);
    expect(response.body.error.json.data.code).toBe(code);
  };
  try {
    const first = await make('Чек А', ['Анна', 'Борис', 'Вера']);
    const second = await make('Чек Б', ['Анна']);
    const anna = await join(page, first, 'Анна');
    const boris = await join(await newDevice(), first, 'Борис');
    const vera = await join(await newDevice(), first, 'Вера');
    const otherAnna = await join(await newDevice(), second, 'Анна');

    // Valid proof from the correct key still cannot cross receipt scope.
    // The third row is an unknown target ID, the fourth is a copied selector,
    // and the fifth submits a link instead of a session selector.
    for (const [device, token, personToken, personId, code] of [
      [otherAnna.device, first, otherAnna.personToken, boris.personId, 'FORBIDDEN'],
      [anna.device, second, anna.personToken, otherAnna.personId, 'FORBIDDEN'],
      [anna.device, first, anna.personToken, otherAnna.personId, 'FORBIDDEN'],
      [anna.device, first, boris.personToken, boris.personId, 'FORBIDDEN'],
      [anna.device, first, first, boris.personId, 'BAD_REQUEST'],
    ] as const) {
      await deny(device, 'guest.claimItems', { token, personId, personToken, addItemIndices: [0] }, code);
      await deny(device, 'guest.setPersonalTip', { token, personId, personToken, tipCents: 12 }, code);
    }
    await deny(
      anna.device,
      'guest.claimItems',
      { token: anna.personToken, personId: anna.personId, personToken: anna.personToken, addItemIndices: [0] },
      'NOT_FOUND',
    );
    for (const [device, token, personId, personToken] of [
      [otherAnna.device, first, boris.personId, otherAnna.personToken],
      [anna.device, second, otherAnna.personId, anna.personToken],
      [anna.device, first, boris.personId, first],
    ] as const) {
      const response = await device.request.post('/api/guest/' + token + '/events', {
        data: { personId, personToken },
      });
      expect(response.status()).toBe(404);
      expect((await browserReceiptEvent(device, token, personToken)).status).toBe(404);
    }
    expect((await browserReceiptEvent(anna.device, first, anna.personToken)).status).toBe(200);
    expect((await browserReceiptEvent(otherAnna.device, second, otherAnna.personToken)).status).toBe(200);

    const firstGroup = await trpcMutation(owner, 'guest.setPaymentGroups', {
      token: first,
      groups: [{ representativeId: anna.personId, memberIds: [anna.personId, boris.personId] }],
    });
    expect(firstGroup.ok(), await firstGroup.text()).toBe(true);
    const saveKey = 'c8468869-3466-4c7f-a72f-86647c993a20';
    const claim = await guestBrowserMutation(anna.device, 'guest.claimItems', {
      token: first,
      personToken: anna.personToken,
      personId: boris.personId,
      addItemIndices: [0],
      saveKey,
    });
    expect(claim.status).toBe(200);
    const tip = await guestBrowserMutation(anna.device, 'guest.setPersonalTip', {
      token: first,
      personToken: anna.personToken,
      personId: boris.personId,
      tipCents: 25,
    });
    expect(tip.status).toBe(200);

    const regroup = await trpcMutation(owner, 'guest.setPaymentGroups', {
      token: first,
      groups: [{ representativeId: boris.personId, memberIds: [boris.personId, vera.personId] }],
    });
    expect(regroup.ok(), await regroup.text()).toBe(true);
    await deny(anna.device, 'guest.claimItems', {
      token: first,
      personToken: anna.personToken,
      personId: boris.personId,
      addItemIndices: [0],
      saveKey,
    });
    await deny(anna.device, 'guest.setPersonalTip', {
      token: first,
      personToken: anna.personToken,
      personId: boris.personId,
      tipCents: 99,
    });
    await deny(boris.device, 'guest.claimItems', {
      token: first,
      personToken: boris.personToken,
      personId: anna.personId,
      addItemIndices: [1],
    });

    const parallel = await Promise.all(
      [boris, vera].map((member) =>
        guestBrowserMutation(member.device, 'guest.claimItems', {
          token: first,
          personToken: member.personToken,
          personId: member.personId,
          addItemIndices: [1],
        }),
      ),
    );
    for (const response of parallel) expect(response.status).toBe(200);
    const result = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token: first }));
    const idx = (id: string) => result.people.findIndex((p: { id: string }) => p.id === id);
    expect(result.people[idx(boris.personId)].tipCents).toBe(25);
    expect(result.people[idx(anna.personId)].paymentGroupRepresentativeId).toBeUndefined();
    expect(result.people[idx(boris.personId)].paymentGroupRepresentativeId).toBe(boris.personId);
    expect(result.people[idx(vera.personId)].paymentGroupRepresentativeId).toBe(boris.personId);
    expect(result.assignments.find((a: { itemIndex: number }) => a.itemIndex === 0).personIndices).toEqual([
      idx(boris.personId),
    ]);
    expect(result.assignments.find((a: { itemIndex: number }) => a.itemIndex === 1).personIndices.sort()).toEqual(
      [idx(boris.personId), idx(vera.personId)].sort(),
    );
    const another = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token: second }));
    expect(another.assignments).toEqual([]);
    await fitsPhone(page);
  } finally {
    for (const token of tokens) await trpcMutation(owner, 'guest.expireSession', { token }).catch(() => undefined);
    for (const device of devices) await device.close();
    await owner.dispose();
  }
});

test('Issue 3.25.4.1: secret-bearing receipt URLs have no referrer and clean share links', async ({ page }) => {
  test.setTimeout(120_000);
  const creator = await authedContext(users.alice.email, users.alice.password);
  let token: string | undefined;
  try {
    const response = await trpcMutation(creator, 'guest.createClaimSession', {
      receiptData: { merchantName: 'Приватность ссылок', subtotal: 300, total: 300, tax: 0, tip: 0, currency: 'RUB' },
      items: [{ name: 'Чай', quantity: 1, unitPrice: 300, totalPrice: 300 }],
      creatorName: 'Создатель',
      paidByName: 'Создатель',
      people: ['Создатель', 'Анна'],
      joinCreator: true,
    });
    expect(response.ok(), await response.text()).toBe(true);
    token = (JSON.parse(await response.text()).result.data.json as { shareToken: string }).shareToken;
    await joinBrowserGuest(page, token, 'Анна');

    // A secret in the route path must never be disclosed to a cross-origin
    // destination, regardless of an incidental query or fragment.
    const nav = await page.goto('/split/' + token + '/claim?tracking=sensitive-marker', {
      waitUntil: 'domcontentloaded',
    });
    expect(nav?.headers()['referrer-policy']).toBe('no-referrer');
    const api = await trpcQuery(page.request, 'guest.getSession', { token });
    expect(api.ok()).toBe(true);
    expect(api.headers()['referrer-policy']).toBe('no-referrer');

    let externalReferrer: string | null | undefined;
    await page.route('https://privacy-probe.invalid/collect', async (route) => {
      externalReferrer = route.request().headers()['referer'] ?? null;
      await route.fulfill({ status: 204 });
    });
    await page.evaluate(async () => {
      await fetch('https://privacy-probe.invalid/collect', { mode: 'no-cors' });
    });
    expect(externalReferrer).toBeNull();

    await expect(page.getByTestId('claim-join-form')).toHaveCount(0, { timeout: 20_000 });
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await ensureReceiptTab(page, 'links');
    await expect(page.getByTestId('copy-link-btn')).toBeVisible();
    await page.getByTestId('copy-link-btn').click();
    const clipboard = await page.evaluate(() => navigator.clipboard.readText());
    const cleanUrl = new URL(page.url());
    cleanUrl.search = '';
    cleanUrl.hash = '';
    expect(clipboard).toBe(cleanUrl.toString());
    expect(clipboard).not.toContain('tracking=');
    await fitsPhone(page);
  } finally {
    if (token) await trpcMutation(creator, 'guest.expireSession', { token }).catch(() => undefined);
    await creator.dispose();
  }
});

test('Issue 3.25.4.2: public REST and SSE never reveal a guest personal credential', async ({ page, browser }) => {
  test.setTimeout(120_000);
  const creator = await authedContext(users.alice.email, users.alice.password);
  let token: string | undefined;
  try {
    const response = await trpcMutation(creator, 'guest.createClaimSession', {
      receiptData: { merchantName: 'Закрытые токены', subtotal: 350, total: 350, tax: 0, tip: 0, currency: 'RUB' },
      items: [{ name: 'Чай', quantity: 1, unitPrice: 350, totalPrice: 350 }],
      guestCount: 2,
      joinCreator: true,
    });
    expect(response.ok(), await response.text()).toBe(true);
    const created = JSON.parse(await response.text()).result.data.json as {
      shareToken: string;
      creator: { personToken: string };
    };
    token = created.shareToken;
    const anna = await joinBrowserGuest(page, token, 'Анна', 1);
    const secondDevice = await browser.newContext({
      viewport: { width: 360, height: 760 },
      isMobile: true,
      hasTouch: true,
    });
    const snapshot = await trpcResult(await trpcQuery(creator, 'guest.getSession', { token }));
    const annaId = snapshot.people[1].id as string;
    const borisId = snapshot.people[2].id as string;
    const borisPage = await secondDevice.newPage();
    let boris: Awaited<ReturnType<typeof browserGuestIdentity>>;
    try {
      boris = await joinBrowserGuest(borisPage, token, 'Борис', 2);
      const saved = await guestBrowserMutation(borisPage, 'guest.claimItems', {
        token,
        personId: borisId,
        personToken: boris.personToken,
        addItemIndices: [0],
      });
      expect(saved.status).toBe(200);
    } finally {
      await secondDevice.close();
    }
    await page.bringToFront();
    const saved = await guestBrowserMutation(page, 'guest.claimItems', {
      token,
      personId: annaId,
      personToken: anna.personToken,
      addItemIndices: [0],
    });
    expect(saved.status).toBe(200);
    const privateTokens = [created.creator.personToken, anna.personToken, boris.personToken];
    for (const personId of [annaId, borisId]) {
      const link = await trpcMutation(creator, 'guest.getGuestPersonalLink', { token, personId });
      expect(link.status(), 'Creator-only personal link issuance').toBe(200);
      const secret = (await link.json()).result.data.json.personToken as string;
      expect(secret).toHaveLength(43);
      privateTokens.push(secret);
    }
    expect(new Set(privateTokens).size).toBe(5);
    await page.bringToFront();
    for (const request of [page.request, creator]) {
      const snapshot = await trpcQuery(request, 'guest.getSession', { token });
      expect(snapshot.ok(), await snapshot.text()).toBe(true);
      const body = await snapshot.text();
      for (const secret of privateTokens)
        expect(body.includes(secret), 'Private credential leaked in REST').toBe(false);
      for (const field of ['accountUserId', 'personToken', 'guestPushSubscriptions', 'delegatedReceiptAudit']) {
        expect(body).not.toContain('"' + field + '"');
      }
    }
    const legacy = await page.request.post('/api/guest/' + token + '/events', {
      data: { personToken: anna.personToken },
    });
    expect(legacy.status()).toBe(404);
    expect(legacy.headers()['set-cookie']).toBeUndefined();
    expect((await browserReceiptEvent(page, token, boris.personToken)).status).toBe(404);
    const event = await browserReceiptEvent(page, token, anna.personToken);
    expect(event.status).toBe(200);
    expect(event.cacheControl).toContain('no-store');
    expect(event.first).toContain('event: ready');
    expect(event.first).toContain('data: {}');
    for (const secret of privateTokens)
      expect(event.first.includes(secret), 'Private credential leaked in SSE').toBe(false);
    await fitsPhone(page);
  } finally {
    if (token) await trpcMutation(creator, 'guest.expireSession', { token }).catch(() => undefined);
    await creator.dispose();
  }
});

test('Issue 10.31: mobile tabs keep receipt data and draft edits', async ({ page }) => {
  const owner = await authedContext(users.alice.email, users.alice.password);
  try {
    const response = await trpcMutation(owner, 'guest.createClaimSession', {
      receiptData: { merchantName: 'Вкладки', subtotal: 800, tax: 0, tip: 0, total: 800, currency: 'RUB' },
      items: [{ name: 'Пицца', quantity: 1, unitPrice: 800, totalPrice: 800 }],
      guestCount: 0,
      joinCreator: true,
    });
    expect(response.ok(), await response.text()).toBe(true);
    const { shareToken } = (await response.json()).result.data.json;
    await loginWithPasskey(page, users.alice.email);
    await page.goto('/split/' + shareToken + '/claim');
    await browserGuestIdentity(page, shareToken);
    await expect(page.getByTestId('claim-tab-items')).toHaveAttribute('aria-selected', 'true');
    await page.getByTestId('dish-parts-open-0').click();
    await expect(page.getByTestId('dish-parts-editor-0')).toBeVisible();
    await page.getByTestId('dish-parts-input-0-0').fill('4');
    await page.getByTestId('claim-tab-people').click();
    await expect(page.getByTestId('guest-color-person-0')).toBeVisible();
    await expect(page.getByTestId('claim-item-0')).toBeHidden();
    await page.getByTestId('claim-tab-links').click();
    await expect(page.getByTestId('claim-item-0')).toBeHidden();
    await page.getByTestId('claim-tab-items').click();
    await expect(page.getByTestId('dish-parts-input-0-0')).toHaveValue('4');
    await page.getByTestId('dish-parts-cancel-0').click();
    await page.addStyleTag({ content: 'html { font-size: 20px !important; }' });
    for (const width of [320, 360, 375, 393, 412, 430, 480, 600, 720]) {
      await page.setViewportSize({ width, height: 740 });
      for (const tab of ['people', 'items', 'links']) {
        await page.getByTestId('claim-tab-' + tab).click();
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
        expect(overflow).toBeLessThanOrEqual(1);
      }
    }
  } finally {
    await owner.dispose();
  }
});

test('TASK-BILLOK-003: creator statuses do not overlap 400 RUB amount at eight mobile widths', async ({
  page,
  browser,
}) => {
  test.setTimeout(240_000);
  const guestDevice = await browser.newContext({
    viewport: { width: 320, height: 720 },
    isMobile: true,
    hasTouch: true,
  });
  const registeredDevice = await browser.newContext({
    viewport: { width: 320, height: 720 },
    isMobile: true,
    hasTouch: true,
  });
  const registered = await authedContext(users.bob.email, users.bob.password);
  const originalProfile = await trpcResult(await trpcQuery(registered, 'auth.getProfile'));
  const guestName = 'ОченьДлинноеИмяУчастникаБезПробелов123';

  const owner = await authedContext(users.alice.email, users.alice.password);
  let token: string | undefined;
  try {
    const create = await trpcMutation(owner, 'guest.createClaimSession', {
      receiptData: {
        merchantName: 'Чек со статусами',
        subtotal: 100000,
        total: 100000,
        currency: 'RUB',
        tax: 0,
        tip: 0,
      },
      items: [
        { name: 'Завтрак', quantity: 1, unitPrice: 40000, totalPrice: 40000 },
        { name: 'Суп', quantity: 1, unitPrice: 30000, totalPrice: 30000 },
        { name: 'Чай', quantity: 1, unitPrice: 30000, totalPrice: 30000 },
      ],
      guestCount: 2,
      joinCreator: true,
    });
    expect(create.ok(), await create.text()).toBe(true);
    const result = (await create.json()).result.data.json;
    token = String(result.shareToken);
    const initial = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    const guestPage = await guestDevice.newPage();
    await joinBrowserGuest(guestPage, token, guestName, 1);
    const registeredPage = await registeredDevice.newPage();
    await loginWithPasskey(registeredPage, users.bob.email);
    await joinBrowserGuest(registeredPage, token, users.bob.name, 2);
    const joined = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    expect(joined.people[1]).toMatchObject({ id: initial.people[1].id, name: guestName, isRegistered: false });
    expect(joined.people[2]).toMatchObject({ id: initial.people[2].id, name: users.bob.name, isRegistered: true });
    for (const [itemIndex, personId] of [
      [0, result.creator.personId],
      [1, initial.people[1].id],
    ] as const) {
      const assigned = await trpcMutation(owner, 'guest.setReceiptItemParts', {
        token,
        itemIndex,
        changes: [{ personId, parts: 1 }],
        requestKey: randomUUID(),
      });
      expect(assigned.ok(), await assigned.text()).toBe(true);
    }

    await loginWithPasskey(page, users.alice.email);
    await page.goto('/split/' + token + '/claim');
    await browserGuestIdentity(page, token);
    await ensureReceiptTab(page, 'items');
    const statuses = page.getByTestId('preview-person-badges-0');
    const amount = page.getByTestId('preview-person-amount-0');
    // The translation already includes parentheses: show exactly one (вы).
    const ownerLabel = page.getByTestId('preview-person-name-0');
    await expect(ownerLabel).toHaveText(result.creator.name + ' (вы)');
    await expect(ownerLabel).not.toContainText('((вы))');
    await expect(amount).toContainText('400,00', { timeout: 20_000 });
    await expect(page.getByTestId('preview-person-amount-1')).toContainText('300,00');
    await expect(page.getByTestId('unclaimed-total')).toContainText('300,00');
    for (const status of ['receipt-role-creator', 'receipt-role-payer', 'account-status-registered']) {
      await expect(statuses.getByTestId(status)).toBeVisible();
    }
    await expect(page.locator('[data-testid^="switch-person-"]')).toHaveCount(0);
    await expect(page.getByTestId('save-claims-btn')).toHaveCount(0);
    await expect(page.getByTestId('claim-item-0')).not.toHaveAttribute('role', 'button');
    await guestPage.bringToFront();
    await expect(guestPage.getByTestId('guest-display-name-1')).toHaveText(guestName + ' (вы)');
    await ensureReceiptTab(guestPage, 'items');
    await expect(guestPage.getByTestId('preview-person-name-1')).toHaveText(guestName + ' (вы)');
    await expect(guestPage.getByTestId('preview-person-name-0')).toHaveText(result.creator.name);
    await expectDishColors(page, 0, [0, 1, 2], 3);
    await expectDishColors(guestPage, 0, [1], 3);
    await registeredPage.bringToFront();
    await expect(registeredPage.getByTestId('guest-display-name-2')).toContainText('(вы)');
    await expectDishColors(registeredPage, 0, [2], 3);

    await page.addStyleTag({ content: 'html { font-size: 20px !important; }' });
    await guestPage.addStyleTag({ content: 'html { font-size: 20px !important; }' });
    for (const width of [320, 360, 393, 412, 430, 480, 600, 720]) {
      await page.setViewportSize({ width, height: 570 });
      await amount.scrollIntoViewIfNeeded();
      await expect(ownerLabel).toHaveText(result.creator.name + ' (вы)');
      await guestPage.setViewportSize({ width, height: 570 });
      for (const [viewer, index, name] of [
        [page, 0, result.creator.name],
        [guestPage, 1, guestName],
      ] as const) {
        await ensureReceiptTab(viewer, 'people');
        const label = viewer.getByTestId('guest-display-name-' + index);
        await expect(label).toHaveText(name + ' (вы)');
        await label.scrollIntoViewIfNeeded();
        const bounds = await label.boundingBox();
        expect(bounds && bounds.x >= -1 && bounds.x + bounds.width <= width + 1).toBeTruthy();
        await ensureReceiptTab(viewer, 'items');
        const preview = viewer.getByTestId('preview-person-name-' + index);
        await expect(preview).toHaveText(name + ' (вы)');
        const previewBounds = await preview.boundingBox();
        expect(
          previewBounds && previewBounds.x >= -1 && previewBounds.x + previewBounds.width <= width + 1,
        ).toBeTruthy();
        await fitsPhone(viewer);
      }
      await amount.scrollIntoViewIfNeeded();
      const badgeBox = await statuses.boundingBox();
      const moneyBox = await amount.boundingBox();
      expect(badgeBox && moneyBox).toBeTruthy();
      expect(badgeBox!.y + badgeBox!.height, 'Status overlaps amount at ' + width).toBeLessThanOrEqual(moneyBox!.y + 1);
      for (const rect of [badgeBox!, moneyBox!]) {
        expect(rect.x, 'Left clipping at ' + width).toBeGreaterThanOrEqual(-1);
        expect(rect.x + rect.width, 'Right clipping at ' + width).toBeLessThanOrEqual(width + 1);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width + 1);
    }
    // Issue #17: payer role is synchronized on two live devices.
    await ensureReceiptTab(page, 'people');
    await ensureReceiptTab(guestPage, 'people');
    await expect(guestPage.getByTestId('change-payer-panel')).toHaveCount(0);
    const beforeChange = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    const unauthorized = await trpcMutation(registered, 'guest.changePayer', {
      token,
      personId: initial.people[2].id,
      expectedRevision: null,
    });
    expect((await trpcError(unauthorized))?.data?.code).toBe('FORBIDDEN');
    await page.bringToFront();
    await page.getByTestId('change-payer-person').selectOption(initial.people[1].id);
    await page.getByTestId('change-payer-submit').click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Изменить плательщика' }).click();
    await expect(page.getByTestId('current-payer-name')).toContainText(guestName);
    await expect(guestPage.getByTestId('guest-color-person-1').getByTestId('receipt-role-payer')).toBeVisible({
      timeout: 25_000,
    });
    const changed = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    expect(changed.paidByIndex).toBe(1);
    expect(changed.assignments).toEqual(beforeChange.assignments);
    expect(changed.items).toEqual(beforeChange.items);
    expect(
      changed.people.map((p: { id: string; name: string; tipCents: number }) => [p.id, p.name, p.tipCents]),
    ).toEqual(
      beforeChange.people.map((p: { id: string; name: string; tipCents: number }) => [p.id, p.name, p.tipCents]),
    );
    expect(changed.receiptData.total).toBe(beforeChange.receiptData.total);
    const concurrent = await Promise.all(
      [initial.people[0].id, initial.people[2].id].map((personId) =>
        trpcMutation(owner, 'guest.changePayer', { token, personId, expectedRevision: changed.payerRevision }),
      ),
    );
    expect(concurrent.filter((response) => response.ok())).toHaveLength(1);
    const afterRace = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    if (afterRace.paidByIndex !== 2) {
      const setRegistered = await trpcMutation(owner, 'guest.changePayer', {
        token,
        personId: initial.people[2].id,
        expectedRevision: afterRace.payerRevision,
      });
      expect(setRegistered.ok(), await setRegistered.text()).toBe(true);
    }
    const finalClaim = await trpcMutation(owner, 'guest.setReceiptItemParts', {
      token,
      itemIndex: 2,
      changes: [{ personId: initial.people[2].id, parts: 1 }],
      requestKey: randomUUID(),
    });
    expect(finalClaim.ok(), await finalClaim.text()).toBe(true);
    await page.reload({ waitUntil: 'domcontentloaded' });
    // The temporary unjoined view has its own tabs and defaults to People.
    // Wait for the resumed personal view before selecting a tab on it.
    await expect(page.getByTestId('guest-display-name-0')).toHaveText(result.creator.name + ' (вы)', {
      timeout: 20_000,
    });
    await ensureReceiptTab(page, 'people');
    await expect(page.getByTestId('guest-display-name-0')).toBeVisible();
    await guestPage.reload({ waitUntil: 'domcontentloaded' });
    await expect(guestPage.getByTestId('guest-display-name-1')).toHaveText(guestName + ' (вы)', {
      timeout: 20_000,
    });
    await ensureReceiptTab(guestPage, 'items');
    await expect(guestPage.getByTestId('preview-person-name-1')).toHaveText(guestName + ' (вы)');
    const partialProfile = await trpcMutation(registered, 'auth.updateProfile', {
      sbpPhone: '+79005550001',
      sbpBankId: null,
    });
    expect(partialProfile.ok(), await partialProfile.text()).toBe(true);
    await ensureReceiptTab(page, 'items');
    await page.getByTestId('finalize-btn').click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Завершить', exact: true }).click();
    await expect(page.getByTestId('finalized-bill-total')).toBeVisible({ timeout: 20_000 });
    const savedAfterFinalize = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    const order = savedAfterFinalize.summary.map((entry: { personIndex: number }) => entry.personIndex) as number[];
    await registeredPage.reload({ waitUntil: 'domcontentloaded' });
    await expect(registeredPage.getByTestId('finalized-person-name-2')).toContainText('(вы)');
    await expectFinalCards(registeredPage, [2, ...order.filter((i) => i !== 2)], [2]);

    const forbidden = await trpcMutation(owner, 'guest.changePayer', {
      token,
      personId: initial.people[0].id,
      expectedRevision: savedAfterFinalize.payerRevision,
    });
    expect((await trpcError(forbidden))?.data?.code).toBe('BAD_REQUEST');
    for (const [viewer, index, name] of [
      [page, 0, result.creator.name],
      [guestPage, 1, guestName],
    ] as const) {
      await viewer.reload({ waitUntil: 'domcontentloaded' });
      await expect(viewer.getByTestId('finalized-person-name-' + index)).toHaveText(name + ' (вы)');
      await expectFinalCards(viewer, [index, ...order.filter((i) => i !== index)], index === 0 ? order : [index]);

      await expect(viewer.getByTestId('finalized-person-name-' + (index === 0 ? 1 : 0))).not.toContainText('(вы)');
      await viewer.addStyleTag({ content: 'html { font-size: 20px !important; }' });
      for (const width of [320, 360, 393, 412, 430, 480, 600, 720]) {
        await viewer.setViewportSize({ width, height: 570 });
        const label = viewer.getByTestId('finalized-person-name-' + index);
        await expect(label).toHaveText(name + ' (вы)');
        const bounds = await label.boundingBox();
        expect(bounds && bounds.x >= -1 && bounds.x + bounds.width <= width + 1).toBeTruthy();
        await fitsPhone(viewer);
      }
    }
    // Issue #19: separate public summary, anonymous and signed-in viewers.
    const screenshotReceipt = await trpcMutation(owner, 'guest.createClaimSession', {
      receiptData: { merchantName: 'Карточки итогов', subtotal: 88000, total: 88000, currency: 'RUB', tax: 0, tip: 0 },
      items: [
        { name: 'Чай', quantity: 1, unitPrice: 40000, totalPrice: 40000 },
        { name: 'Борщ', quantity: 1, unitPrice: 30000, totalPrice: 30000 },
        { name: 'Арбуз', quantity: 1, unitPrice: 18000, totalPrice: 18000 },
      ],
      guestCount: 2,
      joinCreator: true,
    });
    expect(screenshotReceipt.ok(), await screenshotReceipt.text()).toBe(true);
    const example = (await screenshotReceipt.json()).result.data.json;
    const sampleToken = String(example.shareToken);
    try {
      const sample = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token: sampleToken }));
      const identityPage = await guestDevice.newPage();
      const andreyIdentity = await joinBrowserGuest(identityPage, sampleToken, 'Андрей', 1);
      const andrey = { personId: sample.people[1].id as string, personToken: andreyIdentity.personToken };
      const extraDevice = await browser.newContext({
        viewport: { width: 320, height: 570 },
        isMobile: true,
        hasTouch: true,
      });
      try {
        await joinBrowserGuest(await extraDevice.newPage(), sampleToken, 'Гость 2', 2);
      } finally {
        await extraDevice.close();
      }
      for (let itemIndex = 0; itemIndex < 3; itemIndex++) {
        const changes = (itemIndex === 0 ? sample.people.slice(1, 2) : sample.people).map((p: { id: string }) => ({
          personId: p.id,
          parts: 1,
        }));
        const assign = await trpcMutation(owner, 'guest.setReceiptItemParts', {
          token: sampleToken,
          itemIndex,
          changes,
          requestKey: randomUUID(),
        });
        expect(assign.ok(), await assign.text()).toBe(true);
      }
      const tip = await guestBrowserMutation(identityPage, 'guest.setPersonalTip', {
        token: sampleToken,
        personId: andrey.personId,
        personToken: andrey.personToken,
        tipCents: 10000,
      });
      expect(tip.status).toBe(200);
      const ready = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token: sampleToken }));
      const finishExample = await trpcMutation(owner, 'guest.finalizeSession', {
        token: sampleToken,
        expectedRevision: ready.finalizationRevision,
      });
      expect(finishExample.ok(), await finishExample.text()).toBe(true);
      const savedExample = await trpcResult(await trpcQuery(owner, 'guest.getSplit', { token: sampleToken }));
      expect(savedExample.summary.map((person: { personIndex: number }) => person.personIndex)).toEqual([1, 0, 2]);
      expect(savedExample.summary.map((person: { total: number }) => person.total)).toEqual([66000, 16000, 16000]);
      expect(savedExample.organizerIndex).toBe(0);
      expect(savedExample.paidByIndex).toBe(0);
      const clean = await browser.newContext({ viewport: { width: 320, height: 570 }, isMobile: true, hasTouch: true });
      const publicPage = await clean.newPage();
      const signedPage = await page.context().newPage();
      try {
        await identityPage.bringToFront();
        await identityPage.reload({ waitUntil: 'domcontentloaded' });
        await expect(identityPage.getByTestId('finalized-person-name-1')).toHaveText('Андрей (вы)');
        const visualIdentity = async (card: ReturnType<typeof page.getByTestId>) =>
          card.evaluate((element) => ({
            border: (element.closest('[data-slot="card"]') as HTMLElement).style.borderLeftColor,
            avatar: (element.querySelector('[data-slot="avatar-fallback"]') as HTMLElement).style.backgroundColor,
          }));
        for (const viewer of [publicPage, signedPage]) {
          await viewer.bringToFront();
          await viewer.goto('/split/' + sampleToken, { waitUntil: 'domcontentloaded' });
          await expect(viewer.getByTestId('split-result-total')).toContainText('980,00');
          await expect(viewer.locator('[data-testid^="result-person-name-"]').first()).toHaveText('Андрей');
          await viewer.addStyleTag({ content: 'html { font-size: 20px !important; }' });
          for (const width of [320, 360, 393, 412, 430, 480, 600, 720]) {
            await viewer.setViewportSize({ width, height: 570 });
            for (const [index, amountText] of [
              [1, '660,00'],
              [0, '160,00'],
              [2, '160,00'],
            ] as const) {
              const card = viewer.getByTestId('result-person-layout-' + index);
              const badges = card.getByTestId('result-person-badges-' + index);
              const money = card.locator('[data-testid^="person-total-"]');
              const personalCard = identityPage.getByTestId('finalized-person-layout-' + index);
              // TASK-BILLOK-024: all viewer roles see the same sorted per-person dishes and original amounts.
              const resultCard = viewer.getByTestId('person-card-' + [1, 0, 2].indexOf(index));
              await expect(resultCard.getByTestId('result-dish-name')).toHaveText(
                index === 1 ? ['Арбуз', 'Борщ', 'Чай'] : ['Арбуз', 'Борщ'],
              );
              const rows = resultCard.getByTestId('result-dish-row');
              const amounts = index === 1 ? ['60,00', '100,00', '400,00'] : ['60,00', '100,00'];
              for (let dish = 0; dish < amounts.length; dish++) {
                await expect(rows.nth(dish).getByTestId('line-amount')).toContainText(amounts[dish]!);
              }
              const name = index === 0 ? example.creator.name : index === 1 ? 'Андрей' : 'Гость 2';
              await expect(card.getByTestId('result-person-name-' + index)).toHaveText(name);
              await expect(personalCard.getByTestId('finalized-person-name-' + index)).toHaveText(
                name + (index === 1 ? ' (вы)' : ''),
              );
              await expect(personalCard.getByTestId('finalized-person-total-' + index)).toContainText(amountText);
              const personalBadges = personalCard.getByTestId('finalized-person-badges-' + index);
              for (const badge of [
                'receipt-role-creator',
                'receipt-role-payer',
                'account-status-registered',
                'account-status-guest',
              ]) {
                await expect(personalBadges.getByTestId(badge)).toHaveCount(await badges.getByTestId(badge).count());
              }
              const publicColors = await visualIdentity(card);
              expect(publicColors.border).not.toBe('');
              expect(publicColors.avatar).not.toBe('');
              expect(publicColors).toEqual(await visualIdentity(personalCard));
              await expect(money).toContainText(amountText);
              if (index === 0) {
                await expect(badges.getByTestId('receipt-role-creator')).toContainText('Автор чека');
                await expect(badges.getByTestId('receipt-role-payer')).toBeVisible();
                await expect(badges.getByTestId('account-status-registered')).toBeVisible();
              } else {
                await expect(badges.getByTestId('account-status-guest')).toBeVisible();
                for (const badge of ['receipt-role-creator', 'receipt-role-payer', 'account-status-registered']) {
                  await expect(badges.getByTestId(badge)).toHaveCount(0);
                }
              }
              const bounds = await card.boundingBox();
              const b = await badges.boundingBox(),
                m = await money.boundingBox();
              expect(bounds && b && m).toBeTruthy();
              expect(b!.y + b!.height).toBeLessThanOrEqual(m!.y + 1);
              for (const rect of [b!, m!]) {
                expect(rect.x).toBeGreaterThanOrEqual(bounds!.x - 1);
                expect(rect.x + rect.width).toBeLessThanOrEqual(bounds!.x + bounds!.width + 1);
              }
              await fitsPhone(viewer);
            }
          }
        }
        await signedPage.reload({ waitUntil: 'domcontentloaded' });
        await expect(signedPage.getByTestId('person-card-0').getByTestId('result-dish-name')).toHaveText([
          'Арбуз',
          'Борщ',
          'Чай',
        ]);
        const afterSortedView = await trpcResult(await trpcQuery(owner, 'guest.getSplit', { token: sampleToken }));
        expect(afterSortedView.items).toEqual(savedExample.items);
        expect(afterSortedView.assignments).toEqual(savedExample.assignments);
        expect(afterSortedView.summary).toEqual(savedExample.summary);
        // Different author and payer, with the earlier long guest name.
        await publicPage.bringToFront();
        await publicPage.goto('/split/' + token, { waitUntil: 'domcontentloaded' });
        await expect(publicPage.getByTestId('split-result')).toBeVisible();
        for (const index of [0, 1, 2]) {
          const card = publicPage.getByTestId('result-person-layout-' + index);
          const personalCard = guestPage.getByTestId('finalized-person-layout-' + index);
          const badges = card.getByTestId('result-person-badges-' + index);
          await expect(badges.getByTestId('receipt-role-creator')).toHaveCount(index === 0 ? 1 : 0);
          await expect(badges.getByTestId('receipt-role-payer')).toHaveCount(index === 2 ? 1 : 0);
          await expect(badges.getByTestId('account-status-registered')).toHaveCount(index === 1 ? 0 : 1);
          await expect(card.getByTestId('result-person-name-' + index)).toHaveText(
            savedAfterFinalize.people[index].name,
          );
          expect(await visualIdentity(card)).toEqual(await visualIdentity(personalCard));
        }
      } finally {
        await signedPage.close();
        await clean.close();
        await identityPage.close();
      }
    } finally {
      await trpcMutation(owner, 'guest.expireSession', { token: sampleToken }).catch(() => undefined);
    }
    await expect(guestPage.getByTestId('guest-sbp-not-configured')).toBeVisible();
    await registeredPage.goto('/split/' + token + '/claim');
    const profileLink = registeredPage.getByTestId('guest-payer-sbp-profile-link');
    await expect(profileLink).toHaveText('Заполнить реквизиты в профиле');
    await expect(registeredPage.getByTestId('guest-payer-sbp-phone')).toHaveCount(0);
    await expect(profileLink).toHaveAttribute('href', /\/settings#sbp-phone$/);
    await profileLink.click();
    await expect(registeredPage.getByTestId('sbp-phone-input')).toHaveValue('+79005550001');
    const completeProfile = await trpcMutation(registered, 'auth.updateProfile', {
      sbpPhone: '+79005550002',
      sbpBankId: 'tbank',
    });
    expect(completeProfile.ok(), await completeProfile.text()).toBe(true);
    await registeredPage.goBack({ waitUntil: 'domcontentloaded' });
    await expect(profileLink).toHaveText('Изменить реквизиты');
    await expect(registeredPage.getByTestId('guest-payer-profile-phone')).toHaveText('+79005550002');
    await expect(registeredPage.getByTestId('guest-payer-profile-bank').locator('img')).toHaveAttribute(
      'src',
      '/banks/tbank.svg',
    );
    await guestPage.reload({ waitUntil: 'domcontentloaded' });
    await expect(guestPage.getByTestId('guest-sbp-reimbursement-phone')).toBeVisible();
    const afterProfile = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
    expect(afterProfile.summary).toEqual(savedAfterFinalize.summary);
    expect(JSON.stringify(afterProfile)).not.toContain('+79005550002');
    expect(afterProfile.people.map((p: { name: string }) => p.name)).toEqual(
      savedAfterFinalize.people.map((p: { name: string }) => p.name),
    );
  } finally {
    if (token) await trpcMutation(owner, 'guest.expireSession', { token }).catch(() => undefined);
    await trpcMutation(registered, 'auth.updateProfile', {
      sbpPhone: originalProfile.sbpPhone,
      sbpBankId: originalProfile.sbpBankId,
    }).catch(() => undefined);
    await registered.dispose();
    await guestDevice.close();
    await registeredDevice.close();
    await owner.dispose();
  }
});

// Issue 19.14–16: keep the integration scenario inside this file because
// disposable Passkey credentials are strictly allocated per existing spec.
test.describe('Issue 19 groups — real Passkey and mobile integration', () => {
  test.use({ viewport: { width: 320, height: 760 }, isMobile: true, hasTouch: true });

  test('Issue #19 14–16: two group subtabs, authorized renaming and grouped totals', async ({ page, browser }) => {
    test.setTimeout(225_000);
    const owner = await authedContext(users.alice.email, users.alice.password);
    const guestDevice = await browser.newContext({
      viewport: { width: 320, height: 760 },
      isMobile: true,
      hasTouch: true,
    });
    let token: string | null = null;
    try {
      const response = await trpcMutation(owner, 'guest.createClaimSession', {
        receiptData: {
          merchantName: 'Группы и итог',
          subtotal: 100000,
          total: 100000,
          tax: 0,
          tip: 0,
          currency: 'RUB',
        },
        items: [
          { name: 'Чай', quantity: 1, unitPrice: 10000, totalPrice: 10000 },
          { name: 'Салат', quantity: 1, unitPrice: 40000, totalPrice: 40000 },
          { name: 'Арбуз', quantity: 1, unitPrice: 50000, totalPrice: 50000 },
        ],
        people: ['Андрей', 'Гость 2', 'Гость 3', 'Гость 4'],
        creatorName: 'Илья',
        paidByName: 'Илья',
        joinCreator: true,
      });
      expect(response.ok(), await response.text()).toBe(true);
      const created = (await response.json()).result.data.json as {
        shareToken: string;
        creator: { personId: string; personToken: string; name: string };
      };
      token = created.shareToken;
      const initial = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
      const index = (name: string) =>
        (initial.people as { id: string; name: string }[]).findIndex((p) => p.name === name);
      const id = (name: string) => (initial.people as { id: string; name: string }[])[index(name)]!.id;
      const andrey = id('Андрей'),
        guest2 = id('Гость 2'),
        guest3 = id('Гость 3'),
        guest4 = id('Гость 4');
      const authorIndex = index('Илья');
      await loginWithPasskey(page, users.alice.email);
      await page.goto('/split/' + token + '/claim', { waitUntil: 'domcontentloaded' });
      await browserGuestIdentity(page, token);
      await expect(page.getByTestId('claim-tab-people')).toBeVisible({ timeout: 20_000 });
      await page.getByTestId('claim-tab-people').click();
      const editor = page.getByTestId('receipt-payment-groups-editor');
      await expect(editor.getByTestId('people-subtab-all')).toHaveAttribute('aria-selected', 'true');
      const allCards = editor.getByTestId('people-subpanel-all').locator('[data-testid^="guest-color-person-"]');
      await expect(allCards).toHaveCount(5);
      await expect(allCards.first()).toHaveAttribute('data-testid', 'guest-color-person-' + authorIndex);
      await expect(editor.locator('[data-testid^="preview-group-"]')).toHaveCount(0);
      // Create the first group using exactly the visible '+ Группа' UI.
      await editor.getByTestId('people-subtab-create').click();
      await editor.getByTestId('payment-group-leader-select').selectOption(andrey);
      await editor
        .getByTestId('payment-group-member-' + guest2)
        .locator('input')
        .check();
      await editor.getByTestId('payment-group-create').click();
      await expect(editor.getByTestId('people-subtab-group-0')).toHaveAttribute('aria-selected', 'true', {
        timeout: 20_000,
      });
      await expect(editor.getByTestId('payment-group-person-' + andrey)).toBeVisible();
      await expect(editor.getByTestId('payment-group-person-' + guest2)).toBeVisible();
      await expect(editor.getByTestId('payment-group-person-' + guest3)).toHaveCount(0);
      // Creating a second group doesn't change the first.
      await editor.getByTestId('people-subtab-create').click();
      await editor.getByTestId('payment-group-leader-select').selectOption(guest3);
      await editor
        .getByTestId('payment-group-member-' + guest4)
        .locator('input')
        .check();
      await editor.getByTestId('payment-group-create').click();
      await expect(editor.getByTestId('people-subtab-group-1')).toHaveAttribute('aria-selected', 'true', {
        timeout: 20_000,
      });
      await expect(editor.getByTestId('receipt-payment-group-1')).toContainText('Гость 3');
      await expect(editor.getByTestId('receipt-payment-group-1')).toContainText('Гость 4');
      await editor.getByTestId('people-subtab-group-0').click();
      await expect(editor.getByTestId('receipt-payment-group-0')).toBeVisible();
      await expect(editor.getByTestId('receipt-payment-group-1')).toBeHidden();
      await editor.getByTestId('people-subtab-all').click();
      await expect(allCards).toHaveCount(5);
      await expect(allCards.first()).toHaveAttribute('data-testid', 'guest-color-person-' + authorIndex);
      await expect(editor.getByTestId('people-subtab-create')).toHaveCount(0);
      expect(await editor.getByTestId('people-subpanel-all').getByText('Группа 1').count()).toBe(0);
      const groupState = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
      expect(groupState.people.find((p: { id: string }) => p.id === guest2).paymentGroupRepresentativeId).toBe(andrey);
      expect(groupState.people.find((p: { id: string }) => p.id === guest4).paymentGroupRepresentativeId).toBe(guest3);
      // Representative receives no group-administration controls, but can edit
      // only the display name of their own group member.
      const guestPage = await guestDevice.newPage();
      const representative = await joinBrowserGuest(guestPage, token, 'Андрей');
      await guestPage.getByTestId('claim-tab-people').click();
      const memberEditor = guestPage.getByTestId('receipt-payment-groups-editor');
      await expect(memberEditor.getByTestId('people-subtab-create')).toHaveCount(0);
      await memberEditor.getByTestId('people-subtab-group-0').click();
      await memberEditor.getByTestId('group-edit-person-' + guest2).click();
      await memberEditor.getByTestId('group-edit-name-input-' + guest2).fill('Мария');
      await memberEditor.getByTestId('group-edit-name-input-' + guest2).press('Enter');
      await expect(memberEditor.getByTestId('payment-group-person-' + guest2)).toContainText('Мария', {
        timeout: 20_000,
      });
      await memberEditor.getByTestId('people-subtab-group-1').click();
      await expect(memberEditor.getByTestId('group-edit-person-' + guest3)).toHaveCount(0);
      await expect(memberEditor.getByTestId('group-edit-person-' + guest4)).toHaveCount(0);
      const forbidden = await guestBrowserMutation(guestPage, 'guest.editPersonName', {
        token,
        personToken: representative.personToken,
        targetId: guest4,
        newName: 'Чужой',
      });
      expect(forbidden.status).toBe(403);
      expect(forbidden.body.error.json.data.code).toBe('FORBIDDEN');
      await expect
        .poll(
          async () => {
            const state = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
            return state.people.find((p: { id: string }) => p.id === guest2)?.name;
          },
          { timeout: 20_000 },
        )
        .toBe('Мария');
      await page.bringToFront();
      // Current group's leader may change without losing the selected tab.
      await editor.getByTestId('people-subtab-group-0').click();
      await editor.getByTestId('payment-group-leader-' + guest2).click();
      await expect(editor.getByTestId('people-subtab-group-0')).toHaveAttribute('aria-selected', 'true', {
        timeout: 20_000,
      });
      const firstRow = editor
        .getByTestId('receipt-payment-group-0')
        .locator('[data-testid^="payment-group-person-"]')
        .first();
      await expect(firstRow).toHaveAttribute('data-testid', 'payment-group-person-' + guest2);
      await editor.getByTestId('people-subtab-all').click();
      await expect(allCards.first()).toHaveAttribute('data-testid', 'guest-color-person-' + authorIndex);
      // Allocate five fixed portions, without modifying original diner identity.
      for (let itemIndex = 0; itemIndex < 3; itemIndex++) {
        const save = await trpcMutation(owner, 'guest.setReceiptItemParts', {
          token,
          itemIndex,
          changes: initial.people.map((p: { id: string }) => ({ personId: p.id, parts: 1 })),
          requestKey: randomUUID(),
        });
        expect(save.ok(), await save.text()).toBe(true);
      }
      await page.getByTestId('claim-tab-items').click();
      await expect(page.locator('[data-testid^="preview-group-"]')).toHaveCount(2, { timeout: 20_000 });
      await expect(page.getByTestId('person-total-' + authorIndex)).toBeVisible();
      await expect(page.locator('[data-testid^="person-total-"]').first()).toHaveAttribute(
        'data-testid',
        'person-total-' + authorIndex,
      );
      const actual = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
      expect(actual.assignments.find((a: { itemIndex: number }) => a.itemIndex === 0)?.personIndices).toHaveLength(5);
      expect(actual.people.map((p: { id: string }) => p.id)).toEqual(initial.people.map((p: { id: string }) => p.id));
      await page.addStyleTag({ content: 'html {font-size:20px !important}' });
      for (const width of [320, 360, 393, 412, 430, 480, 600, 720]) {
        await page.setViewportSize({ width, height: 760 });
        await expect(page.locator('[data-testid^="preview-group-"]')).toHaveCount(2);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width + 1);
      }
      await page.getByTestId('claim-tab-people').click();
      await expect(editor.getByTestId('people-subtab-all')).toBeVisible();
      // Keyboard navigation: right arrow selects the first real group tab.
      await editor.getByTestId('people-subtab-all').focus();
      await editor.getByTestId('people-subtab-all').press('ArrowRight');
      await expect(editor.getByTestId('people-subtab-group-0')).toHaveAttribute('aria-selected', 'true');
      await editor.getByTestId('people-subtab-all').click();
      for (const width of [320, 360, 393, 412, 430, 480, 600, 720]) {
        await page.setViewportSize({ width, height: 760 });
        const bounds = await editor.getByTestId('people-subtabs').boundingBox();
        expect(bounds && bounds.x >= -1 && bounds.x + bounds.width <= width + 1).toBeTruthy();
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width + 1);
      }
      // The same group presentation applies after finalization. Never produce
      // a new group debtor as an extra personal financial row.
      const confirmed = await trpcMutation(owner, 'guest.confirmSessionParts', { token });
      expect(confirmed.ok(), await confirmed.text()).toBe(true);
      const finished = await trpcMutation(owner, 'guest.finalizeSession', { token });
      expect(finished.ok(), await finished.text()).toBe(true);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(page.locator('[data-testid^="finalized-group-"]')).toHaveCount(2, { timeout: 20_000 });
      await expect(page.locator('[data-testid^="finalized-person-card-"]').first()).toHaveAttribute(
        'data-testid',
        'finalized-person-card-' + authorIndex,
      );
      const finalData = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
      expect(finalData.status).toBe('FINALIZED');
      expect(finalData.summary.reduce((sum: number, row: { total: number }) => sum + row.total, 0)).toBe(100000);
      expect(finalData.summary).toHaveLength(5);
      for (const width of [320, 360, 393, 412, 430, 480, 600, 720]) {
        await page.setViewportSize({ width, height: 760 });
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width + 1);
      }
      const summaryPage = await guestDevice.newPage();
      await summaryPage.goto('/split/' + token, { waitUntil: 'domcontentloaded' });
      await expect(summaryPage.locator('[data-testid^="person-card-"]')).toHaveCount(5);
      for (let cardIndex = 0; cardIndex < 5; cardIndex++) {
        const card = summaryPage.getByTestId('person-card-' + cardIndex);
        await expect(card.getByTestId('result-dish-name')).toHaveText(['Арбуз', 'Салат', 'Чай']);
        await expect(card.getByTestId('person-total-' + cardIndex)).toContainText('200,00');
      }
      await summaryPage.close();
      const afterSortedView = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
      expect(afterSortedView.items).toEqual(finalData.items);
      expect(afterSortedView.assignments).toEqual(finalData.assignments);
      expect(afterSortedView.summary).toEqual(finalData.summary);
    } finally {
      if (token) await trpcMutation(owner, 'guest.expireSession', { token }).catch(() => undefined);
      await guestDevice.close();
      await owner.dispose();
    }
  });
});

// Issue 19.17: payer names and member descriptions are separate rows.
test.describe('Issue 19.17: payer reimbursements layout', () => {
  test.use({ viewport: { width: 320, height: 760 }, isMobile: true, hasTouch: true });
  test('two grouped payments plus a solo guest retain exact amounts and readable labels', async ({ page }) => {
    test.setTimeout(150_000);
    const owner = await authedContext(users.alice.email, users.alice.password);
    let token: string | null = null;
    try {
      const response = await trpcMutation(owner, 'guest.createClaimSession', {
        receiptData: { merchantName: 'Ужин', subtotal: 180000, total: 180000, tax: 0, tip: 0, currency: 'RUB' },
        items: [{ name: 'Ужин на всех', quantity: 1, unitPrice: 180000, totalPrice: 180000 }],
        people: ['Андрей', 'Гость 2', 'Гость 3', 'Гость 4', 'Гость 5'],
        creatorName: 'Илья',
        paidByName: 'Илья',
        joinCreator: true,
      });
      expect(response.ok(), await response.text()).toBe(true);
      const created = (await response.json()).result.data.json as {
        shareToken: string;
        creator: { personId: string; personToken: string; name: string };
      };
      token = created.shareToken;
      const before = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
      const people = before.people as { id: string; name: string }[];
      const index = (name: string) => people.findIndex((p) => p.name === name);
      const id = (name: string) => {
        const n = index(name);
        expect(n).toBeGreaterThanOrEqual(0);
        return people[n]!.id;
      };
      const andrey = id('Андрей'),
        g2 = id('Гость 2'),
        g3 = id('Гость 3'),
        g4 = id('Гость 4');
      id('Гость 5');
      const groups = await trpcMutation(owner, 'guest.setPaymentGroups', {
        token,
        groups: [
          { representativeId: andrey, memberIds: [andrey, g2] },
          { representativeId: g3, memberIds: [g3, g4] },
        ],
      });
      expect(groups.ok(), await groups.text()).toBe(true);
      const portion = await trpcMutation(owner, 'guest.setReceiptItemParts', {
        token,
        itemIndex: 0,
        requestKey: randomUUID(),
        changes: people.map((p) => ({
          personId: p.id,
          parts: [andrey, g2].includes(p.id) ? 4 : 1,
        })),
      });
      expect(portion.ok(), await portion.text()).toBe(true);
      const confirm = await trpcMutation(owner, 'guest.confirmSessionParts', { token });
      expect(confirm.ok(), await confirm.text()).toBe(true);
      const finish = await trpcMutation(owner, 'guest.finalizeSession', { token });
      expect(finish.ok(), await finish.text()).toBe(true);
      const saved = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }));
      expect(saved.summary).toHaveLength(6);
      expect(saved.summary.reduce((sum: number, x: { total: number }) => sum + x.total, 0)).toBe(180000);
      await loginWithPasskey(page, users.alice.email);
      await page.goto('/split/' + token + '/claim', { waitUntil: 'domcontentloaded' });
      await browserGuestIdentity(page, token);
      const card = page.getByTestId('guest-payer-reimbursements');
      await expect(card).toBeVisible({ timeout: 20000 });
      await expect(card.locator('[data-testid^="guest-payer-reimbursement-row-"]')).toHaveCount(3);
      for (const [who, amount, members] of [
        ['Андрей', '1 200,00', 'Участники: Андрей, Гость 2'],
        ['Гость 3', '300,00', 'Участники: Гость 3, Гость 4'],
        ['Гость 5', '150,00', null],
      ] as const) {
        const i = index(who);
        await expect(card.getByTestId('guest-payer-reimbursement-name-' + i)).toHaveText(who);
        await expect(card.getByTestId('guest-payer-reimbursement-' + i)).toContainText(amount);
        const detail = card.getByTestId('guest-payer-group-members-' + i);
        if (members) await expect(detail).toHaveText(members);
        else await expect(detail).toHaveCount(0);
      }
      await expect(card.getByTestId('guest-payer-own-share')).toContainText('150,00');
      await expect(card.getByTestId('guest-payer-reimbursement-total')).toContainText('1 650,00');
      await page.addStyleTag({ content: 'html {font-size:20px !important}' });
      const check = async (width: number, short: boolean) => {
        await page.setViewportSize({ width, height: 760 });
        const geometry = await card.evaluate(
          (root, indices) => {
            const rect = (el: Element) => el.getBoundingClientRect();
            return {
              scrollWidth: document.documentElement.scrollWidth,
              rows: indices.map((i) => {
                const name = root.querySelector('[data-testid="guest-payer-reimbursement-name-' + i + '"]')!;
                const amount = root.querySelector('[data-testid="guest-payer-reimbursement-' + i + '"]')!;
                const detail = root.querySelector('[data-testid="guest-payer-group-members-' + i + '"]');
                const range = document.createRange();
                range.selectNodeContents(name);
                return {
                  name: rect(name).toJSON(),
                  amount: rect(amount).toJSON(),
                  detail: detail ? rect(detail).toJSON() : null,
                  nameLines: [...range.getClientRects()].filter((r) => r.width > 0).length,
                };
              }),
            };
          },
          [index('Андрей'), index('Гость 3'), index('Гость 5')],
        );
        expect(geometry.scrollWidth, 'document overflow at ' + width).toBeLessThanOrEqual(width + 1);
        for (const row of geometry.rows) {
          expect(row.name.left).toBeGreaterThanOrEqual(-1);
          expect(row.amount.right).toBeLessThanOrEqual(width + 1);
          expect(
            row.name.right <= row.amount.left + 1 || row.amount.top >= row.name.bottom - 1,
            'text overlap at ' + width,
          ).toBeTruthy();
          if (row.detail) {
            expect(row.detail.top).toBeGreaterThanOrEqual(Math.max(row.name.bottom, row.amount.bottom) - 2);
            expect(row.detail.right).toBeLessThanOrEqual(width + 1);
          }
          if (short) expect(row.nameLines, 'short name split at ' + width).toBe(1);
        }
      };
      for (const width of [320, 360, 393, 412, 430, 480, 600, 720]) await check(width, true);
      // Visual-only stress, not changing account or financial records.
      await card.getByTestId('guest-payer-reimbursement-name-' + index('Гость 5')).evaluate((el) => {
        el.textContent = 'АлександрИвановичДлиннофамильныйГость';
      });
      await card.getByTestId('guest-payer-group-members-' + index('Андрей')).evaluate((el) => {
        el.textContent = 'Участники: Александр Иванович Длиннофамильный, Гость ВеликолепнаяФамилияБезПробелов';
      });
      await card.getByTestId('guest-payer-reimbursement-' + index('Гость 5')).evaluate((el) => {
        el.textContent = '12 345 678,90 ₽';
      });
      for (const width of [320, 360, 393, 412, 430, 480, 600, 720]) await check(width, false);
      expect((await trpcResult(await trpcQuery(owner, 'guest.getSession', { token }))).summary).toEqual(saved.summary);

      // More than two groups must keep three distinct reimbursement rows.
      const moreResponse = await trpcMutation(owner, 'guest.createClaimSession', {
        receiptData: { merchantName: 'Три группы', subtotal: 70000, total: 70000, tax: 0, tip: 0, currency: 'RUB' },
        items: [{ name: 'Общий счёт', quantity: 1, unitPrice: 70000, totalPrice: 70000 }],
        people: ['Антон', 'Анна', 'Борис', 'Белла', 'Василий', 'Вера'],
        creatorName: 'Илья',
        paidByName: 'Илья',
        joinCreator: true,
      });
      expect(moreResponse.ok(), await moreResponse.text()).toBe(true);
      const more = (await moreResponse.json()).result.data.json as {
        shareToken: string;
        creator: { personId: string; personToken: string; name: string };
      };
      const moreToken = more.shareToken;
      const moreInitial = await trpcResult(await trpcQuery(owner, 'guest.getSession', { token: moreToken }));
      const morePeople = moreInitial.people as { id: string; name: string }[];
      const moreId = (name: string) => morePeople.find((p) => p.name === name)!.id;
      const groupSets = [
        ['Антон', 'Анна'],
        ['Борис', 'Белла'],
        ['Василий', 'Вера'],
      ];
      const moreGroups = await trpcMutation(owner, 'guest.setPaymentGroups', {
        token: moreToken,
        groups: groupSets.map(([head, member]) => ({
          representativeId: moreId(head!),
          memberIds: [moreId(head!), moreId(member!)],
        })),
      });
      expect(moreGroups.ok(), await moreGroups.text()).toBe(true);
      const moreParts = await trpcMutation(owner, 'guest.setReceiptItemParts', {
        token: moreToken,
        itemIndex: 0,
        requestKey: randomUUID(),
        changes: morePeople.map((p) => ({ personId: p.id, parts: 1 })),
      });
      expect(moreParts.ok(), await moreParts.text()).toBe(true);
      const moreConfirm = await trpcMutation(owner, 'guest.confirmSessionParts', { token: moreToken });
      expect(moreConfirm.ok(), await moreConfirm.text()).toBe(true);
      const moreFinalize = await trpcMutation(owner, 'guest.finalizeSession', { token: moreToken });
      expect(moreFinalize.ok(), await moreFinalize.text()).toBe(true);
      token = moreToken;
      await page.goto('/split/' + moreToken + '/claim', { waitUntil: 'domcontentloaded' });
      await browserGuestIdentity(page, moreToken);
      const moreCard = page.getByTestId('guest-payer-reimbursements');
      await expect(moreCard).toBeVisible({ timeout: 20000 });
      await expect(moreCard.locator('[data-testid^="guest-payer-reimbursement-row-"]')).toHaveCount(3);
      for (const [head, member] of groupSets) {
        const personIndex = morePeople.findIndex((p) => p.name === head);
        await expect(moreCard.getByTestId('guest-payer-reimbursement-name-' + personIndex)).toHaveText(head!);
        await expect(moreCard.getByTestId('guest-payer-reimbursement-' + personIndex)).toContainText('200,00');
        await expect(moreCard.getByTestId('guest-payer-group-members-' + personIndex)).toContainText(
          head + ', ' + member,
        );
      }
      await expect(moreCard.getByTestId('guest-payer-own-share')).toContainText('100,00');
      await expect(moreCard.getByTestId('guest-payer-reimbursement-total')).toContainText('600,00');
      for (const width of [320, 360, 393, 412, 430, 480, 600, 720]) {
        await page.setViewportSize({ width, height: 760 });
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width + 1);
      }
    } finally {
      if (token) await trpcMutation(owner, 'guest.expireSession', { token }).catch(() => undefined);
      await owner.dispose();
    }
  });
});
