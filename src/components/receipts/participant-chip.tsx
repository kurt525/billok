export const receiptParticipantChipClass =
  'relative inline-flex min-h-11 min-w-0 max-w-full items-center rounded-xl border px-3 py-2 text-sm font-medium';

export function ReceiptPartsBadge({
  parts,
  label,
  testId,
  decorative,
}: {
  parts: number | string;
  label?: string;
  testId?: string;
  decorative?: boolean;
}) {
  return (
    <sup
      className="relative -top-1 ml-1 inline-flex min-h-5 min-w-5 shrink-0 items-center justify-center rounded-md border border-slate-500 bg-white px-1 text-[12px] font-bold leading-none text-slate-950 dark:border-slate-300 dark:bg-slate-950 dark:text-white"
      aria-label={label}
      aria-hidden={decorative || undefined}
      data-testid={testId}
    >
      {parts}
    </sup>
  );
}
