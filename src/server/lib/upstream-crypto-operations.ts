import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { Prisma, PrismaClient, UpstreamCryptoOperation } from '@/generated/prisma/client';
import { AppError } from './app-error';
import { requireOwner } from './owner-access';
import { consumeOwnerPasskeyActionProof, type OwnerPasskeyAction } from './owner-passkey-action-approval';
import { callCryptoWorker, cryptoEnabled } from './upstream-crypto-client';
import { publicKeySchema, CRYPTO_KEY_MAX, CRYPTO_PAYLOAD_MAX } from './upstream-crypto-protocol';
import { encodeUpstreamEnvelope, EXPORT_MAX_BYTES } from './upstream-envelope';
import { readIncomingContainer } from './upstream-inbox';
import { cleanupConsumedInbox } from './upstream-inbox-cleanup';
import { logger } from './logger';
import { ANALYSIS_MAX_BYTES, isAnalysisReleaseId } from './upstream-analysis-contract';
import {
  commitVerifiedUpstreamAnalysisInTransaction,
  exportUpstreamSnapshot,
  lockUpdatesOwner,
  readRelease,
  readPriorAnalysisV2,
  storedAnalysis,
  validateStoredAnalysisRequest,
} from './upstream-storage';
import { upstreamImportApprovalTarget, type VerifiedImportBinding } from './upstream-import-approval';
import { decisionCardId } from './upstream-review-decisions';
import { reviewApprovalTarget, reviewMetadataSchema, type ReviewBinding } from './upstream-decision-review-binding';
import {
  createDecisionReviewRequestInTransaction,
  validateLiveDecisionReview,
  persistReviewedDecisionsInTransaction,
} from './upstream-decision-review-storage';
import { getBuildInfo } from './build-info';
import { unitDefinitionHashV2 } from './upstream-v2-contract';
import { exportUpstreamSnapshotV2 } from './upstream-v2-snapshot-storage';
import { checkStagedUpstreamApproval } from './upstream-approval-policy';
import { withGenerationLease } from './upstream-generation-lease';
import {
  readGenerationState,
  readBootObservation,
  requireActiveGeneration,
  sameGeneration,
  keyMatchesGeneration,
} from './upstream-generation';

