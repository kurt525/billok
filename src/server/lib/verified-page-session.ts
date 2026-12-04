import { cache } from 'react';
import { headers } from 'next/headers';
import { db } from '../db';
import { readBillokWebAuthnRelyingParty } from './webauthn-relying-party';
import { PAGE_TARGET_HEADER, readPageTargetStamp } from '@/lib/page-target-stamp';
import { verifiedAccountRequest } from './verified-account-request';
import { browserViewScope } from './browser-view-scope';

// React cache is request-scoped for Server Components. The same physical
// navigation can render both an outer layout and an owner page; verify and
// consume its nonce once. Never use a global cache for private data.
export const verifiedPageSession = cache(async () => {
  try {
    const h = new Headers(await headers());
    const secret = process.env.AUTH_SECRET ?? process.env.NEXTAUTH_SECRET;
    if (!secret) return null;
    const { origin } = readBillokWebAuthnRelyingParty(process.env);
    const target = await readPageTargetStamp(
      secret,
      h.get(PAGE_TARGET_HEADER) ?? '',
      h.get('x-billok-browser-proof') ?? '',
      origin,
    );
    if (!target) return null;
    const account = await verifiedAccountRequest(
      db,
      new Request(origin + target.target, { method: target.method, headers: h }),
    );
    if (!account) return null;
    return {
      ...account.session,
      user: { ...account.session.user },
      billokViewScope: await browserViewScope(db, account, h),
    };
  } catch {
    return null;
  }
});
