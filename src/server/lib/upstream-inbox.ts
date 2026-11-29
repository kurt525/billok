import { constants } from 'node:fs';
import { lstat, open, opendir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
export const INBOX_PATH = '/run/billok-import/incoming';
export const MAX_INBOX_FILES = 80;
export const MAX_CONTAINER_BYTES = 4 * 1024 * 1024;
export const MAX_HASH_CONTAINER_BYTES = 128 * 1024;
const PART = /^([a-zA-Z0-9_-]{1,80})\.(json\.sig\.enc|sha256\.sig)$/u;

export type InboxPackage = { id: string; label: string; state: 'waiting' | 'ready'; bytes: number };
export async function listIncomingPackages(dir = INBOX_PATH): Promise<InboxPackage[]> {
  const parent = await lstat(dir);
  if (!parent.isDirectory() || (parent.mode & 0o002) !== 0) throw new Error('INBOX_DIRECTORY');
  const groups = new Map<string, { analysis?: number; hash?: number }>();
  const entries = await opendir(dir);
  let count = 0;
  let total = 0;
  for await (const entry of entries) {
    if (++count > MAX_INBOX_FILES) throw new Error('INBOX_COUNT');
    const match = PART.exec(entry.name);
    // Temporary uploads are not ready. They still count toward queue limits.
    const stat = await lstat(join(dir, entry.name));
    if (!stat.isFile() || stat.nlink !== 1) continue;
    total += stat.size;
    if (total > MAX_INBOX_FILES * MAX_CONTAINER_BYTES) throw new Error('INBOX_CAPACITY');
    if (!match) continue;
    const analysis = match[2] === 'json.sig.enc';
    if (stat.size < 1 || stat.size > (analysis ? MAX_CONTAINER_BYTES : MAX_HASH_CONTAINER_BYTES)) continue;
    const group = groups.get(match[1]!) ?? {};
    if (analysis) group.analysis = stat.size;
    else group.hash = stat.size;
    groups.set(match[1]!, group);
  }
  return [...groups]
    .map<InboxPackage>(([label, row]) => ({
      id: createHash('sha256')
        .update('billok-inbox:' + label)
        .digest('hex'),
      label,
      state: row.analysis && row.hash ? 'ready' : 'waiting',
      bytes: (row.analysis ?? 0) + (row.hash ?? 0),
    }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

// No calls from the public API until the approved crypto worker is integrated.
// The isolated worker must consume THIS byte snapshot, not reopen the name.
export async function readIncomingPair(id: string, dir = INBOX_PATH) {
  const rows = await listIncomingPackages(dir);
  const selected = rows.find((row) => row.id === id && row.state === 'ready');
  if (!selected) throw new Error('INBOX_PAIR');
  const readPart = async (suffix: string, max: number) => {
    const fd = await open(
      join(dir, selected.label + suffix),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const before = await fd.stat();
      if (!before.isFile() || before.nlink !== 1 || before.size < 1 || before.size > max) throw new Error('INBOX_FILE');
      const buffer = Buffer.alloc(before.size + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await fd.read(buffer, offset, buffer.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      const after = await fd.stat();
      if (
        offset !== before.size ||
        before.size !== after.size ||
        before.mtimeMs !== after.mtimeMs ||
        before.ctimeMs !== after.ctimeMs
      )
        throw new Error('INBOX_CHANGED');
      return buffer.subarray(0, offset);
    } finally {
      await fd.close();
    }
  };
  const analysis = await readPart('.json.sig.enc', MAX_CONTAINER_BYTES);
  const checksum = await readPart('.sha256.sig', MAX_HASH_CONTAINER_BYTES);
  return {
    analysis,
    checksum,
    analysisHash: createHash('sha256').update(analysis).digest('hex'),
    checksumHash: createHash('sha256').update(checksum).digest('hex'),
  };
}

// Only called on authenticated signed content from the future crypto worker.
// No filename, spaces, BOM, extra fields or shell-style checksum list.
export function parseSignedChecksum(bytes: Uint8Array) {
  if (
    bytes.length !== 65 ||
    bytes[64] !== 10 ||
    bytes.some((b, i) => i < 64 && !(b >= 48 && b <= 57) && !(b >= 97 && b <= 102))
  )
    throw new Error('CHECKSUM_FORMAT');
  return Buffer.from(bytes.subarray(0, 64)).toString('ascii');
}