const hash = (data: Uint8Array | string) => createHash('sha256').update(data).digest('hex');
const fpr = z.string().regex(/^[a-f0-9]{40}$/u);
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const idSchema = z.string().regex(/^[a-f0-9]{32}$/u);
const ttl = 10 * 60_000;
type Store = Prisma.TransactionClient;
type Key = z.infer<typeof publicKeySchema>;
import { lockUpstreamSessionActor, type UpstreamSessionActor } from './upstream-session-binding';
type Actor = UpstreamSessionActor;
async function lockCryptoActor(tx: Store, actor: Actor) {
  // User -> BrowserSession -> OwnerBootstrap -> upstream advisory lock.
  await lockUpstreamSessionActor(tx, actor);
  await lockUpdatesOwner(tx, actor.ownerId);
}
const actionFor = (kind: string): OwnerPasskeyAction => {
  if (kind === 'import') return 'UPSTREAM_IMPORT';
  if (kind === 'export') return 'UPSTREAM_EXPORT';
  if (kind === 'decision_review') return 'UPSTREAM_DECISION_REVIEW';
  if (['register', 'disable', 'revoke'].includes(kind)) return 'UPSTREAM_KEY_CHANGE';
  throw new AppError('FORBIDDEN');
};
const keyMetadata = z.strictObject({ key: publicKeySchema });
const bindingSchema = z.strictObject({
  requestId: idSchema,
  operationId: idSchema,
  keyRevision: z.number().int().nonnegative(),
  releaseId: z.string().refine(isAnalysisReleaseId),
  releaseRevision: z.number().int().nonnegative(),
  billokSha: fpr,
  fileHash: digest,
  containerHash: digest,
  signerFingerprint: fpr,
  signerPrimaryFingerprint: fpr,
  recipientFingerprint: fpr,
  recipientPrimaryFingerprint: fpr,
  envelopeVersion: z.union([z.literal(1), z.literal(2)]),
});
const importMetadata = z.strictObject({
  binding: bindingSchema,
  serverKey: publicKeySchema,
  ownerKey: publicKeySchema,
  inboxId: digest,
});
const exportMetadata = z.strictObject({
  fileHash: digest,
  serverKey: publicKeySchema,
  ownerKey: publicKeySchema,
  schemaVersion: z.literal(2).optional(),
});
function reject(condition: unknown): asserts condition {
  if (!condition) throw new AppError('CONFLICT');
}
function enabled() {
  if (!cryptoEnabled()) throw new AppError('FORBIDDEN');
}
function active(key: Key, now = Date.now()) {
  return !key.revoked && (!key.expiresAt || Date.parse(key.expiresAt) > now);
}
function keyIdentity(key: Key) {
  return [
    key.fingerprint,
    key.signingFingerprint,
    key.encryptionFingerprint,
    key.expiresAt,
    hash(key.publicArmor),
    key.revoked,
  ];
}
function sameKey(a: Key, b: Key) {
  return JSON.stringify(keyIdentity(a)) === JSON.stringify(keyIdentity(b));
}
function bytes64(value: string, limit: number) {
  reject(value.length <= Math.ceil(limit / 3) * 4 && /^[A-Za-z0-9+/]+={0,2}$/u.test(value));
  const result = Buffer.from(value, 'base64');
  reject(result.length > 0 && result.length <= limit && result.toString('base64') === value);
  return result;
}
export async function inspectServer() {
  const generation = await requireActiveGeneration();
  // Wait for BOTH IPC calls to finish, including on failure. Rejecting
  // Promise.all early released the generation lease with an in-flight call
  // to the single-request worker; the next check could fail spuriously.
  const [sign, decrypt] = await Promise.allSettled([
    callCryptoWorker('sign', { action: 'serverPublic' }),
    callCryptoWorker('decrypt', { action: 'serverPublic' }),
  ]);
  reject(sign.status === 'fulfilled' && decrypt.status === 'fulfilled');
  const a = sign.value,
    b = decrypt.value;
  reject(
    a.type === 'key' &&
      b.type === 'key' &&
      keyMatchesGeneration(a.key, generation) &&
      sameKey(a.key, b.key) &&
      active(a.key) &&
      sameGeneration(generation, await requireActiveGeneration()),
  );
  return a.key;
}
async function state(tx: Store, ownerId: string) {
  const row = await tx.upstreamCryptoState.upsert({ where: { id: 1 }, create: { id: 1, ownerId }, update: {} });
  reject(row.ownerId === ownerId);
  return row;
}
function fromRow(row: {
  fingerprint: string;
  signingFingerprint: string;
  encryptionFingerprint: string;
  expiresAt: Date | null;
  publicArmor: string;
  status: string;
}): Key {
  return publicKeySchema.parse({
    fingerprint: row.fingerprint,
    signingFingerprint: row.signingFingerprint,
    encryptionFingerprint: row.encryptionFingerprint,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    publicArmor: row.publicArmor,
    revoked: row.status === 'revoked',
  });
}
async function ownerKey(tx: Store, ownerId: string, allowExpired = false) {
  const current = await state(tx, ownerId);
  reject(current.activeFingerprint);
  const row = await tx.upstreamCryptoKey.findUnique({ where: { fingerprint: current.activeFingerprint } });
  reject(row && row.ownerId === ownerId && row.status === 'active');
  const key = fromRow(row);
  reject(allowExpired || active(key));
  return { current, key };
}
async function stage(
  tx: Store,
  actor: Actor,
  kind: string,
  keyRevision: number,
  metadata: Prisma.InputJsonValue,
  payload?: Uint8Array,
  release?: { id: string; revision: number },
  verified = true,
  forcedId?: string,
) {
  const now = new Date();
  const exchange = kind === 'import' || kind === 'export' || kind === 'decision_review';
  const generation = exchange ? await requireActiveGeneration() : null;
  if (generation) {
    const key =
      kind === 'import'
        ? importMetadata.parse(metadata).serverKey
        : kind === 'decision_review'
          ? reviewMetadataSchema.parse(metadata).serverKey
          : exportMetadata.parse(metadata).serverKey;
    reject(keyMatchesGeneration(key, generation));
  }
  await tx.upstreamCryptoOperation.deleteMany({ where: { ownerId: actor.ownerId, expiresAt: { lte: now } } });
  const priority = kind === 'disable' || kind === 'revoke';
  if (priority)
    await tx.upstreamCryptoOperation.deleteMany({
      where: { ownerId: actor.ownerId, kind },
    });
  reject((await tx.upstreamCryptoOperation.count({ where: { ownerId: actor.ownerId } })) < (priority ? 6 : 4));
  const id = forcedId ?? randomBytes(16).toString('hex');
  // Domain-separated exact target binds the operation, session, bytes and
  // revision. Metadata is written only by trusted server preparation methods.
  const targetId = verified
    ? hash(
        JSON.stringify([
          'billok-upstream-operation-v1',
          id,
          kind,
          actor.ownerId,
          actor.sessionHash,
          keyRevision,
          release?.id ?? null,
          release?.revision ?? null,
          metadata,
          payload ? hash(payload) : null,
        ]),
      )
    : null;
  return tx.upstreamCryptoOperation.create({
    data: {
      id,
      ownerId: actor.ownerId,
      sessionHash: actor.sessionHash,
      kind,
      targetId,
      keyRevision,
      serverGeneration: generation?.generation ?? null,
      metadata,
      ...(payload ? { payload: Buffer.from(payload) } : {}),
      releaseId: release?.id ?? null,
      releaseRevision: release?.revision ?? null,
      expiresAt: new Date(Math.min(now.getTime() + ttl, generation ? generation.expiresAt * 1000 : Infinity)),
    },
  });
}
async function findOperation(tx: Store, actor: Actor, id: string, kind?: string) {
  const operation = await tx.upstreamCryptoOperation.findUnique({ where: { id } });
  reject(
    operation &&
      operation.ownerId === actor.ownerId &&
      operation.sessionHash === actor.sessionHash &&
      operation.expiresAt > new Date() &&
      (!kind || operation.kind === kind),
  );
  if (operation.kind === 'import' || operation.kind === 'export' || operation.kind === 'decision_review')
    reject(operation.serverGeneration === (await requireActiveGeneration()).generation);
  const current = await state(tx, actor.ownerId);
  reject(operation.keyRevision === current.revision);
  if (operation.releaseId) {
    const release = await tx.upstreamRelease.findUnique({
      where: { id: operation.releaseId },
      select: { revision: true },
    });
    reject(release && release.revision === operation.releaseRevision);
  }
  return operation;
}
async function approve(tx: Store, actor: Actor, op: UpstreamCryptoOperation, token: string) {
  reject(op.targetId && (await checkStagedUpstreamApproval(tx, actor, actionFor(op.kind), op.targetId)));
  await consumeOwnerPasskeyActionProof(tx, {
    userId: actor.ownerId,
    sessionHash: actor.sessionHash,
    account: actor.account,
    approvalToken: token,
    action: actionFor(op.kind),
    targetId: op.targetId,
  });
}
const options = { timeout: 35000, maxWait: 10000 };
export async function validateUpstreamApprovalTarget(
  db: PrismaClient,
  actor: Actor,
  action: OwnerPasskeyAction,
  targetId: unknown,
) {
  if (!cryptoEnabled() || typeof targetId !== 'string' || !digest.safeParse(targetId).success) return false;
  try {
    return await db.$transaction(async (tx) => {
      await lockCryptoActor(tx, actor);
      return checkStagedUpstreamApproval(tx, actor, action, targetId);
    });
  } catch {
    return false;
  }
}
export async function listCryptoKeys(db: PrismaClient, ownerId: string) {
  await requireOwner(db, ownerId);
  if (!cryptoEnabled())
    return {
      enabled: false,
      server: null,
      generation: null,
      bootRestoredAt: null,
      keys: [],
      revision: 0,
      activeFingerprint: null,
    };
  const data = await db.$transaction(async (tx) => {
    await lockUpdatesOwner(tx, ownerId);
    const current = await state(tx, ownerId);
    const rows = await tx.upstreamCryptoKey.findMany({ where: { ownerId }, orderBy: { changedAt: 'desc' }, take: 100 });
    return {
      revision: current.revision,
      activeFingerprint: current.activeFingerprint,
      keys: rows.map((row) => ({
        key: fromRow(row),
        status: row.status,
        changedAt: row.changedAt,
        expired: row.expiresAt !== null && row.expiresAt.getTime() <= Date.now(),
      })),
    };
  });
  const server = await withGenerationLease(inspectServer).catch(() => null);
  const generation = await readGenerationState();
  return {
    enabled: true,
    server: generation?.status === 'active' && server && keyMatchesGeneration(server, generation) ? server : null,
    generation,
    bootRestoredAt:
      generation?.status === 'active' && server && keyMatchesGeneration(server, generation)
        ? ((await readBootObservation(generation))?.activatedAt ?? null)
        : null,
    ...data,
  };
}
export async function prepareKeyRegistration(db: PrismaClient, actor: Actor, armor64: string) {
  enabled();
  const response = await callCryptoWorker('inspect', {
    action: 'inspect',
    armor: bytes64(armor64, CRYPTO_KEY_MAX).toString('base64'),
  });
  reject(response.type === 'key' && active(response.key));
  const key = response.key;
  const nonce = randomBytes(32);
  const challenge = await callCryptoWorker('inspect', { action: 'challenge', key, nonce: nonce.toString('base64') });
  reject(challenge.type === 'bytes');
  return db.$transaction(async (tx) => {
    await lockCryptoActor(tx, actor);
    const current = await state(tx, actor.ownerId);
    const existing = await tx.upstreamCryptoKey.findUnique({ where: { fingerprint: key.fingerprint } });
    reject(!existing || (existing.ownerId === actor.ownerId && existing.status !== 'revoked'));
    const op = await stage(tx, actor, 'register', current.revision, { key }, nonce, undefined, false);
    return { operationId: op.id, key, challenge: challenge.data, expiresAt: op.expiresAt };
  }, options);
}
export async function proveKeyRegistration(db: PrismaClient, actor: Actor, id: string, signature: string) {
  enabled();
  return db.$transaction(async (tx) => {
    await lockCryptoActor(tx, actor);
    const op = await findOperation(tx, actor, id, 'register');
    reject(!op.targetId && op.payload?.length === 32);
    const { key } = keyMetadata.parse(op.metadata);
    reject(active(key));
    const verified = await callCryptoWorker('inspect', {
      action: 'proof',
      key,
      nonce: Buffer.from(op.payload).toString('base64'),
      signature: bytes64(signature, CRYPTO_KEY_MAX).toString('base64'),
    });
    reject(verified.type === 'proof');
    const targetId = hash(
      JSON.stringify([
        'billok-upstream-key-registration-v1',
        op.id,
        actor.ownerId,
        actor.sessionHash,
        op.keyRevision,
        keyIdentity(key),
        hash(op.payload),
      ]),
    );
    await tx.upstreamCryptoOperation.update({ where: { id }, data: { targetId, payload: null } });
    return { operationId: id, targetId, key };
  }, options);
}
export async function prepareKeyDisable(db: PrismaClient, actor: Actor) {
  enabled();
  return db.$transaction(async (tx) => {
    await lockCryptoActor(tx, actor);
    const { current, key } = await ownerKey(tx, actor.ownerId, true);
    const op = await stage(tx, actor, 'disable', current.revision, { key });
    return { operationId: op.id, targetId: op.targetId!, key };
  });
}
export async function prepareKeyRevocation(db: PrismaClient, actor: Actor, fingerprint: string, armor64: string) {
  enabled();
  return db.$transaction(async (tx) => {
    await lockCryptoActor(tx, actor);
    const current = await state(tx, actor.ownerId);
    const row = await tx.upstreamCryptoKey.findUnique({ where: { fingerprint } });
    reject(row && row.ownerId === actor.ownerId && row.status !== 'revoked');
    const key = fromRow(row);
    const response = await callCryptoWorker('inspect', {
      action: 'revocation',
      key,
      armor: bytes64(armor64, CRYPTO_KEY_MAX).toString('base64'),
    });
    reject(response.type === 'key' && response.key.revoked && response.key.fingerprint === fingerprint);
    const op = await stage(tx, actor, 'revoke', current.revision, { key: response.key });
    return { operationId: op.id, targetId: op.targetId!, key: response.key };
  }, options);
}
export async function confirmKeyChange(db: PrismaClient, actor: Actor, id: string, token: string) {
  enabled();
  return db.$transaction(async (tx) => {
    await lockCryptoActor(tx, actor);
    const op = await findOperation(tx, actor, id);
    reject(actionFor(op.kind) === 'UPSTREAM_KEY_CHANGE');
    const current = await state(tx, actor.ownerId);
    const { key } = keyMetadata.parse(op.metadata);
    const existing = await tx.upstreamCryptoKey.findUnique({ where: { fingerprint: key.fingerprint } });
    reject(!existing || (existing.ownerId === actor.ownerId && existing.status !== 'revoked'));
    if (op.kind === 'register') {
      reject(active(key));
      const checked = await callCryptoWorker('inspect', {
        action: 'inspect',
        armor: Buffer.from(key.publicArmor).toString('base64'),
      });
      reject(checked.type === 'key' && sameKey(checked.key, key));
      if (current.activeFingerprint && current.activeFingerprint !== key.fingerprint) {
        const previous = await tx.upstreamCryptoKey.updateMany({
          where: { fingerprint: current.activeFingerprint, ownerId: actor.ownerId, status: 'active' },
          data: { status: 'superseded' },
        });
        reject(previous.count === 1);
      }
    } else {
      reject(existing);
      if (op.kind === 'disable')
        reject(
          existing.status === 'active' &&
            current.activeFingerprint === key.fingerprint &&
            sameKey(fromRow(existing), key),
        );
      else {
        reject(op.kind === 'revoke' && key.revoked);
        const checked = await callCryptoWorker('inspect', {
          action: 'revocation',
          key: fromRow(existing),
          armor: Buffer.from(key.publicArmor).toString('base64'),
        });
        reject(checked.type === 'key' && sameKey(checked.key, key));
      }
    }
    reject(op.kind !== 'register' || active(key));
    await approve(tx, actor, op, token);
    const status = op.kind === 'register' ? 'active' : op.kind === 'disable' ? 'disabled' : 'revoked';
    const data = {
      publicArmor: key.publicArmor,
      signingFingerprint: key.signingFingerprint,
      encryptionFingerprint: key.encryptionFingerprint,
      expiresAt: key.expiresAt ? new Date(key.expiresAt) : null,
      status,
    };
    await tx.upstreamCryptoKey.upsert({
      where: { fingerprint: key.fingerprint },
      create: { fingerprint: key.fingerprint, ownerId: actor.ownerId, ...data },
      update: data,
    });
    const revision = current.revision + 1;
    await tx.upstreamCryptoState.update({
      where: { id: 1 },
      data: {
        revision,
        activeFingerprint:
          op.kind === 'register'
            ? key.fingerprint
            : current.activeFingerprint === key.fingerprint
              ? null
              : current.activeFingerprint,
      },
    });
    await tx.upstreamCryptoKeyEvent.create({
      data: {
        revision,
        ownerId: actor.ownerId,
        fingerprint: key.fingerprint,
        event: op.kind,
        keyData: { ...key, previousActiveFingerprint: current.activeFingerprint, status },
      },
    });
    // Registry change invalidates every pending import/export/registration,
    // including other sessions; stale Passkey proofs can never be redeemed.
    await tx.upstreamCryptoOperation.deleteMany({ where: { ownerId: actor.ownerId } });
    await tx.securityEvent.create({
      data: {
        actorId: actor.ownerId,
        action: 'admin.upstream.key.' + op.kind,
        outcome: 'ALLOWED',
        targetFingerprint: hash(key.fingerprint),
      },
    });
    return { revision, status, fingerprint: key.fingerprint };
  }, options);
}
async function verifiedAnalysis(
  tx: Store,
  actor: Actor,
  releaseId: string,
  bytes: Buffer,
  fileHash: string,
  serverGeneration: string,
  version: 1 | 2,
) {
  const doc: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
  reject(
    doc &&
      typeof doc === 'object' &&
      'requestId' in doc &&
      typeof doc.requestId === 'string' &&
      idSchema.safeParse(doc.requestId).success,
  );
  const request = await tx.upstreamAnalysisRequest.findUnique({
    where: { id: doc.requestId },
    include: { release: true },
  });
  const build = getBuildInfo().commitSha;
  const collector = await tx.upstreamCollectorState.findUnique({ where: { id: 1 } });
  reject(
    request &&
      request.ownerId === actor.ownerId &&
      request.releaseId === releaseId &&
      request.serverGeneration === serverGeneration &&
      request.analysisSchemaVersion === version &&
      !request.consumedAt &&
      request.release.revision === request.releaseRevision &&
      request.billokSha === build &&
      collector?.billokSha === build,
  );
  const analysis = await validateStoredAnalysisRequest(tx, request, version, bytes, fileHash, build, new Date());
  return { request, analysis };
}
async function prepareVersionedAnalysisImport(
  db: PrismaClient,
  actor: Actor,
  releaseId: string,
  containerId: string,
  version: 1 | 2,
) {
  enabled();
  reject(process.env.BILLOK_UPSTREAM_INBOX_ENABLED === '1');
  const container = await readIncomingContainer(containerId);
  return withGenerationLease(() =>
    db.$transaction(async (tx) => {
      await lockCryptoActor(tx, actor);
      if (
        await tx.upstreamAnalysisRequest.findFirst({
          where: { ownerId: actor.ownerId, importedContainerHash: container.containerHash, consumedAt: { not: null } },
        })
      )
        throw new AppError('CONFLICT', 'upstreamAlreadyImported');
      const { current, key } = await ownerKey(tx, actor.ownerId);
      const server = await inspectServer();
      const result = await callCryptoWorker('decrypt', {
        action: 'decrypt',
        key,
        serverFingerprint: server.fingerprint,
        container: container.bytes.toString('base64'),
        ...(version === 2 ? { format: { schemaVersion: 2 as const, direction: 'analysis' as const } } : {}),
      });
      reject(result.type === 'bytes');
      const bytes = bytes64(result.data, ANALYSIS_MAX_BYTES);
      // Decrypt worker returns only exact bytes of a signature-verified envelope
      // whose embedded SHA-256 has already been checked by the strict codec.
      const expectedHash = hash(bytes);
      if (
        await tx.upstreamAnalysisRequest.findFirst({
          where: { ownerId: actor.ownerId, importedHash: expectedHash, consumedAt: { not: null } },
        })
      )
        throw new AppError('CONFLICT', 'upstreamAlreadyImported');
      const { request, analysis } = await verifiedAnalysis(
        tx,
        actor,
        releaseId,
        bytes,
        expectedHash,
        server.fingerprint,
        version,
      );
      const operationId = randomBytes(16).toString('hex');
      const binding: VerifiedImportBinding = {
        requestId: request.id,
        operationId,
        keyRevision: current.revision,
        releaseId,
        releaseRevision: request.releaseRevision,
        billokSha: request.billokSha,
        fileHash: expectedHash,
        containerHash: container.containerHash,
        signerFingerprint: key.signingFingerprint,
        signerPrimaryFingerprint: key.fingerprint,
        recipientFingerprint: server.encryptionFingerprint,
        recipientPrimaryFingerprint: server.fingerprint,
        envelopeVersion: version,
      };
      const op = await stage(
        tx,
        actor,
        'import',
        current.revision,
        { binding, serverKey: server, ownerKey: key, inboxId: containerId },
        container.bytes,
        { id: releaseId, revision: request.releaseRevision },
        false,
        operationId,
      );
      const targetId = upstreamImportApprovalTarget(binding);
      // Every preview has a fresh target; consumption is serialized on the request.
      await tx.upstreamCryptoOperation.update({ where: { id: op.id }, data: { targetId } });
      const preview = { operationId: op.id, targetId, binding, verifiedHash: hash(bytes) };
      if (analysis.schemaVersion === 2) {
        const previous = await readPriorAnalysisV2(tx, releaseId);
        return {
          ...preview,
          schemaVersion: 2 as const,
          items: analysis.items.map((item) => ({
            analysis: item,
            previous: previous.find((p) => p.cardId === decisionCardId(releaseId, item.upstreamShas)) ?? null,
          })),
        };
      }
      const release = await readRelease(tx, releaseId);
      return {
        ...preview,
        schemaVersion: 1 as const,
        items: analysis.items.map((item) => {
          const prior = release.cards.find((card) => card.id === decisionCardId(releaseId, item.upstreamShas));
          return {
            analysis: item,
            previous: prior
              ? {
                  analysis: prior.analysis,
                  analysisRevision: prior.analysisRevision,
                  decision: prior.decision.decision,
                  decisionRevision: prior.decision.revision,
                }
              : null,
          };
        }),
      };
    }, options),
  );
}
export async function prepareAnalysisImport(db: PrismaClient, actor: Actor, releaseId: string, containerId: string) {
  const preview = await prepareVersionedAnalysisImport(db, actor, releaseId, containerId, 1);
  reject(preview.schemaVersion === 1);
  return {
    operationId: preview.operationId,
    targetId: preview.targetId,
    binding: preview.binding,
    verifiedHash: preview.verifiedHash,
    items: preview.items,
  };
}
export async function prepareAnalysisImportV2(db: PrismaClient, actor: Actor, releaseId: string, containerId: string) {
  const preview = await prepareVersionedAnalysisImport(db, actor, releaseId, containerId, 2);
  reject(preview.schemaVersion === 2);
  return preview;
}
export async function confirmAnalysisImport(db: PrismaClient, actor: Actor, id: string, token: string) {
  enabled();
  const completed = await withGenerationLease(() =>
    db.$transaction(async (tx) => {
      await lockCryptoActor(tx, actor);
      const op = await findOperation(tx, actor, id, 'import');
      const meta = importMetadata.parse(op.metadata);
      const { key } = await ownerKey(tx, actor.ownerId);
      const server = await inspectServer();
      reject(
        sameKey(key, meta.ownerKey) &&
          sameKey(server, meta.serverKey) &&
          op.payload &&
          hash(op.payload) === meta.binding.containerHash &&
          active(key),
      );
      const response = await callCryptoWorker('decrypt', {
        action: 'decrypt',
        key,
        serverFingerprint: server.fingerprint,
        container: Buffer.from(op.payload).toString('base64'),
        ...(meta.binding.envelopeVersion === 2
          ? { format: { schemaVersion: 2 as const, direction: 'analysis' as const } }
          : {}),
      });
      reject(response.type === 'bytes');
      const bytes = bytes64(response.data, ANALYSIS_MAX_BYTES);
      reject(hash(bytes) === meta.binding.fileHash && active(key) && active(server) && op.expiresAt > new Date());
      await verifiedAnalysis(
        tx,
        actor,
        meta.binding.releaseId,
        bytes,
        meta.binding.fileHash,
        server.fingerprint,
        meta.binding.envelopeVersion,
      );
      // The existing import primitive binds its proof to the canonical import
      // target. The staged operation adds the registry/session constraints.
      reject(
        op.id === meta.binding.operationId &&
          op.keyRevision === meta.binding.keyRevision &&
          op.targetId === upstreamImportApprovalTarget(meta.binding),
      );
      const result = await commitVerifiedUpstreamAnalysisInTransaction(tx, {
        ...actor,
        approvalToken: token,
        binding: meta.binding,
        verifiedJson: bytes,
        verifiedChecksum: meta.binding.fileHash,
        currentBillokSha: getBuildInfo().commitSha,
      });
      await tx.upstreamAnalysisRequest.update({
        where: { id: meta.binding.requestId },
        data: { importedContainerHash: meta.binding.containerHash },
      });
      await tx.upstreamCryptoExchangeEvent.create({
        data: {
          id: op.id,
          ownerId: actor.ownerId,
          kind: 'import',
          releaseId: meta.binding.releaseId,
          releaseRevision: meta.binding.releaseRevision,
          keyRevision: op.keyRevision,
          requestId: meta.binding.requestId,
          fileHash: meta.binding.fileHash,
          containerHash: meta.binding.containerHash,
          signerPrimaryFingerprint: key.fingerprint,
          signerFingerprint: key.signingFingerprint,
          recipientPrimaryFingerprint: server.fingerprint,
          recipientFingerprint: server.encryptionFingerprint,
        },
      });

      await tx.upstreamCryptoOperation.delete({ where: { id } });
      reject(keyMatchesGeneration(server, await requireActiveGeneration()));
      return { result, inboxId: meta.inboxId };
    }, options),
  );
  await cleanupConsumedInbox(db, completed.inboxId).catch(() => logger.warn('upstream.inbox_cleanup_failed'));
  return completed.result;
}
export async function prepareDecisionExport(db: PrismaClient, actor: Actor, releaseId: string, version: 1 | 2 = 1) {
  enabled();
  return withGenerationLease(() =>
    db.$transaction(async (tx) => {
      await lockCryptoActor(tx, actor);
      const { current, key } = await ownerKey(tx, actor.ownerId);
      const server = await inspectServer();
      const release = await tx.upstreamRelease.findUnique({ where: { id: releaseId } });
      reject(release);
      const bytes =
        version === 2
          ? await exportUpstreamSnapshotV2(tx, releaseId, new Date())
          : Buffer.from(await exportUpstreamSnapshot(tx, releaseId, new Date()));
      reject(bytes.length <= EXPORT_MAX_BYTES);
      const fileHash = hash(bytes);
      const op = await stage(
        tx,
        actor,
        'export',
        current.revision,
        { fileHash, serverKey: server, ownerKey: key, ...(version === 2 ? { schemaVersion: 2 } : {}) },
        bytes,
        { id: releaseId, revision: release.revision },
      );
      return {
        operationId: op.id,
        targetId: op.targetId!,
        fileHash,
        recipient: key.encryptionFingerprint,
        releaseId,
        releaseRevision: release.revision,
      };
    }, options),
  );
}
export async function confirmDecisionExport(db: PrismaClient, actor: Actor, id: string, token: string) {
  enabled();
  return withGenerationLease(() =>
    db.$transaction(async (tx) => {
      await lockCryptoActor(tx, actor);
      const op = await findOperation(tx, actor, id, 'export');
      const meta = exportMetadata.parse(op.metadata);
      const { key } = await ownerKey(tx, actor.ownerId);
      const server = await inspectServer();
      reject(
        op.releaseId &&
          op.payload &&
          hash(op.payload) === meta.fileHash &&
          sameKey(key, meta.ownerKey) &&
          sameKey(server, meta.serverKey),
      );
      await approve(tx, actor, op, token);
      const version = meta.schemaVersion ?? 1;
      const envelope = encodeUpstreamEnvelope(op.payload, 'decisions', version);
      const response = await callCryptoWorker('sign', {
        action: 'sign',
        key,
        serverFingerprint: server.fingerprint,
        envelope: envelope.toString('base64'),
        ...(version === 2 ? { format: { schemaVersion: 2 as const, direction: 'decisions' as const } } : {}),
      });
      reject(response.type === 'bytes');
      const bytes = bytes64(response.data, CRYPTO_PAYLOAD_MAX);
      reject(active(key) && active(server) && op.expiresAt > new Date());
      reject(op.releaseRevision !== null);
      await tx.upstreamCryptoExchangeEvent.create({
        data: {
          id: op.id,
          ownerId: actor.ownerId,
          kind: 'export',
          releaseId: op.releaseId,
          releaseRevision: op.releaseRevision,
          keyRevision: op.keyRevision,
          fileHash: meta.fileHash,
          containerHash: hash(bytes),
          signerPrimaryFingerprint: server.fingerprint,
          signerFingerprint: server.signingFingerprint,
          recipientPrimaryFingerprint: key.fingerprint,
          recipientFingerprint: key.encryptionFingerprint,
        },
      });

      await tx.upstreamCryptoOperation.delete({ where: { id } });
      await tx.securityEvent.create({
        data: {
          actorId: actor.ownerId,
          action: 'admin.upstream.export',
          outcome: 'ALLOWED',
          targetFingerprint: hash(
            JSON.stringify([
              op.releaseId,
              op.releaseRevision,
              meta.fileHash,
              hash(bytes),
              server.signingFingerprint,
              key.encryptionFingerprint,
            ]),
          ),
        },
      });
      reject(keyMatchesGeneration(server, await requireActiveGeneration()));
      return {
        filename: 'billok-decisions-' + op.releaseId + (version === 2 ? '-v2' : '') + '.gpg',
        data: bytes.toString('base64'),
      };
    }, options),
  );
}
export async function cancelCryptoOperation(db: PrismaClient, actor: Actor, id: string) {
  enabled();
  return db.$transaction(async (tx) => {
    await lockCryptoActor(tx, actor);
    await tx.upstreamCryptoOperation.deleteMany({
      where: { id, ownerId: actor.ownerId, sessionHash: actor.sessionHash },
    });
    return { cancelled: true };
  });
}

