/**
 * Disposable CI-only real WebAuthn authentication, no password/session bypass.
 * P-256 keys are paired with public COSE keys in the loopback PostgreSQL seed.
 * The Playwright UI uses Chromium's CTAP2 virtual authenticator. API contexts
 * sign an assertion over a real, browser-bound server challenge.
 */
import { createHash, createPrivateKey, randomUUID, sign } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';

import { newQaProofContext, qaAccountSelector } from './browser-proof-api';
import {
  ACTUAL_RECEIPTS_PASSKEY_RESERVE,
  RECEIPT_TITLE_PASSKEY_RESERVE,
  GROUP_ALLOCATION_PASSKEY_RESERVE,
  EXTRA_MOBILE_PASSKEY_RESERVE,
} from './qa-passkey-reserve';

type Entry = { id: string; privateKey: string; rowId?: string };
type UserFixture = { userHandle: string; credentials: Entry[] };
type Fixtures = Record<string, UserFixture>;

const BASE = process.env.BASE_URL || 'http://localhost:3001';
let cached: Fixtures | undefined;
const sessions = new WeakMap<Page, { cdp: Awaited<ReturnType<BrowserContext['newCDPSession']>>; id: string }>();

function fixture(email: string): UserFixture {
  const path = process.env.BILLOK_QA_PASSKEY_FILE;
  if (!path) throw new Error('Disposable Passkey fixture path missing; never use test keys on production');
  cached ??= JSON.parse(readFileSync(path, 'utf8')) as Fixtures;
  const key = email.split('@', 1)[0]!;
  const value = cached[key];
  if (!value) throw new Error('Unknown disposable Passkey account: ' + key);
  return value;
}

/** Test-only key metadata from disposable CI PostgreSQL. */
export function qaPasskey(email: string, index: number): Entry {
  const entry = fixture(email).credentials[index];
  if (!entry) throw new Error('Missing disposable Passkey #' + index + ' for ' + email);
  return entry;
}

/** Installs one explicit key for the isolated owner multi-key recovery suite. */
export async function installSelectedQaPasskey(page: Page, email: string, index: number) {
  const user = fixture(email);
  const credential = qaPasskey(email, index);
  const { cdp, id } = await enableVirtualPasskey(page);
  await cdp.send('WebAuthn.clearCredentials', { authenticatorId: id });
  await cdp.send('WebAuthn.addCredential', {
    authenticatorId: id,
    credential: {
      credentialId: Buffer.from(credential.id, 'base64url').toString('base64'),
      isResidentCredential: true,
      rpId: 'localhost',
      privateKey: credential.privateKey,
      signCount: 0,
      userHandle: Buffer.from(user.userHandle, 'base64url').toString('base64'),
    },
  });
}

export async function enableVirtualPasskey(page: Page) {
  const existing = sessions.get(page);
  if (existing) return existing;
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  const state = { cdp, id: authenticatorId };
  sessions.set(page, state);
  return state;
}

