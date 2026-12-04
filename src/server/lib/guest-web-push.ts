/**
 * Issue #1 / 5.12: optional, explicitly consented Web Push for guests.
 * Never store subscription endpoints or crypto keys in a public receipt.
 * If not configured or unsupported the 5.11 server-backed unread notice
 * continues to work independently.
 */
import { createECDH } from 'node:crypto';
import type { PrismaClient } from '@/generated/prisma/client';
import { BROWSER_PROOF_UUID } from '@/lib/browser-proof-contract';
import { resolveGuestBrowserSession } from './guest-browser-session';
import type { GuestSessionPerson } from './guest-people';
import { shareLookupHash } from './guest-share-link';
import { isGuestLinkSecret } from './guest-link-secret';

export type GuestWebPushSubscription = {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  // Server-owned selector of the consenting browser. Old tokenBinding
  // entries remain inert historical data until explicit re-enrollment.
  browserSessionId?: string;
};

export const MAX_GUEST_PUSH_SUBSCRIPTIONS = 4;

const endpointHosts = [
  'fcm.googleapis.com',
  'android.googleapis.com',
  'push.services.mozilla.com',
  'push.apple.com',
  'notify.windows.com',
];

/** Reject local/IP/intranet endpoints to avoid sending authenticated push POSTs to arbitrary hosts. */
export function validGuestPushEndpoint(raw: string): boolean {
  if (!raw || raw.length > 2048) return false;
  try {
    const url = new URL(raw);
    const hostname = url.hostname.toLowerCase();
    return (
      url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      !url.hash &&
      (!url.port || url.port === '443') &&
      endpointHosts.some((host) => hostname === host || hostname.endsWith('.' + host))
    );
  } catch {
    return false;
  }
}

export function validGuestPushSubscription(value: unknown): value is GuestWebPushSubscription {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<GuestWebPushSubscription>;
  if (typeof candidate.endpoint !== 'string' || !validGuestPushEndpoint(candidate.endpoint)) return false;
  if (!candidate.keys || typeof candidate.keys !== 'object') return false;
  const { p256dh, auth } = candidate.keys;
  if (typeof p256dh !== 'string' || typeof auth !== 'string') return false;
  if (!/^[A-Za-z0-9_-]+$/.test(p256dh) || !/^[A-Za-z0-9_-]+$/.test(auth)) return false;
  const publicKey = Buffer.from(p256dh, 'base64url');
  return publicKey.length === 65 && publicKey[0] === 4 && Buffer.from(auth, 'base64url').length === 16;
}

export function validStoredGuestPushSubscriptions(value: unknown): GuestWebPushSubscription[] {
  if (!Array.isArray(value)) return [];
  return value.filter(validGuestPushSubscription).slice(0, MAX_GUEST_PUSH_SUBSCRIPTIONS);
}

export function activeGuestPushSubscriptions(value: unknown, sessionId?: string): GuestWebPushSubscription[] {
  return validStoredGuestPushSubscriptions(value).filter(
    (subscription) =>
      typeof subscription.browserSessionId === 'string' &&
      BROWSER_PROOF_UUID.test(subscription.browserSessionId) &&
      (sessionId === undefined || subscription.browserSessionId === sessionId),
  );
}