export async function issueDecisionReviewRequest(
  db: PrismaClient,
  actor: Actor,
  releaseId: string,
  cardIds: readonly string[],
) {
  enabled();
  return withGenerationLease(() =>
    db.$transaction(async (tx) => {
      await lockCryptoActor(tx, actor);
      const { current, key } = await ownerKey(tx, actor.ownerId);
      const server = await inspectServer();
      const generation = await requireActiveGeneration();
      reject(keyMatchesGeneration(server, generation));
      const now = new Date();
      const expiresAt = new Date(
        Math.min(
          now.getTime() + 7 * 86400000,
          generation.expiresAt * 1000,
          key.expiresAt ? Date.parse(key.expiresAt) : Infinity,
        ),
      );
      const request = await createDecisionReviewRequestInTransaction(tx, {
        ownerId: actor.ownerId,
        releaseId,
        cardIds,
        keyRevision: current.revision,
        serverGeneration: generation.generation,
        expiresAt,
        now,
      });
      reject(sameGeneration(generation, await requireActiveGeneration()));
      return request;
    }, options),
  );
}
export async function prepareDecisionReview(db: PrismaClient, actor: Actor, releaseId: string, containerId: string) {
  enabled();
  reject(process.env.BILLOK_UPSTREAM_INBOX_ENABLED === '1');
  const container = await readIncomingContainer(containerId);
  return withGenerationLease(() =>
    db.$transaction(async (tx) => {
      await lockCryptoActor(tx, actor);
      const { current, key } = await ownerKey(tx, actor.ownerId);
      const server = await inspectServer();
      const result = await callCryptoWorker('decrypt', {
        action: 'decrypt',
        key,
        serverFingerprint: server.fingerprint,
        container: container.bytes.toString('base64'),
        format: { schemaVersion: 2, direction: 'decision_review' },
      });
      reject(result.type === 'bytes');
      const bytes = bytes64(result.data, ANALYSIS_MAX_BYTES),
        fileHash = hash(bytes);
      const { request, review, cards } = await validateLiveDecisionReview(
        tx,
        {
          ownerId: actor.ownerId,
          releaseId,
          keyRevision: current.revision,
          serverGeneration: server.fingerprint,
        },
        bytes,
        fileHash,
      );
      const binding: ReviewBinding = {
        operationId: randomBytes(16).toString('hex'),
        requestId: request.id,
        releaseId,
        releaseRevision: request.releaseRevision,
        billokSha: request.billokSha,
        fileHash,
        containerHash: container.containerHash,
        keyRevision: current.revision,
        serverGeneration: server.fingerprint,
        signerFingerprint: key.signingFingerprint,
        signerPrimaryFingerprint: key.fingerprint,
        recipientFingerprint: server.encryptionFingerprint,
        recipientPrimaryFingerprint: server.fingerprint,
        envelopeVersion: 2,
      };
      const op = await stage(
        tx,
        actor,
        'decision_review',
        current.revision,
        { binding, ownerKey: key, serverKey: server, inboxId: containerId },
        container.bytes,
        { id: releaseId, revision: request.releaseRevision },
        false,
        binding.operationId,
      );
      const targetId = reviewApprovalTarget(binding);
      await tx.upstreamCryptoOperation.update({
        where: { id: op.id },
        data: { targetId, expiresAt: new Date(Math.min(op.expiresAt.getTime(), request.expiresAt.getTime())) },
      });
      return {
        operationId: op.id,
        targetId,
        binding,
        items: await Promise.all(
          review.items.map(async (item) => {
            const prior = cards.find((c) => c.cardId === item.cardId)!;
            const previousScope = prior.approvedScope;
            let previousComponents: typeof prior.analysis.componentsV2 = [];
            if (previousScope) {
              const historical = await tx.upstreamAnalysisRevision.findUnique({
                where: { cardId_revision: { cardId: prior.cardId, revision: previousScope.analysisRevision } },
              });
              reject(historical);
              const parsed = storedAnalysis(historical, prior.analysis.upstreamShas);
              reject(parsed.schemaVersion === 2);
              previousComponents = parsed.analysis.componentsV2.filter((u) =>
                previousScope.units.some((v) => v.unitId === u.unitId && v.definitionHash === unitDefinitionHashV2(u)),
              );
              reject(previousComponents.length === previousScope.units.length);
            }
            return {
              proposal: item,
              previous: prior,
              previousComponents,
              proposedComponents: prior.analysis.componentsV2.filter((u) =>
                item.proposedScope?.units.some(
                  (v) => v.unitId === u.unitId && v.definitionHash === unitDefinitionHashV2(u),
                ),
              ),
            };
          }),
        ),
      };
    }, options),
  );
}
export async function confirmDecisionReview(db: PrismaClient, actor: Actor, id: string, token: string) {
  enabled();
  const completed = await withGenerationLease(() =>
    db.$transaction(async (tx) => {
      await lockCryptoActor(tx, actor);
      const op = await findOperation(tx, actor, id, 'decision_review');
      const meta = reviewMetadataSchema.parse(op.metadata),
        b = meta.binding;
      const { current, key } = await ownerKey(tx, actor.ownerId);
      const server = await inspectServer();
      reject(
        op.payload &&
          hash(op.payload) === b.containerHash &&
          sameKey(key, meta.ownerKey) &&
          sameKey(server, meta.serverKey) &&
          op.id === b.operationId &&
          op.targetId === reviewApprovalTarget(b) &&
          b.keyRevision === current.revision &&
          op.serverGeneration === b.serverGeneration &&
          server.fingerprint === b.serverGeneration,
      );
      const response = await callCryptoWorker('decrypt', {
        action: 'decrypt',
        key,
        serverFingerprint: server.fingerprint,
        container: Buffer.from(op.payload).toString('base64'),
        format: { schemaVersion: 2, direction: 'decision_review' },
      });
      reject(response.type === 'bytes');
      const bytes = bytes64(response.data, ANALYSIS_MAX_BYTES);
      const ctx = {
        ownerId: actor.ownerId,
        releaseId: b.releaseId,
        keyRevision: current.revision,
        serverGeneration: server.fingerprint,
      };
      reject(hash(bytes) === b.fileHash && active(key) && active(server) && op.expiresAt > new Date());
      await validateLiveDecisionReview(tx, ctx, bytes, b.fileHash);
      await approve(tx, actor, op, token);
      const now = new Date();
      const result = await persistReviewedDecisionsInTransaction(tx, ctx, b, bytes, now);
      await tx.upstreamCryptoExchangeEvent.create({
        data: {
          id: op.id,
          ownerId: actor.ownerId,
          kind: 'decision_review',
          releaseId: b.releaseId,
          releaseRevision: b.releaseRevision,
          keyRevision: b.keyRevision,
          requestId: b.requestId,
          fileHash: b.fileHash,
          containerHash: b.containerHash,
          signerPrimaryFingerprint: key.fingerprint,
          signerFingerprint: key.signingFingerprint,
          recipientPrimaryFingerprint: server.fingerprint,
          recipientFingerprint: server.encryptionFingerprint,
        },
      });
      await tx.upstreamCryptoOperation.delete({ where: { id } });
      reject(keyMatchesGeneration(server, await requireActiveGeneration()) && active(key));
      return { result, inboxId: meta.inboxId };
    }, options),
  );
  await cleanupConsumedInbox(db, completed.inboxId).catch(() => logger.warn('upstream.inbox_cleanup_failed'));
  return completed.result;
}
