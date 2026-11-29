import { describe, expect, it } from 'vitest';
import { checkOpenPgpContainer, checkOpenPgpStatus } from './upstream-openpgp';

const signer = { primaryFingerprint: 'a'.repeat(40), keyFingerprint: 'b'.repeat(40) };
const recipient = { primaryFingerprint: 'c'.repeat(40), keyFingerprint: 'd'.repeat(40) };
const packet = (tag: number, data: Uint8Array) => Buffer.concat([Buffer.from([0xc0 | tag, data.length]), data]);
const pkesk = packet(
  1,
  Buffer.concat([Buffer.from([3]), Buffer.from(recipient.keyFingerprint.slice(-16), 'hex'), Buffer.from([18, 0])]),
);
const encrypted = packet(20, Buffer.from([1, 9, 2, 16, 0, 0]));
const mdc = packet(18, Buffer.from([1, 0, 0]));
const statusRows = [
  'ENC_TO ' + recipient.keyFingerprint.slice(-16).toUpperCase() + ' 18 0',
  'DECRYPTION_KEY ' + recipient.keyFingerprint.toUpperCase() + ' ' + recipient.primaryFingerprint.toUpperCase() + ' u',
  'BEGIN_DECRYPTION',
  'DECRYPTION_INFO 0 9 2',
  'PLAINTEXT 62 1 ',
  'NEWSIG',
  'GOODSIG ' + signer.keyFingerprint.slice(-16).toUpperCase() + ' Test',
  'VALIDSIG ' +
    signer.keyFingerprint.toUpperCase() +
    ' 2026-11-29 1 0 4 0 22 8 00 ' +
    signer.primaryFingerprint.toUpperCase(),
  'DECRYPTION_OKAY',
  'GOODMDC',
  'END_DECRYPTION',
];
const status = (rows: string[]) => rows.map((row) => '[GNUPG:] ' + row).join('\n') + '\n';

describe('ограниченный профиль OpenPGP', () => {
  it('проверяет только внешнее обрамление до криптографической проверки', () => {
    expect(() => checkOpenPgpContainer(Buffer.concat([pkesk, encrypted]), recipient)).not.toThrow();
    expect(() => checkOpenPgpContainer(Buffer.concat([pkesk, mdc]), recipient)).not.toThrow();
    const partial = Buffer.concat([Buffer.from([0xd4, 233, 1, 9, 2, 16]), Buffer.alloc(508), Buffer.from([0])]);
    expect(() => checkOpenPgpContainer(Buffer.concat([pkesk, partial]), recipient)).not.toThrow();
  });
  it('отклоняет несколько получателей, открытые данные, усечение и неутверждённые версии', () => {
    for (const bytes of [
      Buffer.alloc(0),
      Buffer.from('plaintext'),
      pkesk,
      Buffer.concat([pkesk, pkesk, encrypted]),
      Buffer.concat([pkesk, packet(9, Buffer.from([1, 0, 0]))]),
      Buffer.concat([pkesk, packet(20, Buffer.from([1, 7, 2, 16]))]),
      Buffer.concat([pkesk, packet(18, Buffer.from([2, 0, 0]))]),
      Buffer.concat([pkesk, encrypted, Buffer.from([0])]),
      Buffer.concat([pkesk, encrypted]).subarray(0, -1),
      Buffer.concat([pkesk, Buffer.from([0xd4, 255, 255, 255, 255, 255])]),
    ])
      expect(() => checkOpenPgpContainer(bytes, recipient)).toThrow('OPENPGP_PROFILE');
    expect(() => checkOpenPgpContainer(Buffer.concat([pkesk, encrypted]), signer)).toThrow();
  });
  it('принимает только полный набор машинных статусов с закреплёнными отпечатками', () => {
    expect(() => checkOpenPgpStatus(status(statusRows), signer, recipient)).not.toThrow();
    expect(() =>
      checkOpenPgpStatus(
        status(statusRows.map((r) => (r === 'DECRYPTION_INFO 0 9 2' ? 'DECRYPTION_INFO 2 9 0' : r))),
        signer,
        recipient,
      ),
    ).not.toThrow();
    for (const name of [
      'ENC_TO',
      'DECRYPTION_KEY',
      'BEGIN_DECRYPTION',
      'DECRYPTION_INFO',
      'PLAINTEXT',
      'NEWSIG',
      'GOODSIG',
      'VALIDSIG',
      'DECRYPTION_OKAY',
      'GOODMDC',
      'END_DECRYPTION',
    ]) {
      expect(() =>
        checkOpenPgpStatus(status(statusRows.filter((r) => !r.startsWith(name))), signer, recipient),
      ).toThrow();
    }
    for (const event of [
      'BADSIG',
      'REVKEYSIG',
      'EXPKEYSIG',
      'KEYEXPIRED',
      'SIGEXPIRED',
      'BADMDC',
      'FAILURE',
      'ERRSIG',
      'NO_PUBKEY',
      'NODATA',
      'UNKNOWN',
    ])
      expect(() => checkOpenPgpStatus(status([...statusRows, event]), signer, recipient)).toThrow();
    expect(() => checkOpenPgpStatus(status([...statusRows, statusRows[7]!]), signer, recipient)).toThrow();
    expect(() => checkOpenPgpStatus(status(statusRows), recipient, signer)).toThrow();
    expect(() =>
      checkOpenPgpStatus(status(statusRows.map((r) => r.replace(' 22 8 00 ', ' 22 2 00 '))), signer, recipient),
    ).toThrow();
  });
});
