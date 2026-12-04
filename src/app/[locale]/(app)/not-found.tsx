import { Link } from '@/i18n/navigation';

// Keep the same non-disclosing server denial for unavailable private
// routes, including streamed notFound() responses. Do not mount the
// protected page or reveal whether an administrative resource exists.
export default function PrivateNotFound() {
  return (
    <section
      className="mx-auto w-full max-w-sm min-w-0 space-y-4 rounded-lg border p-5 [overflow-wrap:anywhere]"
      data-testid="private-page-not-found"
    >
      <h1 className="text-lg font-semibold">Страница недоступна</h1>
      <p className="text-sm text-muted-foreground">Запрошенная страница не найдена или у вас нет доступа к ней.</p>
      <Link
        href="/dashboard"
        className="flex min-h-11 items-center justify-center rounded-md border px-3 py-2 text-sm font-medium"
      >
        На главную
      </Link>
    </section>
  );
}
