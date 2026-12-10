import { createClerkClient, verifyToken } from '@clerk/backend';
import { and, eq } from 'drizzle-orm';
import type { NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import { env, headerAuthAllowed } from '../config/env.js';
import { getDb } from '../db/client.js';
import { ledgerMembers, type LedgerRole } from '../db/schema.js';
import { HttpError } from '../lib/http.js';
import { ensureUser, isDemoClerkId, type ProvisionProfile } from '../services/users.js';

export interface AuthContext {
  userId: string;
  clerkId: string;
  personalLedgerId: string;
  via: 'clerk' | 'dev';
  isDemo: boolean;
}

export interface LedgerContext {
  ledgerId: string;
  role: LedgerRole;
}

declare module 'express-serve-static-core' {
  interface Request {
    auth?: AuthContext;
    ledger?: LedgerContext;
  }
}

const DEV_ID_PATTERN = /^[A-Za-z0-9_.:@-]{1,128}$/;
const UUID_SCHEMA = z.string().uuid();

const ROLE_RANK: Record<LedgerRole, number> = {
  viewer: 1,
  editor: 2,
  owner: 3,
};

async function clerkProfile(clerkId: string): Promise<ProvisionProfile> {
  if (!env.CLERK_SECRET_KEY) return {};
  const clerk = createClerkClient({ secretKey: env.CLERK_SECRET_KEY });
  const u = await clerk.users.getUser(clerkId);
  const email = u.primaryEmailAddress?.emailAddress ?? u.emailAddresses[0]?.emailAddress ?? null;
  const fullName = [u.firstName, u.lastName].filter(Boolean).join(' ') || null;
  return { email, fullName };
}

/**
 * Returns the caller's verified email addresses.
 * For Clerk sessions, queries Clerk directly so stale/unverified DB copies are never trusted.
 * For non-production dev-header sessions, uses the explicit dev email header (never allowed for demo).
 */
export async function getVerifiedEmails(req: Request): Promise<string[]> {
  if (!req.auth) throw new HttpError(401, 'Authentication required');
  if (req.auth.isDemo) return [];

  if (req.auth.via === 'clerk') {
    if (!env.CLERK_SECRET_KEY) throw new HttpError(500, 'Clerk is not configured');
    const clerk = createClerkClient({ secretKey: env.CLERK_SECRET_KEY });
    const u = await clerk.users.getUser(req.auth.clerkId);
    return u.emailAddresses
      .filter((e) => e.verification?.status === 'verified')
      .map((e) => e.emailAddress.trim().toLowerCase());
  }

  // Dev/test auth (already restricted to NODE_ENV !== 'production').
  const devEmail = req.header('x-dev-user-email')?.trim().toLowerCase();
  return devEmail ? [devEmail] : [];
}

export async function requireAuth(req: Request, _res: Response, next: NextFunction): Promise<void> {
  const header = req.header('authorization');
  const bearer = header?.match(/^Bearer\s+(.+)$/i)?.[1];

  if (bearer) {
    if (!env.CLERK_SECRET_KEY && !env.CLERK_JWT_KEY) throw new HttpError(500, 'Clerk is not configured');
    let sub: string | undefined;
    try {
      const payload = await verifyToken(bearer, {
        secretKey: env.CLERK_SECRET_KEY,
        jwtKey: env.CLERK_JWT_KEY,
        authorizedParties: env.CLERK_AUTHORIZED_PARTIES?.split(',').map((s) => s.trim()).filter(Boolean),
      });
      sub = payload.sub;
    } catch {
      throw new HttpError(401, 'Invalid or expired token');
    }
    if (!sub) throw new HttpError(401, 'Invalid token subject');
    const { userId, personalLedgerId } = await ensureUser(sub, () => clerkProfile(sub));
    req.auth = { userId, clerkId: sub, personalLedgerId, via: 'clerk', isDemo: false };
    return next();
  }

  const devId = req.header('x-dev-user-id');
  if (devId && headerAuthAllowed(devId)) {
    if (!DEV_ID_PATTERN.test(devId)) throw new HttpError(400, 'Invalid x-dev-user-id');
    const clerkId = `dev_${devId}`;
    const { userId, personalLedgerId } = await ensureUser(clerkId, async () => ({
      email: req.header('x-dev-user-email') ?? null,
      fullName: req.header('x-dev-user-name') ?? null,
    }));
    req.auth = { userId, clerkId, personalLedgerId, via: 'dev', isDemo: isDemoClerkId(clerkId) };
    return next();
  }

  throw new HttpError(401, 'Authentication required');
}

/** Binds legacy unscoped endpoints permanently to the caller's personal ledger. */
export function attachPersonalLedger(req: Request, _res: Response, next: NextFunction): void {
  if (!req.auth) throw new HttpError(401, 'Authentication required');
  req.ledger = { ledgerId: req.auth.personalLedgerId, role: 'owner' };
  next();
}

/**
 * Resolves membership in Postgres for /api/v1/ledgers/:ledgerId/... routes.
 * Never cached in memory so removals and role downgrades take effect immediately.
 */
export async function requireLedger(req: Request, _res: Response, next: NextFunction): Promise<void> {
  if (!req.auth) throw new HttpError(401, 'Authentication required');
  const parsed = UUID_SCHEMA.safeParse(req.params.ledgerId);
  if (!parsed.success) throw new HttpError(400, 'Invalid ledgerId');
  const ledgerId = parsed.data;

  const [member] = await getDb()
    .select({ role: ledgerMembers.role })
    .from(ledgerMembers)
    .where(and(eq(ledgerMembers.ledgerId, ledgerId), eq(ledgerMembers.userId, req.auth.userId)))
    .limit(1);

  if (!member) throw new HttpError(404, 'Ledger not found', { code: 'LEDGER_NOT_FOUND' });
  req.ledger = { ledgerId, role: member.role };
  next();
}

/** Enforces minimum role on the resolved ledger. */
export function requireRole(minRole: LedgerRole) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.ledger) throw new HttpError(500, 'Ledger context missing');
    if (ROLE_RANK[req.ledger.role] < ROLE_RANK[minRole]) {
      throw new HttpError(403, `Requires ${minRole} access`);
    }
    next();
  };
}

/** Automatically requires editor+ on mutating HTTP methods for finance routers. */
export function enforceLedgerWriteRole(req: Request, _res: Response, next: NextFunction): void {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
  if (!req.ledger) throw new HttpError(500, 'Ledger context missing');
  if (ROLE_RANK[req.ledger.role] < ROLE_RANK.editor) {
    throw new HttpError(403, 'Viewers have read-only access to this ledger');
  }
  next();
}

/** Typed accessor for handlers mounted behind requireAuth. */
export function uid(req: Request): string {
  if (!req.auth) throw new HttpError(401, 'Authentication required');
  return req.auth.userId;
}

/** Typed accessor for handlers mounted behind requireLedger or attachPersonalLedger. */
export function lid(req: Request): string {
  if (!req.ledger) throw new HttpError(500, 'Ledger context missing');
  return req.ledger.ledgerId;
}

export function lrole(req: Request): LedgerRole {
  if (!req.ledger) throw new HttpError(500, 'Ledger context missing');
  return req.ledger.role;
}