type PushStore = Pick<PrismaClient, 'browserSession' | 'guestSplit' | 'sessionSecurityCutover'>;
export type GuestPushDelivery = {
  receiptId: string;
  personId: string;
  notificationId: string;
  subscriptions: readonly GuestWebPushSubscription[];
};
// Called AFTER payment commit, immediately before dispatch for each
// candidate. Re-read consent, current notification and live session.
// Never let a queued snapshot authorize an already revoked endpoint.
export async function currentGuestPushSubscription(
  store: PushStore,
  delivery: GuestPushDelivery,
  candidate: GuestWebPushSubscription,
  shareToken: string,
  kind: 'confirmed' | 'cancelled',
) {
  if (
    !candidate.browserSessionId ||
    !BROWSER_PROOF_UUID.test(candidate.browserSessionId) ||
    !validGuestPushSubscription(candidate) ||
    !isGuestLinkSecret(shareToken)
  )
    return null;
  try {
    const live = await resolveGuestBrowserSession(store, candidate.browserSessionId);
    if (
      live.receiptId !== delivery.receiptId ||
      live.personId !== delivery.personId ||
      live.shareDigest !== shareLookupHash(shareToken)
    )
      return null;
    const receipt = await store.guestSplit.findUnique({
      where: { id: delivery.receiptId },
      select: { people: true, status: true, expiresAt: true },
    });
    if (!receipt || receipt.status !== 'FINALIZED' || receipt.expiresAt <= new Date() || !Array.isArray(receipt.people))
      return null;
    const person = (receipt.people as GuestSessionPerson[]).find((p) => p.id === delivery.personId);
    if (!person) return null;
    const pending =
      kind === 'confirmed'
        ? !!person.paymentVerifiedAt &&
          person.paymentReceiptNotification?.id === delivery.notificationId &&
          !person.paymentReceiptNotification.readAt
        : !person.paymentVerifiedAt &&
          (person.paymentReceiptCancellationNotifications ?? []).some(
            (n) => n.id === delivery.notificationId && !n.readAt,
          );
    if (!pending) return null;
    const saved = activeGuestPushSubscriptions(person.guestPushSubscriptions, live.id).find(
      (s) =>
        s.endpoint === candidate.endpoint &&
        s.keys.auth === candidate.keys.auth &&
        s.keys.p256dh === candidate.keys.p256dh,
    );
    if (!saved) return null;
    // Last live check closes the race during the consent/notice lookup.
    const rechecked = await resolveGuestBrowserSession(store, live.id);
    return rechecked.receiptId === live.receiptId &&
      rechecked.personId === live.personId &&
      rechecked.keyThumbprint === live.keyThumbprint
      ? saved
      : null;
  } catch {
    return null;
  }
}

function vapidSettings() {
  const configuredPublicKey = process.env.WEB_PUSH_VAPID_PUBLIC_KEY?.trim() ?? '';
  const privateKey = process.env.WEB_PUSH_VAPID_PRIVATE_KEY?.trim() ?? '';
  const subject = process.env.WEB_PUSH_VAPID_SUBJECT?.trim() || 'mailto:noreply@billok.ru';
  if (!/^[A-Za-z0-9_-]+$/.test(privateKey) || Buffer.from(privateKey, 'base64url').length !== 32) return null;
  if (!/^mailto:[^\s@]+@[^\s@]+$/.test(subject) && !/^https:\/\/[^\s]+$/.test(subject)) return null;
  try {
    // Production already loads the private scalar from a root-owned secret.
    // Derive its public point without modifying Compose or duplicating secrets.
    // If a deployment specifies a public key explicitly, require an exact match.
    const key = createECDH('prime256v1');
    key.setPrivateKey(Buffer.from(privateKey, 'base64url'));
    const publicKey = key.getPublicKey().toString('base64url');
    if (configuredPublicKey && configuredPublicKey !== publicKey) return null;
    return { publicKey, privateKey, subject };
  } catch {
    return null;
  }
}

/** Public VAPID key; private key never reaches the browser. */
export function guestPushPublicKey(): string | null {
  return vapidSettings()?.publicKey ?? null;
}

/** Send only AFTER transaction commit. Never let a push outage undo a saved confirmation. */
export async function sendGuestReceiptPush(
  store: PushStore,
  delivery: GuestPushDelivery,
  receiptHref: string,
  kind: 'confirmed' | 'cancelled' = 'confirmed',
): Promise<void> {
  const credentials = vapidSettings();
  if (!credentials || !/^\/split\/[A-Za-z0-9_-]+\/claim$/.test(receiptHref)) return;
  const shareToken = receiptHref.split('/')[2]!;
  const targets = activeGuestPushSubscriptions(delivery.subscriptions);
  if (targets.length === 0) return;
  const { default: webpush } = await import('web-push');
  webpush.setVapidDetails(credentials.subject, credentials.publicKey, credentials.privateKey);
  // No payer phone number, person token, amount or name on a locked device.
  const payload = JSON.stringify({
    title: 'BillOK',
    kind,
    // Generic text only: no receiver phone, bank, amount, identity or token.
    body:
      kind === 'cancelled'
        ? 'Подтверждение поступления отменено. Откройте чек в BillOK.'
        : 'Поступление перевода подтверждено. Откройте чек в BillOK.',
    url: receiptHref,
    tag: 'billok-receipt-' + delivery.notificationId,
  });
  await Promise.allSettled(
    targets.map(async (candidate) => {
      const subscription = await currentGuestPushSubscription(store, delivery, candidate, shareToken, kind);
      if (!subscription) return;
      // A gateway cannot recall an already accepted message. Limit the
      // external queue to 300 seconds; the private inbox remains durable.
      return webpush.sendNotification({ endpoint: subscription.endpoint, keys: subscription.keys }, payload, {
        TTL: 300,
        timeout: 3500,
      });
    }),
  );
}
