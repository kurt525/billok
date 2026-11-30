// Standalone root-owned bundle; fixed service paths, no database credentials.
import { requireProtectedCryptoProcess } from '../src/server/lib/upstream-crypto-process';
import { createCryptoWorker } from '../src/server/lib/upstream-crypto-worker';
import { requireActiveGeneration, sameGeneration } from '../src/server/lib/upstream-generation';
import { cryptoSocket, keyRoleSchema, workerRequestSchema } from '../src/server/lib/upstream-crypto-protocol';
import { listenCryptoWorker } from '../src/server/lib/upstream-crypto-socket';
async function main() {
  const role = keyRoleSchema.parse(process.argv[2]);
  requireProtectedCryptoProcess();
  const home = '/var/lib/billok-crypto-' + role + '/gnupg';
  const fingerprint = process.env.BILLOK_CRYPTO_SERVER_FINGERPRINT ?? '';
  const worker = createCryptoWorker(role, home, fingerprint);
  await listenCryptoWorker(cryptoSocket(role), async (input) => {
    requireProtectedCryptoProcess();
    // Distinct readiness action prevents old unprotected bundles from
    // being accepted by the new root-only coordinator.
    if (
      role !== 'inspect' &&
      typeof input === 'object' &&
      input &&
      Object.keys(input).length === 1 &&
      'action' in input &&
      input.action === 'rotationReady'
    )
      return worker({ action: 'serverPublic' });
    const request = workerRequestSchema.parse(input);
    if (role === 'inspect' || request.action === 'serverPublic') return worker(request);
    const generation = await requireActiveGeneration();
    if (generation.generation !== fingerprint) throw new Error('CRYPTO_GENERATION_CHANGED');
    const result = await worker(request);
    if (!sameGeneration(generation, await requireActiveGeneration())) throw new Error('CRYPTO_GENERATION_CHANGED');
    return result;
  });
}
main().catch(() => {
  console.error('BillOK crypto worker failed to start');
  process.exitCode = 1;
});
