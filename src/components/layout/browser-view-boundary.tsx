'use client';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { getSession, useSession } from 'next-auth/react';
import {
  normalizedViewScope,
  viewScopeChanged,
  VIEW_CHANGE_KEY,
  VIEW_CHANGE_MESSAGE,
} from '@/lib/browser-view-lifecycle';

// Discard the whole document, including React state and the App Router
// flight cache, when the verified principal or restricted mode changes.
export function BrowserViewBoundary({ children }: { children: ReactNode }) {
  const { data, status } = useSession();
  const client = useQueryClient();
  const [baseline, setBaseline] = useState<{ scope: string | null } | null>(null);
  const leaving = useRef(false);
  const wrapper = useRef<HTMLDivElement>(null);
  const [blocked, setBlocked] = useState(false);
  const scope = normalizedViewScope(data);
  if (status !== 'loading' && baseline === null) setBaseline({ scope });
  const changed = baseline !== null && viewScopeChanged(baseline.scope, scope);
  useEffect(() => {
    if (status === 'loading') return;
    if (changed) reload();
    function reload() {
      if (leaving.current) return;
      leaving.current = true;
      if (wrapper.current) wrapper.current.hidden = true;
      client.clear();
      setBlocked(true);
      window.location.reload();
    }
  }, [changed, status, client]);
  useEffect(() => {
    if (status === 'loading' || !baseline) return;
    let active = true;
    let checking = false;
    const conceal = () => {
      if (wrapper.current) wrapper.current.hidden = true;
    };
    const reveal = () => {
      if (wrapper.current && !leaving.current && document.visibilityState !== 'hidden') wrapper.current.hidden = false;
    };
    const reload = () => {
      if (leaving.current) return;
      leaving.current = true;
      conceal();
      client.clear();
      setBlocked(true);
      window.location.reload();
    };
    const check = async () => {
      if (!active || checking || leaving.current || document.visibilityState === 'hidden') return;
      checking = true;
      conceal();
      try {
        const session = await getSession({ broadcast: false });
        if (!active || leaving.current) return;
        if (viewScopeChanged(baseline.scope, normalizedViewScope(session))) reload();
        else reveal();
      } catch {
        // Fail closed on a previously authenticated screen. Public views
        // remain usable and cannot gain private authority from this check.
        if (active && !leaving.current) {
          if (baseline.scope) reload();
          else reveal();
        }
      } finally {
        checking = false;
      }
    };
    const visibility = () => {
      if (document.visibilityState === 'hidden') conceal();
      else void check();
    };
    const pageHide = () => conceal();
    const pageShow = (event: PageTransitionEvent) => {
      if (event.persisted) reload();
      else void check();
    };
    const storage = (event: StorageEvent) => {
      if (event.key === VIEW_CHANGE_KEY) reload();
    };
    const worker = (event: MessageEvent) => {
      if (event.data?.type === VIEW_CHANGE_MESSAGE) reload();
    };
    const controller = () => reload();
    window.addEventListener('focus', check);
    window.addEventListener('pagehide', pageHide);
    window.addEventListener('pageshow', pageShow);
    window.addEventListener('storage', storage);
    document.addEventListener('visibilitychange', visibility);
    navigator.serviceWorker?.addEventListener('message', worker);
    navigator.serviceWorker?.addEventListener('controllerchange', controller);
    return () => {
      active = false;
      window.removeEventListener('focus', check);
      window.removeEventListener('pagehide', pageHide);
      window.removeEventListener('pageshow', pageShow);
      window.removeEventListener('storage', storage);
      document.removeEventListener('visibilitychange', visibility);
      navigator.serviceWorker?.removeEventListener('message', worker);
      navigator.serviceWorker?.removeEventListener('controllerchange', controller);
    };
  }, [status, client, baseline]);
  if (blocked || changed || status === 'loading')
    return (
      <p role="status" className="p-4 text-sm">
        Проверяем защищённую сессию…
      </p>
    );
  return (
    <div ref={wrapper} className="min-w-0" data-testid="browser-view-boundary">
      {children}
    </div>
  );
}
