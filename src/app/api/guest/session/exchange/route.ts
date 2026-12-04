import { z } from 'zod';
import { AppError } from '@/server/lib/app-error';
import { db } from '@/server/db';
import { verifyBrowserEnrollmentRequest } from '@/server/lib/browser-enrollment';
import { exchangeGuestPersonalLink, previewGuestPersonalLink } from '@/server/lib/guest-browser-session';
import { guestLinkSecretSchema } from '@/server/lib/guest-link-secret';
import { shareLookupHash } from '@/server/lib/guest-share-link';
import { checkTokenRateLimit } from '@/server/lib/rate-limit';
import { getClientIp } from '@/server/lib/client-ip';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'no-store, private' };
const bodySchema = z.strictObject({
  token: guestLinkSecretSchema,
  linkSecret: guestLinkSecretSchema,
  preview: z.literal(true).optional(),
});
const denied = () => Response.json({ error: 'Персональная ссылка недоступна.' }, { status: 403, headers });

export async function POST(request: Request) {
  // Bound anonymous enrollment before expensive verification and nonce
  // insertion. Receipt-specific budget is independent of member writes.
  if (
    !checkTokenRateLimit('guest-link-exchange-ip:' + getClientIp(request.headers), 120, 60_000).allowed ||
    !checkTokenRateLimit('guest-link-exchange-global', 3000, 60_000).allowed
  )
    return Response.json({ error: 'Слишком много попыток.' }, { status: 429, headers });
  try {
    const { enrollment, body } = await verifyBrowserEnrollmentRequest(db, request);
    const parsed = bodySchema.safeParse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)));
    if (!parsed.success) return denied();
    if (!checkTokenRateLimit('guest-link-exchange-receipt:' + shareLookupHash(parsed.data.token), 120, 60_000).allowed)
      return Response.json({ error: 'Слишком много попыток.' }, { status: 429, headers });
    if (parsed.data.preview) {
      try {
        return Response.json(await previewGuestPersonalLink(db, parsed.data.token, parsed.data.linkSecret), {
          headers,
        });
      } catch (error) {
        if (error instanceof AppError && error.code === 'FORBIDDEN' && error.messageKey === 'notParticipant')
          return Response.json({ error: 'Персональная ссылка недоступна.' }, { status: 404, headers });
        return Response.json({ error: 'Не удалось проверить ссылку.' }, { status: 503, headers });
      }
    }
    const result = await exchangeGuestPersonalLink(db, {
      shareToken: parsed.data.token,
      linkSecret: parsed.data.linkSecret,
      enrollment,
    });
    return Response.json(result, { headers });
  } catch {
    return denied();
  }
}
