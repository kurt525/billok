// Bundle this standalone entrypoint to a root-owned artifact. Do not mount
// application code, database credentials or environment into this service.
import { createServer } from 'node:net';
import { chmod, lstat, unlink } from 'node:fs/promises';
import { createCryptoWorker } from '../src/server/lib/upstream-crypto-worker';
import { CRYPTO_FRAME_MAX, cryptoSocket, keyRoleSchema } from '../src/server/lib/upstream-crypto-protocol';
async function main() {
  const role = keyRoleSchema.parse(process.argv[2]);
  const path = cryptoSocket(role);
  const home = '/var/lib/billok-crypto-' + role + '/gnupg';
  const fingerprint = process.env.BILLOK_CRYPTO_SERVER_FINGERPRINT ?? '';
  const perform = createCryptoWorker(role, home, fingerprint);
  // Only service-owned runtime directory and socket; never unlink an
  // arbitrary filesystem object supplied by a caller.
  const previous = await lstat(path).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return null;
    throw e;
  });
  if (previous) {
    if (!previous.isSocket() || previous.uid !== process.getuid?.()) throw new Error('SOCKET');
    await unlink(path);
  }
  let busy = false;
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    if (busy) {
      socket.destroy();
      return;
    }
    busy = true;
    let size = 0;
    const chunks: Buffer[] = [];
    let executing = false;
    let released = false;
    const release = () => {
      if (!released) {
        released = true;
        busy = false;
      }
    };
    const deadline = setTimeout(() => socket.destroy(), 30000);
    socket.setTimeout(30000, () => socket.destroy());
    socket.on('error', () => socket.destroy());
    socket.on('close', () => {
      clearTimeout(deadline);
      if (!executing) release();
    });
    socket.on('data', (data: Buffer) => {
      size += data.length;
      if (size > CRYPTO_FRAME_MAX) {
        socket.destroy();
        return;
      }
      chunks.push(data);
    });
    socket.on('end', () => {
      if (socket.destroyed) return;
      executing = true;
      void (async () => {
        try {
          const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
          const result = Buffer.from(JSON.stringify(await perform(value)));
          if (result.length > CRYPTO_FRAME_MAX) throw new Error('FRAME');
          if (!socket.destroyed) socket.end(result);
        } catch {
          if (!socket.destroyed) socket.end('{"type":"error"}');
        } finally {
          release();
        }
      })();
    });
  });
  server.maxConnections = 2;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, () => resolve());
  });
  await chmod(path, 0o660);
}
main().catch(() => {
  console.error('BillOK crypto worker failed to start');
  process.exitCode = 1;
});
