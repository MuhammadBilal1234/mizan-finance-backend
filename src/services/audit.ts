import { createHash } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import type { Request } from 'express';
import { getDb, type Db } from '../db/client.js';
import { auditEvents, idempotencyKeys, users } from '../db/schema.js';
import { HttpError } from '../lib/http.js';

export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0] | Db;

export interface AuditInput {
  ledgerId: string;
  actorUserId: string | null;
  actorName?: string;
  action: string;
  entityType: string;
  entityId?: string | null;
  summary: string;
  changes?: Record<string, unknown> | null;
}

export async function resolveActorName(tx: Tx, userId: string | null): Promise<string> {
  if (!userId) return 'System';
  const [u] = await tx
    .select({ fullName: users.fullName, email: users.email })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (u?.fullName?.trim()) return u.fullName.trim();
  if (u?.email?.trim()) return u.email.trim().split('@')[0]!;
  return 'Member';
}

/**
 * Inserts an append-only audit event inside the caller's transaction so
 * financial writes and activity logs succeed or roll back atomically.
 */
export async function recordAudit(tx: Tx, input: AuditInput): Promise<void> {
  const actorName = input.actorName ?? (await resolveActorName(tx, input.actorUserId));
  await tx.insert(auditEvents).values({
    ledgerId: input.ledgerId,
    actorUserId: input.actorUserId,
    actorName,
    action: input.action,
    entityType: input.entityType,
    entityId: input.entityId ?? null,
    summary: input.summary,
    changes: input.changes ?? null,
  });
}

function normalizeVal(v: unknown): unknown {
  if (v instanceof Date) return v.toISOString();
  return v ?? null;
}

/** Computes a compact { field: [before, after] } diff for changed keys only. */
export function diffFields<T extends Record<string, unknown>>(
  before: T,
  after: T,
  keys: readonly (keyof T & string)[],
): Record<string, [unknown, unknown]> | null {
  const out: Record<string, [unknown, unknown]> = {};
  for (const k of keys) {
    const b = normalizeVal(before[k]);
    const a = normalizeVal(after[k]);
    if (b !== a) out[k] = [b, a];
  }
  return Object.keys(out).length > 0 ? out : null;
}

export function extractIdempotencyKey(req: Request): string | null {
  const raw = req.header('idempotency-key')?.trim();
  if (!raw) return null;
  if (raw.length > 128) throw new HttpError(400, 'Idempotency-Key must be <= 128 characters');
  return raw;
}

function hashPayload(payload: unknown): string {
  const stable = JSON.stringify(payload ?? null, (_k, v) => {
    if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)) {
      return Object.fromEntries(
        Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)),
      );
    }
    return v;
  });
  return createHash('sha256').update(stable).digest('hex');
}

/**
 * Executes a financial operation inside a transaction with race-safe idempotency
 * replay when the client supplies an Idempotency-Key header.
 *
 * Uses pg_advisory_xact_lock so two simultaneous requests with the same key
 * serialize cleanly instead of double-applying.
 */
export async function runIdempotent<T>(
  opts: {
    ledgerId: string;
    actorUserId: string;
    endpoint: string;
    key: string | null;
    payload: unknown;
    statusCode?: number;
  },
  fn: (tx: Tx) => Promise<T>,
): Promise<{ statusCode: number; body: T; replayed: boolean }> {
  const statusCode = opts.statusCode ?? 200;
  const requestHash = opts.key ? hashPayload(opts.payload) : '';

  return getDb().transaction(async (tx) => {
    if (opts.key) {
      const lockScope = `idem:${opts.ledgerId}:${opts.actorUserId}:${opts.endpoint}:${opts.key}`;
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${lockScope}))`);

      const [existing] = await tx
        .select()
        .from(idempotencyKeys)
        .where(
          and(
            eq(idempotencyKeys.ledgerId, opts.ledgerId),
            eq(idempotencyKeys.actorUserId, opts.actorUserId),
            eq(idempotencyKeys.endpoint, opts.endpoint),
            eq(idempotencyKeys.key, opts.key),
          ),
        )
        .limit(1);

      if (existing) {
        if (existing.requestHash !== requestHash) {
          throw new HttpError(409, 'Idempotency-Key was already used with a different request payload');
        }
        return { statusCode: existing.statusCode, body: existing.responseBody as T, replayed: true };
      }
    }

    const body = await fn(tx);

    if (opts.key) {
      await tx.insert(idempotencyKeys).values({
        ledgerId: opts.ledgerId,
        actorUserId: opts.actorUserId,
        endpoint: opts.endpoint,
        key: opts.key,
        requestHash,
        statusCode,
        responseBody: body as Record<string, unknown>,
      });
    }

    return { statusCode, body, replayed: false };
  });
}
