import { z } from 'zod';
export const CRYPTO_FRAME_MAX = 34 * 1024 * 1024;
export const CRYPTO_PAYLOAD_MAX = 24 * 1024 * 1024;
export const CRYPTO_KEY_MAX = 64 * 1024;
const fingerprint = z.string().regex(/^[a-f0-9]{40}$/u);
const base64 = (bytes: number) =>
  z
    .string()
    .min(4)
    .max(Math.ceil(bytes / 3) * 4)
    .regex(/^[A-Za-z0-9+/]+={0,2}$/u);
export const publicKeySchema = z.strictObject({
  fingerprint,
  signingFingerprint: fingerprint,
  encryptionFingerprint: fingerprint,
  expiresAt: z.string().datetime({ offset: true }).nullable(),
  publicArmor: z.string().min(1).max(CRYPTO_KEY_MAX),
  revoked: z.boolean(),
});
export const keyRoleSchema = z.enum(['inspect', 'sign', 'decrypt']);
export type CryptoRole = z.infer<typeof keyRoleSchema>;
export const workerRequestSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('inspect'), armor: base64(CRYPTO_KEY_MAX) }),
  z.strictObject({ action: z.literal('revocation'), key: publicKeySchema, armor: base64(CRYPTO_KEY_MAX) }),
  z.strictObject({ action: z.literal('challenge'), key: publicKeySchema, nonce: base64(32) }),
  z.strictObject({
    action: z.literal('proof'),
    key: publicKeySchema,
    nonce: base64(32),
    signature: base64(CRYPTO_KEY_MAX),
  }),
  z.strictObject({ action: z.literal('serverPublic') }),
  z.strictObject({
    action: z.literal('decrypt'),
    key: publicKeySchema,
    serverFingerprint: fingerprint,
    container: base64(CRYPTO_PAYLOAD_MAX),
    format: z
      .strictObject({
        schemaVersion: z.literal(2),
        direction: z.enum(['analysis', 'decision_review']),
      })
      .optional(),
  }),
  z.strictObject({
    action: z.literal('sign'),
    key: publicKeySchema,
    serverFingerprint: fingerprint,
    envelope: base64(CRYPTO_PAYLOAD_MAX),
    format: z.strictObject({ schemaVersion: z.literal(2), direction: z.literal('decisions') }).optional(),
  }),
]);
export type WorkerRequest = z.infer<typeof workerRequestSchema>;
export const workerResponseSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('key'), key: publicKeySchema }),
  z.strictObject({ type: z.literal('bytes'), data: base64(CRYPTO_PAYLOAD_MAX) }),
  z.strictObject({ type: z.literal('proof'), verified: z.literal(true) }),
  z.strictObject({ type: z.literal('error') }),
]);
export type WorkerResponse = z.infer<typeof workerResponseSchema>;
export const cryptoSocket = (role: CryptoRole) => '/run/billok-crypto-' + role + '/worker.sock';
export function roleAllows(role: CryptoRole, action: WorkerRequest['action']) {
  if (role === 'inspect') return ['inspect', 'revocation', 'challenge', 'proof'].includes(action);
  return action === 'serverPublic' || action === role;
}
