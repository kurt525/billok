export const receiptParticipantChipClass =
  'relative inline-flex min-h-11 min-w-0 max-w-full items-center gap-1 rounded-xl border px-3 py-2 text-sm font-medium';

export function ReceiptPartsBadge({
  parts,
  label,
  testId,
}: {
  parts: number | string;
  label?: string;
  testId?: string;
}) {
  return (
    <sup
      className="relative -top-1 inline-flex min-h-5 min-w-5 shrink-0 items-center justify-center rounded-md border border-slate-500 bg-white px-1 text-[12px] font-bold leading-none text-slate-950 dark:border-slate-300 dark:bg-slate-950 dark:text-white"
      aria-label={label}
      data-testid={testId}
    >
      {parts}
    </sup>
  );
}
