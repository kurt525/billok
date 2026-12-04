// An internal target stamp conveys the original HTTP URL across Next.js
// locale rewrites. It is NOT an authentication grant: SSR still verifies
// the JWT, browser signature, live session and consumes the proof nonce.
const HEADER = 'x-billok-page-target';
export const PAGE_TARGET_HEADER = HEADER;
const DOMAIN = 'billok:page-target:v2';
const encoder = new TextEncoder();
const hex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), (x) => x.toString(16).padStart(2, '0')).join('');
const b64 = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=/g, '');
const unb64 = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
type Target = { origin: string; method: string; target: string; proof: string };
async function mac(secret: string, payload: string) {
  if (secret.length < 32) throw Error('PAGE_TARGET_INVALID');
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ]);
  return hex(await crypto.subtle.sign('HMAC', key, encoder.encode(DOMAIN + '\0' + payload)));
}
function valid(value: Target) {
  if (
    !['GET', 'HEAD'].includes(value.method) ||
    !value.target.startsWith('/') ||
    value.target.startsWith('//') ||
    value.target.length > 8192 ||
    !value.proof ||
    value.proof.length > 1024 ||
    !/^[A-Za-z0-9_-]+$/u.test(value.proof)
  )
    throw Error('PAGE_TARGET_INVALID');
  const url = new URL(value.target, value.origin);
  if (url.origin !== value.origin || url.pathname + url.search !== value.target || url.pathname.startsWith('/api/'))
    throw Error('PAGE_TARGET_INVALID');
}
export async function makePageTargetStamp(secret: string, value: Target, now = Date.now()) {
  valid(value);
  const proofDigest = hex(await crypto.subtle.digest('SHA-256', encoder.encode(value.proof)));
  const payload = b64(encoder.encode(JSON.stringify([value.origin, value.method, value.target, proofDigest, now])));
  return payload + '.' + (await mac(secret, payload));
}
export async function readPageTargetStamp(
  secret: string,
  stamp: string,
  proof: string,
  origin: string,
  now = Date.now(),
): Promise<Target | null> {
  try {
    if (!stamp || stamp.length > 14000 || !proof || proof.length > 1024) return null;
    const [payload, signature, ...extra] = stamp.split('.');
    if (
      !payload ||
      !signature ||
      extra.length ||
      !/^[A-Za-z0-9_-]+$/u.test(payload) ||
      !/^[a-f0-9]{64}$/u.test(signature)
    )
      return null;
    // WebCrypto constant-time HMAC verification.
    if (secret.length < 32) return null;
    const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
      'verify',
    ]);
    const sig = Uint8Array.from(signature.match(/../gu) ?? [], (s) => parseInt(s, 16));
    if (!(await crypto.subtle.verify('HMAC', key, sig, encoder.encode(DOMAIN + '\0' + payload)))) return null;
    const bytes = unb64(payload);
    if (b64(bytes) !== payload) return null;
    const data: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!Array.isArray(data) || data.length !== 5) return null;
    const [stampedOrigin, method, target, proofDigest, issuedAt] = data;
    if (
      stampedOrigin !== origin ||
      typeof method !== 'string' ||
      typeof target !== 'string' ||
      !Number.isSafeInteger(issuedAt) ||
      issuedAt < now - 60_000 ||
      issuedAt > now + 5_000 ||
      proofDigest !== hex(await crypto.subtle.digest('SHA-256', encoder.encode(proof)))
    )
      return null;
    const result = { origin, method, target, proof };
    valid(result);
    return result;
  } catch {
    return null;
  }
}
