import { z } from 'zod';
import { db } from '@/server/db';
import { verifiedGuestRequest, requireVerifiedGuestScope } from '@/server/lib/verified-guest-request';
import { guestLinkSecretSchema } from '@/server/lib/guest-link-secret';
import { BROWSER_PROOF_UUID } from '@/lib/browser-proof-contract';
import { readBrowserRequestBody } from '@/server/lib/browser-request-body';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'no-store, private' };
const bodySchema = z.strictObject({ token: guestLinkSecretSchema, sessionId: z.string().regex(BROWSER_PROOF_UUID) });
const denied = () => Response.json({ error: 'Гостевая сессия недоступна.' }, { status: 403, headers });
export async function POST(request: Request) {
  try {
    const guest = await verifiedGuestRequest(db, request);
    if (!guest) return denied();
    const body = await readBrowserRequestBody(request, 65_536);
    const parsed = bodySchema.safeParse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)));
    if (!parsed.success) return denied();
    const result = await requireVerifiedGuestScope(db, guest, parsed.data);
    return Response.json({ sessionId: result.id, personId: result.personId, name: result.name }, { headers });
  } catch {
    return denied();
  }
}