export async function installSeedPasskey(page: Page, email: string) {
  const user = fixture(email);
  const { cdp, id } = await enableVirtualPasskey(page);
  await cdp.send('WebAuthn.clearCredentials', { authenticatorId: id });
  // Reserve each CI-only WebAuthn credential exactly once per disposable
  // Playwright container. A failed test causes Playwright to restart its worker
  // process, resetting module-level counters; reusing a seeded credential with
  // signCount=0 then fails server-side replay protection on all later tests.
  // Atomic O_EXCL lease files survive those worker restarts and also coordinate
  // the two concurrently running Playwright workers. The QA key file itself
  // stays read-only and real/prod authentication is never changed.
  const info = test.info();
  if (info.parallelIndex !== 0 && info.parallelIndex !== 1) {
    throw new Error('Passkey QA fixture requires exactly the configured two worker slots');
  }
  const allocations = [
    { spec: 'billok-mobile-authenticated.spec.ts', from: 0, to: 0.3 },
    { spec: 'billok-mobile-guest-split.spec.ts', from: 0.3, to: 0.75 },
    { spec: 'billok-mobile-receipt-actions.spec.ts', from: 0.75, to: 0.9 },
    { spec: 'billok-mobile-wide.spec.ts', from: 0.9, to: 0.95 },
    { spec: 'billok-passkey-smoke.spec.ts', from: 0.95, to: 1 },
  ] as const;
  const reserves = [
    { spec: 'billok-mobile-actual-receipts.spec.ts', count: ACTUAL_RECEIPTS_PASSKEY_RESERVE },
    { spec: 'billok-mobile-receipt-title.spec.ts', count: RECEIPT_TITLE_PASSKEY_RESERVE },
    { spec: 'billok-mobile-author-group-allocations.spec.ts', count: GROUP_ALLOCATION_PASSKEY_RESERVE },
  ];
  const reserved = reserves.findIndex(({ spec }) => info.file.endsWith('/' + spec));
  const allocation = allocations.find(({ spec }) => info.file.endsWith('/' + spec));
  if (reserved < 0 && !allocation) throw new Error('Unallocated disposable Passkey test file: ' + info.file);
  const usable = user.credentials.length - 1 - EXTRA_MOBILE_PASSKEY_RESERVE;
  if (usable <= 0) throw new Error('Disposable browser Passkey reserve missing for ' + email);
  const spec = reserved >= 0 ? reserves[reserved]!.spec : allocation!.spec;
  const rangeStart =
    reserved >= 0
      ? 1 + usable + reserves.slice(0, reserved).reduce((sum, range) => sum + range.count, 0)
      : 1 + Math.floor(usable * allocation!.from);
  const rangeEnd = reserved >= 0 ? rangeStart + reserves[reserved]!.count : 1 + Math.floor(usable * allocation!.to);
  const offset = Number.parseInt(process.env.BILLOK_QA_PASSKEY_OFFSET || '0', 10);
  if (!Number.isInteger(offset) || offset < 0 || offset > 20) throw new Error('Invalid test credential offset');
  const leases = '/tmp/billok-qa-passkey-leases/' + spec + '/' + email.split('@', 1)[0];
  mkdirSync(leases, { recursive: true });
  let selected: Entry | undefined;
  for (let i = rangeStart + offset; i < rangeEnd; i++) {
    try {
      // POSIX O_EXCL: exactly one worker/process gets this index. Deliberately
      // never release it, because a successful signature permanently advances
      // the stored sign counter in the short-lived PostgreSQL fixture.
      closeSync(openSync(leases + '/' + i, 'wx', 0o600));
      selected = user.credentials[i];
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  if (!selected) throw new Error('Exhausted disposable Passkeys for ' + spec + '/' + email);
  const credential = selected;
  await cdp.send('WebAuthn.addCredential', {
    authenticatorId: id,
    credential: {
      credentialId: Buffer.from(credential.id, 'base64url').toString('base64'),
      isResidentCredential: true,
      rpId: 'localhost',
      privateKey: credential.privateKey,
      signCount: 0,
      userHandle: Buffer.from(user.userHandle, 'base64url').toString('base64'),
    },
  });
}

/** Real browser-side WebAuthn assertion + server-side verification + Auth.js. */
export async function loginWithPasskey(page: Page, email?: string) {
  if (email) await installSeedPasskey(page, email);
  await page.goto('/login', { waitUntil: 'networkidle' });
  await page.getByTestId('passkey-login').click();
  await expect(page).toHaveURL(/\/dashboard(?:\?.*)?$/, { timeout: 20_000 });
}

/** Real challenge signature; only for the loopback CI PostgreSQL key fixture. */
export function signedQaAssertion(input: {
  email: string;
  credentialIndex: number;
  challenge: string;
  rpId: string;
  // Negative tests MUST re-sign altered assertions, not just tamper the bytes.
  origin?: string;
  rpIdForHash?: string;
  userVerified?: boolean;
}) {
  const { email, credentialIndex, challenge, rpId, origin = BASE, rpIdForHash = rpId, userVerified = true } = input;
  const user = fixture(email);
  const credential = qaPasskey(email, credentialIndex);
  const clientDataJSON = Buffer.from(
    JSON.stringify({
      type: 'webauthn.get',
      challenge,
      origin,
      crossOrigin: false,
    }),
  );
  const rpIdHash = createHash('sha256').update(rpIdForHash).digest();
  // UP=bit0, UV=bit2. Negative test can assert UP only.
  const authenticatorData = Buffer.concat([rpIdHash, Buffer.from([userVerified ? 0x05 : 0x01]), Buffer.alloc(4)]);
  const signedBytes = Buffer.concat([authenticatorData, createHash('sha256').update(clientDataJSON).digest()]);
  const signature = sign(
    'sha256',
    signedBytes,
    createPrivateKey({
      key: Buffer.from(credential.privateKey, 'base64'),
      format: 'der',
      type: 'pkcs8',
    }),
  );
  return {
    id: credential.id,
    rawId: credential.id,
    type: 'public-key',
    response: {
      clientDataJSON: clientDataJSON.toString('base64url'),
      authenticatorData: authenticatorData.toString('base64url'),
      signature: signature.toString('base64url'),
      userHandle: user.userHandle,
    },
    clientExtensionResults: {},
    authenticatorAttachment: 'platform',
  };
}

/**
 * Zero-counter authenticator fixture for non-destructive owner UI scenarios.
 * Only the authenticator assertion is simulated; the real login UI generates
 * and binds its own non-extractable browser key, performs enrollment, verifies
 * the actual signed server challenge and creates its own Auth.js session.
 * The owner has exactly three credentials, shared with destructive lifecycle
 * tests, so these checks must run before any fixture credential is revoked.
 */
export async function loginWithQaZeroCounter(page: Page, email: string, credentialIndex = 0) {
  const origin = new URL(BASE);
  if (origin.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(origin.hostname) || !origin.port)
    throw Error('Disposable loopback QA origin required');
  await page.bringToFront();
  await page.goto('/login', { waitUntil: 'domcontentloaded' });
  const bindingName = '__billokQaZeroCounterAssertion_' + randomUUID().replaceAll('-', '');
  await page.exposeFunction(bindingName, (challenge: string, rpId: string) => {
    if (new URL(page.url()).origin !== origin.origin || rpId !== 'localhost')
      throw Error('Unexpected QA authenticator origin');
    return signedQaAssertion({ email, credentialIndex, challenge, rpId, origin: origin.origin });
  });
  await page.evaluate((bindingName) => {
    const original = navigator.credentials.get.bind(navigator.credentials);
    const decode = (value: string) =>
      Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)).buffer;
    const encode = (value: BufferSource) => {
      const bytes =
        value instanceof ArrayBuffer
          ? new Uint8Array(value)
          : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      return btoa(String.fromCharCode(...bytes))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=/g, '');
    };
    const fixture = window as unknown as Record<
      string,
      (challenge: string, rpId: string) => Promise<ReturnType<typeof signedQaAssertion>>
    >;
    navigator.credentials.get = async (options) => {
      if (!options?.publicKey) return original(options);
      if (location.pathname !== '/login' || !['localhost', '127.0.0.1'].includes(location.hostname))
        throw Error('Disposable QA login only');
      navigator.credentials.get = original;
      const result = await fixture[bindingName]!(
        encode(options.publicKey.challenge),
        options.publicKey.rpId ?? location.hostname,
      );
      return {
        id: result.id,
        rawId: decode(result.rawId),
        type: result.type,
        response: {
          clientDataJSON: decode(result.response.clientDataJSON),
          authenticatorData: decode(result.response.authenticatorData),
          signature: decode(result.response.signature),
          userHandle: decode(result.response.userHandle),
        },
        authenticatorAttachment: result.authenticatorAttachment,
        getClientExtensionResults: () => ({}),
        toJSON: () => result,
      } as PublicKeyCredential;
    };
  }, bindingName);
  await page.getByTestId('passkey-login').click();
  await expect(page).toHaveURL(/\/dashboard(?:\?.*)?$/, { timeout: 20_000 });
  const result = await page.evaluate(async () => {
    const response = await fetch('/api/auth/session', { cache: 'no-store', credentials: 'same-origin' });
    return { status: response.status, email: (await response.json())?.user?.email };
  });
  expect(result).toEqual({ status: 200, email });
}

