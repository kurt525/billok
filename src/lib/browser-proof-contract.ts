// TASK-BILLOK-021: canonical request transcript shared by browser and server.
// This is an independent proof format, not a JWT or an OpenPGP payload.
export const BROWSER_PROOF_PROTOCOL = 'billok:browser-request:v2';
export const BROWSER_PROOF_MAX_AGE_MS = 60_000;
export const BROWSER_PROOF_FUTURE_SKEW_MS = 5_000;
export const BROWSER_PROOF_UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
export const BROWSER_PROOF_SHA256 = /^[a-f0-9]{64}$/u;
export const BROWSER_PROOF_COORDINATE = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u;

export type BrowserProofScope = { kind: 'ACCOUNT' | 'GUEST'; id: string } | { kind: 'ENROLL'; id: null };

export type BrowserProofTranscript = {
  origin: string;
  method: string;
  target: string;
  bodyHash: string;
  scope: BrowserProofScope;
  keyThumbprint: string;
  issuedAt: number;
  proofId: string;
};

// No URL decoding, query sorting or untrusted proxy header normalization.
// A caller must obtain the actual target and trusted origin independently
// of the proof. Only the exact serialized browser URL is accepted.
export function canonicalBrowserProofTranscript(value: BrowserProofTranscript): string {
  const { origin, method, target, bodyHash, scope, keyThumbprint, issuedAt, proofId } = value;
  const parsedOrigin = new URL(origin);
  const localQa =
    parsedOrigin.protocol === 'http:' &&
    (parsedOrigin.hostname === 'localhost' || parsedOrigin.hostname === '127.0.0.1');
  if (
    parsedOrigin.origin !== origin ||
    (parsedOrigin.protocol !== 'https:' && !localQa) ||
    !['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(method) ||
    typeof target !== 'string' ||
    !target.startsWith('/') ||
    target.startsWith('//') ||
    /[\x00-\x20\x7f\\#]|%(?![a-f0-9]{2})/iu.test(target) ||
    !BROWSER_PROOF_SHA256.test(bodyHash) ||
    !BROWSER_PROOF_SHA256.test(keyThumbprint) ||
    !Number.isSafeInteger(issuedAt) ||
    issuedAt <= 0 ||
    !BROWSER_PROOF_UUID.test(proofId) ||
    !(
      (scope.kind === 'ENROLL' && scope.id === null) ||
      ((scope.kind === 'ACCOUNT' || scope.kind === 'GUEST') && BROWSER_PROOF_UUID.test(scope.id))
    )
  ) {
    throw new Error('BROWSER_PROOF_INVALID');
  }
  const url = new URL(target, origin);
  if (url.origin !== origin || url.pathname + url.search !== target) throw new Error('BROWSER_PROOF_INVALID');
  return JSON.stringify([
    BROWSER_PROOF_PROTOCOL,
    origin,
    method,
    target,
    bodyHash,
    scope.kind,
    scope.id,
    keyThumbprint,
    issuedAt,
    proofId,
  ]);
}

export type BrowserPublicJwk = { crv: 'P-256'; kty: 'EC'; x: string; y: string };

export function canonicalBrowserPublicJwk(key: BrowserPublicJwk): string {
  if (
    key.crv !== 'P-256' ||
    key.kty !== 'EC' ||
    !BROWSER_PROOF_COORDINATE.test(key.x) ||
    !BROWSER_PROOF_COORDINATE.test(key.y)
  ) {
    throw new Error('BROWSER_PROOF_INVALID');
  }
  // RFC 7638 canonical member order. Server uses SHA-256 hex storage.
  return JSON.stringify({ crv: key.crv, kty: key.kty, x: key.x, y: key.y });
}
