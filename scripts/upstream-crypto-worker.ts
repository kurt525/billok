// Standalone root-owned bundle; fixed service paths, no database credentials.
import { createCryptoWorker } from '../src/server/lib/upstream-crypto-worker';
import { cryptoSocket, keyRoleSchema } from '../src/server/lib/upstream-crypto-protocol';
import { listenCryptoWorker } from '../src/server/lib/upstream-crypto-socket';
async function main() {
  const role = keyRoleSchema.parse(process.argv[2]);
  const home = '/var/lib/billok-crypto-' + role + '/gnupg';
  const fingerprint = process.env.BILLOK_CRYPTO_SERVER_FINGERPRINT ?? '';
  await listenCryptoWorker(cryptoSocket(role), createCryptoWorker(role, home, fingerprint));
}
main().catch(() => {
  console.error('BillOK crypto worker failed to start');
  process.exitCode = 1;
});
