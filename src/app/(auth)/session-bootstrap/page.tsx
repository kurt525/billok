'use client';
import { Suspense, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { normalizeCallbackPath } from '@/lib/locale-paths';

function Bootstrap() {
  const params = useSearchParams();
  const [failed, setFailed] = useState(false);
  const raw = normalizeCallbackPath(params.get('callbackUrl'));
  useEffect(() => {
    let active = true;
    const target = new URL(raw, window.location.origin);
    const valid =
      target.origin === window.location.origin &&
      !target.pathname.startsWith('/api/') &&
      !target.pathname.includes('session-bootstrap') &&
      target.pathname !== '/login';
    const callback = valid ? target.pathname + target.search + target.hash : '/dashboard';
    void fetch('/api/auth/session', { cache: 'no-store', credentials: 'same-origin', redirect: 'error' })
      .then(async (response) => {
        if (!response.ok) throw Error('session unavailable');
        const session = await response.json();
        if (!active) return;
        // A missing/wrong browser key requires a new Passkey login; no
        // cookie-only or automatic binding fallback.
        window.location.replace(
          session?.user?.id ? callback : '/login?' + new URLSearchParams({ callbackUrl: callback }),
        );
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
    };
  }, [raw]);
  return (
    <section
      className="space-y-4 rounded-lg border p-5 text-sm"
      role={failed ? 'alert' : 'status'}
      data-testid="session-bootstrap"
    >
      <h1 className="text-lg font-semibold">Защищённая сессия BillOK</h1>
      <p>
        {failed
          ? 'Не удалось проверить сессию. Повторите попытку или войдите через Passkey.'
          : 'Проверяем ключ этого браузера…'}
      </p>
      {failed && (
        <button
          type="button"
          onClick={() => window.location.replace('/login')}
          className="inline-flex min-h-11 items-center underline"
        >
          Перейти ко входу
        </button>
      )}
    </section>
  );
}
export default function SessionBootstrapPage() {
  return (
    <Suspense>
      <Bootstrap />
    </Suspense>
  );
}
