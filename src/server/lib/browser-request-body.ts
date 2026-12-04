import { AppError } from './app-error';
const deny = () => new AppError('FORBIDDEN');
const EMPTY = new Uint8Array();
export function decodeBrowserProofHeader(headers: Headers, header = 'x-billok-browser-proof'): unknown {
  const raw = headers.get(header);
  if (!raw || raw.length > 1024 || !/^[A-Za-z0-9_-]+$/u.test(raw)) throw deny();
  const bytes = Buffer.from(raw, 'base64url');
  if (bytes.toString('base64url') !== raw) throw deny();
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw deny();
  }
}

export async function readBrowserRequestBody(request: Request, max: number): Promise<Uint8Array> {
  const size = request.headers.get('content-length');
  if (size !== null && (!/^(?:0|[1-9]\d*)$/u.test(size) || Number(size) > max)) throw deny();
  if (request.headers.has('content-encoding') && request.headers.get('content-encoding') !== 'identity') throw deny();
  if (!request.body) return EMPTY;
  const reader = request.clone().body?.getReader();
  if (!reader) return EMPTY;
  let length = 0;
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.byteLength;
      if (length > max) {
        void reader.cancel().catch(() => undefined);
        throw deny();
      }
      chunks.push(part.value);
    }
    const result = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      result.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return result;
  } finally {
    reader.releaseLock();
  }
}
