import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

/** Issue #1 6.9: external provider absence is the security boundary.
 * Passkey one-time tickets are the only sign-in credentials.
 */
const { nextAuth, authMock, consumeTicket, enrollment, verifiedHttp, db, logger } = vi.hoisted(() => ({
  nextAuth: vi.fn(),
  authMock: vi.fn(),
  consumeTicket: vi.fn(),
  enrollment: vi.fn(),
  verifiedHttp: vi.fn(),
  db: { user: { findUnique: vi.fn() } },
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('next-auth', () => ({ default: nextAuth }));
vi.mock('next-auth/providers/credentials', () => ({
  default: vi.fn((options) => ({ id: 'credentials', ...options })),
}));
vi.mock('./db', () => ({ db }));
vi.mock('./lib/logger', () => ({ logger }));
vi.mock('./lib/browser-enrollment', () => ({
  currentBrowserEnrollment: enrollment,
  rememberIssuedBrowserSession: vi.fn(),
}));
vi.mock('./lib/verified-account-request', () => ({
  currentVerifiedAuthHttpAccount: verifiedHttp,
  revokeFromVerifiedAuthEvent: vi.fn(),
}));
vi.mock('./lib/passkey-login', () => ({ consumePasskeyLoginTicket: consumeTicket }));

interface AuthConfig {
  providers: { id: string; [key: string]: unknown }[];
  session: { strategy: string; maxAge: number };
  adapter?: unknown;
  callbacks: {
    jwt: (input: {
      token: Record<string, unknown>;
      user?: { id: string; name?: string; sessionSecurityVersion?: number };
    }) => Promise<Record<string, unknown>>;
    session: (input: { session: { user: { id?: string; name?: string | null } }; token: Record<string, unknown> }) => {
      user: { id?: string; name?: string | null };
    };
  };
}

const externalEnv = {
  GOOGLE_CLIENT_ID: 'fake-client',
  GOOGLE_CLIENT_SECRET: 'fake-secret',
  OIDC_ISSUER: 'https://sso.example.invalid',
  OIDC_CLIENT_ID: 'fake-id',
  OIDC_CLIENT_SECRET: 'fake-secret',
  OIDC_AUTO_REGISTER: 'true',
  OIDC_ALLOW_EMAIL_LINKING: 'true',
  AUTH_GOOGLE_ID: 'fake-client-autoconfig',
  AUTH_GOOGLE_SECRET: 'fake-client-secret',
  AUTH_OIDC_ID: 'fake-oidc-client',
  AUTH_OIDC_SECRET: 'fake-oidc-secret',
  AUTH_EMAIL_SERVER: 'smtp://fake:fake@localhost:2525',
  AUTH_EMAIL_FROM: 'someone@example.ru',
  EMAIL_SERVER_HOST: 'smtp.example.invalid',
  EMAIL_SERVER_USER: 'account@example.ru',
  EMAIL_SERVER_PASSWORD: 'fake-smtp-secret',
};

async function loadAuth(overrides: Record<string, string> = {}): Promise<AuthConfig> {
  for (const key of Object.keys(externalEnv)) vi.stubEnv(key, '');
  for (const [key, value] of Object.entries(overrides)) vi.stubEnv(key, value);
  vi.resetModules();
  let config: AuthConfig | undefined;
  nextAuth.mockImplementation((value: AuthConfig) => {
    config = value;
    return { auth: authMock, handlers: {}, signIn: vi.fn(), signOut: vi.fn() };
  });
  await import('./auth');
  if (!config) throw new Error('NextAuth config was not captured');
  return config;
}

beforeEach(() => {
  vi.clearAllMocks();
  enrollment.mockReset();
  verifiedHttp.mockReset();
  db.user.findUnique.mockResolvedValue({
    name: 'Анна',
    email: 'anna@mail.ru',
    emailVerified: new Date('2026-11-01T00:00:00Z'),
    suspendedAt: null,
    sessionSecurityVersion: 0,
  });
  authMock.mockResolvedValue(null);
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe('Issue #1 6.9: no hidden provider can be enabled by configuration', () => {
  test('SMTP configured for registration never becomes an email sign-in method', async () => {
    const config = await loadAuth(externalEnv);
    expect(config.providers.map((p) => p.id)).toEqual(['passkey']);
    expect(config.adapter).toBeUndefined();
    expect(config.session).toEqual({ strategy: 'jwt', maxAge: 12 * 60 * 60 });
    expect(config.providers.find((p) => p.id === 'passkey')).toBeDefined();
    expect(JSON.stringify(config.providers)).not.toContain('fake-smtp-secret');
    expect(JSON.stringify(config.providers)).not.toContain('fake-client');
    expect(JSON.stringify(config.providers)).not.toContain('fake-secret');
  });

  test('Google, OIDC and Magic Link remain absent for any old configuration', async () => {
    for (const env of [{}, externalEnv, { ...externalEnv, EMAIL_SERVER_HOST: '' }]) {
      const config = await loadAuth(env);
      const ids = config.providers.map((provider) => provider.id);
      expect(ids).toEqual(['passkey']);
      expect(ids).not.toContain('google');
      expect(ids).not.toContain('oidc');
      expect(ids).not.toContain('nodemailer');
      expect(config.adapter).toBeUndefined();
    }
  });

  test('the Passkey provider delegates only a one-time verified ticket to the session consumer', async () => {
    const config = await loadAuth(externalEnv);
    const passkey = config.providers.find((provider) => provider.id === 'passkey');
    expect(passkey).toBeDefined();
    expect(Object.keys((passkey?.credentials ?? {}) as object)).toEqual(['ticket']);
    const authorize = passkey?.authorize as (credentials: { ticket?: string; email?: string }) => Promise<unknown>;
    expect(typeof authorize).toBe('function');
    expect(await authorize({ ticket: 'stolen-ticket' })).toBeNull();
    expect(consumeTicket).not.toHaveBeenCalled();
    const verified = { keyThumbprint: 'a'.repeat(64), keyX: 'x', keyY: 'y' };
    enrollment.mockReturnValue(verified);
    consumeTicket.mockResolvedValueOnce({
      id: 'verified-user',
      email: 'anna@example.ru',
      name: 'Анна',
    });
    expect(await authorize({ ticket: 'signed-and-consumed-proof' })).toMatchObject({ id: 'verified-user' });
    expect(consumeTicket).toHaveBeenCalledWith({ db, token: 'signed-and-consumed-proof', enrollment: verified });
    consumeTicket.mockResolvedValueOnce(null);
    expect(await authorize({ email: 'anna@example.ru' })).toBeNull();
    expect(consumeTicket).toHaveBeenCalledWith({ db, token: undefined, enrollment: verified });
  });

  test('profile refresh remains supported without an external linking callback', async () => {
    const config = await loadAuth(externalEnv);
    const token = await config.callbacks.jwt({
      token: {},
      user: { id: 'user-1', name: 'Анна', sessionSecurityVersion: 0 },
    });
    expect(token).toMatchObject({
      id: 'user-1',
      name: 'Анна',
      sessionSecurityVersion: 0,
      sessionSecurityValid: true,
    });
    const session = config.callbacks.session({ session: { user: {} }, token });
    expect(session.user).toMatchObject({ id: 'user-1', name: 'Анна', email: 'anna@mail.ru' });
    expect(session.user).not.toHaveProperty('locale');
    expect(token).not.toHaveProperty('locale');
    expect(db.user.findUnique).toHaveBeenCalledWith({
      where: { id: 'user-1' },
      select: {
        name: true,
        email: true,
        emailVerified: true,
        suspendedAt: true,
        sessionSecurityVersion: true,
      },
    });
  });
});

describe('Issue #1 6.8.1.1: JWT revocation after recovery', () => {
  test('6.14.2: a previously valid JWT immediately loses its user when stored email moves outside .ru/.su', async () => {
    const config = await loadAuth();
    const signed = await config.callbacks.jwt({ token: {}, user: { id: 'user-1', sessionSecurityVersion: 0 } });
    expect(signed.sessionSecurityValid).toBe(true);
    for (const email of ['anna@example.com', 'anna@mail.ru.evil.com', 'anna@domain.рф']) {
      db.user.findUnique.mockResolvedValueOnce({
        name: 'Анна',
        email,
        emailVerified: new Date(),
        suspendedAt: null,
        sessionSecurityVersion: 0,
      });
      const revoked = await config.callbacks.jwt({ token: { ...signed } });
      expect(revoked.sessionSecurityValid).toBe(false);
      expect(config.callbacks.session({ session: { user: {} }, token: revoked }).user).toBeUndefined();
    }
  });

  test('rejects a JWT from another logical session in a verified HTTP callback', async () => {
    const config = await loadAuth();
    const id = 'a4d126f9-2bb1-4da9-8be8-a9fbbbe2fa13';
    const token = { id: 'user-1', browserSessionId: id, sessionSecurityVersion: 0, sessionSecurityValid: true };
    verifiedHttp.mockReturnValue({ userId: 'user-1', id: '2c12937b-21bd-48c6-ae93-bd382686a965', version: 0 });
    const rejected = await config.callbacks.jwt({ token: { ...token } });
    expect(rejected.sessionSecurityValid).toBe(false);
    expect(config.callbacks.session({ session: { user: {} }, token: rejected }).user).toBeUndefined();
    verifiedHttp.mockReturnValue({ userId: 'user-1', id, version: 0 });
    const valid = await config.callbacks.jwt({ token: { ...token } });
    expect(valid.sessionSecurityValid).toBe(true);
    expect(valid.browserSessionId).toBe(id);
  });

  test('rejects all prior sessions after the database security version rotates', async () => {
    const config = await loadAuth();
    const previous = await config.callbacks.jwt({
      token: {},
      user: { id: 'user-1', name: 'Анна', sessionSecurityVersion: 0 },
    });
    expect(config.callbacks.session({ session: { user: {} }, token: previous }).user?.id).toBe('user-1');
    db.user.findUnique.mockResolvedValueOnce({
      name: 'Анна',
      email: 'anna@mail.ru',
      emailVerified: new Date(),
      suspendedAt: null,
      sessionSecurityVersion: 1,
    });
    const invalidated = await config.callbacks.jwt({ token: previous });
    expect(invalidated.sessionSecurityValid).toBe(false);
    const rejectedSession = config.callbacks.session({ session: { user: {} }, token: invalidated });
    expect(rejectedSession.user).toBeUndefined();
    // NextAuth's server wrapper uses this merge, unlike the public session endpoint.
    const serverSession = Object.assign({ user: invalidated }, rejectedSession);
    expect(serverSession.user).toBeUndefined();
    expect(JSON.parse(JSON.stringify(serverSession))).not.toHaveProperty('user');
  });

  test('rejects a login ticket consumed before a concurrent account security rotation', async () => {
    const config = await loadAuth();
    db.user.findUnique.mockResolvedValueOnce({
      name: 'Анна',
      email: 'new@mail.ru',
      emailVerified: new Date(),
      suspendedAt: null,
      sessionSecurityVersion: 1,
    });
    const token = await config.callbacks.jwt({ token: {}, user: { id: 'user-1', sessionSecurityVersion: 0 } });
    expect(token.sessionSecurityValid).toBe(false);
    expect(config.callbacks.session({ session: { user: {} }, token }).user).toBeUndefined();
  });

  test('rejects JWTs without an issued security version even if they contain a user id', async () => {
    const config = await loadAuth();
    const legacy = await config.callbacks.jwt({ token: { id: 'user-1', name: 'Анна' } });
    expect(legacy.sessionSecurityValid).toBe(false);
    expect(config.callbacks.session({ session: { user: {} }, token: legacy }).user).toBeUndefined();
  });

  test('fails closed during database outage and for suspended or unverified users', async () => {
    const config = await loadAuth();
    const token = await config.callbacks.jwt({ token: {}, user: { id: 'user-1', sessionSecurityVersion: 0 } });
    for (const state of [
      { name: 'Анна', emailVerified: null, suspendedAt: null, sessionSecurityVersion: 0 },
      { name: 'Анна', emailVerified: new Date(), suspendedAt: new Date(), sessionSecurityVersion: 0 },
      null,
    ]) {
      db.user.findUnique.mockResolvedValueOnce(state);
      const invalid = await config.callbacks.jwt({ token: { ...token } });
      expect(config.callbacks.session({ session: { user: {} }, token: invalid }).user).toBeUndefined();
    }
    db.user.findUnique.mockRejectedValueOnce(new Error('database unreachable'));
    const unavailable = await config.callbacks.jwt({ token: { ...token } });
    expect(config.callbacks.session({ session: { user: {} }, token: unavailable }).user).toBeUndefined();
  });

  test('a fresh verified Passkey ticket mints a JWT with the new security version', async () => {
    const config = await loadAuth();
    db.user.findUnique.mockResolvedValueOnce({
      name: 'Анна',
      email: 'anna@mail.ru',
      emailVerified: new Date(),
      suspendedAt: null,
      sessionSecurityVersion: 3,
    });
    const renewed = await config.callbacks.jwt({ token: {}, user: { id: 'user-1', sessionSecurityVersion: 3 } });
    expect(renewed.sessionSecurityVersion).toBe(3);
    expect(config.callbacks.session({ session: { user: {} }, token: renewed }).user?.id).toBe('user-1');
  });
});

describe('Issue #1 6.12.3: Passkey login has an independent impersonation binding', () => {
  test('fresh login rotates nonce, JWT refresh preserves it, session response does not expose it', async () => {
    const config = await loadAuth();
    const first = await config.callbacks.jwt({ token: {}, user: { id: 'owner-1', sessionSecurityVersion: 0 } });
    const nonce = first.impersonationSessionNonce;
    expect(typeof nonce).toBe('string');
    expect(Buffer.from(nonce as string, 'base64url')).toHaveLength(32);
    const refresh = await config.callbacks.jwt({ token: first });
    expect(refresh.impersonationSessionNonce).toBe(nonce);
    const second = await config.callbacks.jwt({ token: {}, user: { id: 'owner-1', sessionSecurityVersion: 0 } });
    expect(second.impersonationSessionNonce).not.toBe(nonce);
    const visible = config.callbacks.session({ session: { user: {} }, token: first });
    expect(JSON.stringify(visible)).not.toContain(nonce as string);
  });
});
