import { createConnection } from 'node:net';
import { requireActiveGeneration, sameGeneration, keyMatchesGeneration } from './upstream-generation';
import {
  CRYPTO_FRAME_MAX,
  cryptoSocket,
  roleAllows,
  workerRequestSchema,
  workerResponseSchema,
  type CryptoRole,
  type WorkerRequest,
} from './upstream-crypto-protocol';

export function cryptoEnabled() {
  return process.env.BILLOK_UPSTREAM_CRYPTO_ENABLED === '1';
}
export async function callCryptoWorker(role: CryptoRole, input: WorkerRequest) {
  if (!cryptoEnabled() || !roleAllows(role, input.action)) throw new Error('CRYPTO_UNAVAILABLE');
  const generation = role === 'inspect' ? null : await requireActiveGeneration();
  if (generation && 'serverFingerprint' in input && input.serverFingerprint !== generation.generation)
    throw new Error('CRYPTO_GENERATION_CHANGED');
  const body = Buffer.from(JSON.stringify(workerRequestSchema.parse(input)));
  if (body.length > CRYPTO_FRAME_MAX) throw new Error('CRYPTO_SIZE');
  const response = await new Promise<Exclude<ReturnType<typeof workerResponseSchema.parse>, { type: 'error' }>>(
    (resolve, reject) => {
      const connection = createConnection(cryptoSocket(role));
      const chunks: Buffer[] = [];
      let size = 0,
        settled = false;
      const fail = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          connection.destroy();
          reject(new Error('CRYPTO_UNAVAILABLE'));
        }
      };
      const timer = setTimeout(fail, 25000);
      connection.on('error', fail);
      connection.on('close', () => {
        if (!settled) fail();
      });
      connection.on('connect', () => connection.end(body));
      connection.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > CRYPTO_FRAME_MAX) fail();
        else if (!settled) chunks.push(chunk);
      });
      connection.on('end', () => {
        try {
          const result = workerResponseSchema.parse(
            JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))),
          );
          if (result.type === 'error') throw new Error('CRYPTO_REJECTED');
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve(result);
          }
        } catch {
          fail();
        }
      });
    },
  );
  if (generation) {
    if (!sameGeneration(generation, await requireActiveGeneration())) throw new Error('CRYPTO_GENERATION_CHANGED');
    if (response.type === 'key' && !keyMatchesGeneration(response.key, generation))
      throw new Error('CRYPTO_GENERATION_CHANGED');
  }
  return response;
}
