import { BROWSER_PROOF_UUID } from './browser-proof-contract';

type Callbacks = { ready: () => void; changed: () => void; disconnected?: () => void };
// Stream contains only the two documented invalidation events. Bound the
// unparsed frame and reject unexpected payloads; do not retain private data.
export function receiptEventParser(callbacks: Pick<Callbacks, 'ready' | 'changed'>) {
  let pending = '';
  return (chunk: string) => {
    pending += chunk;
    for (;;) {
      const end = pending.indexOf('\n\n');
      if (end < 0) break;
      if (end > 4096) throw Error('SSE_FRAME_TOO_LARGE');
      const frame = pending.slice(0, end);
      pending = pending.slice(end + 2);
      const lines = frame.split('\n');
      if (lines.includes('data: {}')) {
        if (lines.includes('event: ready')) callbacks.ready();
        else if (lines.includes('event: changed')) callbacks.changed();
      }
    }
    if (pending.length > 4096) throw Error('SSE_FRAME_TOO_LARGE');
  };
}

// A fetch stream permits the Service Worker to sign the exact GET and
// attach a receipt-local selector header. No EventSource cookie or URL
// credential. Reconnects obtain fresh signatures; polling remains available
// when streaming is unavailable.
export function connectReceiptEvents(token: string, selector: string | undefined, callbacks: Callbacks): () => void {
  if (selector !== undefined && !BROWSER_PROOF_UUID.test(selector)) return () => {};
  const url = '/api/guest/' + encodeURIComponent(token) + '/events';
  const controller = new AbortController();
  let stopped = false,
    attempt = 0,
    timer: ReturnType<typeof setTimeout> | undefined;
  const retry = () => {
    if (stopped) return;
    callbacks.disconnected?.();
    timer = setTimeout(() => void connect(), Math.min(30000, 2000 * 2 ** Math.min(attempt++, 4)));
  };
  const connect = async () => {
    if (stopped) return;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const response = await fetch(url, {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        signal: controller.signal,
        headers: { Accept: 'text/event-stream', ...(selector ? { 'X-Billok-Guest-Session': selector } : {}) },
      });
      if (stopped) {
        await response.body?.cancel();
        return;
      }
      if (response.status === 404) {
        await response.body?.cancel();
        if (!stopped) callbacks.disconnected?.();
        return;
      }
      if (!response.ok || !response.body || !response.headers.get('content-type')?.startsWith('text/event-stream')) {
        await response.body?.cancel();
        return retry();
      }
      const decoder = new TextDecoder();
      const parse = receiptEventParser({
        ready: () => {
          if (!stopped) {
            attempt = 0;
            callbacks.ready();
          }
        },
        changed: () => {
          if (!stopped) callbacks.changed();
        },
      });
      reader = response.body.getReader();
      while (!stopped) {
        const { done, value } = await reader.read();
        if (done) break;
        parse(decoder.decode(value, { stream: true }));
      }
    } catch {
      /* Offline/aborted transport; no fallback authority. */
    } finally {
      if (reader) {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
    }
    retry();
  };
  void connect();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    controller.abort();
  };
}
