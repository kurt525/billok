import { createHash, randomBytes } from 'node:crypto';
import {
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
  type AuthenticationResponseJSON,
} from '@simplewebauthn/server';
import { type PrismaClient } from '@/generated/prisma/client';
import { AppError } from './app-error';
import type { VerifiedBrowserEnrollment } from './browser-enrollment';
import { createAccountBrowserSession, requireSessionCutover } from './account-browser-session';
import { hashWebAuthnBinding } from './webauthn-registration';
import { isAllowedRegistrationEmailDomain } from './registration-email-domain';
import { readBillokWebAuthnRelyingParty, WEBAUTHN_CHALLENGE_TTL_MS } from './webauthn-relying-party';

export const WEBAUTHN_LOGIN_BINDING_COOKIE = 'billok-passkey-login';
export const PASSKEY_LOGIN_TICKET_TTL_MS = 60_000;
const SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

/** Challenge is not itself a credential; a valid signature is always required. */
export async function beginPasskeyLogin(input: {
  db: PrismaClient;
  bindingSecret: string;
  enrollment: VerifiedBrowserEnrollment;
  env?: Readonly<Record<string, string | undefined>>;
  now?: Date;
}) {
  const now = input.now ?? new Date();
  await requireSessionCutover(input.db);
  const rp = readBillokWebAuthnRelyingParty(input.env ?? process.env);
  const options = await generateAuthenticationOptions({
    rpID: rp.rpId,
    userVerification: 'required',
    timeout: WEBAUTHN_CHALLENGE_TTL_MS,
    // No allowCredentials: discoverable passkeys, no email/username enumeration.
  });
  await input.db.webAuthnChallenge.create({
    data: {
      challengeHash: sha256(options.challenge),
      bindingHash: hashWebAuthnBinding(input.bindingSecret),
      purpose: 'LOGIN',
      browserKeyThumbprint: input.enrollment.keyThumbprint,
      expiresAt: new Date(now.getTime() + WEBAUTHN_CHALLENGE_TTL_MS),
    },
  });
  return options;
}

function responseChallenge(response: AuthenticationResponseJSON): string {
  try {
    const data = JSON.parse(Buffer.from(response.response.clientDataJSON, 'base64url').toString('utf8')) as {
      challenge?: unknown;
    };
    if (typeof data.challenge !== 'string' || !SECRET_PATTERN.test(data.challenge)) {
      throw new Error('Malformed WebAuthn challenge');
    }
    return data.challenge;
  } catch {
    throw new AppError('FORBIDDEN');
  }
}

