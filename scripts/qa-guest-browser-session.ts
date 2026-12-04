// Real route and MVCC integration on the disposable PG16 cutover database.
// The harness must already have validated the Unix-socket-only database.
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import type { Client } from 'pg';
import {
  canonicalBrowserProofTranscript,
  canonicalBrowserPublicJwk,
  type BrowserProofScope,
} from '@/lib/browser-proof-contract';
import { parseBrowserPublicKey } from '@/server/lib/browser-request-proof';
import type { VerifiedBrowserEnrollment } from '@/server/lib/browser-enrollment';
import { issueGuestShareLink } from '@/server/lib/guest-share-link';
import { newGuestLinkSecret, hashGuestLinkSecret } from '@/server/lib/guest-link-secret';
import { sealGuestPersonToken } from '@/server/lib/guest-person-secret';
import { createGuestBrowserSession, revokeGuestBrowserSessions } from '@/server/lib/guest-browser-session';
import { guestTransaction } from '@/server/lib/guest-transaction';

const origin = 'https://billok.ru';
const sha = (v: string) => createHash('sha256').update(v).digest('hex');
const pass = (name: string) => console.log(name + '=PASS');
function key() {
  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const pub = parseBrowserPublicKey(pair.publicKey.export({ format: 'jwk' }));
  const enrollment = { keyThumbprint: pub.thumbprint, keyX: pub.jwk.x, keyY: pub.jwk.y } as VerifiedBrowserEnrollment;
  const proof = (scope: BrowserProofScope, path: string, body: string, method = 'POST') => {
    const issuedAt = Date.now(),
      proofId = randomUUID();
    const transcript = canonicalBrowserProofTranscript({
      origin,
      method,
      target: path,
      bodyHash: sha(body),
      scope,
      keyThumbprint: sha(canonicalBrowserPublicJwk(pub.jwk)),
      issuedAt,
      proofId,
    });
    const signature = sign('sha256', Buffer.from(transcript), {
      key: pair.privateKey,
      dsaEncoding: 'ieee-p1363',
    }).toString('base64url');
    return Buffer.from(JSON.stringify({ proofId, issuedAt, signature })).toString('base64url');
  };
  return { pub, enrollment, proof };
}
export async function qaGuestBrowserSession(input: {
  client: Client;
  socket: string;
  receiptId: string;
  personId: string;
  shareToken: string;
  oldLink: string;
  currentLink: string;
}) {
  if (
    process.env.BILLOK_QA_FIXTURES !== '1' ||
    !/^\/tmp\/billok-task021-pg-[A-Za-z0-9_-]+\/socket$/u.test(input.socket)
  )
    throw Error('DISPOSABLE_QA_REQUIRED');
  const identity = await input.client.query(
    'SELECT current_database() AS name, current_user AS usr, inet_server_addr() IS NULL AS socket',
  );
  assert.deepEqual(identity.rows, [{ name: 'billokqa', usr: 'billokqa', socket: true }]);
  const previous = process.env.DATABASE_URL;
  const url = new URL('postgresql://billokqa@localhost/billokqa');
  url.searchParams.set('host', input.socket);
  process.env.DATABASE_URL = url.href;
  const { db } = await import('@/server/db');
  try {
    const actual = await db.$queryRawUnsafe<{ name: string; usr: string; socket: boolean }[]>(
      'SELECT current_database() AS name, current_user AS usr, inet_server_addr() IS NULL AS socket',
    );
    assert.deepEqual(actual, [{ name: 'billokqa', usr: 'billokqa', socket: true }]);
    const { POST: exchange } = await import('@/app/api/guest/session/exchange/route');
    const { POST: resume } = await import('@/app/api/guest/session/resume/route');
    const a = key(),
      b = key(),
      c = key();
    const exchangePath = '/api/guest/session/exchange',
      resumePath = '/api/guest/session/resume';
    const headers = {
      origin: origin,
      'content-type': 'application/json',
      'sec-fetch-site': 'same-origin',
      'user-agent': 'BillOK disposable QA',
    };
    const enroll = (signer: ReturnType<typeof key>, token: string, linkSecret: string) => {
      const body = JSON.stringify({ token, linkSecret });
      return new Request(origin + exchangePath, {
        method: 'POST',
        headers: {
          ...headers,
          'x-billok-browser-key': Buffer.from(JSON.stringify(signer.pub.jwk)).toString('base64url'),
          'x-billok-browser-proof': signer.proof({ kind: 'ENROLL', id: null }, exchangePath, body),
        },
        body,
      });
    };
    const resumeRequest = (signer: ReturnType<typeof key>, id: string, token: string, proofOverride?: string) => {
      const body = JSON.stringify({ token, sessionId: id });
      return new Request(origin + resumePath, {
        method: 'POST',
        headers: {
          ...headers,
          'x-billok-guest-session': id,
          'x-billok-guest-proof': proofOverride ?? signer.proof({ kind: 'GUEST', id }, resumePath, body),
        },
        body,
      });
    };
    const snapshot = async () =>
      (await input.client.query('SELECT to_jsonb(t)::text AS row FROM "GuestSplit" t WHERE id=$1', [input.receiptId]))
        .rows[0].row;
    const before = await snapshot();
    const unsigned = await exchange(
      new Request(origin + exchangePath, {
        method: 'POST',
        headers,
        body: JSON.stringify({ token: input.shareToken, linkSecret: input.currentLink }),
      }),
    );
    assert.equal(unsigned.status, 403);
    assert.equal((await exchange(enroll(a, input.shareToken, input.oldLink))).status, 403);
    pass('GUEST_UNSIGNED_AND_LEGACY_LINK_DENIED');
    const responses = await Promise.all([
      exchange(enroll(a, input.shareToken, input.currentLink)),
      exchange(enroll(a, input.shareToken, input.currentLink)),
    ]);
    assert.deepEqual(
      responses.map((r) => r.status),
      [200, 200],
    );
    const first = (await responses[0]!.json()) as { sessionId: string; personId: string; name: string };
    const repeated = await responses[1]!.json();
    assert.deepEqual(first, repeated);
    assert.equal(first.personId, input.personId);
    assert.deepEqual(Object.keys(first).sort(), ['name', 'personId', 'sessionId']);
    assert.equal(
      await db.browserSession.count({
        where: {
          kind: 'GUEST',
          guestSplitId: input.receiptId,
          personId: input.personId,
          keyThumbprint: a.pub.thumbprint,
          revokedAt: null,
        },
      }),
      1,
    );
    assert.equal(await snapshot(), before);
    pass('GUEST_CONCURRENT_SAME_KEY_EXCHANGE_NO_FINANCIAL_CHANGE');
    const id = first.sessionId;
    assert.equal((await resume(resumeRequest(a, id, input.shareToken, ''))).status, 403);
    assert.equal((await resume(resumeRequest(b, id, input.shareToken))).status, 403);
    const correct = resumeRequest(a, id, input.shareToken);
    const replay = correct.clone();
    const result = await resume(correct);
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), first);
    assert.match(result.headers.get('cache-control') ?? '', /no-store/);
    assert.equal((await resume(replay)).status, 403);
    pass('GUEST_COPIED_SELECTOR_WRONG_KEY_AND_REPLAY_DENIED');
    const secondResponse = await exchange(enroll(b, input.shareToken, input.currentLink));
    assert.equal(secondResponse.status, 200);
    const second = (await secondResponse.json()) as { sessionId: string; personId: string };
    assert.equal(second.personId, first.personId);
    assert.notEqual(second.sessionId, id);
    assert.equal((await resume(resumeRequest(b, second.sessionId, input.shareToken))).status, 200);
    assert.equal((await resume(resumeRequest(a, id, input.shareToken))).status, 200);
    pass('GUEST_EXPLICIT_LINK_SECOND_BROWSER_ALLOWED');
    await assert.rejects(
      guestTransaction(db, (tx) =>
        createGuestBrowserSession(tx, {
          receiptId: input.receiptId,
          personId: input.personId,
          enrollment: c.enrollment,
          requireExisting: true,
        }),
      ),
    );
    assert.deepEqual(
      await guestTransaction(db, (tx) =>
        createGuestBrowserSession(tx, {
          receiptId: input.receiptId,
          personId: input.personId,
          enrollment: a.enrollment,
          requireExisting: true,
        }),
      ),
      first,
    );
    pass('GUEST_JOIN_RETRY_REQUIRES_EXISTING_SAME_KEY_SESSION');
    // A second receipt deliberately carries a copy of the test people's IDs
    // and personal link: receipt scope still has to be checked independently.
    const shared = issueGuestShareLink(),
      cloneId = 'qa-guest-session-receipt';
    await input.client.query(
      'INSERT INTO "GuestSplit" (id,"shareToken","shareTokenSealed","receiptData",items,people,assignments,summary,"paidByIndex","userId",status,"expiresAt","updatedAt") SELECT $1,$2,$3,"receiptData",items,people,assignments,summary,"paidByIndex","userId",status,"expiresAt","updatedAt" FROM "GuestSplit" WHERE id=$4',
      [cloneId, shared.stored.shareToken, shared.stored.shareTokenSealed, input.receiptId],
    );
    assert.equal((await resume(resumeRequest(a, id, shared.token))).status, 403);
    const cloneResponse = await exchange(enroll(a, shared.token, input.currentLink));
    assert.equal(cloneResponse.status, 200);
    const cloneSession = (await cloneResponse.json()) as { sessionId: string };
    const replacement = newGuestLinkSecret();
    const rotated = sealGuestPersonToken(input.personId, replacement);
    // Use the real transaction/revocation helper, and a JSONB update of only
    // the synthetic credential so the historical >2^53 audit number stays exact.
    const rotate = () =>
      guestTransaction(db, async (tx) => {
        const receipt = await tx.guestSplit.findUniqueOrThrow({ where: { id: cloneId }, select: { updatedAt: true } });
        await tx.guestSplit.update({
          where: { id: cloneId },
          data: { updatedAt: receipt.updatedAt },
          select: { id: true },
        });
        const count = await tx.$executeRawUnsafe(
          'UPDATE "GuestSplit" SET people=jsonb_set(people,\'{1,personToken}\',to_jsonb($1::text)) WHERE id=$2',
          rotated,
          cloneId,
        );
        assert.equal(count, 1);
        await revokeGuestBrowserSessions(tx, cloneId, input.personId);
      });
    const [raced, rotation] = await Promise.allSettled([
      exchange(enroll(c, shared.token, input.currentLink)),
      rotate(),
    ]);
    assert.equal(rotation.status, 'fulfilled');
    if (raced.status === 'fulfilled' && raced.value.status === 200) {
      const late = (await raced.value.json()) as { sessionId: string };
      assert.equal((await resume(resumeRequest(c, late.sessionId, shared.token))).status, 403);
    }
    assert.equal(
      await db.browserSession.count({
        where: { kind: 'GUEST', guestSplitId: cloneId, personId: input.personId, revokedAt: null },
      }),
      0,
    );
    assert.equal((await resume(resumeRequest(a, cloneSession.sessionId, shared.token))).status, 403);
    assert.equal((await exchange(enroll(c, shared.token, input.currentLink))).status, 403);
    assert.equal((await exchange(enroll(c, shared.token, replacement))).status, 200);
    assert.equal((await resume(resumeRequest(a, id, input.shareToken))).status, 200);
    assert.equal(await snapshot(), before);
    const exact = await input.client.query(
      'SELECT people->1->>\'legacyExactAuditNumber\' AS value FROM "GuestSplit" WHERE id=$1',
      [cloneId],
    );
    assert.equal(exact.rows[0].value, '9007199254740993');
    pass('GUEST_ROTATION_RACE_REVOKES_ONLY_TARGET_RECEIPT');
    // Actual tRPC HTTP handler and persistent DB, not the mocked router
    // fixtures. No account cookie or Passkey for the guest.
    const { POST: trpc } = await import('@/app/api/trpc/[trpc]/route');
    const operations = issueGuestShareLink();
    const operationsId = 'qa-guest-operations';
    const self = randomUUID(),
      other = randomUUID(),
      link = newGuestLinkSecret(),
      otherLink = newGuestLinkSecret();
    await db.guestSplit.create({
      data: {
        id: operationsId,
        ...operations.stored,
        receiptData: { subtotal: 1000, tax: 0, tip: 0, total: 1000, currency: 'RUB', organizerPersonId: other },
        items: [{ name: 'QA dish', quantity: 1, unitPrice: 1000, totalPrice: 1000 }],
        people: [
          { id: self, name: 'QA guest', personToken: link },
          { id: other, name: 'QA payer', personToken: otherLink },
        ],
        assignments: [],
        paidByIndex: 1,
        status: 'CLAIMING',
        expiresAt: new Date(Date.now() + 3600_000),
      },
    });
    const issued = await exchange(enroll(a, operations.token, link));
    assert.equal(issued.status, 200);
    const own = ((await issued.json()) as { sessionId: string }).sessionId;
    const guestAuth = { token: operations.token, personToken: own, personId: self };
    const invoke = (
      name: string,
      data: unknown,
      signer: ReturnType<typeof key> | null = a,
      selector = own,
      overrides?: { proof?: string; body?: string },
    ) => {
      const path = '/api/trpc/' + name;
      const body = overrides?.body ?? JSON.stringify({ json: data });
      const proof = overrides?.proof ?? (signer ? signer.proof({ kind: 'GUEST', id: selector }, path, body) : '');
      return trpc(
        new Request(origin + path, {
          method: 'POST',
          headers: { ...headers, 'x-billok-guest-session': selector, 'x-billok-guest-proof': proof },
          body,
        }),
      );
    };
    const tip = { ...guestAuth, tipCents: 25 };
    const unchanged = async () => await db.guestSplit.findUniqueOrThrow({ where: { id: operationsId } });
    const initial = await unchanged();
    // Another *claiming* receipt with the same stable person IDs is a
    // valid business target, so denial proves receipt scope, not status.
    const otherReceipt = issueGuestShareLink();
    const otherReceiptId = 'qa-guest-operations-other';
    await db.guestSplit.create({
      data: {
        id: otherReceiptId,
        ...otherReceipt.stored,
        receiptData: initial.receiptData!,
        items: initial.items!,
        people: initial.people!,
        assignments: [],
        paidByIndex: 1,
        status: 'CLAIMING',
        expiresAt: initial.expiresAt,
      },
    });
    const secondGuestResponse = await exchange(enroll(b, operations.token, link));
    assert.equal(secondGuestResponse.status, 200);
    const secondGuestId = ((await secondGuestResponse.json()) as { sessionId: string }).sessionId;
    assert.notEqual(secondGuestId, own);

    for (const rejected of [
      await invoke('guest.setPersonalTip', tip, null),
      await invoke('guest.setPersonalTip', tip, b),
      await invoke('guest.setPersonalTip', { ...tip, personToken: link }),
      await invoke('guest.setPersonalTip', { ...tip, personId: other }),
      await invoke('guest.setPersonalTip', { ...tip, token: otherReceipt.token }),
    ])
      assert.ok(rejected.status >= 400);
    assert.deepEqual((await unchanged()).people, initial.people);
    pass('GUEST_TRPC_UNPROVEN_WRONG_KEY_OLD_LINK_AND_CROSS_SCOPE_DENIED');
    const path = '/api/trpc/guest.setPersonalTip',
      body = JSON.stringify({ json: tip });
    const signature = a.proof({ kind: 'GUEST', id: own }, path, body);
    assert.equal(
      (await invoke('guest.setPersonalTip', { ...tip, tipCents: 99 }, a, own, { proof: signature })).status,
      403,
    );
    assert.equal((await invoke('guest.setPersonalTip', tip, a, own, { proof: signature })).status, 200);
    assert.equal((await invoke('guest.setPersonalTip', tip, a, own, { proof: signature })).status, 403);
    assert.equal(
      (
        await invoke('guest.claimItems', {
          ...guestAuth,
          addItemIndices: [0],
          removeItemIndices: [],
          saveKey: randomUUID(),
        })
      ).status,
      200,
    );
    assert.equal(
      (await invoke('guest.setMyItemParts', { ...guestAuth, itemIndex: 0, parts: 2, saveKey: randomUUID() })).status,
      200,
    );
    assert.equal(
      (
        await invoke('guest.editPersonName', {
          token: operations.token,
          personToken: own,
          targetId: self,
          newName: 'QA renamed guest',
        })
      ).status,
      200,
    );
    const updated = await unchanged();
    const people = updated.people as { id: string; name: string; tipCents?: number; personToken?: string }[];
    assert.equal(people[0]!.tipCents, 25);
    assert.equal(people[0]!.name, 'QA renamed guest');
    assert.equal(people[0]!.personToken, link);
    assert.equal(people[1]!.id, other);
    assert.deepEqual(updated.assignments, [{ itemIndex: 0, personIndices: [0], partsByPersonId: { [self]: 2 } }]);
    assert.deepEqual(updated.receiptData, initial.receiptData);
    pass('GUEST_TRPC_SIGNED_CLAIMS_PARTS_TIPS_RENAME_AND_REPLAY');
    // A manually constructed mixed batch still cannot apply one receipt's
    // proof to another receipt. Only the exact authorized operation succeeds.
    const batchPath = '/api/trpc/guest.setPersonalTip,guest.setPersonalTip?batch=1';
    const batchBody = JSON.stringify({
      '0': { json: { ...tip, tipCents: 30 } },
      '1': { json: { ...tip, token: otherReceipt.token, tipCents: 99 } },
    });
    const batch = await trpc(
      new Request(origin + batchPath, {
        method: 'POST',
        headers: {
          ...headers,
          'x-billok-guest-session': own,
          'x-billok-guest-proof': a.proof({ kind: 'GUEST', id: own }, batchPath, batchBody),
        },
        body: batchBody,
      }),
    );
    const output = (await batch.json()) as { result?: unknown; error?: unknown }[];
    assert.equal(output.length, 2);
    assert.ok(output[0]?.result);
    assert.ok(output[1]?.error);
    assert.equal(((await unchanged()).people as { tipCents: number }[])[0]!.tipCents, 30);
    assert.deepEqual((await db.guestSplit.findUniqueOrThrow({ where: { id: otherReceiptId } })).people, initial.people);
    pass('GUEST_TRPC_BATCH_SCOPE_CHECKED_PER_OPERATION');
    // Two valid browser sessions share the original stable-person limit.
    const { checkTokenRateLimit, peekTokenRateLimit } = await import('@/server/lib/rate-limit');
    const budgetKey = 'guest-personal-tip-person:' + JSON.stringify([operations.token, self]);
    assert.ok(peekTokenRateLimit(budgetKey, 30).allowed);
    for (let i = 0; i < 30; i++) checkTokenRateLimit(budgetKey, 30, 60_000);
    assert.equal(
      (await invoke('guest.setPersonalTip', { ...tip, personToken: secondGuestId }, b, secondGuestId)).status,
      429,
    );
    pass('GUEST_TRPC_RATE_LIMIT_SHARED_ACROSS_BROWSERS');

    await guestTransaction(db, async (tx) => {
      await tx.guestSplit.update({ where: { id: operationsId }, data: { updatedAt: updated.updatedAt } });
      await revokeGuestBrowserSessions(tx, operationsId, self);
    });
    assert.equal(
      (
        await invoke('guest.editPersonName', {
          token: operations.token,
          personToken: own,
          targetId: self,
          newName: 'QA revoked',
        })
      ).status,
      403,
    );
    assert.equal(((await unchanged()).people as { tipCents: number }[])[0]!.tipCents, 30);
    pass('GUEST_TRPC_REVOKED_SESSION_DENIED');
    // First join through the actual tRPC HTTP boundary. Use independent
    // browser keys, no account, and the same public invitation.
    const joining = issueGuestShareLink();
    const joinReceiptId = 'qa-protected-first-join';
    const host = randomUUID(),
      slot = randomUUID();
    await db.guestSplit.create({
      data: {
        id: joinReceiptId,
        ...joining.stored,
        receiptData: {
          subtotal: 1000,
          tax: 0,
          tip: 0,
          total: 1000,
          currency: 'RUB',
          organizerPersonId: host,
          guestSlotsMode: true,
          guestCount: 1,
        },
        items: [{ name: 'QA dish', quantity: 1, unitPrice: 1000, totalPrice: 1000 }],
        people: [
          { id: host, name: 'QA host', personToken: newGuestLinkSecret() },
          { id: slot, name: 'Гость 1', guestSlotNumber: 1 },
        ],
        assignments: [{ itemIndex: 0, personIndices: [1] }],
        paidByIndex: 0,
        status: 'CLAIMING',
        expiresAt: new Date(Date.now() + 3600_000),
      },
    });
    const joinPath = '/api/trpc/guest.joinGuestSlot';
    const joinKey = randomUUID(),
      joinInput = { token: joining.token, name: 'QA new guest', joinKey };
    function joinRequest(
      signer: ReturnType<typeof key>,
      data: unknown = joinInput,
      path = joinPath,
      proofOverride?: string,
    ) {
      const body = JSON.stringify({ json: data });
      return new Request(origin + path, {
        method: 'POST',
        headers: {
          ...headers,
          'x-billok-browser-key': Buffer.from(JSON.stringify(signer.pub.jwk)).toString('base64url'),
          'x-billok-enrollment-proof': proofOverride ?? signer.proof({ kind: 'ENROLL', id: null }, path, body),
        },
        body,
      });
    }
    const value = async (response: Response) =>
      ((await response.json()) as { result?: { data?: { json?: unknown } } }).result?.data?.json;
    assert.equal((await trpc(joinRequest(a, joinInput, joinPath, ''))).status, 403);
    const firstJoin = await trpc(joinRequest(a));
    assert.equal(firstJoin.status, 200);
    const guest = (await value(firstJoin)) as {
      personId: string;
      personToken: string;
      personIndex: number;
      name: string;
    };
    assert.equal(guest.personId, slot);
    assert.equal(guest.personIndex, 1);
    assert.match(guest.personToken, /^[a-f0-9-]{36}$/);
    const joinedRow = await db.guestSplit.findUniqueOrThrow({ where: { id: joinReceiptId } });
    const joinedPeople = joinedRow.people as { id: string; personToken: string; name: string }[];
    const secret = joinedPeople[1]!.personToken;
    assert.notEqual(guest.personToken, secret);
    assert.equal(guest.name, 'QA new guest');
    assert.equal(joinedPeople.length, 2);
    assert.deepEqual(joinedRow.assignments, [{ itemIndex: 0, personIndices: [1] }]);
    assert.deepEqual(await value(await trpc(joinRequest(a))), guest);
    assert.equal((await trpc(joinRequest(b))).status, 403);
    assert.equal((await trpc(joinRequest(b, { ...joinInput, personToken: secret }))).status, 400);
    assert.equal((await trpc(joinRequest(b, { ...joinInput, personToken: guest.personToken }))).status, 403);
    assert.equal(
      await db.browserSession.count({ where: { guestSplitId: joinReceiptId, personId: slot, revokedAt: null } }),
      1,
    );
    pass('GUEST_JOIN_SAME_KEY_RETRY_AND_COPIED_JOIN_KEY_DENIED');
    const next = (await value(
      await trpc(joinRequest(b, { token: joining.token, name: 'QA second guest', joinKey: randomUUID() })),
    )) as { personId: string; personToken: string; personIndex: number };
    assert.equal(next.personIndex, 2);
    assert.notEqual(next.personId, slot);
    assert.notEqual(next.personToken, guest.personToken);
    assert.equal(
      ((await db.guestSplit.findUniqueOrThrow({ where: { id: joinReceiptId } })).people as unknown[]).length,
      3,
    );
    const resumeInput = { token: joining.token, personToken: guest.personToken };
    assert.deepEqual(await value(await invoke('guest.resumeSession', resumeInput, a, guest.personToken)), {
      personId: slot,
      personIndex: 1,
      name: guest.name,
    });
    assert.equal(await value(await invoke('guest.resumeSession', resumeInput, b, guest.personToken)), null);
    assert.equal(
      (await invoke('guest.resumeSession', { ...resumeInput, personToken: secret }, a, guest.personToken)).status,
      400,
    );
    pass('GUEST_JOIN_AUTO_EXPANSION_AND_SIGNED_RESUME');
    // Historical named receipts support a new join with the same security.
    const named = issueGuestShareLink(),
      namedId = 'qa-protected-named-join',
      namedPerson = randomUUID();
    await db.guestSplit.create({
      data: {
        id: namedId,
        ...named.stored,
        receiptData: { subtotal: 1000, tax: 0, tip: 0, total: 1000, currency: 'RUB' },
        items: [{ name: 'QA dish', quantity: 1, unitPrice: 1000, totalPrice: 1000 }],
        people: [{ id: namedPerson, name: 'QA named guest' }],
        assignments: [],
        paidByIndex: 0,
        status: 'CLAIMING',
        expiresAt: new Date(Date.now() + 3600_000),
      },
    });
    const namedInput = { token: named.token, name: 'QA named guest', joinKey: randomUUID() },
      namedPath = '/api/trpc/guest.joinSession';
    const namedResponse = await trpc(joinRequest(a, namedInput, namedPath));
    assert.equal(namedResponse.status, 200);
    const namedGuest = (await value(namedResponse)) as { personId: string; personToken: string };
    assert.equal(namedGuest.personId, namedPerson);
    assert.deepEqual(await value(await trpc(joinRequest(a, namedInput, namedPath))), namedGuest);
    assert.equal((await trpc(joinRequest(b, namedInput, namedPath))).status, 403);
    pass('GUEST_LEGACY_NAMED_JOIN_BOUND_TO_KEY');
    // A personal-link preview may identify the intended member but never
    // issues a browser session. Only accepting the link creates one.
    const preview = (signer: ReturnType<typeof key>, linkSecret: string) => {
      const body = JSON.stringify({ token: joining.token, linkSecret, preview: true });
      return exchange(
        new Request(origin + exchangePath, {
          method: 'POST',
          headers: {
            ...headers,
            'x-billok-browser-key': Buffer.from(JSON.stringify(signer.pub.jwk)).toString('base64url'),
            'x-billok-browser-proof': signer.proof({ kind: 'ENROLL', id: null }, exchangePath, body),
          },
          body,
        }),
      );
    };
    const countBeforePreview = await db.browserSession.count({ where: { guestSplitId: joinReceiptId } });
    const previewResponse = await preview(c, secret);
    assert.equal(previewResponse.status, 200);
    assert.deepEqual(await previewResponse.json(), { personId: slot, name: guest.name });
    assert.equal(await db.browserSession.count({ where: { guestSplitId: joinReceiptId } }), countBeforePreview);
    assert.equal((await preview(c, newGuestLinkSecret())).status, 404);
    assert.equal((await invoke('guest.getOwnGuestPersonalLink', resumeInput, a, guest.personToken)).status, 412);
    assert.equal(
      (
        await invoke(
          'guest.claimItems',
          { ...resumeInput, personId: slot, addItemIndices: [], removeItemIndices: [], saveKey: randomUUID() },
          a,
          guest.personToken,
        )
      ).status,
      200,
    );
    // Use a real changed allocation if the existing assignment was a no-op.
    assert.equal(
      (await invoke('guest.setPersonalTip', { ...resumeInput, personId: slot, tipCents: 10 }, a, guest.personToken))
        .status,
      200,
    );
    const ownLinkResponse = await invoke('guest.getOwnGuestPersonalLink', resumeInput, a, guest.personToken);
    assert.equal(ownLinkResponse.status, 200);
    assert.deepEqual(await value(ownLinkResponse), { personId: slot, name: guest.name, linkSecret: secret });
    assert.equal((await invoke('guest.getOwnGuestPersonalLink', resumeInput, c, guest.personToken)).status, 403);
    const accepted = await exchange(enroll(c, joining.token, secret));
    assert.equal(accepted.status, 200);
    const acceptedIdentity = (await accepted.json()) as { sessionId: string; personId: string };
    assert.equal(acceptedIdentity.personId, slot);
    assert.notEqual(acceptedIdentity.sessionId, guest.personToken);
    assert.notEqual(acceptedIdentity.sessionId, secret);
    pass('GUEST_LINK_PREVIEW_NO_SESSION_EXPLICIT_ACCEPT_AND_SELF_LINK');

    // Isolated fixture account claims, independently signed real request
    // proofs and Prisma rows. This checks the creator contract, not the
    // separately covered real Passkey ceremony.
    const { createAccountBrowserSession } = await import('@/server/lib/account-browser-session');
    const { encode } = await import('next-auth/jwt');
    const cookieName = '__Secure-authjs.session-token';
    async function qaAccount(signer: ReturnType<typeof key>, userId: string) {
      const user = await db.user.findUniqueOrThrow({ where: { id: userId } });
      const id = await db.$transaction((tx) =>
        createAccountBrowserSession(tx, {
          userId,
          version: user.sessionSecurityVersion,
          enrollment: signer.enrollment,
          now: new Date(),
        }),
      );
      const jwt = await encode({
        token: {
          id: userId,
          browserSessionId: id,
          sessionSecurityVersion: user.sessionSecurityVersion,
          sessionSecurityValid: true,
        },
        secret: process.env.AUTH_SECRET!,
        salt: cookieName,
        maxAge: 3600,
      });
      return { id, jwt, signer };
    }
    const creator = await qaAccount(a, 'qa-member');
    const creatorOtherBrowser = await qaAccount(b, 'qa-member');
    const otherAccount = await qaAccount(c, 'qa-owner');
    function creatorRequest(
      name: string,
      data: unknown,
      account: Awaited<ReturnType<typeof qaAccount>>,
      enrollSigner = account.signer,
      accountSigner: ReturnType<typeof key> | null = account.signer,
    ) {
      const path = '/api/trpc/guest.' + name,
        body = JSON.stringify({ json: data });
      return new Request(origin + path, {
        method: 'POST',
        headers: {
          ...headers,
          cookie: cookieName + '=' + account.jwt,
          'x-billok-browser-key': Buffer.from(JSON.stringify(enrollSigner.pub.jwk)).toString('base64url'),
          'x-billok-enrollment-proof': enrollSigner.proof({ kind: 'ENROLL', id: null }, path, body),
          ...(accountSigner
            ? { 'x-billok-browser-proof': accountSigner.proof({ kind: 'ACCOUNT', id: account.id }, path, body) }
            : {}),
        },
        body,
      });
    }
    const createData = {
      receiptData: { merchantName: 'QA creator', subtotal: 1000, tax: 0, tip: 0, total: 1000, currency: 'RUB' },
      items: [{ name: 'QA dish', quantity: 1, unitPrice: 1000, totalPrice: 1000 }],
      guestCount: 2,
      paidByGuestSlot: 1,
      joinCreator: true,
    };
    // A valid ENROLL proof may establish a new anonymous guest, but an
    // invalid explicit ACCOUNT/GUEST proof cannot downgrade a join to one.
    const rejectedJoinData = { token: joining.token, name: 'QA rejected downgrade', joinKey: randomUUID() };
    const beforeDowngrade = await db.guestSplit.findUniqueOrThrow({ where: { id: joinReceiptId } });
    const beforeGuestSessions = await db.browserSession.count({ where: { guestSplitId: joinReceiptId } });
    const rejectedJoin = (extras: Record<string, string>) => {
      const req = joinRequest(c, rejectedJoinData);
      const h = new Headers(req.headers);
      for (const [name, value] of Object.entries(extras)) h.set(name, value);
      return trpc(new Request(req, { headers: h }));
    };
    assert.equal((await rejectedJoin({ 'x-billok-browser-proof': 'invalid' })).status, 403);
    assert.equal((await rejectedJoin({ 'x-billok-guest-proof': 'invalid' })).status, 403);
    assert.equal((await rejectedJoin({ 'x-billok-guest-session': guest.personToken })).status, 403);
    assert.equal(
      (await rejectedJoin({ 'x-billok-guest-session': guest.personToken, 'x-billok-guest-proof': 'invalid' })).status,
      403,
    );
    const rejectedBody = JSON.stringify({ json: rejectedJoinData });
    assert.equal(
      (
        await rejectedJoin({
          cookie: cookieName + '=' + creator.jwt,
          'x-billok-browser-proof': c.proof({ kind: 'ACCOUNT', id: creator.id }, joinPath, rejectedBody),
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await rejectedJoin({
          cookie: cookieName + '=' + otherAccount.jwt + '; sharetab-impersonate=invalid',
          'x-billok-browser-proof': c.proof({ kind: 'ACCOUNT', id: otherAccount.id }, joinPath, rejectedBody),
        })
      ).status,
      403,
    );
    assert.deepEqual(await db.guestSplit.findUniqueOrThrow({ where: { id: joinReceiptId } }), beforeDowngrade);
    assert.equal(await db.browserSession.count({ where: { guestSplitId: joinReceiptId } }), beforeGuestSessions);
    pass('GUEST_ENROLLMENT_INVALID_EXPLICIT_PROOF_NO_ANONYMOUS_DOWNGRADE');

    const beforeCreate = await db.guestSplit.count({ where: { userId: 'qa-member' } });
    assert.equal((await trpc(creatorRequest('createClaimSession', createData, creator, b))).status, 403);
    assert.equal((await trpc(creatorRequest('createClaimSession', createData, creator, b, null))).status, 403);
    assert.equal(await db.guestSplit.count({ where: { userId: 'qa-member' } }), beforeCreate);
    const createdResponse = await trpc(creatorRequest('createClaimSession', createData, creator));
    assert.equal(createdResponse.status, 200);
    const created = (await value(createdResponse)) as {
      shareToken: string;
      creator: { personId: string; personToken: string; name: string };
    };
    const createdRow = await db.guestSplit.findFirstOrThrow({
      where: { shareToken: hashGuestLinkSecret(created.shareToken) },
    });
    const createdPeople = createdRow.people as {
      id: string;
      name: string;
      personToken?: string;
      accountUserId?: string;
    }[];
    assert.equal(createdPeople.length, 3);
    assert.equal(createdPeople[0]!.id, created.creator.personId);
    assert.equal(createdPeople[0]!.accountUserId, 'qa-member');
    assert.notEqual(createdPeople[0]!.personToken, created.creator.personToken);
    assert.equal(createdRow.paidByIndex, 1);
    assert.equal(
      await db.browserSession.count({
        where: { guestSplitId: createdRow.id, personId: created.creator.personId, revokedAt: null },
      }),
      1,
    );
    const recoverData = { token: created.shareToken };
    assert.equal((await trpc(creatorRequest('recoverCreatorSession', recoverData, otherAccount))).status, 404);
    assert.equal((await trpc(creatorRequest('recoverCreatorSession', recoverData, creator, b))).status, 403);
    const recoveredResponse = await trpc(creatorRequest('recoverCreatorSession', recoverData, creatorOtherBrowser));
    assert.equal(recoveredResponse.status, 200);
    const recovered = (await value(recoveredResponse)) as { personId: string; personToken: string; name: string };
    assert.equal(recovered.personId, created.creator.personId);
    assert.notEqual(recovered.personToken, created.creator.personToken);
    assert.deepEqual(await db.guestSplit.findUniqueOrThrow({ where: { id: createdRow.id } }), createdRow);
    assert.equal(
      await db.browserSession.count({
        where: { guestSplitId: createdRow.id, personId: created.creator.personId, revokedAt: null },
      }),
      2,
    );
    pass('GUEST_CREATOR_ATOMIC_JOIN_AND_AUTHENTICATED_SECOND_BROWSER_RECOVERY');

    // Historical records remain available to their registered author;
    // a bare receipt locator never authorizes reading or attaching it.
    const historical = await db.receipt.create({
      data: {
        isGuest: true,
        uploadedById: 'qa-member',
        status: 'COMPLETED',
        extractedData: { subtotal: 1000, tax: 0, tip: 0, total: 1000, currency: 'RUB' },
        items: { create: { name: 'QA historical dish', quantity: 1, unitPrice: 1000, totalPrice: 1000 } },
      },
    });
    const historicalRead = (
      account: Awaited<ReturnType<typeof qaAccount>> | null,
      signer: ReturnType<typeof key> | null = account?.signer ?? null,
    ) => {
      const path =
        '/api/trpc/guest.getReceiptItems?' +
        new URLSearchParams({ input: JSON.stringify({ json: { receiptId: historical.id } }) });
      return trpc(
        new Request(origin + path, {
          headers: {
            ...headers,
            ...(account ? { cookie: cookieName + '=' + account.jwt } : {}),
            ...(account && signer
              ? { 'x-billok-browser-proof': signer.proof({ kind: 'ACCOUNT', id: account.id }, path, '', 'GET') }
              : {}),
          },
        }),
      );
    };
    assert.equal((await historicalRead(null)).status, 404);
    assert.equal((await historicalRead(creator, null)).status, 404);
    assert.equal((await historicalRead(creator, b)).status, 404);
    assert.equal((await historicalRead(otherAccount)).status, 404);
    const historicalOwnerRead = await historicalRead(creator);
    assert.equal(historicalOwnerRead.status, 200);
    assert.equal(((await value(historicalOwnerRead)) as { receipt: { id: string } }).receipt.id, historical.id);
    const attachedBefore = await db.guestSplit.count({ where: { receiptId: historical.id } });
    assert.equal(
      (await trpc(creatorRequest('createClaimSession', { ...createData, receiptId: historical.id }, otherAccount)))
        .status,
      404,
    );
    assert.equal(await db.guestSplit.count({ where: { receiptId: historical.id } }), attachedBefore);
    const attach = await trpc(
      creatorRequest('createClaimSession', { ...createData, receiptId: historical.id }, creator),
    );
    assert.equal(attach.status, 200);
    await db.receipt.update({ where: { id: historical.id }, data: { uploadedById: null } });
    assert.equal((await historicalRead(creatorOtherBrowser)).status, 200);
    assert.equal((await historicalRead(otherAccount)).status, 404);
    assert.equal(
      (await trpc(creatorRequest('createClaimSession', { ...createData, receiptId: historical.id }, otherAccount)))
        .status,
      404,
    );
    assert.equal(await db.guestSplit.count({ where: { receiptId: historical.id } }), attachedBefore + 1);
    // Detached legacy receipt with no author cannot be appropriated.
    const orphan = await db.receipt.create({ data: { isGuest: true, status: 'COMPLETED' } });
    assert.equal(
      (await trpc(creatorRequest('createClaimSession', { ...createData, receiptId: orphan.id }, creator))).status,
      404,
    );
    assert.equal(await db.guestSplit.count({ where: { receiptId: orphan.id } }), 0);
    assert.equal(
      (await db.receipt.findUniqueOrThrow({ where: { id: historical.id }, include: { items: true } })).items[0]
        ?.totalPrice,
      1000,
    );
    pass('HISTORICAL_RECEIPT_LOCATOR_READ_AND_ATTACH_AUTHORIZATION');

    // Real finalized receipt with immutable settlement, two independent
    // participant keys and a spectator. No real bank or Push traffic.
    const payment = issueGuestShareLink(),
      paymentId = 'qa-protected-payment';
    const payerId = randomUUID(),
      debtorId = randomUUID(),
      spectatorId = randomUUID();
    const payerSecret = newGuestLinkSecret(),
      debtorSecret = newGuestLinkSecret(),
      spectatorSecret = newGuestLinkSecret();
    const paymentPeople = [
      { id: payerId, name: 'QA payer', personToken: payerSecret },
      { id: debtorId, name: 'QA debtor', personToken: debtorSecret, tipCents: 25 },
      { id: spectatorId, name: 'QA spectator', personToken: spectatorSecret },
    ];
    const paymentSummary = [
      { personIndex: 0, total: 400, tip: 0 },
      { personIndex: 1, total: 425, tip: 25 },
      { personIndex: 2, total: 200, tip: 0 },
    ];
    const { guestSettlementDigest } = await import('@/server/lib/guest-settlement-lock');
    const paymentData = {
      merchantName: 'QA payment',
      subtotal: 1000,
      tax: 0,
      tip: 0,
      total: 1000,
      currency: 'RUB',
      paymentSettlementLock: {
        version: 1,
        digest: guestSettlementDigest({
          people: paymentPeople,
          paidByIndex: 0,
          summary: paymentSummary,
          receiptTotalCents: 1000,
        }),
        lockedAt: new Date().toISOString(),
      },
    };
    await db.guestSplit.create({
      data: {
        id: paymentId,
        ...payment.stored,
        receiptData: paymentData,
        items: [{ name: 'QA dish', quantity: 1, unitPrice: 1000, totalPrice: 1000 }],
        people: paymentPeople,
        assignments: [{ itemIndex: 0, personIndices: [0, 1, 2] }],
        summary: paymentSummary,
        paidByIndex: 0,
        status: 'FINALIZED',
        expiresAt: new Date(Date.now() + 3600_000),
      },
    });
    const authFor = async (signer: ReturnType<typeof key>, personId: string, secret: string) => {
      const result = await exchange(enroll(signer, payment.token, secret));
      assert.equal(result.status, 200);
      const identity = (await result.json()) as { sessionId: string; personId: string };
      assert.equal(identity.personId, personId);
      return { token: payment.token, personId, personToken: identity.sessionId };
    };
    const payerAuth = await authFor(a, payerId, payerSecret),
      debtorAuth = await authFor(b, debtorId, debtorSecret),
      spectatorAuth = await authFor(c, spectatorId, spectatorSecret);
    const call = (
      name: string,
      data: unknown,
      signer: ReturnType<typeof key> | null = a,
      selector = payerAuth.personToken,
    ) => invoke('guest.' + name, data, signer, selector);
    const successful = async (
      name: string,
      data: unknown,
      signer: ReturnType<typeof key> | null = a,
      selector = payerAuth.personToken,
    ) => {
      const response = await call(name, data, signer, selector);
      assert.equal(response.status, 200, name);
      return (await value(response)) as Record<string, unknown>;
    };
    const paymentSnapshot = () => db.guestSplit.findUniqueOrThrow({ where: { id: paymentId } });
    const paymentBefore = await paymentSnapshot();
    for (const bad of [
      await call('getMyPayerPaymentReview', payerAuth, null),
      await call('getMyPayerPaymentReview', payerAuth, b),
      await call('getMyPayerPaymentReview', { ...payerAuth, personToken: payerSecret }),
      await call('getMyPayerPaymentReview', { ...spectatorAuth, personId: payerId }, c, spectatorAuth.personToken),
      await call('markMyPayment', { ...debtorAuth, personId: spectatorId }, b, debtorAuth.personToken),
      await call(
        'recordGuestPaymentReceived',
        { ...debtorAuth, debtorId: spectatorId, requestId: randomUUID(), receivedAmountCents: 200 },
        b,
        debtorAuth.personToken,
      ),
      await call('getMyPaymentDeclaration', { ...debtorAuth, personId: spectatorId }, b, debtorAuth.personToken),
    ])
      assert.ok(bad.status >= 400);
    assert.deepEqual(await paymentSnapshot(), paymentBefore);
    pass('GUEST_PAYMENT_PRIVATE_SCOPE_AND_ROLE_DENIED');
    await successful('setMyPayerSbpContact', { ...payerAuth, phone: '79991234567', bankId: '100000000273' });
    const bank = await successful('getPayerSbpForReimbursement', debtorAuth, b, debtorAuth.personToken);
    assert.equal(bank.phone, '+79991234567');
    assert.equal(bank.bankId, '100000000273');
    assert.equal(
      (await call('getMyPayerSbpContact', { ...debtorAuth, personId: payerId }, b, debtorAuth.personToken)).status,
      403,
    );
    const mark = await successful(
      'markMyPayment',
      { ...debtorAuth, requestId: randomUUID() },
      b,
      debtorAuth.personToken,
    );
    assert.equal(mark.declaredAmountCents, 425);
    const t1 = randomUUID(),
      t2 = randomUUID(),
      t3 = randomUUID();
    const firstTransfer = { ...payerAuth, debtorId, requestId: t1, receivedAmountCents: 300 };
    const partial = await successful('recordGuestPaymentReceived', firstTransfer);
    assert.equal(partial.outstandingCents, 125);
    assert.deepEqual(await successful('recordGuestPaymentReceived', firstTransfer), partial);
    const extra = await successful('recordGuestPaymentReceived', {
      ...payerAuth,
      debtorId,
      requestId: t2,
      receivedAmountCents: 200,
      overpaymentChoice: 'tip',
    });
    assert.equal(extra.extraTipCents, 75);
    const sender = await successful('getMyPaymentDeclaration', debtorAuth, b, debtorAuth.personToken);
    assert.equal((sender.actualReceipt as Record<string, unknown>).extraTipCents, 75);
    const spectator = await successful('getMyPaymentDeclaration', spectatorAuth, c, spectatorAuth.personToken);
    assert.equal((spectator.actualReceipt as Record<string, unknown>).receivedCents, 0);
    const refundChoice = await successful('setGuestOverpaymentChoice', {
      ...payerAuth,
      debtorId,
      requestId: randomUUID(),
      choice: 'refund',
    });
    assert.equal(refundChoice.refundDueCents, 75);
    const refund = { ...payerAuth, debtorId, requestId: t3, amountCents: 25 };
    const refunded = await successful('confirmGuestOverpaymentRefund', refund);
    assert.equal(refunded.refundDueCents, 50);
    assert.equal(refunded.refundedCents, 25);
    assert.deepEqual(await successful('confirmGuestOverpaymentRefund', refund), refunded);
    const paymentAfter = await paymentSnapshot();
    const paidPeople = paymentAfter.people as {
      id: string;
      paymentReceivedTransfers?: { id: string; amountCents: number }[];
      paymentRefunds?: { id: string; amountCents: number }[];
    }[];
    assert.equal(paidPeople[1]!.paymentReceivedTransfers?.length, 2);
    assert.deepEqual(
      paidPeople[1]!.paymentReceivedTransfers?.map(({ id, amountCents }) => ({ id, amountCents })),
      [
        { id: t1, amountCents: 300 },
        { id: t2, amountCents: 200 },
      ],
    );
    assert.equal(paidPeople[1]!.paymentRefunds?.length, 1);
    assert.deepEqual(paymentAfter.summary, paymentBefore.summary);
    assert.deepEqual(paymentAfter.receiptData, paymentBefore.receiptData);
    assert.deepEqual(paymentAfter.assignments, paymentBefore.assignments);
    assert.deepEqual(paidPeople[0], paymentPeople[0]);
    assert.deepEqual(paidPeople[2], paymentPeople[2]);
    pass('GUEST_PAYMENT_SIGNED_TRANSFERS_TIPS_REFUNDS_IDEMPOTENCY');
    await guestTransaction(db, async (tx) => {
      await tx.guestSplit.update({ where: { id: paymentId }, data: { updatedAt: paymentAfter.updatedAt } });
      await revokeGuestBrowserSessions(tx, paymentId, payerId);
    });
    assert.equal((await call('getMyPayerPaymentReview', payerAuth)).status, 403);
    assert.equal(
      (
        await call('recordGuestPaymentReceived', {
          ...payerAuth,
          debtorId,
          requestId: randomUUID(),
          receivedAmountCents: 100,
        })
      ).status,
      403,
    );
    assert.deepEqual(await paymentSnapshot(), paymentAfter);
    assert.equal((await call('getMyPaymentDeclaration', debtorAuth, b, debtorAuth.personToken)).status, 200);
    pass('GUEST_PAYMENT_REVOKED_PAYER_DENIED_WITHOUT_LEDGER_CHANGE');

    // Local delivery eligibility test. Fixture-only subscription; the
    // helper performs database reads, never contacts an external gateway.
    const { currentGuestPushSubscription } = await import('@/server/lib/guest-web-push');
    const pushFixture = {
      endpoint: 'https://fcm.googleapis.com/fcm/send/disposable-test-fixture',
      keys: {
        p256dh: Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 3)]).toString('base64url'),
        auth: Buffer.alloc(16, 3).toString('base64url'),
      },
      browserSessionId: debtorAuth.personToken,
    };
    const pushSnapshot = await paymentSnapshot();
    const pushPeople = pushSnapshot.people as unknown as import('@/server/lib/guest-people').GuestSessionPerson[];
    const pushPerson = pushPeople.find((p) => p.id === debtorId)!;
    assert.ok(pushPerson.paymentReceiptNotification);
    const deliveryFixture = {
      receiptId: paymentId,
      personId: debtorId,
      notificationId: pushPerson.paymentReceiptNotification.id,
      subscriptions: [pushFixture],
    };
    pushPerson.guestPushSubscriptions = [pushFixture];
    await db.guestSplit.update({ where: { id: paymentId }, data: { people: JSON.parse(JSON.stringify(pushPeople)) } });
    assert.deepEqual(
      await currentGuestPushSubscription(db, deliveryFixture, pushFixture, payment.token, 'confirmed'),
      pushFixture,
    );
    assert.equal(
      await currentGuestPushSubscription(
        db,
        { ...deliveryFixture, personId: spectatorId },
        pushFixture,
        payment.token,
        'confirmed',
      ),
      null,
    );
    pushPerson.guestPushSubscriptions = [];
    await db.guestSplit.update({ where: { id: paymentId }, data: { people: JSON.parse(JSON.stringify(pushPeople)) } });
    assert.equal(
      await currentGuestPushSubscription(db, deliveryFixture, pushFixture, payment.token, 'confirmed'),
      null,
    );
    pushPerson.guestPushSubscriptions = [pushFixture];
    await db.guestSplit.update({ where: { id: paymentId }, data: { people: JSON.parse(JSON.stringify(pushPeople)) } });
    pass('GUEST_PUSH_LIVE_DATABASE_DELIVERY_ELIGIBILITY');

    // Real GET stream proof; a copied old cookie, selector or prior
    // consumed signature is insufficient. Verify revocation while open.
    const { GET: events, POST: legacyEvents } = await import('@/app/api/guest/[token]/events/route');
    const eventPath = '/api/guest/' + payment.token + '/events';
    const eventParams = { params: Promise.resolve({ token: payment.token }) };
    const eventRequest = (signer: ReturnType<typeof key>, id: string, proof?: string) =>
      new Request(origin + eventPath, {
        headers: {
          'x-billok-guest-session': id,
          'x-billok-guest-proof': proof ?? signer.proof({ kind: 'GUEST', id }, eventPath, '', 'GET'),
        },
      });
    assert.equal((await legacyEvents()).status, 404);
    assert.equal(
      (
        await events(
          new Request(origin + eventPath, { headers: { cookie: 'billok_receipt_events=copied' } }),
          eventParams,
        )
      ).status,
      404,
    );
    assert.equal((await events(eventRequest(a, debtorAuth.personToken), eventParams)).status, 404);
    const validEventRequest = eventRequest(b, debtorAuth.personToken);
    const replayEventRequest = validEventRequest.clone();
    const response = await events(validEventRequest, eventParams);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('set-cookie'), null);
    const reader = response.body!.getReader(),
      decoder = new TextDecoder();
    try {
      assert.match(decoder.decode((await reader.read()).value), /event: ready/);
      assert.equal((await events(replayEventRequest, eventParams)).status, 404);
      // A genuine committed row change emits only an empty hint.
      await db.guestSplit.update({ where: { id: paymentId }, data: { updatedAt: paymentAfter.updatedAt } });
      assert.equal(decoder.decode((await reader.read()).value), 'event: changed\ndata: {}\n\n');
      await guestTransaction(db, async (tx) => {
        await tx.guestSplit.update({ where: { id: paymentId }, data: { updatedAt: paymentAfter.updatedAt } });
        await revokeGuestBrowserSessions(tx, paymentId, debtorId);
      });
      assert.equal((await reader.read()).done, true);
      assert.equal((await events(eventRequest(b, debtorAuth.personToken), eventParams)).status, 404);
      const otherResponse = await events(eventRequest(c, spectatorAuth.personToken), eventParams);
      assert.equal(otherResponse.status, 200);
      await otherResponse.body!.cancel();
    } finally {
      await reader.cancel();
    }
    pass('GUEST_SSE_SIGNED_GET_REPLAY_REVOCATION_AND_OTHER_GUEST');
    assert.equal(
      await currentGuestPushSubscription(db, deliveryFixture, pushFixture, payment.token, 'confirmed'),
      null,
    );
    pass('GUEST_PUSH_REVOKED_DATABASE_SESSION_DENIED');

    const { readLiveGuestPresence } = await import('@/server/lib/live-guest-presence');
    const presenceInput = { token: joining.token, personId: slot, personToken: guest.personToken };
    for (const deviceId of [randomUUID(), randomUUID()]) {
      assert.equal(
        (await invoke('guest.heartbeatPresence', { ...presenceInput, deviceId }, a, guest.personToken)).status,
        200,
      );
    }
    const secondPresence = { ...presenceInput, personToken: acceptedIdentity.sessionId };
    assert.equal((await invoke('guest.heartbeatPresence', secondPresence, c, acceptedIdentity.sessionId)).status, 200);
    const rows = await db.guestPresence.findMany({ where: { sessionId: joinReceiptId, personId: slot } });
    assert.deepEqual(rows.map((p) => p.deviceId).sort(), [guest.personToken, acceptedIdentity.sessionId].sort());
    assert.equal((await readLiveGuestPresence(db, joinReceiptId)).filter((p) => p.personId === slot).length, 1);
    await db.browserSession.update({ where: { id: guest.personToken }, data: { revokedAt: new Date() } });
    assert.equal((await readLiveGuestPresence(db, joinReceiptId)).filter((p) => p.personId === slot).length, 1);
    await guestTransaction(db, async (tx) => {
      const receipt = await tx.guestSplit.findUniqueOrThrow({ where: { id: joinReceiptId } });
      await tx.guestSplit.update({ where: { id: joinReceiptId }, data: { updatedAt: receipt.updatedAt } });
      await revokeGuestBrowserSessions(tx, joinReceiptId, slot);
    });
    assert.equal((await readLiveGuestPresence(db, joinReceiptId)).filter((p) => p.personId === slot).length, 0);
    assert.equal((await invoke('guest.heartbeatPresence', secondPresence, c, acceptedIdentity.sessionId)).status, 403);
    assert.equal(await db.guestPresence.count({ where: { sessionId: joinReceiptId, personId: slot } }), 2);
    pass('GUEST_PRESENCE_TWO_SESSIONS_AND_REVOCATION');

    // Real logical bindings on signed requests against PG16. No mail
    // service is contacted; completion uses a synthetic approved row.
    const { verifiedAccountBinding } = await import('@/server/lib/account-session-binding');
    const { currentImpersonationSessionBinding, verifiedImpersonationSession } =
      await import('@/server/lib/impersonation-session');
    const { signPayload } = await import('@/server/lib/signed-cookie');
    const { POST: emailRoute } = await import('@/app/api/webauthn/email-change/[action]/route');
    const { completeEmailChange, emailChangeDigest } = await import('@/server/lib/email-change');
    const { decryptEmailChangeRecipient } = await import('@/server/lib/email-change-notification');
    const signedAccountRequest = (
      account: Awaited<ReturnType<typeof qaAccount>>,
      path: string,
      data: unknown,
      signer: ReturnType<typeof key> | null = account.signer,
      jwt = account.jwt,
    ) => {
      const body = JSON.stringify(data);
      return new Request(origin + path, {
        method: 'POST',
        headers: {
          ...headers,
          cookie: cookieName + '=' + jwt,
          ...(signer
            ? { 'x-billok-browser-proof': signer.proof({ kind: 'ACCOUNT', id: account.id }, path, body) }
            : {}),
        },
        body,
      });
    };
    const rotatedJWT = async (account: Awaited<ReturnType<typeof qaAccount>>, userId: string) => {
      const user = await db.user.findUniqueOrThrow({ where: { id: userId } });
      return encode({
        token: {
          id: userId,
          browserSessionId: account.id,
          sessionSecurityVersion: user.sessionSecurityVersion,
          sessionSecurityValid: true,
        },
        secret: process.env.AUTH_SECRET!,
        salt: cookieName,
        maxAge: 3600,
      });
    };
    const modePath = '/api/admin/impersonate';
    const mode = await currentImpersonationSessionBinding(
      db,
      signedAccountRequest(otherAccount, modePath, {}),
      'qa-owner',
    );
    assert.ok(mode);
    const modeCookie = signPayload(
      JSON.stringify({
        adminId: 'qa-owner',
        adminEmail: 'owner@example.ru',
        targetId: 'qa-member',
        targetName: 'QA Member',
        targetEmail: 'member@example.ru',
        sessionBinding: mode,
        startedAt: new Date().toISOString(),
      }),
    );
    const ownerRefresh = await rotatedJWT(otherAccount, 'qa-owner');
    assert.notEqual(ownerRefresh, otherAccount.jwt);
    const refreshedMode = await currentImpersonationSessionBinding(
      db,
      signedAccountRequest(otherAccount, modePath, {}, c, ownerRefresh),
      'qa-owner',
    );
    assert.equal(refreshedMode, mode);
    assert.equal(verifiedImpersonationSession(modeCookie, 'qa-owner', refreshedMode!)?.targetId, 'qa-member');
    const anotherOwner = await qaAccount(c, 'qa-owner');
    const otherMode = await currentImpersonationSessionBinding(
      db,
      signedAccountRequest(anotherOwner, modePath, {}),
      'qa-owner',
    );
    assert.ok(otherMode);
    assert.notEqual(otherMode, mode);
    assert.equal(verifiedImpersonationSession(modeCookie, 'qa-owner', otherMode), null);
    assert.equal(
      await currentImpersonationSessionBinding(db, signedAccountRequest(otherAccount, modePath, {}, null), 'qa-owner'),
      null,
    );
    assert.equal(
      await currentImpersonationSessionBinding(db, signedAccountRequest(otherAccount, modePath, {}, b), 'qa-owner'),
      null,
    );
    await db.browserSession.update({ where: { id: otherAccount.id }, data: { revokedAt: new Date() } });
    assert.equal(
      await currentImpersonationSessionBinding(db, signedAccountRequest(otherAccount, modePath, {}), 'qa-owner'),
      null,
    );
    pass('IMPERSONATION_LOGICAL_REFRESH_OTHER_LOGIN_AND_REVOKED');

    // Respect the existing owner-bootstrap guard even in disposable QA.
    await db.ownerBootstrap.create({ data: { id: 1, userId: 'qa-owner' } });
    await db.ownerBootstrap.update({ where: { id: 1 }, data: { completedAt: new Date() } });

    // The tRPC context must never silently recover owner authority from a
    // stale mode cookie. Use actual signed GET requests and current DB state.
    const modeTarget = await db.user.create({
      data: {
        email: 'qa-mode-target@example.ru',
        name: 'QA mode target',
        emailVerified: new Date(),
        webAuthnUserHandle: newGuestLinkSecret(),
      },
    });
    const modeMarker = (changes: Record<string, unknown> = {}) =>
      signPayload(
        JSON.stringify({
          adminId: 'qa-owner',
          adminEmail: 'owner@example.ru',
          targetId: modeTarget.id,
          targetName: modeTarget.name,
          targetEmail: modeTarget.email,
          sessionBinding: otherMode,
          startedAt: new Date().toISOString(),
          ...changes,
        }),
      );
    const modeQuery = (name: string, marker: string | null, login = anotherOwner) => {
      const path = '/api/trpc/' + name;
      return trpc(
        new Request(origin + path, {
          headers: {
            ...headers,
            cookie:
              cookieName +
              '=' +
              login.jwt +
              (marker === null ? '' : '; sharetab-impersonate=' + encodeURIComponent(marker)),
            'x-billok-browser-proof': login.signer.proof({ kind: 'ACCOUNT', id: login.id }, path, '', 'GET'),
          },
        }),
      );
    };
    const modeStatus = async (marker: string | null) => value(await modeQuery('admin.getImpersonationStatus', marker));
    const validMode = modeMarker();
    assert.deepEqual(await modeStatus(validMode), {
      isImpersonating: true,
      requiresExit: false,
      targetName: modeTarget.name,
      targetEmail: modeTarget.email,
    });
    assert.equal(
      ((await value(await modeQuery('auth.getSession', validMode))) as { user: { id: string } }).user.id,
      modeTarget.id,
    );
    assert.equal((await modeQuery('admin.getSystemHealth', validMode)).status, 403);
    const invalidMode = async (marker: string) => {
      assert.deepEqual(await modeStatus(marker), {
        isImpersonating: false,
        requiresExit: true,
        targetName: null,
        targetEmail: null,
      });
      assert.equal(await value(await modeQuery('auth.getSession', marker)), null);
      assert.equal((await modeQuery('admin.getSystemHealth', marker)).status, 401);
    };
    await invalidMode(modeCookie);
    await invalidMode(validMode + 'bad');
    await invalidMode('');
    await invalidMode(modeMarker({ startedAt: new Date(Date.now() - 3600000).toISOString() }));
    await db.user.update({ where: { id: modeTarget.id }, data: { suspendedAt: new Date() } });
    await invalidMode(validMode);
    await db.user.update({ where: { id: modeTarget.id }, data: { suspendedAt: null } });
    await db.user.update({ where: { id: modeTarget.id }, data: { email: 'qa-mode-changed@example.ru' } });
    await invalidMode(validMode);
    await db.user.update({ where: { id: modeTarget.id }, data: { email: modeTarget.email } });
    assert.deepEqual(await modeStatus(null), {
      isImpersonating: false,
      requiresExit: false,
      targetName: null,
      targetEmail: null,
    });
    assert.equal((await modeQuery('admin.getSystemHealth', null)).status, 200);
    pass('IMPERSONATION_INVALID_MARKER_NO_OWNER_FALLBACK_AND_LIVE_TARGET');

    // An ordinary owner mutation (without additional approval) must also
    // lose authority if the originating login is revoked while blocked.
    const group = await db.group.create({ data: { name: 'QA isolated deletion guard' } });
    const groupDelete = (login: Awaited<ReturnType<typeof qaAccount>>) => {
      const path = '/api/trpc/admin.deleteGroup',
        body = JSON.stringify({ json: { groupId: group.id } });
      return trpc(
        new Request(origin + path, {
          method: 'POST',
          headers: {
            ...headers,
            cookie: cookieName + '=' + login.jwt,
            'x-billok-browser-proof': login.signer.proof({ kind: 'ACCOUNT', id: login.id }, path, body),
          },
          body,
        }),
      );
    };
    const deleteLogin = await qaAccount(a, 'qa-owner');
    const beforeDeleteAudit = await db.adminAuditLog.count({ where: { action: 'GROUP_DELETED', targetId: group.id } });
    await input.client.query('BEGIN');
    let waitingDelete: Promise<Response> | undefined;
    try {
      await input.client.query('SELECT id FROM "BrowserSession" WHERE id=$1::uuid FOR UPDATE', [deleteLogin.id]);
      const pid = (await input.client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
      waitingDelete = groupDelete(deleteLogin);
      let blocked = false;
      for (let attempt = 0; attempt < 80; attempt++) {
        const rows = await input.client.query<{ blocked: boolean }>(
          'SELECT EXISTS(SELECT 1 FROM pg_locks WHERE NOT granted AND $1::int=ANY(pg_blocking_pids(pid))) AS blocked',
          [pid],
        );
        if (rows.rows[0]?.blocked) {
          blocked = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.equal(blocked, true);
      await input.client.query('UPDATE "BrowserSession" SET "revokedAt"=CURRENT_TIMESTAMP WHERE id=$1::uuid', [
        deleteLogin.id,
      ]);
      await input.client.query('COMMIT');
    } catch (error) {
      await input.client.query('ROLLBACK');
      await waitingDelete?.catch(() => {});
      throw error;
    }
    assert.equal((await waitingDelete!).status, 403);
    assert.deepEqual(await db.group.findUniqueOrThrow({ where: { id: group.id } }), group);
    assert.equal(
      await db.adminAuditLog.count({ where: { action: 'GROUP_DELETED', targetId: group.id } }),
      beforeDeleteAudit,
    );
    assert.equal((await groupDelete(anotherOwner)).status, 200);
    assert.equal(await db.group.count({ where: { id: group.id } }), 0);
    assert.equal(
      await db.adminAuditLog.count({ where: { action: 'GROUP_DELETED', targetId: group.id } }),
      beforeDeleteAudit + 1,
    );
    pass('OWNER_GROUP_DELETE_REVOKED_WHILE_BLOCKED_AND_VALID_LOGIN');

    const emailUser = await db.user.create({
      data: {
        email: 'qa-email-old@example.ru',
        name: 'QA Email',
        emailVerified: new Date(),
        webAuthnUserHandle: newGuestLinkSecret(),
      },
    });
    const emailPasskey = await db.passkeyCredential.create({
      data: {
        userId: emailUser.id,
        credentialId: newGuestLinkSecret(),
        publicKey: Buffer.from([1, 2, 3]),
        deviceType: 'singleDevice',
      },
    });
    const emailLogin = await qaAccount(a, emailUser.id),
      emailOther = await qaAccount(b, emailUser.id);
    const startPath = '/api/webauthn/email-change/start';
    const email = 'qa-email-new@example.su';
    const startData = { email };
    const runStart = (req: Request) => emailRoute(req, { params: Promise.resolve({ action: 'start' }) });
    assert.equal((await runStart(signedAccountRequest(emailLogin, startPath, startData, null))).status, 403);
    assert.equal((await runStart(signedAccountRequest(emailLogin, startPath, startData, b))).status, 403);
    assert.equal((await runStart(signedAccountRequest(emailLogin, startPath, startData))).status, 200);
    const pending = await db.emailChangeRequest.findUniqueOrThrow({ where: { userId: emailUser.id } });
    const freshEmailJWT = await rotatedJWT(emailLogin, emailUser.id);
    const readBinding = async (account: Awaited<ReturnType<typeof qaAccount>>, jwt = account.jwt) => {
      const { account: verified, binding } = await verifiedAccountBinding(
        db,
        signedAccountRequest(account, '/api/webauthn/email-change/status', {}, account.signer, jwt),
        'billok:email-change-session:v2',
      );
      return {
        userId: verified.userId,
        version: verified.version,
        browserSessionId: verified.id,
        keyThumbprint: verified.keyThumbprint,
        binding,
      };
    };
    const emailSession = await readBinding(emailLogin, freshEmailJWT),
      foreignEmailSession = await readBinding(emailOther);
    assert.equal(emailSession.binding, pending.sessionBindingHash);
    assert.notEqual(emailSession.binding, foreignEmailSession.binding);
    const token = newGuestLinkSecret();
    await db.emailChangeRequest.update({
      where: { userId: emailUser.id },
      data: {
        approvedAt: new Date(),
        tokenHash: emailChangeDigest(token),
        signerCredentialRowId: emailPasskey.id,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    const beforeEmail = await db.user.findUniqueOrThrow({ where: { id: emailUser.id } });
    await assert.rejects(completeEmailChange({ db, session: foreignEmailSession, token }), { code: 'FORBIDDEN' });
    assert.deepEqual(await db.user.findUniqueOrThrow({ where: { id: emailUser.id } }), beforeEmail);
    // Verify a previously checked authority cannot commit after logout.
    await db.browserSession.update({ where: { id: emailLogin.id }, data: { revokedAt: new Date() } });
    await assert.rejects(completeEmailChange({ db, session: emailSession, token }), { code: 'FORBIDDEN' });
    assert.deepEqual(await db.user.findUniqueOrThrow({ where: { id: emailUser.id } }), beforeEmail);
    const secondEmailJWT = await rotatedJWT(emailOther, emailUser.id);
    assert.equal(
      (await runStart(signedAccountRequest(emailOther, startPath, startData, b, secondEmailJWT))).status,
      200,
    );
    const freshToken = newGuestLinkSecret();
    await db.emailChangeRequest.update({
      where: { userId: emailUser.id },
      data: {
        approvedAt: new Date(),
        tokenHash: emailChangeDigest(freshToken),
        signerCredentialRowId: emailPasskey.id,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    assert.deepEqual(await completeEmailChange({ db, session: await readBinding(emailOther), token: freshToken }), {
      changed: true,
    });
    const changedEmail = await db.user.findUniqueOrThrow({ where: { id: emailUser.id } });
    assert.equal(changedEmail.email, email);
    assert.equal(changedEmail.sessionSecurityVersion, beforeEmail.sessionSecurityVersion + 1);
    assert.equal(await db.browserSession.count({ where: { userId: emailUser.id, revokedAt: null } }), 0);
    assert.equal(await db.emailChangeRequest.count({ where: { userId: emailUser.id } }), 0);
    const notice = await db.emailChangeNotification.findFirstOrThrow({ where: { userId: emailUser.id } });
    assert.equal(decryptEmailChangeRecipient(notice.encryptedRecipient, notice.id), beforeEmail.email);
    assert.equal((await db.passkeyCredential.findUniqueOrThrow({ where: { id: emailPasskey.id } })).revokedAt, null);
    pass('EMAIL_CHANGE_LOGICAL_REFRESH_REVOKED_ROW_AND_ATOMIC_COMPLETION');

    // Shared proof consumption and lifecycle maintenance use database time.
    // Even a process that previously verified a now-stale proof cannot
    // reinsert it after the nonce cleanup. All fixtures are local.
    const { consumeVerifiedBrowserProof } = await import('@/server/lib/browser-request-proof');
    const { cleanupBrowserSecurity } = await import('@/server/lib/browser-session-maintenance');
    const staleIssued = Date.now() - 600_000;
    const staleNonce = {
      keyThumbprint: a.pub.thumbprint,
      proofId: randomUUID(),
      issuedAt: staleIssued,
      expiresAt: new Date(staleIssued + 65_000),
    };
    const freshNonce = {
      keyThumbprint: a.pub.thumbprint,
      proofId: randomUUID(),
      issuedAt: Date.now(),
      expiresAt: new Date(Date.now() + 65_000),
    };
    const previousProof = { ...staleNonce, proofId: randomUUID(), expiresAt: new Date(Date.now() - 10_000) };
    await db.browserRequestProof.createMany({
      data: [
        { keyThumbprint: staleNonce.keyThumbprint, proofId: staleNonce.proofId, expiresAt: staleNonce.expiresAt },
        {
          keyThumbprint: previousProof.keyThumbprint,
          proofId: previousProof.proofId,
          expiresAt: previousProof.expiresAt,
        },
      ],
    });
    const results = await Promise.allSettled([
      consumeVerifiedBrowserProof(db, freshNonce),
      consumeVerifiedBrowserProof(db, freshNonce),
    ]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    const expired = await qaAccount(a, 'qa-member'),
      revoked = await qaAccount(b, 'qa-member'),
      recent = await qaAccount(c, 'qa-member');
    const expiredAt = new Date(Date.now() - 2 * 86400_000);
    await db.browserSession.update({
      where: { id: expired.id },
      data: { createdAt: new Date(Date.now() - 3 * 86400_000), expiresAt: expiredAt },
    });
    await db.browserSession.update({
      where: { id: revoked.id },
      data: { createdAt: new Date(Date.now() - 3 * 86400_000), revokedAt: expiredAt },
    });
    await db.browserSession.update({ where: { id: recent.id }, data: { revokedAt: new Date() } });
    const beforeMaintenance = await db.guestSplit.findUniqueOrThrow({ where: { id: paymentId } });
    const cleaned = await cleanupBrowserSecurity(db);
    assert.deepEqual(cleaned, { proofs: 1, sessions: 2 });
    assert.equal(await db.browserRequestProof.count({ where: { proofId: staleNonce.proofId } }), 0);
    assert.equal(await db.browserRequestProof.count({ where: { proofId: previousProof.proofId } }), 1);
    assert.equal(await db.browserRequestProof.count({ where: { proofId: freshNonce.proofId } }), 1);
    await assert.rejects(consumeVerifiedBrowserProof(db, staleNonce));
    await assert.rejects(consumeVerifiedBrowserProof(db, freshNonce));
    assert.equal(await db.browserSession.count({ where: { id: { in: [expired.id, revoked.id] } } }), 0);
    assert.equal(await db.browserSession.count({ where: { id: { in: [recent.id, creator.id] } } }), 2);
    assert.deepEqual(await db.guestSplit.findUniqueOrThrow({ where: { id: paymentId } }), beforeMaintenance);
    assert.deepEqual(await cleanupBrowserSecurity(db), { proofs: 0, sessions: 0 });
    pass('BROWSER_SECURITY_CLEANUP_RETENTION_AND_REPLAY');

    // The following tests deliberately block actual row locks in the
    // disposable database, not an artificial JS-only concurrency mock.
    const { verifiedAccountRequest, renewVerifiedAccountLease } = await import('@/server/lib/verified-account-request');
    const { revokeAccountAuthenticationStateInTransaction } = await import('@/server/lib/revoke-account-auth');
    const { setTimeout: delay } = await import('node:timers/promises');
    const sessionUser = await db.user.create({
      data: {
        email: 'qa-lease@example.ru',
        name: 'QA lease',
        emailVerified: new Date(),
        webAuthnUserHandle: newGuestLinkSecret(),
      },
    });
    const leaseOne = await qaAccount(a, sessionUser.id),
      leaseTwo = await qaAccount(b, sessionUser.id);
    const authority = async (login: Awaited<ReturnType<typeof qaAccount>>) => {
      const result = await verifiedAccountRequest(db, signedAccountRequest(login, '/api/auth/session', {}));
      assert.ok(result);
      return result;
    };
    const firstAuthority = await authority(leaseOne),
      secondAuthority = await authority(leaseTwo);
    assert.deepEqual(
      await Promise.all([renewVerifiedAccountLease(db, firstAuthority), renewVerifiedAccountLease(db, firstAuthority)]),
      [true, true],
    );
    const leaseAfter = await db.browserSession.findUniqueOrThrow({ where: { id: leaseOne.id } });
    assert.ok(leaseAfter.lastSeenAt);
    assert.ok(leaseAfter.expiresAt.getTime() >= leaseAfter.lastSeenAt.getTime() + 12 * 3600_000 - 10);
    const blockingPid = (await input.client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
    const waitForBlocked = async () => {
      for (let attempt = 0; attempt < 80; attempt++) {
        const result = await input.client.query<{ blocked: boolean }>(
          'SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))) AS blocked',
          [blockingPid],
        );
        if (result.rows[0]?.blocked) return;
        await delay(25);
      }
      throw Error('QA_EXPECTED_ROW_LOCK_NOT_OBSERVED');
    };
    const blockedRenewal = async (login: Awaited<ReturnType<typeof qaAccount>>, mode: 'expire' | 'revoke') => {
      if (mode === 'expire')
        await db.browserSession.update({ where: { id: login.id }, data: { expiresAt: new Date(Date.now() + 2500) } });
      const verified = await authority(login);
      await input.client.query('BEGIN');
      let renewal: Promise<boolean> | undefined;
      try {
        await input.client.query('SELECT id FROM "BrowserSession" WHERE id=$1::uuid FOR UPDATE', [login.id]);
        renewal = renewVerifiedAccountLease(db, verified);
        await waitForBlocked();
        if (mode === 'revoke')
          await input.client.query(
            `UPDATE "BrowserSession" SET "revokedAt"=clock_timestamp() AT TIME ZONE 'UTC' WHERE id=$1::uuid`,
            [login.id],
          );
        else {
          // Wait until expiry using the same clock that gates renewal.
          const row = await input.client.query<{ seconds: number }>(
            `SELECT GREATEST(0,EXTRACT(EPOCH FROM ("expiresAt"-(clock_timestamp() AT TIME ZONE 'UTC'))))::float8 AS seconds FROM "BrowserSession" WHERE id=$1::uuid`,
            [login.id],
          );
          await delay(Math.ceil(row.rows[0]!.seconds * 1000) + 75);
        }
        await input.client.query('COMMIT');
        assert.equal(await renewal, false);
      } catch (error) {
        await input.client.query('ROLLBACK');
        await renewal?.catch(() => {});
        throw error;
      }
    };
    await blockedRenewal(leaseOne, 'expire');
    assert.ok((await db.browserSession.findUniqueOrThrow({ where: { id: leaseOne.id } })).expiresAt <= new Date());
    assert.equal(await renewVerifiedAccountLease(db, secondAuthority), true);
    const leaseThree = await qaAccount(c, sessionUser.id);
    await blockedRenewal(leaseThree, 'revoke');
    assert.ok((await db.browserSession.findUniqueOrThrow({ where: { id: leaseThree.id } })).revokedAt);
    assert.equal(await renewVerifiedAccountLease(db, secondAuthority), true);
    // An account-wide recovery/administrative invalidation wins when its
    // user lock commits before renewal is allowed to proceed.
    const oldVersion = await authority(leaseTwo);
    await db.$transaction((tx) => revokeAccountAuthenticationStateInTransaction(tx, sessionUser.id));
    assert.equal(await renewVerifiedAccountLease(db, oldVersion), false);
    assert.equal(await db.browserSession.count({ where: { userId: sessionUser.id, revokedAt: null } }), 0);
    pass('ACCOUNT_LEASE_CONCURRENT_REFRESH_EXPIRY_LOGOUT_AND_SECURITY_VERSION');

    // SKIP LOCKED avoids blocking on cleanup of a held expired row.
    const cleanupLogin = await qaAccount(a, 'qa-member');
    await db.browserSession.update({
      where: { id: cleanupLogin.id },
      data: { createdAt: new Date(Date.now() - 3 * 86400_000), expiresAt: new Date(Date.now() - 2 * 86400_000) },
    });
    await input.client.query('BEGIN');
    try {
      await input.client.query('SELECT id FROM "BrowserSession" WHERE id=$1::uuid FOR UPDATE', [cleanupLogin.id]);
      assert.deepEqual(await cleanupBrowserSecurity(db), { proofs: 0, sessions: 0 });
      assert.equal(await db.browserSession.count({ where: { id: cleanupLogin.id } }), 1);
    } finally {
      await input.client.query('ROLLBACK');
    }
    assert.deepEqual(await cleanupBrowserSecurity(db), { proofs: 0, sessions: 1 });
    assert.equal(await db.browserSession.count({ where: { id: cleanupLogin.id } }), 0);
    pass('BROWSER_CLEANUP_SKIPS_LOCKED_ROW_AND_RETRIES');

    // The real HTTP session endpoint emits the terminal-state signal
    // consumed by the worker only for an inactive account, never because
    // a live account's request has the wrong key or an invalid proof.
    const { GET: authSessionGet } = await import('@/app/api/auth/[...nextauth]/route');
    const sessionPath = '/api/auth/session';
    const checkSessionHttp = (
      login: Awaited<ReturnType<typeof qaAccount>> | null,
      signer: ReturnType<typeof key> | null = login?.signer ?? null,
    ) => {
      const req = new Request(origin + sessionPath, {
        headers: {
          ...headers,
          ...(login ? { cookie: cookieName + '=' + login.jwt } : {}),
          ...(login && signer
            ? { 'x-billok-browser-proof': signer.proof({ kind: 'ACCOUNT', id: login.id }, sessionPath, '', 'GET') }
            : {}),
        },
      });
      return authSessionGet(req as Parameters<typeof authSessionGet>[0]);
    };
    for (const login of [null, leaseOne, leaseTwo, leaseThree, cleanupLogin]) {
      const res = await checkSessionHttp(login);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('x-billok-account-state'), 'inactive');
      assert.equal(await res.json(), null);
      assert.match(res.headers.get('cache-control') ?? '', /no-store/);
    }
    pass('ACCOUNT_SESSION_HTTP_INACTIVE_SIGNAL');
    for (const signer of [null, b]) {
      const res = await checkSessionHttp(creator, signer);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('x-billok-account-state'), null);
      assert.equal(await res.json(), null);
    }
    pass('ACCOUNT_SESSION_HTTP_UNCONFIRMED_NO_INACTIVE_SIGNAL');
    // A definitive account response must not revoke separate guest
    // authority held by the same browser key.
    assert.equal(
      (await db.browserSession.findUniqueOrThrow({ where: { id: created.creator.personToken } })).revokedAt,
      null,
    );
    assert.equal((await resume(resumeRequest(a, created.creator.personToken, created.shareToken))).status, 200);
    pass('ACCOUNT_SESSION_HTTP_TERMINAL_SIGNAL_AND_INDEPENDENT_GUEST');

    // Exercise the real Auth.js refresh response, including cookie
    // rotation, and the same scope derivation used by SSR.
    const { NextRequest } = await import('next/server');
    const { browserViewScope } = await import('@/server/lib/browser-view-scope');
    const activeScope = async (login: Awaited<ReturnType<typeof qaAccount>>, mode: string | null = null) => {
      const h = new Headers({
        ...headers,
        cookie:
          cookieName + '=' + login.jwt + (mode === null ? '' : '; sharetab-impersonate=' + encodeURIComponent(mode)),
        'x-billok-browser-proof': login.signer.proof({ kind: 'ACCOUNT', id: login.id }, sessionPath, '', 'GET'),
      });
      const res = await authSessionGet(new NextRequest(origin + sessionPath, { headers: h }));
      assert.equal(res.status, 200);
      const data = (await res.json()) as { user: { id: string }; billokViewScope: string };
      assert.ok(data?.user?.id);
      assert.match(data.billokViewScope, /^[a-f0-9]{64}$/u);
      assert.equal(res.headers.get('x-billok-account-state'), null);
      assert.ok(res.headers.getSetCookie().some((c) => c.startsWith(cookieName + '=')));
      assert.match(res.headers.get('cache-control') ?? '', /no-store/);
      const row = await db.browserSession.findUniqueOrThrow({ where: { id: login.id } });
      assert.equal(
        data.billokViewScope,
        await browserViewScope(
          db,
          { id: row.id, userId: row.userId!, version: row.userSecurityVersion!, keyThumbprint: row.keyThumbprint },
          h,
        ),
      );
      return data.billokViewScope;
    };
    const memberScope = await activeScope(creator);
    assert.equal(await activeScope(creator), memberScope);
    assert.notEqual(await activeScope(creatorOtherBrowser), memberScope);
    const ownerScope = await activeScope(anotherOwner);
    const restrictedScope = await activeScope(anotherOwner, 'invalid');
    const impersonationScope = await activeScope(anotherOwner, validMode);
    assert.equal(new Set([memberScope, ownerScope, restrictedScope, impersonationScope]).size, 4);
    assert.equal(await activeScope(anotherOwner, validMode), impersonationScope);
    pass('AUTHJS_REFRESH_COOKIE_AND_VIEW_SCOPE_MATCH_SSR');

    pass('GUEST_BROWSER_SESSION_PG16_QA');
  } finally {
    await db.$disconnect();
    if (previous === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
  }
}
