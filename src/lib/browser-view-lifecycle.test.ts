import { describe, it, expect } from 'vitest';
import { normalizedViewScope, viewScopeChanged } from './browser-view-lifecycle';
describe('client view scope isolation', () => {
  it('accepts only a well formed label on an authenticated session', () => {
    const scope = 'a'.repeat(64);
    expect(normalizedViewScope({ user: { id: 'qa' }, billokViewScope: scope })).toBe(scope);
    for (const session of [
      null,
      {},
      { billokViewScope: scope },
      { user: { id: '' }, billokViewScope: scope },
      { user: { id: 'qa' }, billokViewScope: 'bad' },
    ])
      expect(normalizedViewScope(session)).toBeNull();
  });
  it('distinguishes login/logout, mode transitions and a new logical login by the same account', () => {
    const first = 'a'.repeat(64),
      second = 'b'.repeat(64);
    expect(viewScopeChanged(first, first)).toBe(false);
    expect(viewScopeChanged(null, null)).toBe(false);
    expect(viewScopeChanged(null, first)).toBe(true);
    expect(viewScopeChanged(first, null)).toBe(true);
    expect(viewScopeChanged(first, second)).toBe(true);
  });
});
