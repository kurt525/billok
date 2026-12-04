import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  CLAIM_POLL_MS,
  CLAIM_POLL_RETRY_MS,
  canAdoptAnswer,
  sameStoredClaimIdentity,
  canStoreClaimIdentity,
  claimPollInterval,
  claimLivePollInterval,
  isGuestSessionToken,
  getStoredClaimIdentity,
  setStoredClaimIdentity,
  claimStorageKey,
  normalizeGuestName,
  hasDuplicateGuestNames,
  isSessionLost,
  joinKeyFor,
  needsMembershipCheck,
  claimNameFromFreshSnapshot,
  newRequestKey,
  personalLinkHash,
  readPersonalLinkToken,
  resumeOutcome,
  shouldRetryResume,
} from './guest-session';

const TOKEN = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const OTHER = '22222222-2222-4222-8222-222222222222';
const THIRD = '33333333-3333-4333-8333-333333333333';

describe('Issue 3.6: Unicode-safe display names per receipt', () => {
  test('trims and compares case-insensitively, without changing distinct names', () => {
    expect(normalizeGuestName(' Алексей ')).toBe(normalizeGuestName('алексей'));
    expect(normalizeGuestName('АЛЕКСЕЙ')).toBe(normalizeGuestName('Алексей'));
    expect(normalizeGuestName('Алексей П.')).not.toBe(normalizeGuestName('Алексей'));
  });

  test('treats composed, decomposed and compatibility Unicode spellings as the same name', () => {
    expect(normalizeGuestName('Cafe\u0301')).toBe(normalizeGuestName('CAFÉ'));
    expect(normalizeGuestName('Ａｌｅｘ')).toBe(normalizeGuestName('alex'));
    expect(normalizeGuestName('Ёж')).toBe(normalizeGuestName('Е\u0308ж'));
  });

  test('detects collisions without merging separate diners or separate receipts', () => {
    expect(hasDuplicateGuestNames([' Алексей ', 'алексей'])).toBe(true);
    expect(hasDuplicateGuestNames(['Alex', 'Ａｌｅｘ'])).toBe(true);
    expect(hasDuplicateGuestNames(['Алексей', 'Алексей П.'])).toBe(false);
    expect(hasDuplicateGuestNames(['Алексей', 'Иван'])).toBe(false);
  });
});

describe('personal link fragment', () => {
  test('round-trips a person token', () => {
    expect(personalLinkHash(TOKEN)).toBe(`#me=${TOKEN}`);
    expect(readPersonalLinkToken(personalLinkHash(TOKEN))).toBe(TOKEN);
  });

  test('reads the token with or without the leading #, next to other parameters', () => {
    expect(readPersonalLinkToken(`me=${TOKEN}`)).toBe(TOKEN);
    expect(readPersonalLinkToken(`#foo=1&me=${TOKEN}`)).toBe(TOKEN);
  });

  test('ignores a missing or malformed token', () => {
    expect(readPersonalLinkToken('')).toBeNull();
    expect(readPersonalLinkToken('#section')).toBeNull();
    expect(readPersonalLinkToken('#me=')).toBeNull();
    expect(readPersonalLinkToken('#me=not-a-token')).toBeNull();
  });
});

