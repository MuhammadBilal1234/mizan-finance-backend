import { eq } from 'drizzle-orm';
import { getDb } from '../db/client.js';
import { DEFAULT_CATEGORIES } from '../db/defaults.js';
import { categories, users } from '../db/schema.js';

export interface ProvisionProfile {
  email?: string | null;
  fullName?: string | null;
}

// clerkId -> users.id. Tiny cache so we skip a lookup on every request.
const idCache = new Map<string, string>();

export function clearUserCache(): void {
  idCache.clear();
}

/**
 * Returns the internal user id for a Clerk subject, creating the user and its
 * default categories on first sight. Safe under concurrent first requests.
 */
export async function ensureUser(
  clerkId: string,
  loadProfile: () => Promise<ProvisionProfile> = async () => ({}),
): Promise<string> {
  const cached = idCache.get(clerkId);
  if (cached) return cached;
  const db = getDb();

  const existing = await db.select({ id: users.id }).from(users).where(eq(users.clerkId, clerkId)).limit(1);
  if (existing[0]) {
    idCache.set(clerkId, existing[0].id);
    return existing[0].id;
  }

  const profile = await loadProfile().catch(() => ({}) as ProvisionProfile);
  const id = await db.transaction(async (tx) => {
    const inserted = await tx
      .insert(users)
      .values({ clerkId, email: profile.email ?? null, fullName: profile.fullName ?? null })
      .onConflictDoNothing({ target: users.clerkId })
      .returning({ id: users.id });
    if (inserted[0]) {
      await tx.insert(categories).values(DEFAULT_CATEGORIES.map((c) => ({ ...c, userId: inserted[0]!.id, isDefault: true })));
      return inserted[0].id;
    }
    // Lost a race with a concurrent request — the other one seeded categories.
    const row = await tx.select({ id: users.id }).from(users).where(eq(users.clerkId, clerkId)).limit(1);
    return row[0]!.id;
  });
  idCache.set(clerkId, id);
  return id;
}
