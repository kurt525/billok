import { initTRPC } from '@trpc/server';
import superjson from 'superjson';
import { z } from 'zod';
import { verifiedAccountSession } from '../lib/verified-account-request';
import { verifiedGuestRequest } from '../lib/verified-guest-request';
import { db } from '../db';
import { logger } from '../lib/logger';
import {
  currentImpersonationSessionBinding,
  verifiedImpersonationSession,
  resolveLiveImpersonation,
  readImpersonationCookie,
} from '../lib/impersonation-session';
import { AppError, errorShape } from '../lib/app-error';
import { isAllowedRegistrationEmailDomain } from '../lib/registration-email-domain';
import { recordOwnerSecurityEvent, securityTargetFromInput } from '../lib/security-event-audit';
import { LOCALE_HEADER, localeFromHeader } from '@/lib/locale-header';
import { defaultLocale } from '@/lib/russian-locale';

export const createTRPCContext = async (opts?: { req?: Request }) => {
  const [authenticatedSession, guest] = opts?.req
    ? await Promise.all([verifiedAccountSession(db, opts.req), verifiedGuestRequest(db, opts.req)])
    : ([null, null] as const);
  // The effective identity belongs to this tRPC request only. Never mutate
  // the original Auth.js result shared with authentication infrastructure.
  let session = authenticatedSession
    ? { ...authenticatedSession, ...(authenticatedSession.user ? { user: { ...authenticatedSession.user } } : {}) }
    : authenticatedSession;
  const headers = opts?.req?.headers ?? new Headers();

  let impersonating: ReturnType<typeof verifiedImpersonationSession> = null;
  let invalidImpersonation = false;
  // A cookie is a request to operate in a restricted mode, not a grant.
  // Never silently fall back to the real owner if that mode is invalid.
  if (session?.user?.id && opts?.req) {
    try {
      const modeCookie = readImpersonationCookie(headers);
      if (modeCookie) {
        invalidImpersonation = true;
        const binding = await currentImpersonationSessionBinding(db, opts.req, session.user.id);
        const data =
          binding && modeCookie.value ? verifiedImpersonationSession(modeCookie.value, session.user.id, binding) : null;
        const live = data ? await resolveLiveImpersonation(db, data) : null;
        if (live) {
          impersonating = live;
          invalidImpersonation = false;
          session.user = { ...session.user, id: live.targetId, name: live.targetName, email: live.targetEmail };
        }
      }
    } catch {
      invalidImpersonation = true;
    }
    if (invalidImpersonation) session = null;
  }

  return {
    request: opts?.req ?? null,
    session,
    guest,
    db,
    headers,
    impersonating,
    ...(invalidImpersonation ? { invalidImpersonation: true as const } : {}),
    locale: localeFromHeader(headers.get(LOCALE_HEADER)),
  };
};

export type TRPCContext = Awaited<ReturnType<typeof createTRPCContext>>;

const t = initTRPC.context<TRPCContext>().create({
  transformer: superjson,
  // Errors reach the person in the language of the page that called (#266)
  errorFormatter: ({ shape, error, ctx }) => errorShape(shape, error, ctx?.locale ?? defaultLocale),
});

// Procedures that poll frequently and would spam the log buffer
const QUIET_PATHS = new Set(['admin.getLogs', 'admin.getImpersonationStatus']);

const loggingMiddleware = t.middleware(async ({ path, type, next, ctx, getRawInput }) => {
  const start = Date.now();
  const userId = ctx.session?.user?.id;
  // Attribute impersonated requests to the real admin, not just the target
  const impersonatedBy = ctx.impersonating?.adminId;

  const result = await next();

  if (QUIET_PATHS.has(path)) return result;

  // Persistent security journal is deliberately separate from the redacted
  // diagnostic ring buffer. It records rejected requests even if the owner
  // procedure fails before entering any transaction or parsing input.
  if (type === 'mutation' && path.startsWith('admin.')) {
    let targetFingerprint: string | null = null;
    try {
      targetFingerprint = securityTargetFromInput(await getRawInput(), path);
    } catch {
      // Invalid/unreadable inputs are still audited without their contents.
    }
    await recordOwnerSecurityEvent({
      db: ctx.db,
      action: path,
      outcome: result.ok ? 'ALLOWED' : 'DENIED',
      actorId: impersonatedBy ?? userId ?? null,
      targetFingerprint,
    });
  }

  const durationMs = Date.now() - start;
  const ok = result.ok;

  if (ok) {
    logger.info('trpc.ok', { path, type, userId, durationMs, ...(impersonatedBy ? { impersonatedBy } : {}) });
  } else {
    logger.warn('trpc.error', {
      path,
      type,
      userId,
      durationMs,
      code: result.error.code,
      ...(impersonatedBy ? { impersonatedBy } : {}),
    });
  }

  return result;
});

export const createTRPCRouter = t.router;
export const publicProcedure = t.procedure.use(loggingMiddleware);

export const protectedProcedure = t.procedure.use(loggingMiddleware).use(async ({ ctx, next }) => {
  if (!ctx.session?.user?.id) {
    throw new AppError('UNAUTHORIZED');
  }

  const user = await ctx.db.user.findUnique({
    where: { id: ctx.session.user.id },
    select: ctx.impersonating ? { suspendedAt: true, email: true } : { suspendedAt: true },
  });

  if (!user || (ctx.impersonating && !('email' in user && isAllowedRegistrationEmailDomain(user.email)))) {
    throw new AppError('UNAUTHORIZED');
  }

  if (user.suspendedAt) {
    throw new AppError('FORBIDDEN', 'accountSuspended');
  }

  return next({
    ctx: {
      ...ctx,
      user: ctx.session.user,
    },
  });
});

export const groupMemberProcedure = protectedProcedure
  .input(z.object({ groupId: z.string() }))
  .use(async ({ ctx, input, next }) => {
    const membership = await ctx.db.groupMember.findUnique({
      where: {
        userId_groupId: {
          userId: ctx.user.id,
          groupId: input.groupId,
        },
      },
    });
    // A placeholder removed from the group keeps their row (#284). Only an admin
    // impersonating one could get here with it.
    if (!membership || membership.removedAt) {
      throw new AppError('FORBIDDEN', 'notGroupMember');
    }
    return next({ ctx: { ...ctx, membership } });
  });