describe('newRequestKey', () => {
  test('makes a lowercase version 4 UUID that the server accepts', () => {
    const key = newRequestKey();
    expect(key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    // Idempotency request keys are UUIDs, NOT access credentials.
    expect(isGuestSessionToken(key)).toBe(false);
  });

  test('makes a different key each time', () => {
    const keys = new Set(Array.from({ length: 50 }, () => newRequestKey()));
    expect(keys.size).toBe(50);
  });
});

describe('joinKeyFor', () => {
  const makeKey = () => OTHER;

  test('reuses the pending join key when retrying the same name, however it is typed', () => {
    expect(joinKeyFor(' Bob ', { joinKey: TOKEN, name: 'bob' }, makeKey)).toEqual({ joinKey: TOKEN, name: 'bob' });
  });

  test('makes a new join key for a different name, or when nothing is pending', () => {
    expect(joinKeyFor('Carol', { joinKey: TOKEN, name: 'bob' }, makeKey)).toEqual({ joinKey: OTHER, name: 'carol' });
    expect(joinKeyFor('Carol', null, makeKey)).toEqual({ joinKey: OTHER, name: 'carol' });
  });
});

describe('resumeOutcome', () => {
  // A resumeSession answer for TOKEN, with this device storing `storedToken` (and, unless given,
  // storing the same when the request was sent)
  function outcome(answer: {
    found: boolean;
    fromLink?: boolean;
    confirmed?: boolean;
    storedToken?: string | undefined;
    storedAtStart?: string | undefined;
  }) {
    return resumeOutcome({
      found: answer.found,
      fromLink: answer.fromLink ?? false,
      confirmed: answer.confirmed ?? false,
      personToken: TOKEN,
      storedToken: answer.storedToken,
      storedAtStart: 'storedAtStart' in answer ? answer.storedAtStart : answer.storedToken,
    });
  }

  test("a device's own stored token resumes silently", () => {
    expect(outcome({ found: true, storedToken: TOKEN })).toBe('adopt');
  });

  test("this device's own personal link resumes silently", () => {
    expect(outcome({ found: true, fromLink: true, storedToken: TOKEN })).toBe('adopt');
  });

  test("a personal link for someone else asks first, on a device that's someone else or no one yet", () => {
    expect(outcome({ found: true, fromLink: true, storedToken: OTHER })).toBe('confirm');
    expect(outcome({ found: true, fromLink: true, storedToken: undefined })).toBe('confirm');
  });

  test('a personal link the user already confirmed is adopted', () => {
    expect(outcome({ found: true, fromLink: true, confirmed: true, storedToken: OTHER })).toBe('adopt');
    expect(outcome({ found: true, fromLink: true, confirmed: true, storedToken: undefined })).toBe('adopt');
  });

  test('a confirmed personal link asks again when another tab stored someone else meanwhile (#213)', () => {
    expect(
      outcome({ found: true, fromLink: true, confirmed: true, storedAtStart: undefined, storedToken: OTHER }),
    ).toBe('confirm');
    expect(outcome({ found: true, fromLink: true, confirmed: true, storedAtStart: THIRD, storedToken: OTHER })).toBe(
      'confirm',
    );
  });

  test('a confirmed personal link is still adopted when storage was emptied or already holds its person', () => {
    expect(
      outcome({ found: true, fromLink: true, confirmed: true, storedAtStart: OTHER, storedToken: undefined }),
    ).toBe('adopt');
    expect(outcome({ found: true, fromLink: true, confirmed: true, storedAtStart: OTHER, storedToken: TOKEN })).toBe(
      'adopt',
    );
  });

  test('a personal link nobody holds is reported, whatever this device stored, even once confirmed', () => {
    expect(outcome({ found: false, fromLink: true, storedToken: OTHER })).toBe('linkInvalid');
    expect(outcome({ found: false, fromLink: true, storedToken: undefined })).toBe('linkInvalid');
    expect(outcome({ found: false, fromLink: true, confirmed: true, storedToken: OTHER })).toBe('linkInvalid');
  });

  test('a stored token nobody holds any more is forgotten', () => {
    expect(outcome({ found: false, storedToken: TOKEN })).toBe('forget');
  });

  test('an answer for a stored token that was replaced meanwhile (e.g. by another tab) is stale, found or not', () => {
    expect(outcome({ found: true, storedToken: OTHER })).toBe('stale');
    expect(outcome({ found: true, storedToken: undefined })).toBe('stale');
    expect(outcome({ found: false, storedToken: OTHER })).toBe('stale');
    expect(outcome({ found: false, storedToken: undefined })).toBe('stale');
  });
});

describe('shouldRetryResume', () => {
  test('retries network and server errors, up to three attempts in all', () => {
    expect(shouldRetryResume(0, undefined)).toBe(true);
    expect(shouldRetryResume(0, 500)).toBe(true);
    expect(shouldRetryResume(1, 503)).toBe(true);
    expect(shouldRetryResume(2, 500)).toBe(false);
  });

  test('treats client errors as final', () => {
    expect(shouldRetryResume(0, 404)).toBe(false);
    expect(shouldRetryResume(0, 429)).toBe(false);
    expect(shouldRetryResume(0, 400)).toBe(false);
  });
});

describe('needsMembershipCheck', () => {
  const ME = 'aaaaaaaa-0000-4000-8000-000000000001';
  const check = {
    personId: ME as string | null,
    isListed: (id: string) => id !== ME,
    loadedAt: 2000,
    checkedThrough: 1000,
    busy: false,
  };

  test("asks when a load made since the last check doesn't list this device's person", () => {
    expect(needsMembershipCheck(check)).toBe(true);
  });

  test('not before this device is anyone', () => {
    // Nobody is listed, so only the missing person stops the check
    expect(needsMembershipCheck({ ...check, personId: null, isListed: () => false })).toBe(false);
  });

  test('not while the session lists them', () => {
    expect(needsMembershipCheck({ ...check, isListed: () => true })).toBe(false);
  });

  test('at most once per load, and not for a load from before this device became them', () => {
    // checkedThrough is the last checked load, or when this device became the person
    expect(needsMembershipCheck({ ...check, checkedThrough: 2000 })).toBe(false);
    expect(needsMembershipCheck({ ...check, checkedThrough: 2500 })).toBe(false);
  });

  test('not while a join, resume or earlier check is in flight', () => {
    expect(needsMembershipCheck({ ...check, busy: true })).toBe(false);
  });
});

describe('claimPollInterval', () => {
  test('reloads the session every 3 seconds while claims are open', () => {
    expect(CLAIM_POLL_MS).toBe(3000);
    expect(claimPollInterval({ finalized: false, error: null })).toBe(CLAIM_POLL_MS);
  });

  test('stops once the split is finalized', () => {
    expect(claimPollInterval({ finalized: true, error: null })).toBe(false);
    expect(claimPollInterval({ finalized: true, error: { httpStatus: 429 } })).toBe(false);
  });

  test('stops once the session is gone', () => {
    expect(claimPollInterval({ finalized: false, error: { httpStatus: 404 } })).toBe(false);
  });

  test('keeps trying, less often, after being rate limited, a server error or a lost connection (#204)', () => {
    expect(CLAIM_POLL_RETRY_MS).toBeGreaterThan(CLAIM_POLL_MS);
    expect(claimPollInterval({ finalized: false, error: { httpStatus: 429 } })).toBe(CLAIM_POLL_RETRY_MS);
    expect(claimPollInterval({ finalized: false, error: { httpStatus: 500 } })).toBe(CLAIM_POLL_RETRY_MS);
    expect(claimPollInterval({ finalized: false, error: { httpStatus: undefined } })).toBe(CLAIM_POLL_RETRY_MS);
  });
});

describe('Issue 3.16: live SSE does not freeze creator presence (3.5, 3.12)', () => {
  const base = { finalized: false, error: null };

  test('an SSE-connected guest uses server notifications instead of duplicate polling', () => {
    expect(claimLivePollInterval({ ...base, sseConnected: true, presenceVisible: false })).toBe(false);
  });

  test('the organizer/delegate keeps receiving online/offline presence even with SSE connected', () => {
    expect(claimLivePollInterval({ ...base, sseConnected: true, presenceVisible: true })).toBe(CLAIM_POLL_MS);
  });

  test('both guest and creator restore fallback reads when SSE disconnects', () => {
    for (const presenceVisible of [true, false]) {
      expect(claimLivePollInterval({ ...base, sseConnected: false, presenceVisible })).toBe(CLAIM_POLL_MS);
    }
  });

  test('a transient query error retries even when SSE reports connected; finalization still stops', () => {
    expect(
      claimLivePollInterval({
        finalized: false,
        error: { httpStatus: 500 },
        sseConnected: true,
        presenceVisible: false,
      }),
    ).toBe(CLAIM_POLL_RETRY_MS);
    expect(
      claimLivePollInterval({
        finalized: true,
        error: null,
        sseConnected: true,
        presenceVisible: true,
      }),
    ).toBe(false);
  });
});

describe('isSessionLost', () => {
  test('gives up on a session that never loaded', () => {
    expect(isSessionLost(false, 404)).toBe(true);
    expect(isSessionLost(false, 429)).toBe(true);
    expect(isSessionLost(false, undefined)).toBe(true);
  });

  test('gives up on a loaded session the server says is gone', () => {
    expect(isSessionLost(true, 404)).toBe(true);
  });

  test('keeps a loaded session on screen when a reload is rate limited or fails (#204)', () => {
    expect(isSessionLost(true, 429)).toBe(false);
    expect(isSessionLost(true, 500)).toBe(false);
    expect(isSessionLost(true, undefined)).toBe(false);
  });
});

describe('canAdoptAnswer', () => {
  // A join or accepted personal link that returned TOKEN
  const answer = (storedAtStart: string | undefined, storedNow: string | undefined) =>
    canAdoptAnswer({ personToken: TOKEN, storedAtStart, storedNow });

  test('adopts when storage is unchanged since the request was sent', () => {
    expect(answer(undefined, undefined)).toBe(true);
    expect(answer(OTHER, OTHER)).toBe(true);
  });

  test('adopts when storage already holds the person answered for', () => {
    expect(answer(undefined, TOKEN)).toBe(true);
    expect(answer(OTHER, TOKEN)).toBe(true);
  });

  test('adopts when storage was emptied meanwhile, since that replaces nobody', () => {
    expect(answer(OTHER, undefined)).toBe(true);
  });

  test('refuses when another tab stored someone else while the request was out (#213)', () => {
    expect(answer(undefined, OTHER)).toBe(false);
    expect(answer(THIRD, OTHER)).toBe(false);
  });
});

// #263: the pages that create a claim session ask the server to join the creator only when they
// can store the creator's identity; otherwise the creator couldn't resume it or join by name
describe('canStoreClaimIdentity', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function storage(overrides: Partial<Storage> = {}) {
    const items = new Map<string, string>();
    return {
      items,
      localStorage: {
        setItem: (key: string, value: string) => void items.set(key, value),
        removeItem: (key: string) => void items.delete(key),
        ...overrides,
      },
    };
  }

  test('is true when storage works, and leaves nothing behind', () => {
    const { items, localStorage } = storage();
    vi.stubGlobal('window', { localStorage });
    expect(canStoreClaimIdentity()).toBe(true);
    expect(items.size).toBe(0);
  });

  test('is false when writing throws (storage disabled or full)', () => {
    const { localStorage } = storage({
      setItem: () => {
        throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
      },
    });
    vi.stubGlobal('window', { localStorage });
    expect(canStoreClaimIdentity()).toBe(false);
  });

  test('is false when the browser refuses access to storage', () => {
    vi.stubGlobal('window', {
      get localStorage(): Storage {
        throw new DOMException('Access is denied for this document.', 'SecurityError');
      },
    });
    expect(canStoreClaimIdentity()).toBe(false);
  });

  test('is false on the server', () => {
    expect(canStoreClaimIdentity()).toBe(false);
  });
});

