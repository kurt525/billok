import { NextRequest, NextResponse } from 'next/server';
import { getToken } from 'next-auth/jwt';
import createIntlMiddleware from 'next-intl/middleware';
import { routing } from '@/i18n/routing';
import { trustedApiMutation } from '@/lib/api-request-security';
import { readBillokWebAuthnRelyingParty } from '@/server/lib/webauthn-relying-party';
import { stripLocalePrefix } from '@/lib/locale-paths';
import { PAGE_TARGET_HEADER, makePageTargetStamp, readPageTargetStamp } from '@/lib/page-target-stamp';
import { BROWSER_PROOF_UUID } from '@/lib/browser-proof-contract';
import { browserRequestTarget } from '@/lib/browser-request-target';

const intlMiddleware = createIntlMiddleware(routing);
const publicPages = [
  '/login',
  '/register',
  '/verify-email',
  '/setup-owner',
  '/recover-passkey',
  '/invite',
  '/split',
  '/session-bootstrap',
];

function isPublicPage(pathname: string): boolean {
  return publicPages.some((page) => pathname === page || pathname.startsWith(page + '/'));
}

export async function middleware(request: NextRequest) {
  const pathname = request.nextUrl.pathname;
  const forwardedHeaders = new Headers(request.headers);
  forwardedHeaders.delete(PAGE_TARGET_HEADER);
  // Apply the same configured-origin check to tRPC and every WebAuthn/admin
  // mutation before routing. Never use Host/Forwarded to choose the origin.
  if (pathname.startsWith('/api/')) {
    if (!pathname.startsWith('/api/auth/')) {
      try {
        const rp = readBillokWebAuthnRelyingParty(process.env);
        if (
          !trustedApiMutation(
            {
              method: request.method,
              pathname,
              headers: request.headers,
              search: request.nextUrl.search,
            },
            rp.origin,
          )
        ) {
          return new NextResponse('Недоверенный источник запроса', {
            status: 403,
            headers: { 'Cache-Control': 'no-store' },
          });
        }
      } catch {
        return new NextResponse('Ошибка настроек безопасности', { status: 403 });
      }
    }
    const response = NextResponse.next({ request: { headers: forwardedHeaders } });
    if (/^\/api\/(?:admin|webauthn)/u.test(pathname)) {
      response.headers.set('Cache-Control', 'no-store');
    }
    return response;
  }

  // The trusted original URL is stamped before locale rewrites. The stamp
  // is never a session credential; SSR independently verifies the signature.
  const internalRussianPath = pathname === '/ru' || pathname.startsWith('/ru/');
  const canonicalPath = internalRussianPath ? stripLocalePrefix(pathname) : pathname;
  const query = new URL(request.url);
  const target = query.pathname + query.search;
  const callback = new URL(request.url);
  callback.searchParams.delete('_rsc');
  const callbackUrl = canonicalPath + callback.search;
  let loginBase = 'https://billok.ru';
  let token;
  const proof = request.headers.get('x-billok-browser-proof') ?? '';
  try {
    const { origin } = readBillokWebAuthnRelyingParty(process.env);
    loginBase = origin;
    const configured = new URL(origin);
    const secret = process.env.AUTH_SECRET ?? process.env.NEXTAUTH_SECRET;
    const cookieName = configured.protocol === 'https:' ? '__Secure-authjs.session-token' : 'authjs.session-token';
    // No Authorization fallback, even for this non-authoritative routing hint.
    token = await getToken({
      req: { headers: new Headers({ cookie: request.headers.get('cookie') ?? '' }) },
      cookieName,
      ...(secret ? { secret } : {}),
    });
    if (secret && proof && ['GET', 'HEAD'].includes(request.method)) {
      // Validate the actual raw listener URL using the configured public
      // origin and exact proxy authority, without normalizing the path.
      const trusted = browserRequestTarget(request, origin);
      if (trusted.pathname + trusted.search !== target) throw Error('PAGE_TARGET_INVALID');
      // Next-intl's internal /ru rewrite can invoke middleware a second
      // time. Preserve only a genuine server-issued stamp for the exact
      // same path alias/query, method and proof. This metadata never grants
      // authority itself: SSR must still verify/consume the browser proof.
      const priorStamp = request.headers.get(PAGE_TARGET_HEADER) ?? '';
      const prior =
        internalRussianPath && priorStamp ? await readPageTargetStamp(secret, priorStamp, proof, origin) : null;
      const sameRewrite =
        prior && prior.method === request.method && prior.target === stripLocalePrefix(query.pathname) + query.search;
      forwardedHeaders.set(
        PAGE_TARGET_HEADER,
        sameRewrite
          ? priorStamp
          : await makePageTargetStamp(secret, {
              origin,
              method: request.method,
              target,
              proof,
            }),
      );
    }
  } catch {
    // Invalid routing hint, malformed proof or bad configuration never
    // becomes a server-side authentication grant.
  }

  const publicPage = isPublicPage(canonicalPath);
  const hasSessionHint =
    typeof token?.browserSessionId === 'string' &&
    BROWSER_PROOF_UUID.test(token.browserSessionId) &&
    token.sessionSecurityValid === true;
  if (!publicPage && (!hasSessionHint || !forwardedHeaders.has(PAGE_TARGET_HEADER))) {
    const url = new URL(hasSessionHint && !proof ? '/session-bootstrap' : '/login', loginBase);
    url.searchParams.set('callbackUrl', canonicalPath === '/' ? '/dashboard' : callbackUrl);
    const response = NextResponse.redirect(url);
    response.headers.set('Cache-Control', 'no-store, private');
    return response;
  }

  // Never preserve a stamp supplied by the client. next-intl must forward
  // exactly the server-stamped original target to Server Components.
  const routed = new NextRequest(new URL(target, loginBase), { method: request.method, headers: forwardedHeaders });
  const response = internalRussianPath
    ? NextResponse.next({ request: { headers: forwardedHeaders } })
    : intlMiddleware(routed);
  response.headers.set('Cache-Control', 'no-store, private');
  return response;
}

export const config = {
  matcher: ['/api/:path*', '/((?!api|_next|_vercel|favicon\\.png|icon\\.svg|icons|manifest\\.json|.*\\..*).*)'],
};
