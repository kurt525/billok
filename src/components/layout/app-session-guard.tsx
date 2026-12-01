'use client';

import { useEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { TRPCClientError } from '@trpc/client';
import { getSession, useSession } from 'next-auth/react';
import { normalizeCallbackPath } from '@/lib/locale-paths';

export function AppSessionGuard() {
  const { data, status } = useSession();
  const client = useQueryClient();
  const redirecting = useRef(false);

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

    function verify(error: unknown) {
      if (!(error instanceof TRPCClientError) || error.data?.code !== 'UNAUTHORIZED' || checking) return;
      checking = true;
      void getSession({ broadcast: false })
        .then((session) => {
          if (!session?.user?.id) redirectToLogin();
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
  }, [client, data?.user?.id, status]);

  return null;
}
