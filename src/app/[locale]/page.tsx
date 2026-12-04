import { redirect } from 'next/navigation';
import { verifiedPageSession } from '@/server/lib/verified-page-session';

// BillOK exposes Russian-only canonical routes without locale prefixes.
export default async function Home() {
  const session = await verifiedPageSession();
  redirect(session?.user ? '/dashboard' : '/login');
}
