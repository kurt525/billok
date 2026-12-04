import type { NextRequest } from 'next/server';
import { handlers } from '@/server/auth';
import { db } from '@/server/db';
import { browserViewScope } from '@/server/lib/browser-view-scope';
import { getClientIp } from '@/server/lib/client-ip';
import { checkRateLimit } from '@/server/lib/rate-limit';
import { isDisposableWebAuthnQa } from '@/server/lib/webauthn-relying-party';
import {
  issuedBrowserSessionId,
  verifyBrowserEnrollmentRequest,
  withBrowserEnrollment,
} from '@/server/lib/browser-enrollment';

import {
  verifiedAccountRequest,
  accountRequestResult,
  renewVerifiedAccountLease,
  withVerifiedAuthHttpRequest,
} from '@/server/lib/verified-account-request';

const noStore = { 'Cache-Control': 'no-store, private' };
function authPath(request: Request) {
  return new URL(request.url).pathname;
}
const publicGet = new Set(['/api/auth/csrf', '/api/auth/providers', '/api/auth/signin', '/api/auth/error']);
const rejected = () => Response.json({ error: 'Доказательство сессии отклонено' }, { status: 403, headers: noStore });

async function sessionResponse(request: NextRequest) {
  const result = await accountRequestResult(db, request);
  if (result.state === 'inactive')
    return Response.json(null, { headers: { ...noStore, 'X-Billok-Account-State': 'inactive' } });
  if (result.state !== 'active') return Response.json(null, { headers: noStore });
  const account = result.account;
  const response = await withVerifiedAuthHttpRequest(account, () =>
    request.method === 'GET' ? handlers.GET(request) : handlers.POST(request),
  );
  if (!response.ok) return response;
  const session = await response
    .clone()
    .json()
    .catch(() => null);
  if (session?.user?.id !== account.userId) return Response.json(null, { headers: noStore });
  try {
    if (!(await renewVerifiedAccountLease(db, account))) return Response.json(null, { headers: noStore });
  } catch {
    return Response.json(null, { status: 503, headers: noStore });
  }
  // Keep the Auth.js cookie rotation, including every chunk, unchanged.
  // The added field is an opaque cache label, not a new token.
  const headers = new Headers(response.headers);
  headers.delete('Content-Length');
  headers.set('Cache-Control', noStore['Cache-Control']);
  try {
    const billokViewScope = await browserViewScope(db, account, request.headers);
    return Response.json({ ...session, billokViewScope }, { status: response.status, headers });
  } catch {
    return Response.json(null, { status: 503, headers: noStore });
  }
}

export async function GET(request: NextRequest) {
  const path = authPath(request);
  if (path === '/api/auth/session') return sessionResponse(request);
  if (publicGet.has(path)) return handlers.GET(request);
  return rejected();
}

export async function POST(request: NextRequest) {
  // Auth.js reconstructs the authorize Request. Verify the original form
  // before parsing, and propagate authority through a request-local scope.
  if (new URL(request.url).pathname === '/api/auth/callback/passkey') {
    if (
      !checkRateLimit(
        'passkey-callback:' + getClientIp(request.headers),
        isDisposableWebAuthnQa(process.env) ? 2000 : 25,
        15 * 60 * 1000,
      ).allowed
    ) {
      return Response.json(
        { error: 'Слишком много попыток входа.' },
        { status: 429, headers: { 'Cache-Control': 'no-store' } },
      );
    }
    try {
      const { enrollment } = await verifyBrowserEnrollmentRequest(db, request);
      return await withBrowserEnrollment(enrollment, async () => {
        const response = await handlers.POST(request);
        const id = issuedBrowserSessionId();
        if (id && response.ok) {
          const result = await response
            .clone()
            .json()
            .catch(() => null);
          if (typeof result?.url === 'string' && !new URL(result.url, request.url).searchParams.has('error')) {
            response.headers.set('X-Billok-Session-Id', id);
          }
        }
        response.headers.set('Cache-Control', noStore['Cache-Control']);
        return response;
      });
    } catch {
      return Response.json(
        { error: 'Доказательство входа отклонено' },
        { status: 403, headers: { 'Cache-Control': 'no-store' } },
      );
    }
  }
  const path = authPath(request);
  if (path === '/api/auth/session') return sessionResponse(request);
  if (path === '/api/auth/signout') {
    const account = await verifiedAccountRequest(db, request);
    if (!account) return rejected();
    return withVerifiedAuthHttpRequest(account, async (scope) => {
      const response = await handlers.POST(request);
      // If Auth.js refused CSRF or swallowed a database error, do not report
      // logout success, or clear the only recoverable client session cookie.
      if (!scope.revoked) return rejected();
      response.headers.set('Cache-Control', noStore['Cache-Control']);
      if (response.ok) response.headers.set('X-Billok-Account-State', 'inactive');
      return response;
    });
  }
  return rejected();
}
