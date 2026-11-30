import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { encodeUpstreamEnvelope, decodeUpstreamEnvelope } from './upstream-envelope';
import { ANALYSIS_MAX_BYTES } from './upstream-analysis-contract';
import { normalizeRevocationArmor } from './upstream-revocation';
const payload = Buffer.from('{"schemaVersion":1,"documentType":"billok-upstream-analysis","note":"Русский текст"}\r\n');
const envelope = encodeUpstreamEnvelope(payload, 'analysis');
describe('единая оболочка OpenPGP v1', () => {
  it('сохраняет точные байты, включая CRLF и русский текст', () => {
    const result = decodeUpstreamEnvelope(envelope, 'analysis');
    expect(result.payload).toEqual(payload);
    expect(result.sha256).toBe(createHash('sha256').update(payload).digest('hex'));
    const exported = Buffer.from('{"schemaVersion":1,"documentType":"billok-upstream-decisions","items":[]}');
    expect(decodeUpstreamEnvelope(encodeUpstreamEnvelope(exported, 'decisions'), 'decisions').payload).toEqual(
      exported,
    );
  });
  it('отклоняет чужое направление, изменённый хеш и старый формат', () => {
    expect(() => decodeUpstreamEnvelope(envelope, 'decisions')).toThrow();
    expect(() =>
      decodeUpstreamEnvelope(
        Buffer.from(envelope.toString().replace(/"sha256":"[a-f0-9]{64}"/u, '"sha256":"' + '0'.repeat(64) + '"')),
        'analysis',
      ),
    ).toThrow('ENVELOPE_HASH');
    expect(() => decodeUpstreamEnvelope(payload, 'analysis')).toThrow();
    expect(() => encodeUpstreamEnvelope(payload, 'decisions')).toThrow();
  });
  it('запрещает повтор, перестановку, неизвестные поля, BOM, экранированные ключи и неканонический Base64', () => {
    const text = envelope.toString();
    const bad = [
      text.replace('"schemaVersion":1', '"schemaVersion":1,"schemaVersion":1'),
      text.replace('"schemaVersion":1', '"schemaVersion":1.0'),
      text.replace('"schemaVersion"', '"\\u0073chemaVersion"'),
      text.replace('"schemaVersion":1,', '"command":"bad","schemaVersion":1,'),
      JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(text)).reverse())),
      '\ufeff' + text,
      text.replace(/"payloadBase64":"[^"]+"/u, '"payloadBase64":"aB=="'),
      text.replace(/"payloadBase64":"[^"]+"/u, '"payloadBase64":"aA"'),
      text + '{}',
    ];
    for (const value of bad) expect(() => decodeUpstreamEnvelope(Buffer.from(value), 'analysis')).toThrow();
    expect(() => encodeUpstreamEnvelope(Buffer.alloc(ANALYSIS_MAX_BYTES + 1), 'analysis')).toThrow('ENVELOPE_SIZE');
    expect(() => decodeUpstreamEnvelope(Buffer.alloc(4 * 1024 * 1024), 'analysis')).toThrow('ENVELOPE_SIZE');
  });
});
describe('сертификаты отзыва Kleopatra', () => {
  const block =
    '-----BEGIN PGP PUBLIC KEY BLOCK-----\nComment: This is a revocation certificate\n\nYWJj\n=aaaa\n-----END PGP PUBLIC KEY BLOCK-----\n';
  it('извлекает ASCII-блок с русским предисловием, BOM, CRLF и защитным двоеточием', () => {
    expect(
      normalizeRevocationArmor(
        Buffer.from('\ufeffЭто сертификат отзыва\r\n\r\n:' + block.replace(/\n/gu, '\r\n')),
      ).toString(),
    ).toBe(block);
    expect(normalizeRevocationArmor(Buffer.from(block)).toString()).toBe(block);
  });
  it('отклоняет секретные ключи, несколько блоков и посторонние данные после блока', () => {
    for (const value of [
      block + block,
      block + 'text',
      block.replace('PUBLIC', 'PRIVATE'),
      block.replace('YWJj', 'ЯWJj'),
      'no block',
    ])
      expect(() => normalizeRevocationArmor(Buffer.from(value))).toThrow();
  });
});