describe('V2 guest selector storage', () => {
  afterEach(() => vi.unstubAllGlobals());
  test('discards legacy bearer and refuses to persist link secrets or extra fields', () => {
    const items = new Map<string, string>();
    vi.stubGlobal('window', {
      localStorage: {
        getItem: (key: string) => items.get(key) ?? null,
        setItem: (key: string, value: string) => items.set(key, value),
        removeItem: (key: string) => items.delete(key),
      },
    });
    const key = claimStorageKey('qa');
    items.set(key, JSON.stringify({ name: 'QA', personToken: TOKEN }));
    expect(getStoredClaimIdentity('qa')).toBeNull();
    expect(items.has(key)).toBe(false);
    setStoredClaimIdentity('qa', { name: 'QA', personToken: TOKEN });
    expect(items.has(key)).toBe(false);
    setStoredClaimIdentity('qa', { name: 'QA', personToken: OTHER });
    expect(getStoredClaimIdentity('qa')).toEqual({ name: 'QA', personToken: OTHER });
    expect(items.get(key)).not.toContain(TOKEN);
    expect(() => personalLinkHash(OTHER)).toThrow('INVALID_PERSONAL_LINK');
    expect(readPersonalLinkToken('#me=' + OTHER)).toBeNull();
  });
});

describe('TASK-BILLOK-021 personal-link confirmation snapshot', () => {
  test('requires renewed consent when the displayed identity changes before confirmation', () => {
    const displayed = { name: 'Guest A', personToken: OTHER };
    expect(sameStoredClaimIdentity(displayed, { ...displayed })).toBe(true);
    expect(sameStoredClaimIdentity(displayed, { name: 'Guest B', personToken: THIRD })).toBe(false);
    expect(sameStoredClaimIdentity(displayed, { ...displayed, name: 'renamed' })).toBe(false);
    expect(sameStoredClaimIdentity(null, displayed)).toBe(false);
    expect(sameStoredClaimIdentity(displayed, null)).toBe(false);
    expect(sameStoredClaimIdentity(null, null)).toBe(true);
  });
});

