// Normalize Kleopatra/GnuPG revocation armor, including localized prose.
// This is NOT a revocation verification. Only the trusted GnuPG key registry
// may apply and verify a valid revocation for the pinned primary key.
export function normalizeRevocationArmor(bytes: Uint8Array) {
  if (!bytes.length || bytes.length > 64 * 1024) throw new Error('REVOCATION_SIZE');
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/\r\n/gu, '\n');
  const lines = text.split('\n');
  const starts = lines.flatMap((line, i) => (/^:??-----BEGIN PGP PUBLIC KEY BLOCK-----$/u.test(line) ? [i] : []));
  if (starts.length !== 1) throw new Error('REVOCATION_FORMAT');
  const start = starts[0]!;
  const end = lines.indexOf('-----END PGP PUBLIC KEY BLOCK-----', start + 1);
  if (
    end < 0 ||
    lines.slice(end + 1).some((line) => line.trim() !== '') ||
    lines.slice(0, start).some((line) => line.includes('-----BEGIN PGP') || line.includes('-----END PGP'))
  )
    throw new Error('REVOCATION_FORMAT');
  const block = lines.slice(start, end + 1);
  block[0] = '-----BEGIN PGP PUBLIC KEY BLOCK-----';
  if (!block.every((line) => /^[\x20-\x7e]*$/u.test(line))) throw new Error('REVOCATION_FORMAT');
  return Buffer.from(block.join('\n') + '\n', 'ascii');
}
