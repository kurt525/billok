import { Link } from '@/i18n/navigation';
import { Receipt } from 'lucide-react';
import { verifiedPageSession } from '@/server/lib/verified-page-session';

export default async function SplitLayout({ children }: { children: React.ReactNode }) {
  const session = await verifiedPageSession();

  return (
    <div className="min-h-[100dvh] flex flex-col bg-background">
      {/* Minimal header */}
      <header className="sticky top-0 z-50 border-b bg-background/95 pt-[env(safe-area-inset-top)] backdrop-blur supports-[backdrop-filter]:bg-background/60">
        <div className="mx-auto flex h-14 max-w-lg items-center justify-between px-4">
          <Link href="/split" className="inline-flex min-h-11 items-center gap-2 text-lg font-bold">
            <Receipt className="h-5 w-5 text-primary" />
            <span>BillOK</span>
          </Link>
          {session?.user ? (
            <Link
              href="/dashboard"
              className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-md px-2 text-sm text-muted-foreground transition-colors hover:text-foreground"
            >
              Главная
            </Link>
          ) : (
            <Link
              href="/login"
              className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-md px-2 text-sm text-muted-foreground transition-colors hover:text-foreground"
            >
              Войти
            </Link>
          )}
        </div>
      </header>

      {/* Content */}
      <main className="flex-1 mx-auto w-full max-w-lg px-4 py-6">{children}</main>
    </div>
  );
}
