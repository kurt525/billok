import { z } from 'zod';
import { canEditReceiptPerson } from './guest-receipt-presentation';
import { setReceiptPaymentGroups, type ReceiptPaymentPerson } from './receipt-payment-groups';

export const groupReceiptPaymentGroupsSchema = z
  .array(
    z.object({
      representativeId: z.string().min(1),
      memberIds: z.array(z.string().min(1)).min(2).max(100),
    }),
  )
  .max(50);
export type GroupReceiptPaymentGroups = z.infer<typeof groupReceiptPaymentGroupsSchema>;

/** A receipt's personal shares remain intact; only the responsibility in the
 * group's expense ledger is consolidated, without rounding a second time. */
export function consolidateGroupReceiptShares(
  personalTotals: ReadonlyMap<string, number>,
  rawGroups: unknown,
  payerId: string,
  eligibleIds: ReadonlySet<string>,
): Map<string, number> {
  const groups = groupReceiptPaymentGroupsSchema.safeParse(rawGroups ?? []);
  if (!groups.success) throw new RangeError('Invalid receipt payment groups');
  if (!groups.data.length) return new Map(personalTotals);
  const ids = [...eligibleIds];
  try {
    const people = setReceiptPaymentGroups<ReceiptPaymentPerson & { id: string }>(
      ids.map((id) => ({ id })),
      ids.indexOf(payerId),
      groups.data,
    );
    const responsibility = new Map(
      people.map((person) => [person.id, person.paymentGroupRepresentativeId ?? person.id]),
    );
    const out = new Map<string, number>();
    for (const [id, amount] of personalTotals) {
      const responsible = responsibility.get(id);
      if (!responsible || !Number.isSafeInteger(amount) || amount < 0) throw new RangeError('Invalid personal share');
      out.set(responsible, (out.get(responsible) ?? 0) + amount);
    }
    return out;
  } catch (error) {
    throw new RangeError('Invalid receipt payment groups', { cause: error });
  }
}

/** Shared authorization for group draft allocations. Only an active representative
 * may allocate for other members of their own receipt payment group. */
export function canEditGroupReceiptPart(
  activeIds: readonly string[],
  groups: GroupReceiptPaymentGroups,
  actorId: string | null,
  creator: boolean,
  targetId: string,
): boolean {
  if (!actorId || !activeIds.includes(actorId) || !activeIds.includes(targetId)) return false;
  const people = activeIds.map((id) => {
    const group = groups.find((entry) => entry.memberIds.includes(id));
    return { id, ...(group ? { paymentGroupRepresentativeId: group.representativeId } : {}) };
  });
  return canEditReceiptPerson(people, actorId, creator, targetId);
}
