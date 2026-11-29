import { constants } from 'node:fs';
import { lstat, open, opendir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
export const INBOX_PATH = '/run/billok-import/incoming';
export const MAX_INBOX_FILES = 80;
export const MAX_CONTAINER_BYTES = 4 * 1024 * 1024;
const NAME = /^[a-zA-Z0-9_-]{1,80}\.gpg$/u;
const identifier = (name: string) =>
  createHash('sha256')
    .update('billok-inbox-gpg:' + name)
    .digest('hex');
export type InboxPackage = { id: string; label: string; bytes: number };
export async function listIncomingPackages(dir = INBOX_PATH): Promise<InboxPackage[]> {
  const parent = await lstat(dir);
  if (!parent.isDirectory() || (parent.mode & 0o002) !== 0) throw new Error('INBOX_DIRECTORY');
  const rows: InboxPackage[] = [];
  const entries = await opendir(dir);
  let count = 0;
  let total = 0;
  for await (const entry of entries) {
    if (++count > MAX_INBOX_FILES) throw new Error('INBOX_COUNT');
    const stat = await lstat(join(dir, entry.name));
    if (!stat.isFile() || stat.nlink !== 1) continue;
    total += stat.size;
    if (total > MAX_INBOX_FILES * MAX_CONTAINER_BYTES) throw new Error('INBOX_CAPACITY');
    if (!NAME.test(entry.name) || stat.size < 1 || stat.size > MAX_CONTAINER_BYTES) continue;
    rows.push({ id: identifier(entry.name), label: entry.name, bytes: stat.size });
  }
  return rows.sort((a, b) => a.label.localeCompare(b.label));
}

// Never exposed as an HTTP file reader. A future isolated verifier receives
// the exact bytes, not a path supplied by the uploader.
export async function readIncomingContainer(id: string, dir = INBOX_PATH) {
  const selected = (await listIncomingPackages(dir)).find((row) => row.id === id);
  if (!selected) throw new Error('INBOX_CONTAINER');
  const fd = await open(join(dir, selected.label), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await fd.stat();
    if (!before.isFile() || before.nlink !== 1 || before.size < 1 || before.size > MAX_CONTAINER_BYTES)
      throw new Error('INBOX_FILE');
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
      before.ctimeMs !== after.ctimeMs ||
      after.nlink !== 1
    )
      throw new Error('INBOX_CHANGED');
    const bytes = buffer.subarray(0, offset);
    return { bytes, containerHash: createHash('sha256').update(bytes).digest('hex') };
  } finally {
    await fd.close();
  }
}
