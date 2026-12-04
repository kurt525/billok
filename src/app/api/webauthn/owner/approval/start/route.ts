import { NextResponse } from 'next/server';
import type { Session } from 'next-auth';
import { verifiedAccountSession } from '@/server/lib/verified-account-request';
import { recordOwnerSecurityEvent } from '@/server/lib/security-event-audit';
import { db } from '@/server/db';
import { validateUpstreamApprovalTarget } from '@/server/lib/upstream-crypto-operations';
import { isUpstreamApproval } from '@/server/lib/upstream-approval-policy';
import { verifiedUpstreamActor } from '@/server/lib/upstream-session-binding';
import { requireOwner } from '@/server/lib/owner-access';
import { allowOwnerWebAuthnRequest } from '@/server/lib/owner-webauthn-burst';
import { newWebAuthnBindingSecret } from '@/server/lib/webauthn-registration';
import {
  beginOwnerPasskeyActionApproval,
  verifiedOwnerApproval,
  OWNER_APPROVAL_BINDING_COOKIE,
  isOwnerPasskeyAction,
} from '@/server/lib/owner-passkey-action-approval';
import { readBillokWebAuthnRelyingParty, WEBAUTHN_CHALLENGE_TTL_MS } from '@/server/lib/webauthn-relying-party';

async function performAuditedOwnerPost(request: Request, session: Session | null) {
  const denied = () => NextResponse.json({ error: 'Повторная проверка владельца не разрешена.' }, { status: 403 });
  if (!session?.user?.id || (request.headers.get('cookie') ?? '').includes('sharetab-impersonate=')) return denied();
  // A valid server session is necessary, but not sufficient, for owner
  // operations: recheck the sole owner and current DB account state.
  try {
    await requireOwner(db, session.user.id);
  } catch {
    return denied();
  }
  // Technical 2-second anti-flood, never an hourly limit on owner actions.
  if (!allowOwnerWebAuthnRequest(session.user.id, 'approval-start')) {
    return NextResponse.json({ error: 'Слишком много запросов подряд.' }, { status: 429 });
  }
  try {
    const raw = await request.text();
    if (raw.length > 512) return denied();
    const data = JSON.parse(raw) as { action?: unknown; targetId?: unknown };
    if (!isOwnerPasskeyAction(data.action)) return denied();
    if (data.targetId !== undefined && data.targetId !== null && typeof data.targetId !== 'string') return denied();
    const upstream = isUpstreamApproval(data.action);
    const actor = upstream ? await verifiedUpstreamActor(db, request, session.user.id) : null;
    const { sessionHash, account } = actor ?? (await verifiedOwnerApproval(db, request, session.user.id));
    if (actor && !(await validateUpstreamApprovalTarget(db, actor, data.action, data.targetId))) return denied();
    const bindingSecret = newWebAuthnBindingSecret();
    const options = await beginOwnerPasskeyActionApproval({
      db,
      userId: session.user.id,
      sessionHash,
      account,
      bindingSecret,
      action: data.action,
      targetId: (data.targetId as string | null | undefined) ?? null,
    });
    const response = NextResponse.json({ options });
    response.cookies.set(OWNER_APPROVAL_BINDING_COOKIE, bindingSecret, {
      path: '/api/webauthn/owner/approval',
      httpOnly: true,
      sameSite: 'strict',
      secure: readBillokWebAuthnRelyingParty(process.env).origin.startsWith('https:'),
      maxAge: WEBAUTHN_CHALLENGE_TTL_MS / 1000,
    });
    return response;
  } catch {
    return denied();
  }
}

export async function POST(request: Request) {
  const session = await verifiedAccountSession(db, request).catch(() => null);
  let response: Response;
  try {
    response = await performAuditedOwnerPost(request, session);
  } catch {
    response = Response.json({ error: 'Доступ запрещён' }, { status: 403 });
  }
  // Successful audit is a separate durable security event; the existing
  // transaction-bound AdminAuditLog remains authoritative for mutations.
  // Denied requests are recorded OUTSIDE rolled-back transactions.
  await recordOwnerSecurityEvent({
    db,
    action: 'OWNER_APPROVAL_STARTED',
    outcome: response.status >= 400 ? 'DENIED' : 'ALLOWED',
    actorId: session?.user?.id ?? null,
  });
  return response;
}
