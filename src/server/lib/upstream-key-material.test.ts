import { describe, expect, it } from 'vitest';
import {
  canonicalPublicArmor,
  checkPublicPackets,
  decodeCanonicalBase64,
  parsePublicListing,
} from './upstream-key-material';
import { roleAllows, workerRequestSchema } from './upstream-crypto-protocol';

const packet = (tag: number, data: number[]) => Buffer.from([0xc0 | tag, data.length, ...data]);
const primary = 'a'.repeat(40),
  sign = 'b'.repeat(40),
  enc = 'c'.repeat(40);
const now = Date.parse('2026-11-29T00:00:00Z'),
  expires = Math.floor(now / 1000) + 3600;
const key = (
  type: string,
  validity: string,
  algorithm: string,
  curve: string,
  capability: string,
  expiry = expires,
) => {
  const fields = Array<string>(18).fill('');
  fields[0] = type;
  fields[1] = validity;
  fields[3] = algorithm;
  fields[6] = String(expiry);
  fields[11] = capability;
  fields[16] = curve;
  return fields.join(':');
};
const fpr = (v: string) => 'fpr:::::::::' + v.toUpperCase() + ':';
const listing = (primaryCaps = 'scESC', subValidity = '-', subExpiry = expires, signSub = false) =>
  [
    key('pub', '-', '22', 'ed25519', primaryCaps),
    fpr(primary),
    ...(signSub ? [key('sub', '-', '22', 'ed25519', 's'), fpr(sign)] : []),
    key('sub', subValidity, '18', 'cv25519', 'e', subExpiry),
    fpr(enc),
  ].join('\n');
describe('профиль открытых ключей', () => {
  it('не допускает пакеты закрытых ключей, вложенные и неизвестные пакеты', () => {
    const pub = packet(6, [4, 0]),
      sub = packet(14, [4, 0]),
      uid = packet(13, [65]),
      sig = packet(2, [4, 0]);
    expect(() => checkPublicPackets(Buffer.concat([pub, uid, sig, sub, sig]))).not.toThrow();
    for (const bad of [
      packet(5, [4, 0]),
      Buffer.concat([pub, packet(7, [4, 0])]),
      Buffer.concat([pub, pub]),
      Buffer.concat([pub, packet(8, [0, 0])]),
      Buffer.concat([pub, Buffer.from([0xc2, 255, 255, 255, 255, 255])]),
    ])
      expect(() => checkPublicPackets(bad)).toThrow('OPENPGP_KEY');
    expect(() => checkPublicPackets(packet(2, [4, 0x20]), true)).not.toThrow();
    expect(() => checkPublicPackets(packet(2, [4, 0x20]))).toThrow();
    expect(() => checkPublicPackets(packet(2, [4, 0x10]), true)).toThrow();
    expect(() => checkPublicPackets(Buffer.concat([packet(2, [4, 0x20]), packet(2, [4, 0x20])]), true)).toThrow();
  });
  it('канонизирует только порядок полных групп подключей, сохраняя все подписи', () => {
    const pub = packet(6, [4, 0]),
      uid = packet(13, [65]),
      cert = packet(2, [4, 0x13]);
    const subA = packet(14, [4, 1]),
      sigA = packet(2, [4, 0x18, 1]);
    const subB = packet(14, [4, 2]),
      sigB = packet(2, [4, 0x18, 2]);
    const prefix = [pub, uid, cert];
    const expected = canonicalPublicArmor(Buffer.concat([...prefix, subA, sigA, subB, sigB]));
    expect(canonicalPublicArmor(Buffer.concat([...prefix, subB, sigB, subA, sigA]))).toBe(expected);
    expect(canonicalPublicArmor(Buffer.concat([...prefix, subA, sigA, subB, packet(2, [4, 0x18, 3])]))).not.toBe(
      expected,
    );
    expect(canonicalPublicArmor(Buffer.concat([...prefix, subA, sigA]))).not.toBe(expected);
    expect(() => canonicalPublicArmor(Buffer.concat([...prefix, subA]))).toThrow('OPENPGP_KEY');
    expect(() => canonicalPublicArmor(Buffer.concat([...prefix, subA, sigA, uid]))).toThrow('OPENPGP_KEY');
  });
  it('разрешает профиль Kleopatra [SC]+[E] и раздельный подключ подписи BillOK', () => {
    expect(parsePublicListing(listing(), primary, false, now)).toMatchObject({
      fingerprint: primary,
      signingFingerprint: primary,
      encryptionFingerprint: enc,
      revoked: false,
    });
    expect(parsePublicListing(listing('cESC', '-', expires, true), primary, false, now)).toMatchObject({
      signingFingerprint: sign,
      encryptionFingerprint: enc,
    });
    for (const text of [
      listing('cE'),
      listing('scESC', 'r'),
      listing('scESC', '-', Math.floor(now / 1000)),
      listing().replace('cv25519', 'nistp256'),
    ])
      expect(() => parsePublicListing(text, primary, false, now)).toThrow();
    expect(() => parsePublicListing(listing(), sign, false, now)).toThrow();
    const revoked = listing().replace('pub:-:', 'pub:r:');
    expect(() => parsePublicListing(revoked, primary, false, now)).toThrow();
    expect(parsePublicListing(revoked, primary, true, now).revoked).toBe(true);
  });
  it('ограничивает Base64 и строго разделяет роли процессов', () => {
    expect(decodeCanonicalBase64('YQ==', 1).toString()).toBe('a');
    for (const bad of ['YR==', 'YQ', 'YQ==\n', 'YWI=']) expect(() => decodeCanonicalBase64(bad, 1)).toThrow();
    expect(roleAllows('inspect', 'sign')).toBe(false);
    expect(roleAllows('sign', 'decrypt')).toBe(false);
    expect(roleAllows('decrypt', 'sign')).toBe(false);
    expect(roleAllows('inspect', 'proof')).toBe(true);
    expect(roleAllows('sign', 'serverPublic')).toBe(true);
    expect(workerRequestSchema.safeParse({ action: 'inspect', armor: 'YQ==', path: '/tmp/key' }).success).toBe(false);
  });
});
