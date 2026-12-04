import { AsyncLocalStorage } from 'node:async_hooks';
import { ACCOUNT_BROWSER_SESSION_TTL_MS, revokeAccountBrowserSession } from './account-browser-session';
import type { Session } from 'next-auth';
import { getToken } from 'next-auth/jwt';
import type { Prisma, PrismaClient } from '@/generated/prisma/client';
import {
  resolveAccountBrowserSession,
  InactiveAccountSession,
  type AccountSessionClaims,
} from './account-browser-session';
import { verifyBrowserRequestProof, consumeVerifiedBrowserProof } from './browser-request-proof';
import { readBillokWebAuthnRelyingParty } from './webauthn-relying-party';
import { checkTokenRateLimit } from './rate-limit';
import { AppError } from './app-error';
import { decodeBrowserProofHeader, readBrowserRequestBody } from './browser-request-body';
import { browserRequestTarget } from '@/lib/browser-request-target';

type Store = Pick<PrismaClient, 'browserSession' | 'sessionSecurityCutover' | '$queryRaw'>;
const deny = () => new AppError('FORBIDDEN');
const COOKIE_PATTERN = /^(?:__Secure-)?authjs\.session-token(?:\.\d+)?$/u;
const TRPC_MAX = 2 * 1024 * 1024;
const API_MAX = 65_536;

// Do not accept Authorization: Bearer or alternate cookie names. Auth.js
// supports chunking, but ambiguous/duplicate/non-contiguous chunks are denied.
function checkedCookie(headers: Headers, expected: string): string | null {
  const values = new Map<string, string>();
  for (const part of (headers.get('cookie') ?? '').split(';')) {
    const equal = part.indexOf('=');
    if (equal < 0) continue;
    const name = part.slice(0, equal).trim();
    if (!COOKIE_PATTERN.test(name)) continue;
    const value = part.slice(equal + 1).trim();
    if (values.has(name) || !value || value.length > 4096 || !(name === expected || name.startsWith(expected + '.')))
      throw deny();
    values.set(name, value);
  }
  if (!values.size) return null;
  if (values.size > 16) throw deny();
  if (values.has(expected)) {
    if (values.size !== 1) throw deny();
  } else {
    for (let i = 0; i < values.size; i++) if (!values.has(expected + '.' + i)) throw deny();
  }
  return [...values].map(([name, value]) => name + '=' + value).join('; ');
}

export type AuthorizedAccountRequest = Readonly<{
  id: string;
  userId: string;
  version: number;
  keyThumbprint: string;
  expiresAt: Date;
  session: Session;
}>;

// Exactly one verification per Request instance, including concurrent callers
// within a tRPC batch. Never reuse authority across HTTP requests.
type AccountRequestResult =
  { state: 'active'; account: AuthorizedAccountRequest } | { state: 'inactive' | 'unconfirmed' };
const verifiedRequests = new WeakMap<Request, Promise<AccountRequestResult>>();

async function authenticate(
  store: Store,
  request: Request,
  env: Readonly<Record<string, string | undefined>>,
): Promise<AuthorizedAccountRequest | null> {
  const { origin } = readBillokWebAuthnRelyingParty(env);
  const url = browserRequestTarget(request, origin, env);
  const cookieName = origin.startsWith('https:') ? '__Secure-authjs.session-token' : 'authjs.session-token';
  const cookie = checkedCookie(request.headers, cookieName);
  if (!cookie) throw new InactiveAccountSession();
  if (url.origin !== origin || request.headers.has('authorization')) throw deny();
  const originHeader = request.headers.get('origin');
  if (originHeader !== null && originHeader !== origin) throw deny();
  if (![null, 'same-origin', 'none'].includes(request.headers.get('sec-fetch-site'))) throw deny();
  const secret = env.AUTH_SECRET ?? env.NEXTAUTH_SECRET;
  if (!secret || secret.length < 32) throw deny();
  const token = await getToken({ req: { headers: new Headers({ cookie }) }, secret, cookieName });
  if (!token || token.sessionSecurityValid !== true) throw new InactiveAccountSession();
  const claims: AccountSessionClaims = {
    id: token.id,
    browserSessionId: token.browserSessionId,
    sessionSecurityVersion: token.sessionSecurityVersion,
  };
  const resolved = await resolveAccountBrowserSession(store, claims);
  const proof = decodeBrowserProofHeader(request.headers);
  const max = url.pathname.startsWith('/api/trpc/') ? TRPC_MAX : API_MAX;
  const body = await readBrowserRequestBody(request, max);
  const consumed = verifyBrowserRequestProof({
    publicKey: resolved.publicKey,
    proof,
    origin,
    method: request.method,
    target: url.pathname + url.search,
    body,
    maxBodyBytes: max,
    scope: { kind: 'ACCOUNT', id: resolved.id },
  });
  // Only authenticated proofs count against this separate bounded budget.
  // Never rely on attacker-controlled IP or User-Agent for session identity.
  if (!checkTokenRateLimit('browser-proof-account:' + resolved.id, 600, 60_000).allowed) throw deny();
  await consumeVerifiedBrowserProof(store, consumed);
  // Recheck the live record after consuming the nonce, so a concurrent
  // revocation/expiry during proof verification cannot authorize stale data.
  const current = await resolveAccountBrowserSession(store, claims);
  if (current.keyThumbprint !== resolved.keyThumbprint) throw deny();
  const version = current.user.sessionSecurityVersion;
  return Object.freeze({
    id: current.id,
    userId: current.user.id,
    version,
    keyThumbprint: current.keyThumbprint,
    expiresAt: current.expiresAt,
    session: {
      user: { id: current.user.id, name: current.user.name, email: current.user.email },
      expires: current.expiresAt.toISOString(),
    },
  });
}

