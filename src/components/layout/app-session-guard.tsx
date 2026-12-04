'use client';

import { useEffect, useRef, type ReactNode } from 'react';
import { normalizedViewScope } from '@/lib/browser-view-lifecycle';
import { useQueryClient } from '@tanstack/react-query';
import { TRPCClientError } from '@trpc/client';
import { getSession, useSession } from 'next-auth/react';
import { normalizeCallbackPath } from '@/lib/locale-paths';

export function AppSessionGuard({
  expectedScope,
  children,
}: {
  expectedScope: string | undefined;
  children: ReactNode;
}) {
  const { data, status } = useSession();
  const client = useQueryClient();
  const redirecting = useRef(false);
  const scope = normalizedViewScope(data);

  useEffect(() => {
    let active = true;
    let checking = false;
    function redirectToLogin() {
      if (!active || redirecting.current) return;
      redirecting.current = true;
      client.clear();
      const callback = normalizeCallbackPath(window.location.pathname + window.location.search);
      window.location.replace('/login?' + new URLSearchParams({ callbackUrl: callback }));
    }

    // Revoked JWTs can return a session object with no user.
    if (status === 'unauthenticated' || (status === 'authenticated' && !data?.user?.id)) {
      redirectToLogin();
      return;
    }

    if (status === 'authenticated' && (!scope || scope !== expectedScope)) {
      if (!redirecting.current) {
        redirecting.current = true;
        client.clear();
        window.location.reload();
      }
      return;
    }

    function verify(error: unknown) {
      if (
        !(error instanceof TRPCClientError) ||
        !['UNAUTHORIZED', 'FORBIDDEN'].includes(error.data?.code ?? '') ||
        checking
      )
        return;
      checking = true;
      void getSession({ broadcast: false })
        .then((session) => {
          if (!active) return;
          if (!session?.user?.id) redirectToLogin();
          else if (normalizedViewScope(session) !== expectedScope && !redirecting.current) {
            redirecting.current = true;
            client.clear();
            window.location.reload();
          }
        })
        .catch(() => {
          // A network failure alone is not proof of logout.
        })
        .finally(() => {
          checking = false;
        });
    }

    const unsubscribeQuery = client.getQueryCache().subscribe((event) => {
      if (event.type === 'updated' && event.action.type === 'error') verify(event.action.error);
    });
    const unsubscribeMutation = client.getMutationCache().subscribe((event) => {
      if (event.type === 'updated' && event.action.type === 'error') verify(event.action.error);
    });
    return () => {
      active = false;
      unsubscribeQuery();
      unsubscribeMutation();
    };
  }, [client, data?.user?.id, status, scope, expectedScope]);

  return status === 'authenticated' && scope && scope === expectedScope ? children : null;
}
