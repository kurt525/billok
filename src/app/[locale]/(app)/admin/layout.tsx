import { headers } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import { db } from '@/server/db';
import { verifiedPageSession } from '@/server/lib/verified-page-session';
import { readImpersonationCookie } from '@/server/lib/impersonation-session';
import { requireOwner } from '@/server/lib/owner-access';

export default async function AdminLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  const session = await verifiedPageSession();
  if (!session?.user?.id) redirect('/' + locale + '/login');
  if (readImpersonationCookie(new Headers(await headers()))) notFound();
  try {
    await requireOwner(db, session.user.id);
  } catch {
    notFound();
  }
  return children;
}
