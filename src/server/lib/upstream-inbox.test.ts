import { chmod, link, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { listIncomingPackages, MAX_CONTAINER_BYTES, MAX_INBOX_FILES, readIncomingContainer } from './upstream-inbox';
import { upstreamImportApprovalTarget } from './upstream-import-approval';

const policy = { directoryUid: process.getuid!(), fileUid: process.getuid!() };
describe('недоверенный входящий каталог OpenPGP', () => {
  it('принимает только один завершённый .gpg, игнорирует старый формат и ссылки', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'billok-inbox-test-'));
    try {
      await writeFile(join(dir, 'sample.json.sig.enc'), 'legacy');
      await writeFile(join(dir, 'sample.sha256.sig'), 'legacy');
      await writeFile(join(dir, 'sample.gpg.part'), 'partial');
      expect(await listIncomingPackages(dir, policy)).toEqual([]);
      await symlink(join(dir, 'sample.gpg.part'), join(dir, 'sample.gpg'));
      expect(await listIncomingPackages(dir, policy)).toEqual([]);
      await rm(join(dir, 'sample.gpg'));
      await writeFile(join(dir, 'sample.gpg'), 'container', { mode: 0o600 });
      const first = (await listIncomingPackages(dir, policy))[0]!;
      expect(first.label).toBe('sample.gpg');
      const container = await readIncomingContainer(first.id, dir, policy);
      expect(container.bytes.toString()).toBe('container');
      expect(container.containerHash).toMatch(/^[a-f0-9]{64}$/u);
      await chmod(join(dir, 'sample.gpg'), 0o644);
      expect(await listIncomingPackages(dir, policy)).toEqual([]);
      await expect(readIncomingContainer(first.id, dir, policy)).rejects.toThrow();
      await chmod(join(dir, 'sample.gpg'), 0o640);
      expect(await listIncomingPackages(dir, { ...policy, fileUid: policy.fileUid + 1 })).toEqual([]);
      await expect(listIncomingPackages(dir, { ...policy, directoryUid: policy.directoryUid + 1 })).rejects.toThrow();
      await link(join(dir, 'sample.gpg'), join(dir, 'extra'));
      expect(await listIncomingPackages(dir, policy)).toEqual([]);
      await expect(readIncomingContainer(first.id, dir, policy)).rejects.toThrow('INBOX_CONTAINER');
      await expect(readIncomingContainer('../outside', dir, policy)).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it('ограничивает размер и число файлов', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'billok-inbox-limit-'));
    try {
      await writeFile(join(dir, 'big.gpg'), Buffer.alloc(MAX_CONTAINER_BYTES + 1));
      expect(await listIncomingPackages(dir, policy)).toEqual([]);
      for (let i = 0; i < MAX_INBOX_FILES; i++) await writeFile(join(dir, 'x' + i + '.part'), '');
      await expect(listIncomingPackages(dir, policy)).rejects.toThrow('INBOX_COUNT');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it('Passkey привязан к одному контейнеру, формату, полным отпечаткам и ревизиям', () => {
    const binding = {
      requestId: 'a'.repeat(32),
      operationId: 'b'.repeat(32),
      keyRevision: 1,
      releaseId: 'initial',
      releaseRevision: 1,
      billokSha: 'b'.repeat(40),
      fileHash: 'c'.repeat(64),
      containerHash: 'e'.repeat(64),
      signerFingerprint: 'd'.repeat(40),
      signerPrimaryFingerprint: '1'.repeat(40),
      recipientFingerprint: '2'.repeat(40),
      recipientPrimaryFingerprint: '3'.repeat(40),
      envelopeVersion: 1 as const,
    };
    const target = upstreamImportApprovalTarget(binding);
    expect(target).toMatch(/^[a-f0-9]{64}$/u);
    for (const key of ['fileHash', 'containerHash'] as const)
      expect(upstreamImportApprovalTarget({ ...binding, [key]: '0'.repeat(64) })).not.toBe(target);
    for (const key of [
      'signerFingerprint',
      'signerPrimaryFingerprint',
      'recipientFingerprint',
      'recipientPrimaryFingerprint',
    ] as const)
      expect(upstreamImportApprovalTarget({ ...binding, [key]: '0'.repeat(40) })).not.toBe(target);
    expect(upstreamImportApprovalTarget({ ...binding, releaseRevision: 2 })).not.toBe(target);
    expect(() => upstreamImportApprovalTarget({ ...binding, requestId: '../x' })).toThrow();
    expect(() => upstreamImportApprovalTarget({ ...binding, signerFingerprint: 'd'.repeat(16) })).toThrow();
  });
});
