import { describe, it, expect, vi } from 'vitest';
import { receiptEventParser, connectReceiptEvents } from './receipt-event-stream';
describe('receipt SSE client', () => {
  it('decodes fragmented events, ignores arbitrary and keepalive payloads, limits incomplete frames', () => {
    const ready = vi.fn(),
      changed = vi.fn(),
      parse = receiptEventParser({ ready, changed });
    parse('retry: 2000\nevent: rea');
    parse('dy\ndata: {}\n');
    parse('\nevent: changed\ndata: {}\n\n: keepalive\n\n');
    parse('event: changed\ndata: {"private":1}\n\n');
    expect(ready).toHaveBeenCalledTimes(1);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(() => parse('x'.repeat(4097))).toThrow('SSE_FRAME_TOO_LARGE');
  });
  it('never sends a link secret as selector', () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    try {
      connectReceiptEvents('receipt', 'A'.repeat(43), { ready: vi.fn(), changed: vi.fn() })();
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
