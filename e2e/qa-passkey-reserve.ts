// Extra disposable browser keys reserved for the actual-receipts suite.
// Preserve the original ranges of every other suite; allow offset 20
// plus concurrent workers and repeated logins without reusing a key.
export const ACTUAL_RECEIPTS_PASSKEY_RESERVE = 32;

// Independent regular-account CTAP2 ranges for the two mobile receipt suites.
// The owner fixture deliberately remains at exactly three real keys.
export const RECEIPT_TITLE_PASSKEY_RESERVE = 32;
export const GROUP_ALLOCATION_PASSKEY_RESERVE = 32;
export const EXTRA_MOBILE_PASSKEY_RESERVE =
  ACTUAL_RECEIPTS_PASSKEY_RESERVE + RECEIPT_TITLE_PASSKEY_RESERVE + GROUP_ALLOCATION_PASSKEY_RESERVE;
