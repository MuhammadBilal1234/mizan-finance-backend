import { eq } from 'drizzle-orm';
import { DEMO_USER_ID } from '../config/env.js';
import { getDb } from '../db/client.js';
import { DEFAULT_CATEGORIES } from '../db/defaults.js';
import { accounts, categories, ledgerMembers, ledgers, users } from '../db/schema.js';

export interface ProvisionProfile {
  email?: string | null;
  fullName?: string | null;
}

export interface ProvisionedUser {
  userId: string;
  personalLedgerId: string;
}

// clerkId -> { userId, personalLedgerId }. Personal ledger id is immutable in V1.
const userCache = new Map<string, ProvisionedUser>();

export function clearUserCache(): void {
  userCache.clear();
}

export const isDemoClerkId = (clerkId: string): boolean => clerkId === `dev_${DEMO_USER_ID}`;

function defaultLedgerName(fullName?: string | null): string {
  const first = fullName?.trim().split(/\s+/)[0];
  return first ? `${first}'s Ledger` : 'Personal Ledger';
}

/**
 * Returns the internal user id and personal ledger id for a Clerk subject,
 * creating the user, personal ledger, owner membership, and default categories
 * atomically on first sight. Safe under concurrent first requests.
 */
export async function ensureUser(
  clerkId: string,
  loadProfile: () => Promise<ProvisionProfile> = async () => ({}),
): Promise<ProvisionedUser> {
  const cached = userCache.get(clerkId);
  if (cached) return cached;
  const db = getDb();

  const existing = await db
    .select({ userId: users.id, personalLedgerId: ledgers.id })
    .from(users)
    .leftJoin(ledgers, eq(ledgers.ownerUserId, users.id))
    .where(eq(users.clerkId, clerkId))
    .limit(1);

  if (existing[0]?.personalLedgerId) {
    const res = { userId: existing[0].userId, personalLedgerId: existing[0].personalLedgerId };
    userCache.set(clerkId, res);
    return res;
  }

  const profile = await loadProfile().catch(() => ({}) as ProvisionProfile);
  const res = await db.transaction(async (tx) => {
    const inserted = await tx
      .insert(users)
      .values({ clerkId, email: profile.email ?? null, fullName: profile.fullName ?? null })
      .onConflictDoNothing({ target: users.clerkId })
      .returning({ id: users.id, fullName: users.fullName, currency: users.currency, monthlyIncomeGoal: users.monthlyIncomeGoal });

    let userId: string;
    let fullName = profile.fullName ?? null;
    let currency = 'USD';
    let monthlyIncomeGoal: number | null = null;

    if (inserted[0]) {
      userId = inserted[0].id;
      fullName = inserted[0].fullName;
      currency = inserted[0].currency;
      monthlyIncomeGoal = inserted[0].monthlyIncomeGoal;
    } else {
      const row = await tx.select().from(users).where(eq(users.clerkId, clerkId)).limit(1);
      userId = row[0]!.id;
      fullName = row[0]!.fullName;
      currency = row[0]!.currency;
      monthlyIncomeGoal = row[0]!.monthlyIncomeGoal;
    }

    const insertedLedger = await tx
      .insert(ledgers)
      .values({
        name: defaultLedgerName(fullName),
        ownerUserId: userId,
        currency,
        monthlyIncomeGoal,
      })
      .onConflictDoNothing({ target: ledgers.ownerUserId })
      .returning({ id: ledgers.id });

    if (insertedLedger[0]) {
      const ledgerId = insertedLedger[0].id;
      await tx
        .insert(ledgerMembers)
        .values({ ledgerId, userId, role: 'owner' })
        .onConflictDoNothing();
      await tx
        .insert(categories)
        .values(DEFAULT_CATEGORIES.map((c) => ({ ...c, ledgerId, userId, isDefault: true })));
      await tx.insert(accounts).values({ ledgerId, userId, name: 'Main account', kind: 'bank', isDefault: true });
      return { userId, personalLedgerId: ledgerId };
    }

    const existingLedger = await tx
      .select({ id: ledgers.id })
      .from(ledgers)
      .where(eq(ledgers.ownerUserId, userId))
      .limit(1);
    return { userId, personalLedgerId: existingLedger[0]!.id };
  });

  userCache.set(clerkId, res);
  return res;
}
