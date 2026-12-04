// Next.js may expose its server-side listening URL when exact URL
// normalization is disabled. Never select the trusted origin from headers.
// Accept the configured origin, or the known internal listener ONLY with
// consistent public Host and proxy metadata. The signed target is always
// the actual pathname + query, unchanged by proxy authority translation.
export function browserRequestTarget(
  request: { url: string; headers: Headers },
  origin: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): URL {
  const url = new URL(request.url);
  const expected = new URL(origin);
  const fail = () => new Error('BROWSER_REQUEST_TARGET_INVALID');
  if (expected.origin !== origin || url.username || url.password || url.hash || url.pathname.startsWith('//'))
    throw fail();
  const host = request.headers.get('host');
  const forwardedHost = request.headers.get('x-forwarded-host');
  const forwardedProto = request.headers.get('x-forwarded-proto');
  if (
    (host !== null && host.toLowerCase() !== expected.host.toLowerCase()) ||
    (forwardedHost !== null && forwardedHost.toLowerCase() !== expected.host.toLowerCase()) ||
    (forwardedProto !== null && forwardedProto !== expected.protocol.slice(0, -1))
  )
    throw fail();
  if (url.origin === origin) return url;
  // A raw listener authority is never itself a public origin. In this
  // deployment only Nginx can reach the production app port. QA uses a
  // configured HTTP loopback origin with the same ephemeral listener port.
  if (
    host?.toLowerCase() !== expected.host.toLowerCase() ||
    forwardedHost?.toLowerCase() !== expected.host.toLowerCase() ||
    forwardedProto !== expected.protocol.slice(0, -1)
  )
    throw fail();
  const loopback = ['localhost', '127.0.0.1', '0.0.0.0', '[::1]', '[::]'].includes(url.hostname);
  const port = expected.protocol === 'http:' ? expected.port || '80' : env.PORT || '3000';
  const internal =
    loopback &&
    url.port === port &&
    (url.protocol === expected.protocol || (expected.protocol === 'https:' && url.protocol === 'http:'));
  const tlsTerminated = expected.protocol === 'https:' && url.protocol === 'http:' && url.host === expected.host;
  if (!internal && !tlsTerminated) throw fail();
  return new URL(url.pathname + url.search, origin);
}
