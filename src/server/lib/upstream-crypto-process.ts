import { lstatSync, statSync } from 'node:fs';
const GUARD = '/opt/billok-crypto/libbillok_nodump.so';

// Production standalone worker must fail before reading keys if the loader
// did not activate the root-owned native guard. QA primitives do not enable it.
export function requireProtectedCryptoProcess() {
  const uid = process.getuid?.();
  const lib = lstatSync(GUARD);
  if (
    !uid ||
    process.env.BILLOK_CRYPTO_PROTECTED !== '1' ||
    process.env.LD_PRELOAD !== GUARD ||
    !lib.isFile() ||
    lib.uid !== 0 ||
    lib.nlink !== 1 ||
    (lib.mode & 0o022) !== 0 ||
    statSync('/proc/self/mem').uid !== 0 ||
    statSync('/proc/self/maps').uid !== 0
  )
    throw new Error('CRYPTO_NODUMP_UNAVAILABLE');
}

export function cryptoProcessEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PATH: '/usr/bin:/bin', LC_ALL: 'C', NODE_ENV: 'production' };
  if (process.env.BILLOK_CRYPTO_PROTECTED !== '1') return env;
  requireProtectedCryptoProcess();
  return { ...env, BILLOK_CRYPTO_PROTECTED: '1', LD_PRELOAD: GUARD };
}
