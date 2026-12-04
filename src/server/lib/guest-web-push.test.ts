import { describe, expect, it, vi } from 'vitest';
import { createECDH } from 'node:crypto';
import {
  MAX_GUEST_PUSH_SUBSCRIPTIONS,
  activeGuestPushSubscriptions,
  currentGuestPushSubscription,
  guestPushPublicKey,
  sendGuestReceiptPush,
  validGuestPushEndpoint,
  validGuestPushSubscription,
  validStoredGuestPushSubscriptions,
} from './guest-web-push';

const { resolveSession, sendNotification, setVapidDetails } = vi.hoisted(() => ({
  resolveSession: vi.fn(),
  sendNotification: vi.fn(),
  setVapidDetails: vi.fn(),
}));
vi.mock('web-push', () => ({ default: { sendNotification, setVapidDetails } }));
vi.mock('./guest-browser-session', () => ({ resolveGuestBrowserSession: resolveSession }));
import { newGuestLinkSecret, hashGuestLinkSecret } from './guest-link-secret';
import type { PrismaClient } from '@/generated/prisma/client';

const validSubscription = {
  endpoint: 'https://fcm.googleapis.com/fcm/send/test-token',
  keys: {
    p256dh: Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)]).toString('base64url'),
    auth: Buffer.alloc(16, 2).toString('base64url'),
  },
};

describe('5.12 guest Web Push safety and fallback', () => {
  it('allows public push gateways but rejects intranet, URLs with credentials and lookalike domains', () => {
    for (const endpoint of [
      'https://fcm.googleapis.com/fcm/send/a',
      'https://updates.push.services.mozilla.com/wpush/v2/test',
      'https://web.push.apple.com/QAB',
      'https://wns2-sg2p.notify.windows.com/?token=example',
    ]) {
      expect(validGuestPushEndpoint(endpoint), endpoint).toBe(true);
    }
    for (const endpoint of [
      'http://fcm.googleapis.com/send/a',
      'http://127.0.0.1:3000/api/admin',
      'https://127.0.0.1/internal',
      'https://localhost/private',
      'https://fcm.googleapis.com.attacker.example/fcm/send',
      'https://user:pass@fcm.googleapis.com/endpoint',
      'https://fcm.googleapis.com:444/endpoint',
      'https://fcm.googleapis.com/endpoint#fragment',
      'https://example.org/push',
    ]) {
      expect(validGuestPushEndpoint(endpoint), endpoint).toBe(false);
    }
  });

  it('bounds encrypted subscription credentials and strips malformed entries', () => {
    expect(validGuestPushSubscription(validSubscription)).toBe(true);
    expect(
      validGuestPushSubscription({ ...validSubscription, keys: { ...validSubscription.keys, auth: 'wrong' } }),
    ).toBe(false);
    expect(validGuestPushSubscription({ ...validSubscription, endpoint: 'https://localhost/secret' })).toBe(false);
    expect(validStoredGuestPushSubscriptions([null, ...Array(9).fill(validSubscription)])).toHaveLength(
      MAX_GUEST_PUSH_SUBSCRIPTIONS,
    );
  });

  it('a rotated guest personal credential cannot receive notifications on a prior device', () => {
    const oldPersonToken = '11111111-1111-4111-8111-111111111111';
    const newPersonToken = '22222222-2222-4222-8222-222222222222';
    const bound = { ...validSubscription, browserSessionId: oldPersonToken };
    expect(activeGuestPushSubscriptions([{ ...validSubscription, tokenBinding: 'legacy' }])).toEqual([]);
    expect(activeGuestPushSubscriptions([bound], oldPersonToken)).toEqual([bound]);
    expect(activeGuestPushSubscriptions([bound], newPersonToken)).toEqual([]);
    expect(activeGuestPushSubscriptions([validSubscription], oldPersonToken)).toEqual([]);
  });

  it('advertises only a matching valid VAPID key pair', () => {
    const previous = [process.env.WEB_PUSH_VAPID_PUBLIC_KEY, process.env.WEB_PUSH_VAPID_PRIVATE_KEY];
    const keys = ['WEB_PUSH_VAPID_PUBLIC_KEY', 'WEB_PUSH_VAPID_PRIVATE_KEY'] as const;
    try {
      const key = createECDH('prime256v1');
      key.generateKeys();
      process.env.WEB_PUSH_VAPID_PUBLIC_KEY = key.getPublicKey().toString('base64url');
      process.env.WEB_PUSH_VAPID_PRIVATE_KEY = key.getPrivateKey().toString('base64url');
      expect(guestPushPublicKey()).toBe(process.env.WEB_PUSH_VAPID_PUBLIC_KEY);
      // The production secret loader provides only the private scalar.
      const expectedPublic = key.getPublicKey().toString('base64url');
      delete process.env.WEB_PUSH_VAPID_PUBLIC_KEY;
      expect(guestPushPublicKey()).toBe(expectedPublic);
      expect(guestPushPublicKey()).toBe(expectedPublic);
      process.env.WEB_PUSH_VAPID_PUBLIC_KEY = expectedPublic;
      const other = createECDH('prime256v1');
      other.generateKeys();
      process.env.WEB_PUSH_VAPID_PRIVATE_KEY = other.getPrivateKey().toString('base64url');
      expect(guestPushPublicKey()).toBeNull();
      process.env.WEB_PUSH_VAPID_PRIVATE_KEY = Buffer.alloc(32).toString('base64url');
      expect(guestPushPublicKey()).toBeNull();
    } finally {
      keys.forEach((name, index) => {
        if (previous[index] === undefined) delete process.env[name];
        else process.env[name] = previous[index];
      });
    }
  });

  it('does not advertise unconfigured Web Push while on-site unread notices still work', () => {
    const oldPublic = process.env.WEB_PUSH_VAPID_PUBLIC_KEY;
    const oldPrivate = process.env.WEB_PUSH_VAPID_PRIVATE_KEY;
    try {
      delete process.env.WEB_PUSH_VAPID_PUBLIC_KEY;
      delete process.env.WEB_PUSH_VAPID_PRIVATE_KEY;
      expect(guestPushPublicKey()).toBeNull();
    } finally {
      if (oldPublic === undefined) delete process.env.WEB_PUSH_VAPID_PUBLIC_KEY;
      else process.env.WEB_PUSH_VAPID_PUBLIC_KEY = oldPublic;
      if (oldPrivate === undefined) delete process.env.WEB_PUSH_VAPID_PRIVATE_KEY;
      else process.env.WEB_PUSH_VAPID_PRIVATE_KEY = oldPrivate;
    }
  });
});

