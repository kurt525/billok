import { fetchRequestHandler } from '@trpc/server/adapters/fetch';
import { appRouter } from '@/server/trpc/router';
import { createTRPCContext } from '@/server/trpc/init';
import {
  guestAccountEnrollmentPaths,
  guestJoinPaths,
  verifyBrowserEnrollmentRequest,
  withBrowserEnrollment,
} from '@/server/lib/browser-enrollment';
import { db } from '@/server/db';
import { verifiedAccountRequest } from '@/server/lib/verified-account-request';
import { readImpersonationCookie } from '@/server/lib/impersonation-session';
import { verifiedGuestRequest, GUEST_SELECTOR_HEADER, GUEST_PROOF_HEADER } from '@/server/lib/verified-guest-request';
import { checkTokenRateLimit } from '@/server/lib/rate-limit';
import { getClientIp } from '@/server/lib/client-ip';

// Bound the ACTUAL streamed body, not only Content-Length (which may be
// missing on chunked uploads or forged by a direct client). No complete body
// greater than 2 MiB is ever handed to tRPC/JSON parsing.
export const TRPC_MAX_POST_BYTES = 2 * 1024 * 1024;

export async function readBoundedTrpcRequest(req: Request): Promise<Request | null> {
  const reader = req.body?.getReader();
  if (!reader) return req;
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > TRPC_MAX_POST_BYTES) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new Request(req, { body });
}

const handler = async (req: Request) => {
  const checked = req.method === 'POST' ? await readBoundedTrpcRequest(req) : req;
  if (!checked)
    return new Response('Слишком большой запрос', { status: 413, headers: { 'Cache-Control': 'no-store' } });
  const dispatch = () =>
    fetchRequestHandler({
      endpoint: '/api/trpc',
      req: checked,
      router: appRouter,
      createContext: () => createTRPCContext({ req: checked }),
      responseMeta: () => ({ headers: { 'Cache-Control': 'no-store, private' } }),
    });
  // Only an exact, unbatched join endpoint can enter this enrollment
  // context. A valid account proof or guest proof must use the SAME key
  // as the enrollment, preventing cross-key substitution of a captured proof.
  if (!guestJoinPaths.has(new URL(checked.url).pathname)) return dispatch();
  const reject = (status: number) =>
    Response.json(
      { error: 'Не удалось подтвердить ключ браузера.' },
      { status, headers: { 'Cache-Control': 'no-store, private' } },
    );
  if (
    !checkTokenRateLimit('guest-join-enroll-global', 3000, 60_000).allowed ||
    !checkTokenRateLimit('guest-join-enroll-ip:' + getClientIp(checked.headers), 200, 60_000).allowed
  )
    return reject(429);
  try {
    const { enrollment } = await verifyBrowserEnrollmentRequest(db, checked);
    const [account, guest] = await Promise.all([
      verifiedAccountRequest(db, checked),
      verifiedGuestRequest(db, checked),
    ]);
    if (
      (guestAccountEnrollmentPaths.has(new URL(checked.url).pathname) && !account) ||
      // Absence of account credentials is allowed for an anonymous guest;
      // a submitted but rejected proof must never be treated as absence.
      (checked.headers.has('x-billok-browser-proof') && !account) ||
      ((checked.headers.has(GUEST_SELECTOR_HEADER) || checked.headers.has(GUEST_PROOF_HEADER)) && !guest) ||
      (account && readImpersonationCookie(checked.headers) !== null) ||
      (account && account.keyThumbprint !== enrollment.keyThumbprint) ||
      (guest && guest.keyThumbprint !== enrollment.keyThumbprint)
    )
      return reject(403);
    return withBrowserEnrollment(enrollment, dispatch);
  } catch {
    return reject(403);
  }
};

export { handler as GET, handler as POST };