export async function authedPasskeyContext(email: string, credentialIndex = 0) {
  fixture(email);
  const ctx = await newQaProofContext();
  try {
    const start = await ctx.post('/api/webauthn/authentication/start', { data: {} });
    if (!start.ok()) throw new Error('WebAuthn start denied: ' + start.status());
    const { options } = (await start.json()) as { options: { challenge: string; rpId: string } };
    const assertion = signedQaAssertion({
      email,
      credentialIndex,
      challenge: options.challenge,
      rpId: options.rpId,
    });
    const finish = await ctx.post('/api/webauthn/authentication/finish', {
      data: assertion,
    });
    if (!finish.ok()) throw new Error('WebAuthn signature rejected: ' + finish.status() + ' ' + (await finish.text()));
    const { loginTicket } = (await finish.json()) as { loginTicket: string };
    const csrf = await ctx.get('/api/auth/csrf');
    if (!csrf.ok()) throw new Error('Auth.js CSRF unavailable');
    const { csrfToken } = (await csrf.json()) as { csrfToken: string };
    const result = await ctx.post('/api/auth/callback/passkey', {
      form: { csrfToken, ticket: loginTicket, callbackUrl: BASE + '/dashboard' },
      headers: { 'X-Auth-Return-Redirect': '1' },
      maxRedirects: 0,
    });
    if (result.status() >= 400) throw new Error('Auth.js passkey session rejected: ' + result.status());
    if (!qaAccountSelector(ctx)) throw Error('Auth.js did not issue a logical QA session');
    const confirmed = await ctx.get('/api/auth/session');
    if (!confirmed.ok() || (await confirmed.json())?.user?.email !== email) throw Error('QA login not confirmed');
    return ctx;
  } catch (error) {
    await ctx.dispose();
    throw error;
  }
}
