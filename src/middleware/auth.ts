import { createClerkClient, verifyToken } from '@clerk/backend';
import type { NextFunction, Request, Response } from 'express';
import { env, headerAuthAllowed } from '../config/env.js';
import { HttpError } from '../lib/http.js';
import { ensureUser, type ProvisionProfile } from '../services/users.js';

export interface AuthContext {
  userId: string;
  clerkId: string;
  via: 'clerk' | 'dev';
}

declare module 'express-serve-static-core' {
  interface Request {
    auth?: AuthContext;
  }
}

const DEV_ID_PATTERN = /^[A-Za-z0-9_.:@-]{1,128}$/;

async function clerkProfile(clerkId: string): Promise<ProvisionProfile> {
  if (!env.CLERK_SECRET_KEY) return {};
  const clerk = createClerkClient({ secretKey: env.CLERK_SECRET_KEY });
  const u = await clerk.users.getUser(clerkId);
  const email = u.primaryEmailAddress?.emailAddress ?? u.emailAddresses[0]?.emailAddress ?? null;
  const fullName = [u.firstName, u.lastName].filter(Boolean).join(' ') || null;
  return { email, fullName };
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
    const userId = await ensureUser(sub, () => clerkProfile(sub));
    req.auth = { userId, clerkId: sub, via: 'clerk' };
    return next();
  }

  const devId = req.header('x-dev-user-id');
  if (devId && headerAuthAllowed(devId)) {
    if (!DEV_ID_PATTERN.test(devId)) throw new HttpError(400, 'Invalid x-dev-user-id');
    const clerkId = `dev_${devId}`;
    const userId = await ensureUser(clerkId, async () => ({
      email: req.header('x-dev-user-email') ?? null,
      fullName: req.header('x-dev-user-name') ?? null,
    }));
    req.auth = { userId, clerkId, via: 'dev' };
    return next();
  }

  throw new HttpError(401, 'Authentication required');
}

/** Typed accessor for handlers mounted behind requireAuth. */
export function uid(req: Request): string {
  if (!req.auth) throw new HttpError(401, 'Authentication required');
  return req.auth.userId;
}
