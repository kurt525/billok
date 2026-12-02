import { recommendationLabels, type DisplayRecommendation } from '@/lib/upstream-recommendations';

const colors: Record<DisplayRecommendation, string> = {
  recommend_adopt:
    'border-green-300 bg-green-100 text-green-950 dark:border-green-700 dark:bg-green-950 dark:text-green-100',
  adopt_partial: 'border-blue-300 bg-blue-100 text-blue-950 dark:border-blue-700 dark:bg-blue-950 dark:text-blue-100',
  candidate: 'border-blue-300 bg-blue-100 text-blue-950 dark:border-blue-700 dark:bg-blue-950 dark:text-blue-100',
  excluded: 'border-slate-300 bg-slate-100 text-slate-950 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100',
  implemented: 'border-zinc-400 bg-zinc-100 text-zinc-950 dark:border-zinc-600 dark:bg-zinc-950 dark:text-zinc-100',
  analyze: 'border-amber-300 bg-amber-100 text-amber-950 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-100',
};

export function RecommendationIndicator({
  recommendation,
  version = 1,
}: {
  recommendation: DisplayRecommendation;
  version?: 1 | 2;
}) {
  const v2Labels: Partial<Record<DisplayRecommendation, string>> = {
    recommend_adopt: 'Рекомендую внедрить',
    adopt_partial: 'Рекомендую внедрить частично',
    excluded: 'Не рекомендую внедрять',
    implemented: 'Уже реализовано в BillOK',
  };
  return (
    <div
      data-testid="upstream-recommendation"
      data-recommendation={recommendation}
      className={'min-w-0 rounded-lg border p-2 text-sm font-semibold break-words ' + colors[recommendation]}
    >
      <span className="block">Рекомендация ChatGPT</span>
      <span className="block">
        {(version === 2 ? v2Labels[recommendation] : undefined) ?? recommendationLabels[recommendation]}
      </span>
    </div>
  );
}