describe('TASK-BILLOK-021 names are reconciled only from fresh joined snapshots', () => {
  const identity = { personId: THIRD, personToken: OTHER };
  const input = {
    identity,
    stored: { name: 'Анна', personToken: OTHER },
    person: { id: THIRD, name: 'Анна П.', hasJoined: true },
    adoptedAt: 100,
    loadedAt: 101,
  };
  test('an old cached placeholder cannot replace the newly joined name', () => {
    expect(
      claimNameFromFreshSnapshot({
        ...input,
        person: { ...input.person, name: 'Гость 1', hasJoined: false },
        loadedAt: 99,
      }),
    ).toBeNull();
    expect(claimNameFromFreshSnapshot({ ...input, loadedAt: 100 })).toBeNull();
    expect(claimNameFromFreshSnapshot({ ...input, person: { ...input.person, hasJoined: false } })).toBeNull();
  });
  test('fresh authorized identity can receive a real later rename', () => {
    expect(claimNameFromFreshSnapshot(input)).toBe('Анна П.');
    expect(claimNameFromFreshSnapshot({ ...input, stored: { ...input.stored, personToken: THIRD } })).toBeNull();
    expect(claimNameFromFreshSnapshot({ ...input, person: { ...input.person, id: OTHER } })).toBeNull();
    expect(claimNameFromFreshSnapshot({ ...input, stored: null })).toBeNull();
    expect(claimNameFromFreshSnapshot({ ...input, person: { ...input.person, name: 'Анна' } })).toBeNull();
  });
});
