import { z } from 'zod';
import { db } from '@/server/db';
import { verifyBrowserEnrollmentRequest } from '@/server/lib/browser-enrollment';
import { exchangeGroupGuestLink } from '@/server/lib/group-guest-access';
import { guestLinkSecretSchema } from '@/server/lib/guest-link-secret';
import { checkTokenRateLimit } from '@/server/lib/rate-limit';
import { getClientIp } from '@/server/lib/client-ip';
import { BROWSER_PROOF_UUID } from '@/lib/browser-proof-contract';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'no-store, private' };
const schema = z.strictObject({ linkId: z.string().regex(BROWSER_PROOF_UUID), secret: guestLinkSecretSchema });
const denied = () => Response.json({ error: 'Персональная ссылка группы недоступна.' }, { status: 403, headers });

export async function POST(request: Request) {
  if (
    !checkTokenRateLimit('group-guest-exchange-ip:' + getClientIp(request.headers), 120, 60_000).allowed ||
    !checkTokenRateLimit('group-guest-exchange-global', 3000, 60_000).allowed
  )
    return Response.json({ error: 'Слишком много попыток.' }, { status: 429, headers });
  try {
    const { enrollment, body } = await verifyBrowserEnrollmentRequest(db, request);
    const parsed = schema.safeParse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)));
    if (!parsed.success) return denied();
    if (!checkTokenRateLimit('group-guest-exchange-link:' + parsed.data.linkId, 120, 60_000).allowed)
      return Response.json({ error: 'Слишком много попыток.' }, { status: 429, headers });
    return Response.json(await exchangeGroupGuestLink(db, { ...parsed.data, enrollment }), { headers });
  } catch {
    return denied();
  }
}
