import { z } from 'zod';
import { db } from '@/server/db';
import { AppError } from '@/server/lib/app-error';
import { verifyGroupGuestRequest, lockVerifiedGroupGuest } from '@/server/lib/verified-group-guest';
import { groupGuestOverview } from '@/server/lib/group-guest-overview';
import {
  declareGroupPayment,
  revokeGroupPayment,
  confirmGroupPayment,
  correctGroupPayment,
  groupPaymentContact,
} from '@/server/lib/group-payment-confirmation';
import {
  ownPartsChangesSchema,
  saveGroupReceiptOwnParts,
  saveGroupReceiptOwnTip,
} from '@/server/lib/group-receipt-participation';
import { MAX_MONEY_CENTS } from '@/lib/money';
import { normalizeSbpPhone, isSupportedSbpBankId } from '@/lib/sbp-banks';
import { BROWSER_PROOF_UUID } from '@/lib/browser-proof-contract';
import { checkTokenRateLimit } from '@/server/lib/rate-limit';
import { getClientIp } from '@/server/lib/client-ip';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'no-store, private' };
const id = z.string().regex(BROWSER_PROOF_UUID);
const userId = z.string().min(1).max(64);
const money = z.number().int().min(0).max(MAX_MONEY_CENTS);
const schema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('overview') }),
  z.strictObject({ action: z.literal('parts'), receiptId: userId, changes: ownPartsChangesSchema }),
  z.strictObject({ action: z.literal('tip'), receiptId: userId, tipCents: money }),
  z.strictObject({ action: z.literal('contact'), toId: userId }),
  z.strictObject({ action: z.literal('declare'), toId: userId, id }),
  z.strictObject({ action: z.literal('revoke'), toId: userId, id }),
  z.strictObject({
    action: z.literal('confirm'),
    fromId: userId,
    amount: money.min(1),
    id,
    declarationId: id.optional(),
  }),
  z.strictObject({
    action: z.literal('correct'),
    settlementId: userId,
    expectedRevision: z.number().int().min(0),
    amount: money,
    reason: z.string().trim().min(1).max(500),
  }),
  z.strictObject({
    action: z.literal('profile'),
    phone: z.string().max(12).nullable(),
    bankId: z.string().max(100).nullable(),
  }),
]);

export async function POST(request: Request) {
  if (!checkTokenRateLimit('group-guest-actions-ip:' + getClientIp(request.headers), 1200, 60_000).allowed)
    return Response.json({ error: 'Слишком много попыток.' }, { status: 429, headers });
  try {
    const { verified, body } = await verifyGroupGuestRequest(db, request);
    const parsed = schema.safeParse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)));
    if (!parsed.success) throw new AppError('BAD_REQUEST');
    const input = parsed.data;
    const result = await db.$transaction(async (tx) => {
      const member = await lockVerifiedGroupGuest(tx, verified);
      const groupId = member.groupId,
        actorId = member.userId;
      if (input.action === 'overview') return groupGuestOverview(tx, groupId, actorId);
      if (member.group.archivedAt) throw new AppError('BAD_REQUEST', 'archivedCreateSettlement');
      switch (input.action) {
        case 'parts':
          return saveGroupReceiptOwnParts(
            tx,
            { groupId, receiptId: input.receiptId, changes: input.changes },
            actorId,
            true,
          );
        case 'tip':
          return saveGroupReceiptOwnTip(
            tx,
            { groupId, receiptId: input.receiptId, tipCents: input.tipCents },
            actorId,
            true,
          );
        case 'contact':
          return groupPaymentContact(tx, { groupId, toId: input.toId }, actorId);
        case 'declare':
          await declareGroupPayment(tx, { groupId, fromId: actorId, toId: input.toId, id: input.id }, actorId);
          break;
        case 'revoke':
          await revokeGroupPayment(tx, { groupId, fromId: actorId, toId: input.toId, id: input.id }, actorId);
          break;
        case 'confirm':
          await confirmGroupPayment(
            tx,
            {
              groupId,
              fromId: input.fromId,
              toId: actorId,
              id: input.id,
              amount: input.amount,
              ...(input.declarationId ? { declarationId: input.declarationId } : {}),
            },
            actorId,
          );
          break;
        case 'correct':
          await correctGroupPayment(
            tx,
            {
              groupId,
              settlementId: input.settlementId,
              expectedRevision: input.expectedRevision,
              amount: input.amount,
              reason: input.reason,
            },
            actorId,
          );
          break;
        case 'profile': {
          const phone = input.phone ? normalizeSbpPhone(input.phone) : null;
          if (input.phone && !phone) throw new AppError('BAD_REQUEST', 'sbpPhoneInvalid');
          if (input.bankId && !isSupportedSbpBankId(input.bankId)) throw new AppError('BAD_REQUEST', 'sbpBankInvalid');
          await tx.user.update({ where: { id: actorId }, data: { sbpPhone: phone, sbpBankId: input.bankId || null } });
          break;
        }
      }
      return { success: true };
    });
    return Response.json(result, { headers });
  } catch (error) {
    // Unexpected internal errors are never reflected in anonymous responses.
    const known = error instanceof AppError;
    const status =
      known && error.code === 'BAD_REQUEST'
        ? 400
        : known && (error.code === 'CONFLICT' || error.code === 'PRECONDITION_FAILED')
          ? 409
          : 403;
    return Response.json(
      { error: status !== 403 && known ? error.message : 'Доступ к участнику группы недоступен.' },
      { status, headers },
    );
  }
}
