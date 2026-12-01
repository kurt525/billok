import { constants, type Stats } from 'node:fs';
import { lstat, open, opendir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
export const INBOX_PATH = '/run/billok-import/incoming';
export const MAX_INBOX_FILES = 80;
export const MAX_CONTAINER_BYTES = 4 * 1024 * 1024;
const NAME =
  /^[A-Za-zÀ-ÖØ-öø-ʯЀ-ҁҊ-ԯᲀ-ᲈᴀ-ᴥᴫᵢ-ᵥᵫ-ᵷᵹ-ᶚḀ-ỿₐ-ₜↄⱠ-ⱼⱾ-ⱿꙀ-ꙮꙿ-ꚛꜢ-ꝯꝱ-ꞇꞋ-ꟊꟐ-ꟑꟓꟕ-ꟙꟵ-ꟷꟺ-ꟿꬰ-ꭚꭠ-ꭤꭦ-ꭨﬀ-ﬆ𝼀-𝼞𝼥-𝼪𞁑-𞁪0-9_ ()-][A-Za-zÀ-ÖØ-öø-ʯЀ-ҁҊ-ԯᲀ-ᲈᴀ-ᴥᴫᵢ-ᵥᵫ-ᵷᵹ-ᶚḀ-ỿₐ-ₜↄⱠ-ⱼⱾ-ⱿꙀ-ꙮꙿ-ꚛꜢ-ꝯꝱ-ꞇꞋ-ꟊꟐ-ꟑꟓꟕ-ꟙꟵ-ꟷꟺ-ꟿꬰ-ꭚꭠ-ꭤꭦ-ꭨﬀ-ﬆ𝼀-𝼞𝼥-𝼪𞁑-𞁪0-9_. ()-]*\.gpg(?![\s\S])/u;
export function isIncomingContainerName(name: string) {
  // 200 bytes including extension; delivery instructions also bound temporary .part names.
  return Buffer.byteLength(name, 'utf8') <= 200 && NAME.test(name) && !name.startsWith(' ');
}
const identifier = (name: string) =>
  createHash('sha256')
    .update('billok-inbox-gpg:' + name)
    .digest('hex');
export type InboxPackage = { id: string; label: string; bytes: number };
export type InboxPolicy = { directoryUid: number; fileUid: number };
function inboxPolicy(): InboxPolicy {
  const values = [process.env.BILLOK_UPSTREAM_INBOX_DIR_UID, process.env.BILLOK_UPSTREAM_INBOX_UID];
  if (!values.every((v) => v !== undefined && /^\d{1,10}$/u.test(v) && Number(v) <= 4294967294))
    throw new Error('INBOX_UID');
  return { directoryUid: Number(values[0]), fileUid: Number(values[1]) };
}
function safeFile(info: Stats, uid: number) {
  // Permit 0400/0440/0600/0640 only; forbid execute, group write,
  // other access, special bits and multiple links.
  return (
    info.isFile() && info.nlink === 1 && info.uid === uid && (info.mode & 0o7137) === 0 && (info.mode & 0o400) !== 0
  );
}
async function scan(dir: string, policy: InboxPolicy) {
  const parent = await lstat(dir);
  if (
    !Number.isSafeInteger(policy.fileUid) ||
    policy.fileUid < 0 ||
    !Number.isSafeInteger(policy.directoryUid) ||
    policy.directoryUid < 0 ||
    !parent.isDirectory() ||
    parent.uid !== policy.directoryUid ||
    (parent.mode & 0o002) !== 0
  )
    throw new Error('INBOX_DIRECTORY');
  const rows: (InboxPackage & { dev: number; ino: number; ctimeMs: number; mtimeMs: number })[] = [];
  // Latin-1 round trip preserves every raw directory-entry byte, including
  // invalid UTF-8. Never resolve a lossy replacement-character filename.
  const entries = await opendir(dir, { encoding: 'latin1' });
  let count = 0;
  let total = 0;
  for await (const entry of entries) {
    if (++count > MAX_INBOX_FILES) throw new Error('INBOX_COUNT');
    const raw = Buffer.from(entry.name, 'latin1');
    const stat = await lstat(Buffer.concat([Buffer.from(dir + '/'), raw]));
    if (!stat.isFile() || stat.nlink !== 1) continue;
    total += stat.size;
    if (total > MAX_INBOX_FILES * MAX_CONTAINER_BYTES) throw new Error('INBOX_CAPACITY');
    const name = raw.toString('utf8');
    if (
      !Buffer.from(name, 'utf8').equals(raw) ||
      !isIncomingContainerName(name) ||
      !safeFile(stat, policy.fileUid) ||
      stat.size < 1 ||
      stat.size > MAX_CONTAINER_BYTES
    )
      continue;
    rows.push({
      id: identifier(name),
      label: name,
      bytes: stat.size,
      dev: stat.dev,
      ino: stat.ino,
      ctimeMs: stat.ctimeMs,
      mtimeMs: stat.mtimeMs,
    });
  }
  const after = await lstat(dir);
  if (
    !after.isDirectory() ||
    after.dev !== parent.dev ||
    after.ino !== parent.ino ||
    after.uid !== parent.uid ||
    after.mode !== parent.mode
  )
    throw new Error('INBOX_DIRECTORY_CHANGED');
  return rows.sort((a, b) => a.label.localeCompare(b.label));
}
export async function listIncomingPackages(dir = INBOX_PATH, policy = inboxPolicy()): Promise<InboxPackage[]> {
  return (await scan(dir, policy)).map(({ id, label, bytes }) => ({ id, label, bytes }));
}

// Never exposed as an HTTP file reader. A future isolated verifier receives
// the exact bytes, not a path supplied by the uploader.
export async function readIncomingContainer(id: string, dir = INBOX_PATH, policy = inboxPolicy()) {
  const selected = (await scan(dir, policy)).find((row) => row.id === id);
  if (!selected) throw new Error('INBOX_CONTAINER');
  const fd = await open(join(dir, selected.label), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await fd.stat();
    if (
      !safeFile(before, policy.fileUid) ||
      before.size < 1 ||
      before.size > MAX_CONTAINER_BYTES ||
      before.dev !== selected.dev ||
      before.ino !== selected.ino ||
      before.size !== selected.bytes ||
      before.ctimeMs !== selected.ctimeMs ||
      before.mtimeMs !== selected.mtimeMs
    )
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
      !safeFile(after, policy.fileUid)
    )
      throw new Error('INBOX_CHANGED');
    const bytes = buffer.subarray(0, offset);
    const identity = { name: selected.label, dev: before.dev, ino: before.ino, size: before.size };
    if (![identity.dev, identity.ino, identity.size].every(Number.isSafeInteger)) throw new Error('INBOX_IDENTITY');
    return { bytes, containerHash: createHash('sha256').update(bytes).digest('hex'), identity };
  } finally {
    await fd.close();
  }
}