describe('delivery eligibility rechecked after payment commit', () => {
  function fixture() {
    resolveSession.mockReset();
    const token = newGuestLinkSecret(),
      receiptId = 'qa-receipt',
      personId = 'qa-person';
    const id = '11111111-1111-4111-8111-111111111111';
    const subscription = { ...validSubscription, browserSessionId: id };
    const notice = { id: 'qa-notice' };
    const person = {
      id: personId,
      paymentVerifiedAt: '2026-01-01T00:00:00Z',
      paymentReceiptNotification: notice,
      guestPushSubscriptions: [subscription],
    };
    const receipt = { status: 'FINALIZED', expiresAt: new Date(Date.now() + 60000), people: [person] };
    const live = { id, receiptId, personId, shareDigest: hashGuestLinkSecret(token), keyThumbprint: 'qa-key' };
    resolveSession.mockResolvedValue(live);
    const read = vi.fn().mockResolvedValue(receipt);
    const store = { guestSplit: { findUnique: read } } as unknown as PrismaClient;
    const delivery = { receiptId, personId, notificationId: notice.id, subscriptions: [subscription] };
    const check = () => currentGuestPushSubscription(store, delivery, subscription, token, 'confirmed');
    return { token, receipt, person, live, read, store, delivery, subscription, check };
  }
  it('requests a five-minute external TTL only for eligible subscriptions', async () => {
    const f = fixture();
    const vapid = createECDH('prime256v1');
    vapid.generateKeys();
    vi.stubEnv('WEB_PUSH_VAPID_PUBLIC_KEY', vapid.getPublicKey().toString('base64url'));
    vi.stubEnv('WEB_PUSH_VAPID_PRIVATE_KEY', vapid.getPrivateKey().toString('base64url'));
    sendNotification.mockClear();
    try {
      await sendGuestReceiptPush(f.store, f.delivery, '/split/' + f.token + '/claim');
      expect(sendNotification).toHaveBeenCalledTimes(1);
      expect(sendNotification.mock.calls[0]?.[2]).toEqual({ TTL: 300, timeout: 3500 });
      resolveSession.mockRejectedValue(Error('revoked'));
      await sendGuestReceiptPush(f.store, f.delivery, '/split/' + f.token + '/claim');
      expect(sendNotification).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it('only dispatches current subscribed endpoint for the correct live session and unread notice', async () => {
    const f = fixture();
    expect(await f.check()).toEqual(f.subscription);
    expect(resolveSession).toHaveBeenCalledTimes(2);
    expect(f.read).toHaveBeenCalledTimes(1);
    expect(
      await currentGuestPushSubscription(
        f.store,
        { ...f.delivery, personId: 'other' },
        f.subscription,
        f.token,
        'confirmed',
      ),
    ).toBeNull();
    expect(await currentGuestPushSubscription(f.store, f.delivery, validSubscription, f.token, 'confirmed')).toBeNull();
  });
  it('refuses revoked, expired, wrong-scope or replaced sessions, including revocation during lookup', async () => {
    const f = fixture();
    resolveSession.mockRejectedValueOnce(Error('revoked'));
    expect(await f.check()).toBeNull();
    resolveSession.mockResolvedValueOnce({ ...f.live, shareDigest: 'other' });
    expect(await f.check()).toBeNull();
    resolveSession.mockResolvedValueOnce(f.live).mockRejectedValueOnce(Error('revoked during lookup'));
    expect(await f.check()).toBeNull();
    resolveSession.mockResolvedValueOnce(f.live).mockResolvedValueOnce({ ...f.live, keyThumbprint: 'replaced' });
    expect(await f.check()).toBeNull();
    f.receipt.expiresAt = new Date(0);
    expect(await f.check()).toBeNull();
  });
  it('refuses unsubscribed, changed credentials, read or superseded notices', async () => {
    const f = fixture();
    f.person.guestPushSubscriptions = [];
    expect(await f.check()).toBeNull();
    f.person.guestPushSubscriptions = [{ ...f.subscription, keys: { ...f.subscription.keys, auth: 'A'.repeat(22) } }];
    expect(await f.check()).toBeNull();
    f.person.guestPushSubscriptions = [f.subscription];
    f.person.paymentReceiptNotification = { id: 'different' };
    expect(await f.check()).toBeNull();
    f.person.paymentReceiptNotification = { id: f.delivery.notificationId, ...{ readAt: '2026-01-01T00:00:00Z' } };
    expect(await f.check()).toBeNull();
  });
});
