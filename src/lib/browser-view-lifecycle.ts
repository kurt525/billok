// These signals request local cache invalidation only. Neither a storage
// event nor a worker message can establish authenticated identity.
export const VIEW_CHANGE_KEY = 'billok-view-changed-v2';
export const VIEW_CHANGE_MESSAGE = 'BILLOK_VIEW_CHANGED';
export function notifyOtherBrowserViews() {
  try {
    localStorage.setItem(VIEW_CHANGE_KEY, crypto.randomUUID());
  } catch {
    /* focus checks remain mandatory */
  }
}
export function normalizedViewScope(session: unknown): string | null {
  const value = session as { user?: { id?: unknown }; billokViewScope?: unknown } | null;
  return typeof value?.user?.id === 'string' &&
    value.user.id &&
    typeof value.billokViewScope === 'string' &&
    /^[a-f0-9]{64}$/u.test(value.billokViewScope)
    ? value.billokViewScope
    : null;
}
export function viewScopeChanged(before: string | null, after: string | null) {
  return before !== after;
}
