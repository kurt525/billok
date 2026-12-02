// Shared, side-effect-free recommendation vocabulary and review policy.
// The recommendation is never an owner's vote or authorization to implement.
export const RECOMMENDATIONS = ['implemented', 'excluded', 'candidate', 'analyze', 'recommend_adopt'] as const;
export type Recommendation = (typeof RECOMMENDATIONS)[number];

export type DisplayRecommendation = Recommendation | 'adopt_partial';
export const recommendationLabels: Record<DisplayRecommendation, string> = {
  recommend_adopt: 'Рекомендую принять',
  adopt_partial: 'Рекомендую принять частично',
  candidate: 'Возможное внедрение',
  excluded: 'Неприменимо',
  implemented: 'Уже реализовано',
  analyze: 'Требуется дополнительный анализ',
};

export function isVotableRecommendation(value: string) {
  return value === 'recommend_adopt' || value === 'candidate' || value === 'analyze';
}

type Decision = 'pending' | 'accepted' | 'rejected' | 'deferred';
type ReviewCard = {
  analysis: { recommendation: Recommendation };
  decision: { decision: Decision };
};
export type ReviewFilter = 'reviewable' | 'all' | 'awaiting' | 'excluded' | 'implemented' | Decision;

export function filterReviewCards<T extends ReviewCard>(cards: readonly T[], filter: ReviewFilter) {
  return cards.filter(({ analysis, decision }) => {
    if (filter === 'all') return true;
    if (filter === 'awaiting') return false;
    if (filter === 'excluded' || filter === 'implemented') return analysis.recommendation === filter;
    return (
      isVotableRecommendation(analysis.recommendation) && (filter === 'reviewable' || decision.decision === filter)
    );
  });
}

export function reviewSummary(cards: readonly ReviewCard[]) {
  const recommendations: Record<Recommendation, number> = {
    recommend_adopt: 0,
    candidate: 0,
    analyze: 0,
    excluded: 0,
    implemented: 0,
  };
  const decisions: Record<Decision, number> = { pending: 0, accepted: 0, rejected: 0, deferred: 0 };
  for (const card of cards) {
    recommendations[card.analysis.recommendation]++;
    if (isVotableRecommendation(card.analysis.recommendation)) decisions[card.decision.decision]++;
  }
  return {
    analyzed: cards.length,
    reviewable: recommendations.recommend_adopt + recommendations.candidate + recommendations.analyze,
    recommendations,
    decisions,
  };
}