export async function finishPasskeyLogin(input: {
  db: PrismaClient;
  bindingSecret: string;
  enrollment: VerifiedBrowserEnrollment;
  response: AuthenticationResponseJSON;
  now?: Date;
  env?: Readonly<Record<string, string | undefined>>;
}): Promise<{ loginTicket: string }> {
  const now = input.now ?? new Date();
  const bindingHash = hashWebAuthnBinding(input.bindingSecret);
  const challengeHash = sha256(responseChallenge(input.response));
  const challenge = await input.db.webAuthnChallenge.findUnique({ where: { challengeHash } });
  if (
    !challenge ||
    challenge.purpose !== 'LOGIN' ||
    challenge.bindingHash !== bindingHash ||
    challenge.browserKeyThumbprint !== input.enrollment.keyThumbprint ||
    challenge.usedAt ||
    challenge.expiresAt <= now
  ) {
    throw new AppError('FORBIDDEN');
  }
  // Credential ID is an untrusted lookup hint until the signature is verified.
  if (typeof input.response.id !== 'string' || input.response.id.length > 512) {
    throw new AppError('FORBIDDEN');
  }
  const passkey = await input.db.passkeyCredential.findUnique({
    where: { credentialId: input.response.id },
    include: {
      user: {
        select: {
          id: true,
          email: true,
          emailVerified: true,
          suspendedAt: true,
          isPlaceholder: true,
          sessionSecurityVersion: true,
        },
      },
    },
  });
  if (
    !passkey ||
    passkey.revokedAt ||
    !passkey.user.emailVerified ||
    !isAllowedRegistrationEmailDomain(passkey.user.email) ||
    passkey.user.suspendedAt ||
    passkey.user.isPlaceholder ||
    passkey.signCount < 0 ||
    passkey.signCount > BigInt(Number.MAX_SAFE_INTEGER)
  ) {
    throw new AppError('FORBIDDEN');
  }
  const rp = readBillokWebAuthnRelyingParty(input.env ?? process.env);
  let verified: Awaited<ReturnType<typeof verifyAuthenticationResponse>>;
  try {
    verified = await verifyAuthenticationResponse({
      response: input.response,
      expectedChallenge: (received) => sha256(received) === challenge.challengeHash,
      expectedOrigin: rp.origin,
      expectedRPID: rp.rpId,
      requireUserVerification: true,
      credential: {
        id: passkey.credentialId,
        publicKey: new Uint8Array(passkey.publicKey),
        counter: Number(passkey.signCount),
        transports: passkey.transports,
      },
    });
  } catch {
    throw new AppError('FORBIDDEN');
  }
  if (
    !verified.verified ||
    !verified.authenticationInfo.userVerified ||
    verified.authenticationInfo.credentialID !== passkey.credentialId
  ) {
    throw new AppError('FORBIDDEN');
  }
  const newCounter = verified.authenticationInfo.newCounter;
  if (
    !Number.isSafeInteger(newCounter) ||
    newCounter < 0 ||
    // Single-device counters must advance; multi-device credentials may remain at zero.
    ((newCounter !== 0 || passkey.signCount !== BigInt(0)) && BigInt(newCounter) <= passkey.signCount)
  ) {
    throw new AppError('FORBIDDEN');
  }
  const ticket = randomBytes(32).toString('base64url');
  await input.db.$transaction(async (tx) => {
    // The User row is locked FIRST, before the credential. Recovery and
    // targeted revocation also lock User first, so the operations serialize
    // without a lock-order inversion and stale session tickets cannot win.
    await tx.$queryRawUnsafe('SELECT id FROM "User" WHERE id = $1 FOR UPDATE', passkey.user.id);
    await tx.$queryRawUnsafe('SELECT id FROM "PasskeyCredential" WHERE id = $1 FOR UPDATE', passkey.id);
    const current = await tx.passkeyCredential.findUnique({
      where: { id: passkey.id },
      include: {
        user: {
          select: {
            id: true,
            email: true,
            emailVerified: true,
            suspendedAt: true,
            isPlaceholder: true,
            sessionSecurityVersion: true,
          },
        },
      },
    });
    if (
      !current ||
      current.revokedAt ||
      !current.user.emailVerified ||
      !isAllowedRegistrationEmailDomain(current.user.email) ||
      current.user.suspendedAt ||
      current.user.isPlaceholder ||
      current.user.email !== passkey.user.email ||
      current.user.sessionSecurityVersion !== passkey.user.sessionSecurityVersion ||
      current.credentialId !== passkey.credentialId ||
      current.signCount !== passkey.signCount
    ) {
      throw new AppError('FORBIDDEN');
    }
    const consumed = await tx.webAuthnChallenge.updateMany({
      where: {
        id: challenge.id,
        challengeHash,
        bindingHash,
        purpose: 'LOGIN',
        browserKeyThumbprint: input.enrollment.keyThumbprint,
        usedAt: null,
        expiresAt: { gt: now },
      },
      data: { usedAt: now },
    });
    if (consumed.count !== 1) throw new AppError('FORBIDDEN');
    const update = await tx.passkeyCredential.updateMany({
      where: { id: passkey.id, revokedAt: null, signCount: passkey.signCount },
      data: {
        signCount: BigInt(newCounter),
        lastUsedAt: now,
        deviceType: verified.authenticationInfo.credentialDeviceType,
        backedUp: verified.authenticationInfo.credentialBackedUp,
      },
    });
    if (update.count !== 1) throw new AppError('FORBIDDEN');
    await tx.passkeyLoginTicket.create({
      data: {
        tokenHash: sha256(ticket),
        userId: current.user.id,
        browserKeyThumbprint: input.enrollment.keyThumbprint,
        expiresAt: new Date(now.getTime() + PASSKEY_LOGIN_TICKET_TTL_MS),
      },
    });
  });
  return { loginTicket: ticket };
}

/** Called only by the dedicated Auth.js Passkey provider; never from an email link. */
export async function consumePasskeyLoginTicket(input: {
  db: PrismaClient;
  token: unknown;
  enrollment: VerifiedBrowserEnrollment;
  now?: Date;
}) {
  const now = input.now ?? new Date();
  if (typeof input.token !== 'string' || !SECRET_PATTERN.test(input.token)) return null;
  const digest = sha256(input.token);
  return input.db.$transaction(async (tx) => {
    const proof = await tx.passkeyLoginTicket.findUnique({ where: { tokenHash: digest } });
    if (
      !proof ||
      proof.consumedAt ||
      proof.expiresAt <= now ||
      proof.browserKeyThumbprint !== input.enrollment.keyThumbprint
    )
      return null;
    // A concurrent key revoke/recovery must not invalidate the account
    // between ticket redemption and Auth.js JWT creation.
    await tx.$queryRawUnsafe('SELECT id FROM "User" WHERE id = $1 FOR UPDATE', proof.userId);
    const user = await tx.user.findUnique({
      where: { id: proof.userId },
      select: {
        id: true,
        name: true,
        email: true,
        image: true,
        emailVerified: true,
        suspendedAt: true,
        isPlaceholder: true,
        sessionSecurityVersion: true,
        passkeyCredentials: { where: { revokedAt: null }, select: { id: true }, take: 1 },
      },
    });
    if (
      !user ||
      !user.emailVerified ||
      !isAllowedRegistrationEmailDomain(user.email) ||
      user.suspendedAt ||
      user.isPlaceholder ||
      !Number.isSafeInteger(user.sessionSecurityVersion) ||
      user.sessionSecurityVersion < 0 ||
      !user.passkeyCredentials.length
    ) {
      return null;
    }
    const result = await tx.passkeyLoginTicket.updateMany({
      where: {
        id: proof.id,
        tokenHash: digest,
        browserKeyThumbprint: input.enrollment.keyThumbprint,
        consumedAt: null,
        expiresAt: { gt: now },
      },
      data: { consumedAt: now },
    });
    if (result.count !== 1) return null;
    const browserSessionId = await createAccountBrowserSession(tx, {
      userId: user.id,
      version: user.sessionSecurityVersion,
      enrollment: input.enrollment,
      now,
    });
    return {
      browserSessionId,
      id: user.id,
      name: user.name,
      email: user.email,
      image: user.image,
      sessionSecurityVersion: user.sessionSecurityVersion,
    };
  });
}
