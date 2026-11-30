import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { uptime } from 'node:os';
import { requireActiveGeneration, sameGeneration } from './upstream-generation';

const LOCK = '/run/billok-upstream-generation/exchange.lock';

// util-linux flock applies the lock to the inherited open file description.
// The short-lived helper exits; the parent FD retains the kernel lock until
// finally closes it (including normal errors and process termination).
async function acquire(fd: number) {
  await new Promise<void>((resolve, reject) => {
    const child = spawn('/usr/bin/flock', ['-s', '-n', '3'], {
      stdio: ['ignore', 'ignore', 'ignore', fd],
      env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', NODE_ENV: 'production' },
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), 2000);
    child.once('error', () => {
      clearTimeout(timer);
      reject(new Error('CRYPTO_LEASE_UNAVAILABLE'));
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error('CRYPTO_LEASE_UNAVAILABLE'));
    });
  });
}

// Path and UID parameters are internal test seams, never derived from HTTP.
export async function withSharedFileLease<T>(path: string, uid: number, fn: () => Promise<T>): Promise<T> {
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await fd.stat();
    if (!info.isFile() || info.uid !== uid || info.nlink !== 1 || (info.mode & 0o7777) !== 0o644 || info.size !== 0)
      throw new Error('CRYPTO_LEASE_FILE');
    await acquire(fd.fd);
    const named = await lstat(path);
    if (
      !named.isFile() ||
      named.dev !== info.dev ||
      named.ino !== info.ino ||
      named.uid !== uid ||
      named.nlink !== 1 ||
      (named.mode & 0o7777) !== 0o644 ||
      named.size !== 0
    )
      throw new Error('CRYPTO_LEASE_CHANGED');
    return await fn();
  } finally {
    await fd.close();
  }
}

export async function withGenerationLease<T>(fn: () => Promise<T>): Promise<T> {
  return withSharedFileLease(LOCK, 0, async () => {
    const generation = await requireActiveGeneration();
    // Bound admission away from expiration: transactions allow 35 s plus
    // 10 s acquisition. No new exchange within the last minute.
    if (
      generation.expiresAt * 1000 - Date.now() <= 60_000 ||
      generation.expiresBootMs - Math.floor(uptime() * 1000) <= 60_000
    )
      throw new Error('CRYPTO_GENERATION_EXPIRING');
    const result = await fn();
    if (!sameGeneration(generation, await requireActiveGeneration())) throw new Error('CRYPTO_GENERATION_CHANGED');
    return result;
  });
}
