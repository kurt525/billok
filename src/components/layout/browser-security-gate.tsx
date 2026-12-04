'use client';
import { useEffect, useState } from 'react';

const WORKER = '/billok-push-sw.js';
const TIMEOUT = 15_000;
let preparation: Promise<void> | undefined;

async function protocolReady(controller: ServiceWorker | null): Promise<boolean> {
  if (!controller || new URL(controller.scriptURL).pathname !== WORKER) return false;
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => finish(false), 750);
    const finish = (ok: boolean) => {
      clearTimeout(timer);
      channel.port1.close();
      resolve(ok);
    };
    channel.port1.onmessage = (event) => finish(event.data?.protocol === 2);
    try {
      controller.postMessage({ type: 'BILLOK_SECURITY_PROTOCOL' }, [channel.port2]);
    } catch {
      finish(false);
    }
  });
}
async function prepare() {
  if (!window.isSecureContext || !navigator.serviceWorker || !window.indexedDB || !crypto.subtle)
    throw Error('BROWSER_SECURITY_UNAVAILABLE');
  const sw = navigator.serviceWorker;
  await sw.register(WORKER, { scope: '/', updateViaCache: 'none' });
  const deadline = Date.now() + TIMEOUT;
  // A previous push-only worker may still be active while the replacement
  // installs. Do not mount SessionProvider/private data requests before V2.
  while (Date.now() < deadline) {
    if (await protocolReady(sw.controller)) return;
    await new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        sw.removeEventListener('controllerchange', finish);
        resolve();
      };
      const timer = setTimeout(finish, 200);
      sw.addEventListener('controllerchange', finish, { once: true });
    });
  }
  throw Error('BROWSER_SECURITY_UNAVAILABLE');
}
export function prepareBrowserTransport() {
  if (!preparation)
    preparation = prepare().finally(() => {
      preparation = undefined;
    });
  return preparation;
}
export function BrowserSecurityGate({ children }: { children: React.ReactNode }) {
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  useEffect(() => {
    let active = true;
    void prepareBrowserTransport().then(
      () => {
        if (active) setState('ready');
      },
      () => {
        if (active) setState('error');
      },
    );
    return () => {
      active = false;
    };
  }, []);
  if (state === 'ready') return children;
  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-sm items-center px-4 py-8">
      <section
        className="w-full min-w-0 space-y-4 rounded-lg border p-5 text-sm"
        role={state === 'error' ? 'alert' : 'status'}
        data-testid="browser-security-gate"
      >
        <h1 className="text-lg font-semibold">BillOK — защищённое соединение</h1>
        {state === 'error' ? (
          <>
            <p>
              Не удалось запустить защиту сессии. Проверьте поддержку Service Worker и хранилища браузера, затем
              повторите попытку.
            </p>
            <button
              type="button"
              className="min-h-11 w-full rounded-md border px-3 py-2"
              onClick={() => window.location.reload()}
            >
              Повторить
            </button>
          </>
        ) : (
          <p>Проверяем защищённый режим браузера…</p>
        )}
      </section>
    </main>
  );
}
