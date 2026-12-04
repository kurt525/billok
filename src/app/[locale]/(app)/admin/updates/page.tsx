import { cookies } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import { verifiedPageSession } from '@/server/lib/verified-page-session';
import { db } from '@/server/db';
import { requireOwner } from '@/server/lib/owner-access';
import { UpstreamUpdatesClient } from '@/components/admin/upstream-updates-client';

export default async function UpstreamUpdatesPage({ params }: { params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  const session = await verifiedPageSession();
  if (!session?.user?.id) redirect('/' + locale + '/login');
  if ((await cookies()).get('sharetab-impersonate')) notFound();
  try {
    await requireOwner(db, session.user.id);
  } catch {
    notFound();
  }
  return <UpstreamUpdatesClient />;
}
