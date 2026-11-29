import { link, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  listIncomingPackages,
  MAX_CONTAINER_BYTES,
  MAX_INBOX_FILES,
  parseSignedChecksum,
  readIncomingPair,
} from './upstream-inbox';
import { upstreamImportApprovalTarget } from './upstream-import-approval';

describe('недоверенный входящий каталог', () => {
  it('не читает неполные пары, ссылки или незаконченные передачи', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'billok-inbox-test-'));
    try {
      await writeFile(join(dir, 'sample.json.sig.enc'), 'container');
      await writeFile(join(dir, 'sample.sha256.sig.part'), 'partial');
      expect(await listIncomingPackages(dir)).toMatchObject([{ label: 'sample', state: 'waiting' }]);
      const first = (await listIncomingPackages(dir))[0]!;
      await expect(readIncomingPair(first.id, dir)).rejects.toThrow('INBOX_PAIR');
      await symlink(join(dir, 'sample.json.sig.enc'), join(dir, 'sample.sha256.sig'));
      expect((await listIncomingPackages(dir))[0]?.state).toBe('waiting');
      await rm(join(dir, 'sample.sha256.sig'));
      await writeFile(join(dir, 'sample.sha256.sig'), 'signed checksum');
      expect((await listIncomingPackages(dir))[0]?.state).toBe('ready');
      const pair = await readIncomingPair(first.id, dir);
      expect(pair.analysis.toString()).toBe('container');
      expect(pair.checksum.toString()).toBe('signed checksum');
      await link(join(dir, 'sample.sha256.sig'), join(dir, 'extra'));
      expect((await listIncomingPackages(dir))[0]?.state).toBe('waiting');
      await expect(readIncomingPair('../outside', dir)).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it('ограничивает размер и число файлов', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'billok-inbox-limit-'));
    try {
      await writeFile(join(dir, 'big.json.sig.enc'), Buffer.alloc(MAX_CONTAINER_BYTES + 1));
      expect(await listIncomingPackages(dir)).toEqual([]);
      for (let i = 0; i < MAX_INBOX_FILES; i++) await writeFile(join(dir, 'x' + i + '.part'), '');
      await expect(listIncomingPackages(dir)).rejects.toThrow('INBOX_COUNT');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it('принимает только точный подписанный ASCII-хеш после проверки подписи', () => {
    const hash = 'a'.repeat(64);
    expect(parseSignedChecksum(Buffer.from(hash + '\n'))).toBe(hash);
    for (const text of [
      hash,
      hash + '\r\n',
      hash + '  filename\n',
      hash.toUpperCase() + '\n',
      'x'.repeat(64) + '\n',
      '\ufeff' + hash + '\n',
    ]) {
      expect(() => parseSignedChecksum(Buffer.from(text))).toThrow('CHECKSUM_FORMAT');
    }
  });
  it('доказательство Passkey привязано ко всем байтовым хешам и ревизиям', () => {
    const binding = {
      requestId: 'a'.repeat(32),
      releaseId: 'initial',
      releaseRevision: 1,
      billokSha: 'b'.repeat(40),
      fileHash: 'c'.repeat(64),
      signerFingerprint: 'd'.repeat(64),
      analysisContainerHash: 'e'.repeat(64),
      checksumContainerHash: 'f'.repeat(64),
    };
    const target = upstreamImportApprovalTarget(binding);
    expect(target).toMatch(/^[a-f0-9]{64}$/u);
    for (const key of ['fileHash', 'signerFingerprint', 'analysisContainerHash', 'checksumContainerHash'] as const) {
      expect(upstreamImportApprovalTarget({ ...binding, [key]: '0'.repeat(64) })).not.toBe(target);
    }
    expect(upstreamImportApprovalTarget({ ...binding, releaseRevision: 2 })).not.toBe(target);
    expect(() => upstreamImportApprovalTarget({ ...binding, requestId: '../x' })).toThrow();
  });
});
