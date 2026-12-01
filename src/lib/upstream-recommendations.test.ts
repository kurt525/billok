import { describe, expect, it } from 'vitest';
import {
  filterReviewCards,
  isVotableRecommendation,
  RECOMMENDATIONS,
  reviewSummary,
  type Recommendation,
} from './upstream-recommendations';

const card = (
  recommendation: Recommendation,
  decision: 'pending' | 'accepted' | 'rejected' | 'deferred' = 'pending',
) => ({
  analysis: { recommendation },
  decision: { decision },
});

describe('TASK-BILLOK-017: рекомендации и очередь решений', () => {
  it('пять категорий, только три требуют решения', () => {
    const cards = RECOMMENDATIONS.map((value) => card(value));
    expect(reviewSummary(cards)).toEqual({
      analyzed: 5,
      reviewable: 3,
      recommendations: { implemented: 1, excluded: 1, candidate: 1, analyze: 1, recommend_adopt: 1 },
      decisions: { pending: 3, accepted: 0, rejected: 0, deferred: 0 },
    });
    expect(filterReviewCards(cards, 'reviewable')).toEqual(filterReviewCards(cards, 'pending'));
    expect(filterReviewCards(cards, 'reviewable')).toHaveLength(3);
    expect(filterReviewCards(cards, 'all')).toHaveLength(5);
    expect(filterReviewCards(cards, 'awaiting')).toEqual([]);
    expect(filterReviewCards(cards, 'excluded')).toEqual([card('excluded')]);
    expect(filterReviewCards(cards, 'implemented')).toEqual([card('implemented')]);
    expect(isVotableRecommendation('unknown')).toBe(false);
  });
  it('54 исходных карточки не превращаются в 54 поручения', () => {
    const cards = [
      ...Array.from({ length: 20 }, () => card('excluded')),
      ...Array.from({ length: 6 }, () => card('implemented')),
      ...Array.from({ length: 13 }, () => card('candidate')),
      ...Array.from({ length: 15 }, () => card('analyze')),
    ];
    expect(reviewSummary(cards)).toMatchObject({
      analyzed: 54,
      reviewable: 28,
      decisions: { pending: 28, accepted: 0 },
    });
    expect(filterReviewCards(cards, 'all')).toHaveLength(54);
  });
  it('сохраняет исторические голоса, не считает их новым решением и не меняет при возврате в очередь', () => {
    const excluded = card('excluded', 'accepted');
    const implemented = card('implemented', 'deferred');
    const green = card('recommend_adopt');
    const rows = [excluded, implemented, green];
    expect(reviewSummary(rows).decisions).toEqual({ pending: 1, accepted: 0, rejected: 0, deferred: 0 });
    expect(filterReviewCards(rows, 'accepted')).toEqual([]);
    expect(excluded.decision.decision).toBe('accepted');
    const reconsidered = { ...excluded, analysis: { recommendation: 'candidate' as const } };
    expect(filterReviewCards([reconsidered], 'pending')).toEqual([]);
    expect(filterReviewCards([reconsidered], 'accepted')).toEqual([reconsidered]);
    expect(filterReviewCards([card('candidate')], 'pending')).toHaveLength(1);
  });
});