export function accountRequestResult(
  store: Store,
  request: Request,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<AccountRequestResult> {
  const cached = verifiedRequests.get(request);
  if (cached) return cached;
  const result = authenticate(store, request, env)
    .then<AccountRequestResult>((account) => (account ? { state: 'active', account } : { state: 'unconfirmed' }))
    .catch((error: unknown): AccountRequestResult => ({
      state: error instanceof InactiveAccountSession ? 'inactive' : 'unconfirmed',
    }));
  verifiedRequests.set(request, result);
  return result;
}
export async function verifiedAccountRequest(
  store: Store,
  request: Request,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<AuthorizedAccountRequest | null> {
  const result = await accountRequestResult(store, request, env);
  return result.state === 'active' ? result.account : null;
}

export async function verifiedAccountSession(store: Store, request: Request): Promise<Session | null> {
  const result = await verifiedAccountRequest(store, request);
  return result ? { ...result.session, user: { ...result.session.user } } : null;
}

// Streaming responses may re-check live authority, never consume the same
// HTTP nonce twice. Does not create authority for a new physical request.
export async function recheckVerifiedAccountRequest(
  store: Store,
  request: Request,
): Promise<AuthorizedAccountRequest | null> {
  const original = await verifiedAccountRequest(store, request);
  if (!original) return null;
  try {
    const live = await resolveAccountBrowserSession(store, {
      id: original.userId,
      browserSessionId: original.id,
      sessionSecurityVersion: original.version,
    });
    return live.id === original.id && live.keyThumbprint === original.keyThumbprint ? original : null;
  } catch {
    return null;
  }
}

// Auth.js may catch event failures internally. The outer route checks the
// actual committed event result before returning a successful logout.
type AuthHttpScope = { account: AuthorizedAccountRequest; revoked: boolean };
const authHttpContext = new AsyncLocalStorage<AuthHttpScope>();
export function withVerifiedAuthHttpRequest<T>(
  account: AuthorizedAccountRequest,
  handler: (scope: AuthHttpScope) => T,
): T {
  const scope = { account, revoked: false };
  return authHttpContext.run(scope, () => handler(scope));
}
export function currentVerifiedAuthHttpAccount(): AuthorizedAccountRequest | undefined {
  return authHttpContext.getStore()?.account;
}
export async function revokeFromVerifiedAuthEvent(
  store: Store,
  token: { id?: unknown; browserSessionId?: unknown; sessionSecurityVersion?: unknown } | null | undefined,
): Promise<void> {
  const scope = authHttpContext.getStore();
  if (
    !scope ||
    !token ||
    token.id !== scope.account.userId ||
    token.browserSessionId !== scope.account.id ||
    token.sessionSecurityVersion !== scope.account.version
  )
    throw deny();
  await revokeAccountBrowserSession(store, { id: scope.account.id, userId: scope.account.userId });
  scope.revoked = true;
}

// Acquire authority under the same lock order as account-wide revocation.
// This is a transaction-local guard, not a way to verify a new HTTP request.
export async function lockLiveAccountSession(
  tx: Pick<Prisma.TransactionClient, '$queryRaw' | 'browserSession' | 'sessionSecurityCutover'>,
  account: Pick<AuthorizedAccountRequest, 'id' | 'userId' | 'version' | 'keyThumbprint'>,
) {
  await tx.$queryRaw`SELECT id FROM "User" WHERE id=${account.userId} FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM "BrowserSession" WHERE id=${account.id}::uuid FOR UPDATE`;
  // Read time AFTER acquiring both locks, not before waiting for a writer.
  const clocks = await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now`;
  const now = clocks[0]?.now;
  if (!now || !Number.isFinite(now.getTime())) throw deny();
  const live = await resolveAccountBrowserSession(
    tx,
    { id: account.userId, browserSessionId: account.id, sessionSecurityVersion: account.version },
    now,
  );
  if (live.keyThumbprint !== account.keyThumbprint) throw deny();
  return live;
}

// A refresh that was queued before expiry, logout or account-wide revocation
// must not resurrect the lease. Use the actual database time while holding
// both locks. A second concurrent refresh cannot shorten the existing lease.
export async function renewVerifiedAccountLease(
  store: Pick<PrismaClient, '$transaction'>,
  account: AuthorizedAccountRequest,
): Promise<boolean> {
  try {
    return await store.$transaction(
      async (tx) => {
        await lockLiveAccountSession(tx, account);
        const rows = await tx.$queryRaw<{ id: string }[]>`
        UPDATE "BrowserSession"
        SET "expiresAt"=GREATEST("expiresAt",(clock_timestamp() AT TIME ZONE 'UTC') + ${ACCOUNT_BROWSER_SESSION_TTL_MS} * interval '1 millisecond'),
            "lastSeenAt"=GREATEST("lastSeenAt",clock_timestamp() AT TIME ZONE 'UTC')
        WHERE id=${account.id}::uuid AND kind='ACCOUNT' AND "userId"=${account.userId}
          AND "userSecurityVersion"=${account.version} AND "keyThumbprint"=${account.keyThumbprint}
          AND "revokedAt" IS NULL AND "expiresAt">(clock_timestamp() AT TIME ZONE 'UTC')
        RETURNING id
      `;
        return rows.length === 1 && rows[0]?.id === account.id;
      },
      { maxWait: 5000, timeout: 10000 },
    );
  } catch (error) {
    if (error instanceof AppError && error.code === 'FORBIDDEN') return false;
    throw error;
  }
}
