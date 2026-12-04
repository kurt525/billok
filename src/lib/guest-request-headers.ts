import { BROWSER_PROOF_UUID } from './browser-proof-contract';
import { localeHeaders } from './locale-header';

// The selector is only a routing hint. A signed request and matching
// server-owned BrowserSession are mandatory before any authority is granted.
export function guestRequestHeaders(input: unknown): Record<string, string> {
  const headers = localeHeaders();
  if (!input || typeof input !== 'object' || Array.isArray(input)) return headers;
  const row = input as Record<string, unknown>;
  // During the V2 wire migration the historical property name is used by
  // some components. Never send a personal-link secret in a header.
  const id = row.sessionId ?? row.personToken;
  if (typeof id === 'string' && BROWSER_PROOF_UUID.test(id)) headers['X-Billok-Guest-Session'] = id;
  return headers;
}
