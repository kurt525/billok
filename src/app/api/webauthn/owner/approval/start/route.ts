import { NextResponse } from 'next/server';
import type { Session } from 'next-auth';
import { auth } from '@/server/auth';
import { recordOwnerSecurityEvent } from '@/server/lib/security-event-audit';
import { db } from '@/server/db';
import { validateUpstreamApprovalTarget } from '@/server/lib/upstream-crypto-operations';
import { upstreamSessionFingerprint } from '@/server/lib/upstream-session-binding';
import { requireOwner } from '@/server/lib/owner-access';
import { allowOwnerWebAuthnRequest } from '@/server/lib/owner-webauthn-burst';
import { newWebAuthnBindingSecret } from '@/server/lib/webauthn-registration';
import {
  beginOwnerPasskeyActionApproval,
  ownerSessionFingerprint,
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
    const upstream =
      data.action === 'UPSTREAM_IMPORT' || data.action === 'UPSTREAM_EXPORT' || data.action === 'UPSTREAM_KEY_CHANGE';
    const sessionHash = upstream
      ? await upstreamSessionFingerprint(db, request.headers, session.user.id)
      : ownerSessionFingerprint(request.headers);
    if (
      (data.action === 'UPSTREAM_IMPORT' ||
        data.action === 'UPSTREAM_EXPORT' ||
        data.action === 'UPSTREAM_KEY_CHANGE') &&
      !(await validateUpstreamApprovalTarget(db, { ownerId: session.user.id, sessionHash }, data.action, data.targetId))
    )
      return denied();
    const bindingSecret = newWebAuthnBindingSecret();
    const options = await beginOwnerPasskeyActionApproval({
      db,
      userId: session.user.id,
      sessionHash,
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
  const session = await auth().catch(() => null);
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
