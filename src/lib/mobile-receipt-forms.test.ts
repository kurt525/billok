import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const receiptViews = ['src/components/receipts/item-assignment.tsx', 'src/app/split/page.tsx'];

const read = (path: string) => readFileSync(resolve(process.cwd(), path), 'utf8');

describe('Mobile receipt item forms, guest and group', () => {
  for (const path of receiptViews) {
    it(path + ': stacks item inputs at phone width and keeps save/cancel reachable', () => {
      const source = read(path);
      expect(source).toContain('grid min-w-0 grid-cols-2 gap-2');
      expect(source).toContain('inputMode="numeric"');
      expect(source).toContain('inputMode="decimal"');
      expect(source).toContain('min-h-11');
      if (path.endsWith('/split/page.tsx')) {
        expect(source).toContain('parseReceiptQuantity(draft.quantity)');
      } else {
        expect(source).toContain('parseReceiptQuantity(newItem.quantity)');
        expect(source).toContain('parseReceiptQuantity(editValues.quantity)');
      }
      expect(source).not.toContain('parseInt(newItem.quantity) || 1');
      expect(source).not.toContain('parseInt(editValues.quantity)');
    });

    it(path + ': has touch-size item actions, participant chips and split controls', () => {
      const source = read(path);
      if (path.endsWith('/split/page.tsx')) {
        // Creation now contains dish rows; participant chips live in the
        // claim page after creation, not in an obsolete second creation mode.
        expect(source).toContain('data-testid="receipt-items-list"');
        expect(source).toContain("data-testid={'receipt-item-name-' + index}");
        expect(source).toContain('[overflow-wrap:anywhere] font-medium');
        expect(source).toContain('guest-split-submit-');
        expect(source).toContain('min-h-11');
      } else {
        expect(source).toContain('flex size-11 shrink-0 items-center justify-center rounded-lg');
        expect(source).toContain('<ReceiptItemAllocations');
        const shared = read('src/components/guest-item-allocations.tsx');
        expect(shared).toContain('receiptParticipantChipClass');
        expect(shared).toContain('h-11 w-24 min-w-0 shrink-0 text-base');
        const chip = read('src/components/receipts/participant-chip.tsx');
        expect(chip).toContain('min-h-11 min-w-0 max-w-full items-center');
        expect(source).toContain('aria-expanded={partsOpen}');
        expect(source).toContain('h-11 w-24 min-w-0 text-base');
        expect(source).toContain('className="min-h-11"');
        expect(source).toContain('h-11 w-20 text-base');
        expect(source).toContain('flex flex-wrap items-center gap-2');
        expect(source).toContain('min-w-0 break-words font-medium');
      }
    });
  }
});

describe('Phone input and minimum touch targets for all group expense modes', () => {
  it('percentage and share fields use Russian-friendly keyboards and touch-size inputs', () => {
    const pct = read('src/components/expenses/percentage-split.tsx');
    expect(pct).toContain('parseRussianPercentage');
    expect(pct).toContain('inputMode="decimal"');
    expect(pct).toContain('h-11 w-24');
    expect(pct).not.toContain('parseFloat(percentages[');

    const shares = read('src/components/expenses/shares-split.tsx');
    expect(shares).toContain('inputMode="numeric"');
    expect(shares).toContain('h-11 w-20');
  });

  it('currency and payer selectors are at least 44px tall on create and edit forms', () => {
    for (const file of [
      'src/app/(app)/groups/[groupId]/expenses/new/page.tsx',
      'src/app/(app)/groups/[groupId]/expenses/[expenseId]/edit/page.tsx',
    ]) {
      const ui = read(file);
      expect(ui).not.toContain('flex h-9 w-full rounded-md border');
      expect(ui).toContain('flex h-11 min-w-0 w-full rounded-md border');
      expect(ui).toContain('inputMode="decimal"');
    }
  });
});

describe('Expense split modes at narrow Android widths', () => {
  it('keeps all four participant rows and their amount fields in the mobile column', () => {
    for (const component of ['equal-split', 'exact-split', 'percentage-split', 'shares-split']) {
      const ui = read('src/components/expenses/' + component + '.tsx');
      expect(ui, component).toContain('data-testid="split-member-row"');
      expect(ui, component).toContain('min-w-0');
      expect(ui, component).toContain('break-words');
    }
    for (const component of ['exact-split', 'percentage-split', 'shares-split']) {
      const ui = read('src/components/expenses/' + component + '.tsx');
      expect(ui, component).toContain('flex-col gap-2 rounded-md border p-3 sm:flex-row');
    }
  });

  it('makes split mode selectors and save actions touch-size', () => {
    for (const path of [
      'src/app/(app)/groups/[groupId]/expenses/new/page.tsx',
      'src/app/(app)/groups/[groupId]/expenses/[expenseId]/edit/page.tsx',
    ]) {
      const ui = read(path);
      expect(ui).toContain('expense-split-mode-');
      expect(ui).toContain('min-h-11 min-w-0 rounded-md border');
      expect(ui).toContain('className="min-h-11 w-full text-base"');
    }
  });
});

