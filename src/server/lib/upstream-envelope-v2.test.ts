import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { decodeUpstreamEnvelope, encodeUpstreamEnvelope } from './upstream-envelope';
import { workerRequestSchema, roleAllows } from './upstream-crypto-protocol';

const types = {
  analysis: 'billok-upstream-analysis',
  decisions: 'billok-upstream-decisions',
  decision_review: 'billok-upstream-decision-review',
} as const;
const bytes = (direction: keyof typeof types, version: 1 | 2 = 2) =>
  Buffer.from(JSON.stringify({ schemaVersion: version, documentType: types[direction], items: [] }));
describe('Оболочка V2 с явным назначением', () => {
  it.each(['analysis', 'decisions', 'decision_review'] as const)('сохраняет точные байты %s', (direction) => {
    const input = bytes(direction);
    const envelope = encodeUpstreamEnvelope(input, direction, 2);
    expect(decodeUpstreamEnvelope(envelope, direction, 2)).toEqual({
      payload: input,
      sha256: createHash('sha256').update(input).digest('hex'),
    });
    expect(() => decodeUpstreamEnvelope(envelope, direction)).toThrow('ENVELOPE_FORMAT');
  });
  it('не допускает понижения версии и подмены назначения', () => {
    const v1 = encodeUpstreamEnvelope(bytes('analysis', 1), 'analysis');
    const v2 = encodeUpstreamEnvelope(bytes('decision_review'), 'decision_review', 2);
    expect(() => decodeUpstreamEnvelope(v1, 'analysis', 2)).toThrow();
    expect(() => decodeUpstreamEnvelope(v2, 'analysis', 2)).toThrow();
    expect(() => encodeUpstreamEnvelope(bytes('analysis', 1), 'analysis', 2)).toThrow();
    expect(() => encodeUpstreamEnvelope(bytes('decision_review', 1), 'decision_review', 1)).toThrow();
    expect(() => encodeUpstreamEnvelope(bytes('analysis'), 'analysis')).toThrow();
  });
  it('отклоняет дубликаты, некорректный хеш, лишние поля оболочки и глубокий JSON', () => {
    const input = bytes('analysis'),
      envelope = encodeUpstreamEnvelope(input, 'analysis', 2).toString();
    for (const text of [
      envelope.replace('"schemaVersion":2', '"schemaVersion":2,"schemaVersion":2'),
      envelope.replace('"schemaVersion":2', '"schemaVersion":3'),
      envelope.replace('"schemaVersion":2', '"schemaVersion":2.0'),
      envelope.replace(/"sha256":"[a-f0-9]{64}"/u, '"sha256":"' + '0'.repeat(64) + '"'),
      envelope.replace('"documentType":', '"extra":1,"documentType":'),
    ])
      expect(() => decodeUpstreamEnvelope(Buffer.from(text), 'analysis', 2)).toThrow();
    for (const text of [
      input.toString().replace('"items":[]', '"items":[],"items":[]'),
      input.toString().replace('[]', '['.repeat(18) + ']'.repeat(18)),
      input.toString().replace('"items"', '"\\u0069tems"'),
    ])
      expect(() => encodeUpstreamEnvelope(Buffer.from(text), 'analysis', 2)).toThrow();
  });
  it('сохраняет предел 2 MiB для пересмотра и анализа', () => {
    expect(() => encodeUpstreamEnvelope(Buffer.alloc(2 * 1024 * 1024 + 1), 'decision_review', 2)).toThrow(
      'ENVELOPE_SIZE',
    );
    expect(() => decodeUpstreamEnvelope(Buffer.alloc(3 * 1024 * 1024), 'decision_review', 2)).toThrow('ENVELOPE_SIZE');
  });
  it('разрешает расшифровку V2 только с явным фиксированным назначением', () => {
    const key = {
      fingerprint: 'a'.repeat(40),
      signingFingerprint: 'b'.repeat(40),
      encryptionFingerprint: 'c'.repeat(40),
      expiresAt: null,
      publicArmor: 'fixture',
      revoked: false,
    };
    const request = { action: 'decrypt', key, serverFingerprint: 'd'.repeat(40), container: 'AAAA' };
    expect(workerRequestSchema.safeParse(request).success).toBe(true);
    expect(
      workerRequestSchema.safeParse({ ...request, format: { schemaVersion: 2, direction: 'decision_review' } }).success,
    ).toBe(true);
    for (const format of [
      { schemaVersion: 1, direction: 'decision_review' },
      { schemaVersion: 2, direction: 'decisions' },
      { schemaVersion: 2, direction: 'analysis', command: 'x' },
    ])
      expect(workerRequestSchema.safeParse({ ...request, format }).success).toBe(false);
    expect(roleAllows('inspect', 'decrypt')).toBe(false);
    expect(roleAllows('sign', 'decrypt')).toBe(false);
    expect(roleAllows('decrypt', 'decrypt')).toBe(true);
    const sign = { action: 'sign', key, serverFingerprint: 'd'.repeat(40), envelope: 'AAAA' };
    expect(
      workerRequestSchema.safeParse({ ...sign, format: { schemaVersion: 2, direction: 'decisions' } }).success,
    ).toBe(true);
    for (const direction of ['analysis', 'decision_review'])
      expect(workerRequestSchema.safeParse({ ...sign, format: { schemaVersion: 2, direction } }).success).toBe(false);
  });
});
