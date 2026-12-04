'use client';

import { useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { httpBatchLink, httpLink, splitLink } from '@trpc/client';
import superjson from 'superjson';
import { trpc } from '@/lib/trpc';
import { localeHeaders } from '@/lib/locale-header';
import { browserRequestKey } from '@/lib/browser-enrollment-client';
import { guestRequestHeaders } from '@/lib/guest-request-headers';
import { SessionProvider } from 'next-auth/react';
import { ThemeProvider } from 'next-themes';
import { BrowserViewBoundary } from '@/components/layout/browser-view-boundary';
import { BrowserSecurityGate } from '@/components/layout/browser-security-gate';

function getBaseUrl() {
  if (typeof window !== 'undefined') return '';
  return process.env.NEXTAUTH_URL ?? 'http://localhost:3000';
}

export function Providers({ children }: { children: React.ReactNode }) {
  const [queryClient] = useState(() => new QueryClient());
  const [trpcClient] = useState(() =>
    trpc.createClient({
      links: [
        // Guest selectors belong to one physical operation. Never mix
        // different receipt identities in a client-generated tRPC batch.
        splitLink({
          condition: (op) => op.path.startsWith('guest.'),
          true: httpLink({
            url: `${getBaseUrl()}/api/trpc`,
            transformer: superjson,
            headers: async ({ op }) => {
              if (
                [
                  'guest.joinSession',
                  'guest.joinGuestSlot',
                  'guest.createClaimSession',
                  'guest.recoverCreatorSession',
                ].includes(op.path)
              )
                await browserRequestKey();
              return guestRequestHeaders(op.input);
            },
          }),
          false: httpBatchLink({ url: `${getBaseUrl()}/api/trpc`, transformer: superjson, headers: localeHeaders }),
        }),
      ],
    }),
  );

  return (
    <trpc.Provider client={trpcClient} queryClient={queryClient}>
      <QueryClientProvider client={queryClient}>
        <ThemeProvider attribute="class" defaultTheme="system" enableSystem>
          <BrowserSecurityGate>
            <SessionProvider>
              <BrowserViewBoundary>{children}</BrowserViewBoundary>
            </SessionProvider>
          </BrowserSecurityGate>
        </ThemeProvider>
      </QueryClientProvider>
    </trpc.Provider>
  );
}