describe('Guest participant name inputs stay within 40 characters', () => {
  it('limits creator-provided names, join name, guest self-rename and organizer correction in all forms', () => {
    const create = read('src/app/split/page.tsx');
    const claim = read('src/app/split/[token]/claim/page.tsx');
    // Creation now chooses an initial number of slots, not any guest names.
    // Full 40-character name validation lives in the subsequent claim form.
    expect(create).toContain('data-testid="guest-count-input"');
    expect(create).not.toContain('person-input-');
    // 3.6.2 adds a separate no-guest-token rename form for the bill creator.
    expect(claim.match(/maxLength=\{MAX_GUEST_NAME_LENGTH\}/g)).toHaveLength(3);
    expect(claim).toContain("data-testid={'creator-edit-name-input-' + idx}");
    expect(create).toContain('const [guestCount, setGuestCount] = useState(2)');
    expect(claim).toContain("import { MAX_GUEST_NAME_LENGTH } from '@/lib/guest-name-limit'");
  });
});

describe('Long participant names on mobile guest receipts', () => {
  it('keeps 40-character guest names and total amounts inside the screen', () => {
    const split = read('src/app/split/page.tsx');
    const claim = read('src/app/split/[token]/claim/page.tsx');
    const result = read('src/app/split/[token]/page.tsx');
    expect(split).toContain('min-w-0 font-semibold [overflow-wrap:anywhere]');
    expect(result).toContain('min-w-0 font-semibold [overflow-wrap:anywhere]');
    expect(claim).toContain('min-w-0 flex-wrap items-center gap-2 rounded-lg');
    expect(claim).toContain('min-w-0 font-medium [overflow-wrap:anywhere]');
    expect(claim).toContain('max-w-full items-center gap-2 rounded-2xl');
    expect(claim).toContain('h-11 min-w-[7rem] flex-1 text-base');
    expect(claim).toContain('size-11 shrink-0 p-0');
  });

  it('does not request full browser autofill identity for editable profile display name', () => {
    const profile = read('src/app/(app)/settings/page.tsx');
    expect(profile).not.toContain('autoComplete="name"');
    expect(profile).toContain('autoComplete="off"');
  });
});

describe('Issue 3.8.4: creator personal-link rotation at narrow mobile widths', () => {
  it('requires explicit confirmation, keeps touch targets, and shows only the current link', () => {
    const claim = read('src/app/split/[token]/claim/page.tsx');
    const api = read('src/server/trpc/routers/guest.ts');
    expect(claim).toContain("data-testid={'creator-guest-link-rotate-' + idx}");
    expect(claim).toContain("data-testid={'creator-guest-link-rotate-confirm-' + idx}");
    expect(claim).toContain("data-testid={'creator-guest-link-rotate-cancel-' + idx}");
    expect(claim).toContain("data-testid={'creator-guest-link-event-' + idx}");
    expect(claim).toContain("data-testid={'creator-guest-link-copy-' + idx}");
    expect(claim).toContain('min-h-11 w-full min-w-0 whitespace-normal text-sm');
    expect(claim).toContain('flex min-w-0 flex-wrap gap-2');
    expect(claim).toContain('creatorGuestLink.rotationCount === (lastRotation?.rotationCount ?? 0)');
    expect(api).toContain('rotateGuestPersonalLink: protectedProcedure');
    expect(api).toContain('personalLinkEvents:');
    expect(api).toContain('session.userId === ctx.session?.user?.id && !ctx.impersonating');
  });
});

describe('Guest claiming join screen Android keyboard and listed names', () => {
  it('offers numeric keyboard, 44px controls and wraps long free participant names', () => {
    const claim = read('src/app/split/[token]/claim/page.tsx');
    // The obsolete per-card company size is removed. Real claim links
    // contain only individual participants; numeric portions live in the
    // dedicated compact dish pencil editor.
    expect(claim).not.toContain('id="group-size"');
    expect(claim).not.toContain('group-size-input');
    const allocation = read('src/components/guest-item-allocations.tsx');
    expect(allocation).toContain('inputMode="numeric"');
    expect(allocation).toContain('h-11 w-24 min-w-0 shrink-0 text-base');
    expect(claim).toContain('className="h-11 min-w-0 text-base"');
    expect(claim).toContain('min-h-11 min-w-0 max-w-full items-center gap-2 rounded-2xl');
    expect(claim).toContain('min-w-0 text-sm font-medium [overflow-wrap:anywhere]');
    expect(claim).toContain('className="min-h-11 w-full text-base"');
  });
});

describe('Guest claim item splitting on Android', () => {
  it('uses a numeric keyboard and touch-sized split, confirm and cancel controls', () => {
    const claim = read('src/app/split/[token]/claim/page.tsx');
    const split = claim.slice(claim.indexOf('{/* Split form */}'), claim.indexOf('{/* Other claimants */}'));
    expect(split).toContain('flex min-w-0 flex-wrap items-center gap-2');
    expect(split).toContain('inputMode="numeric"');
    expect(split).toContain('className="h-11 w-20 min-w-0 text-base"');
    expect(split.match(/className="min-h-11 min-w-11 text-sm"/g)).toHaveLength(2);
    expect(split).not.toContain('h-7 text-xs');
  });
});

describe('Android numeric allocation per independent family member', () => {
  it('uses a real numeric keyboard and 44px target for individual dish parts, not merged people', () => {
    const allocation = read('src/components/guest-item-allocations.tsx');
    const claim = read('src/app/split/[token]/claim/page.tsx');
    expect(allocation).toContain('inputMode="numeric"');
    expect(allocation).toContain('type="number"');
    expect(allocation).toContain('step={1}');
    expect(allocation).toContain('min={0}');
    expect(allocation).toContain('max={10000}');
    expect(allocation).toContain('className="h-11 w-24 min-w-0 shrink-0 text-base"');
    expect(claim).not.toContain('editingGroupSize');
    expect(claim).not.toContain('edit-group-size-');
  });
});
