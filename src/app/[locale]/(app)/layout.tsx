import { headers } from 'next/headers';
import { readImpersonationCookie } from '@/server/lib/impersonation-session';
import { redirect } from 'next/navigation';
import { verifiedPageSession } from '@/server/lib/verified-page-session';
import { db } from '@/server/db';
import { requireOwner } from '@/server/lib/owner-access';
import { AppSessionGuard } from '@/components/layout/app-session-guard';
import { MobileHeader } from '@/components/layout/mobile-header';
import { AnnouncementBanner } from '@/components/layout/announcement-banner';
import { ImpersonationBanner } from '@/components/layout/impersonation-banner';

export default async function AppLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  const session = await verifiedPageSession();
  if (!session?.user) {
    redirect(`/${locale}/login`);
  }

  // ADMIN_EMAIL is only an initial bootstrap value; never an admin grant.
  // UI visibility follows the exact same server policy as admin APIs.
  const isAdmin =
    !readImpersonationCookie(new Headers(await headers())) &&
    (await requireOwner(db, session.user.id).then(
      () => true,
      () => false,
    ));

  return (
    <div className="min-h-dvh min-w-0">
      <AppSessionGuard expectedScope={session.billokViewScope}>
        <MobileHeader isAdmin={isAdmin} />
        <main className="@container min-w-0">
          <ImpersonationBanner />
          <AnnouncementBanner />
          <div className="mx-auto w-full min-w-0 max-w-xl px-4 py-4 md:py-6">{children}</div>
        </main>
      </AppSessionGuard>
    </div>
  );
}
