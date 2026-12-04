import { verifiedAccountRequest, recheckVerifiedAccountRequest } from '@/server/lib/verified-account-request';
import { verifiedGuestRequest, requireVerifiedGuestScope } from '@/server/lib/verified-guest-request';
import { db } from '@/server/db';
import { shareLookupHash } from '@/server/lib/guest-share-link';
import { isGuestLinkSecret } from '@/server/lib/guest-link-secret';
import { checkTokenRateLimit } from '@/server/lib/rate-limit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const STREAM_MS = 5 * 60_000;
const CHECK_MS = 1500;
const HEARTBEAT_EVERY = 8;
const RECONNECT_MS = 2000;
const MAX_SPLIT_STREAMS = 32;
const MAX_TOTAL_STREAMS = 256;
const streamsPerToken = new Map<string, number>();
let allStreams = 0;
type Snapshot = { id: string; version: string; expiresAt: Date; userId: string | null };
async function sessionRevision(digest: string): Promise<Snapshot | null> {
  const rows = await db.$queryRawUnsafe<Snapshot[]>(
    'SELECT id, xmin::text AS "version", "expiresAt", "userId" FROM "GuestSplit" WHERE "shareToken" = $1 LIMIT 1',
    digest,
  );
  return rows[0] ?? null;
}
const denied = () => new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store, private' } });

function reserveStream(token: string): (() => void) | null {
  const count = streamsPerToken.get(token) ?? 0;
  if (count >= MAX_SPLIT_STREAMS || allStreams >= MAX_TOTAL_STREAMS) return null;
  streamsPerToken.set(token, count + 1);
  allStreams++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    allStreams--;
    const remaining = (streamsPerToken.get(token) ?? 1) - 1;
    if (remaining > 0) streamsPerToken.set(token, remaining);
    else streamsPerToken.delete(token);
  };
}

// Retired bearer-ticket endpoint. No cookie is minted, even for an old
// client that presents a genuine personal-link secret.
export async function POST() {
  return denied();
}

export async function GET(request: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  if (!isGuestLinkSecret(token) || new URL(request.url).search) return denied();
  const digest = shareLookupHash(token);
  if (!checkTokenRateLimit('guest-sse-connect:' + digest, 600, 60_000).allowed)
    return new Response(null, { status: 429, headers: { 'Cache-Control': 'no-store', 'Retry-After': '3' } });
  // A selected guest may never fall back to account authority. Each new
  // physical connection consumes a fresh signed GET proof, not a cookie.
  const selected = request.headers.has('x-billok-guest-session') || request.headers.has('x-billok-guest-proof');
  const guest = selected ? await verifiedGuestRequest(db, request) : null;
  const account = selected ? null : await verifiedAccountRequest(db, request);
  if (selected ? !guest : !account) return denied();
  const authorized = async (current: Snapshot) => {
    if (current.expiresAt <= new Date()) return false;
    if (guest) {
      try {
        const live = await requireVerifiedGuestScope(db, guest, { token, sessionId: guest.id, receiptId: current.id });
        return live.personId === guest.personId;
      } catch {
        return false;
      }
    }
    return (
      !!account &&
      current.userId === account.userId &&
      (await recheckVerifiedAccountRequest(db, request))?.id === account.id
    );
  };
  let initial: Snapshot | null;
  try {
    initial = await sessionRevision(digest);
    if (!initial || !(await authorized(initial))) return denied();
  } catch {
    return denied();
  }
  const release = reserveStream(digest);
  if (!release)
    return new Response(null, { status: 429, headers: { 'Retry-After': '3', 'Cache-Control': 'no-store' } });
  const encoder = new TextEncoder();
  let stopStream: () => void = () => undefined;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      let revision = initial.version;
      let ticks = 0;
      const deadline = Date.now() + STREAM_MS;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const stop = () => {
        if (closed) return;
        closed = true;
        if (timer) clearTimeout(timer);
        release();
        request.signal.removeEventListener('abort', stop);
        try {
          controller.close();
        } catch {
          // The browser already canceled the response.
        }
      };
      stopStream = stop;
      const send = (payload: string) => {
        if (!closed && !request.signal.aborted) {
          if ((controller.desiredSize ?? 0) <= -8) return stop();
          controller.enqueue(encoder.encode(payload));
        }
      };
      const check = async () => {
        if (closed || request.signal.aborted) return stop();
        try {
          const current = await sessionRevision(digest);
          if (!current || Date.now() >= deadline || !(await authorized(current))) return stop();
          if (current.version !== revision) {
            revision = current.version;
            send('event: changed\ndata: {}\n\n');
          } else if (++ticks % HEARTBEAT_EVERY === 0) {
            send(': keepalive\n\n');
          }
        } catch {
          return stop();
        }
        if (!closed) timer = setTimeout(() => void check(), CHECK_MS);
      };
      request.signal.addEventListener('abort', stop, { once: true });
      if (request.signal.aborted) return stop();
      send('retry: ' + RECONNECT_MS + '\nevent: ready\ndata: {}\n\n');
      timer = setTimeout(() => void check(), CHECK_MS);
    },
    cancel() {
      stopStream();
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
