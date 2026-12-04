import { NextResponse } from 'next/server';
import type { Session } from 'next-auth';
import { verifiedAccountSession } from '@/server/lib/verified-account-request';
import { recordOwnerSecurityEvent } from '@/server/lib/security-event-audit';
import { db } from '@/server/db';
import { requireOwner } from '@/server/lib/owner-access';
import { allowOwnerWebAuthnRequest } from '@/server/lib/owner-webauthn-burst';
import { newWebAuthnBindingSecret } from '@/server/lib/webauthn-registration';
import { verifiedOwnerApproval } from '@/server/lib/owner-passkey-action-approval';
import { beginAdditionalOwnerPasskey, OWNER_ADD_BINDING_COOKIE } from '@/server/lib/owner-passkey-add';
import { readBillokWebAuthnRelyingParty, WEBAUTHN_CHALLENGE_TTL_MS } from '@/server/lib/webauthn-relying-party';

async function performAuditedOwnerPost(request: Request, session: Session | null) {
  const denied = () => NextResponse.json({ error: 'Добавление Passkey запрещено.' }, { status: 403 });
  if (!session?.user?.id || (request.headers.get('cookie') ?? '').includes('sharetab-impersonate=')) return denied();
  // A valid server session is necessary, but not sufficient, for owner
  // operations: recheck the sole owner and current DB account state.
  try {
    await requireOwner(db, session.user.id);
  } catch {
    return denied();
  }
  // Technical 2-second anti-flood, never an hourly limit on owner actions.
  if (!allowOwnerWebAuthnRequest(session.user.id, 'add-start')) {
    return NextResponse.json({ error: 'Слишком много запросов подряд.' }, { status: 429 });
  }
  try {
    const raw = await request.text();
    if (raw.length > 256) return denied();
    const data = JSON.parse(raw) as { approvalToken?: unknown };
    const { sessionHash, account } = await verifiedOwnerApproval(db, request, session.user.id);
    const secret = newWebAuthnBindingSecret();
    const options = await beginAdditionalOwnerPasskey({
      db,
      userId: session.user.id,
      sessionHash,
      account,
      bindingSecret: secret,
      approvalToken: data.approvalToken,
    });
    const response = NextResponse.json({ options });
    response.cookies.set(OWNER_ADD_BINDING_COOKIE, secret, {
      path: '/api/webauthn/owner/add',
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
    action: 'OWNER_PASSKEY_ADD_STARTED',
    outcome: response.status >= 400 ? 'DENIED' : 'ALLOWED',
    actorId: session?.user?.id ?? null,
  });
  return response;
}
