import { and, asc, desc, eq, gte, lt, sql } from 'drizzle-orm';
import { Router } from 'express';
import { z } from 'zod';
import { getDb } from '../db/client.js';
import { LOAN_TYPES, loanPayments, loans, transactions, type Loan } from '../db/schema.js';
import { addMonths, currentMonth, monthKey, monthRange } from '../lib/dates.js';
import { HttpError, notFound, parse } from '../lib/http.js';
import { round2 } from '../lib/money.js';
import { enforceLedgerWriteRole, lid, uid } from '../middleware/auth.js';
import { paymentMethodForKind, resolveAccount } from '../services/accounts.js';
import { diffFields, extractIdempotencyKey, recordAudit, runIdempotent, type Tx } from '../services/audit.js';
import { amortizedPayment, interestDue, simulateExtraPayment, simulatePayoff, splitPayment } from '../services/loanMath.js';
import { assertCategory, IdParam } from './categories.js';

const Money = z.coerce.number().nonnegative().max(999_999_999_999).transform(round2);
const PositiveMoney = z.coerce.number().positive().max(999_999_999_999).transform(round2).pipe(z.number().positive());

const CreateSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    lender: z.string().trim().max(80).nullish(),
    loanType: z.enum(LOAN_TYPES).default('other'),
    principalAmount: PositiveMoney,
    remainingBalance: Money.optional(),
    interestRate: z.coerce.number().min(0).max(100),
    monthlyPayment: Money.optional(),
    termMonths: z.coerce.number().int().min(1).max(600),
    startDate: z.coerce.date().default(() => new Date()),
    nextDueDate: z.coerce.date().nullish(),
  })
  .refine((l) => l.remainingBalance === undefined || l.remainingBalance <= l.principalAmount, {
    message: 'remainingBalance cannot exceed principalAmount',
    path: ['remainingBalance'],
  });

const UpdateSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    lender: z.string().trim().max(80).nullable(),
    loanType: z.enum(LOAN_TYPES),
    principalAmount: PositiveMoney,
    remainingBalance: Money,
    interestRate: z.coerce.number().min(0).max(100),
    monthlyPayment: Money,
    termMonths: z.coerce.number().int().min(1).max(600),
    startDate: z.coerce.date(),
    nextDueDate: z.coerce.date().nullable(),
    status: z.enum(['active', 'paid_off']),
  })
  .partial()
  .refine((o) => Object.keys(o).length > 0, 'No fields to update');

const PaymentSchema = z.object({
  amount: PositiveMoney,
  paymentDate: z.coerce.date().default(() => new Date()),
  note: z.string().trim().max(500).nullish(),
  /** Extra (prepayment) payments don't advance the next due date. */
  isExtra: z.boolean().default(false),
  recordAsExpense: z.boolean().default(false),
  categoryId: z.string().uuid().nullish(),
  paymentMethod: z.enum(['card', 'cash', 'bank', 'wallet', 'other']).optional(),
  /** Account the expense is paid from; defaults to the ledger's default account. */
  accountId: z.string().uuid().nullish(),
});

/** First due date strictly after `now`, stepping monthly from the start date. */
export function firstDueAfter(start: Date, now = new Date()): Date {
  let d = addMonths(start, 1);
  for (let i = 2; d <= now && i < 1200; i++) d = addMonths(start, i);
  return d;
}

interface PaidTotals {
  amount: number;
  interestPaid: number;
  principalPaid: number;
  count: number;
}

interface LoanTotals extends PaidTotals {
  /** Payments dated in one UTC calendar month. */
  inMonth: PaidTotals;
  extraInMonth: number;
}

/** How an extra payment is recognised in history: there is no column for it. */
const EXTRA_NOTE = 'Extra payment';

const NO_PAYMENTS: LoanTotals = {
  amount: 0,
  interestPaid: 0,
  principalPaid: 0,
  count: 0,
  inMonth: { amount: 0, interestPaid: 0, principalPaid: 0, count: 0 },
  extraInMonth: 0,
};

function decorate(
  loan: Loan & { payments?: (typeof loanPayments.$inferSelect)[] },
  month: string,
  totals: LoanTotals = NO_PAYMENTS,
) {
  // A statement correction can put the balance above the original principal.
  const paidPrincipal = round2(Math.max(0, loan.principalAmount - loan.remainingBalance));
  const assessed = totals.inMonth.count > 0;
  const projection = simulatePayoff(loan.remainingBalance, loan.interestRate, loan.monthlyPayment);
  return {
    ...loan,
    payoffPercent: loan.principalAmount > 0 ? round2((paidPrincipal / loan.principalAmount) * 100) : 0,
    paidPrincipal,
    totalInterestPaid: totals.interestPaid,
    paymentsCount: totals.count,
    accounting: {
      month,
      assessed,
      unpaidInterest: assessed ? interestDue(loan.remainingBalance, loan.interestRate, totals.inMonth) : 0,
      paidThisMonth: totals.inMonth.amount,
      extraThisMonth: totals.extraInMonth,
    },
    projectedMonthsRemaining: projection.months,
    projectedInterestRemaining: projection.totalInterest,
    recentPayments: loan.payments ?? [],
    payments: undefined,
  };
}

async function paymentTotals(ledgerId: string, month: string, tx: Tx = getDb(), loanId?: string) {
  const { start, end } = monthRange(month);
  const inMonth = and(gte(loanPayments.paymentDate, start), lt(loanPayments.paymentDate, end));
  const total = (column: typeof loanPayments.amount, filter = sql`true`) =>
    sql<number>`coalesce(sum(${column}) filter (where ${filter}), 0)`.mapWith(Number);
  const totals = (filter = sql`true`) => ({
    amount: total(loanPayments.amount, filter),
    interestPaid: total(loanPayments.interestPaid, filter),
    principalPaid: total(loanPayments.principalPaid, filter),
    count: sql<number>`count(*) filter (where ${filter})`.mapWith(Number),
  });
  const rows = await tx
    .select({
      loanId: loanPayments.loanId,
      all: totals(),
      inMonth: totals(inMonth),
      extraInMonth: total(loanPayments.amount, and(inMonth, eq(loanPayments.note, EXTRA_NOTE))),
    })
    .from(loanPayments)
    .where(and(eq(loanPayments.ledgerId, ledgerId), loanId ? eq(loanPayments.loanId, loanId) : undefined))
    .groupBy(loanPayments.loanId);
  return new Map<string, LoanTotals>(rows.map((r) => [r.loanId, { ...r.all, inMonth: r.inMonth, extraInMonth: r.extraInMonth }]));
}

async function loadLoan(ledgerId: string, id: string, tx: Tx = getDb()) {
  const loan = await tx.query.loans.findFirst({
    where: and(eq(loans.id, id), eq(loans.ledgerId, ledgerId)),
    with: { payments: { orderBy: [desc(loanPayments.paymentDate), desc(loanPayments.createdAt)], limit: 5 } },
  });
  if (!loan) throw notFound('Loan');
  const month = currentMonth();
  return decorate(loan, month, (await paymentTotals(ledgerId, month, tx, id)).get(id));
}

export const loansRouter = Router();
loansRouter.use(enforceLedgerWriteRole);

loansRouter.get('/', async (req, res) => {
  const ledgerId = lid(req);
  const { status } = parse(z.object({ status: z.enum(['active', 'paid_off']).optional() }), req.query);
  const month = currentMonth();
  const [rows, totals] = await Promise.all([
    getDb().query.loans.findMany({
      where: and(eq(loans.ledgerId, ledgerId), status ? eq(loans.status, status) : undefined),
      orderBy: [asc(loans.status), desc(loans.remainingBalance)],
      with: { payments: { orderBy: [desc(loanPayments.paymentDate), desc(loanPayments.createdAt)], limit: 5 } },
    }),
    paymentTotals(ledgerId, month),
  ]);
  const items = rows.map((l) => decorate(l, month, totals.get(l.id)));
  const active = items.filter((l) => l.status === 'active');
  res.json({
    items,
    totalRemaining: round2(active.reduce((a, l) => a + l.remainingBalance, 0)),
    totalMonthlyPayment: round2(active.reduce((a, l) => a + l.monthlyPayment, 0)),
    totalPrincipal: round2(items.reduce((a, l) => a + l.principalAmount, 0)),
  });
});

loansRouter.get('/:id', async (req, res) => {
  const { id } = parse(IdParam, req.params);
  res.json(await loadLoan(lid(req), id));
});

loansRouter.post('/', async (req, res) => {
  const body = parse(CreateSchema, req.body);
  const ledgerId = lid(req);
  const userId = uid(req);
  const remainingBalance = body.remainingBalance ?? body.principalAmount;
  const created = await getDb().transaction(async (tx) => {
    const [row] = await tx
      .insert(loans)
      .values({
        ...body,
        ledgerId,
        userId,
        lender: body.lender ?? null,
        remainingBalance,
        monthlyPayment: body.monthlyPayment ?? amortizedPayment(body.principalAmount, body.interestRate, body.termMonths),
        nextDueDate: body.nextDueDate ?? firstDueAfter(body.startDate),
        status: remainingBalance <= 0 ? 'paid_off' : 'active',
      })
      .returning();
    await recordAudit(tx, {
      ledgerId,
      actorUserId: userId,
      action: 'loan.create',
      entityType: 'loan',
      entityId: row!.id,
      summary: `Added loan ${row!.name} (${row!.principalAmount})`,
      changes: { name: row!.name, principalAmount: row!.principalAmount, interestRate: row!.interestRate },
    });
    return loadLoan(ledgerId, row!.id, tx);
  });
  res.status(201).json(created);
});

loansRouter.patch('/:id', async (req, res) => {
  const { id } = parse(IdParam, req.params);
  const body = parse(UpdateSchema, req.body);
  const ledgerId = lid(req);
  const userId = uid(req);
  const updated = await getDb().transaction(async (tx) => {
    const [before] = await tx
      .select()
      .from(loans)
      .where(and(eq(loans.id, id), eq(loans.ledgerId, ledgerId)))
      .for('update');
    if (!before) throw notFound('Loan');

    const patch: Partial<typeof loans.$inferInsert> = { ...body };
    if (body.remainingBalance !== undefined) {
      if (body.remainingBalance <= 0) {
        patch.status = 'paid_off';
        patch.nextDueDate = null;
      } else if (body.status === undefined) {
        patch.status = 'active';
      }
    }
    const [after] = await tx
      .update(loans)
      .set(patch)
      .where(and(eq(loans.id, id), eq(loans.ledgerId, ledgerId)))
      .returning();

    const changes = diffFields(before, after!, [
      'name',
      'lender',
      'loanType',
      'principalAmount',
      'remainingBalance',
      'interestRate',
      'monthlyPayment',
      'termMonths',
      'startDate',
      'nextDueDate',
      'status',
    ]);
    if (changes) {
      await recordAudit(tx, {
        ledgerId,
        actorUserId: userId,
        action: 'loan.update',
        entityType: 'loan',
        entityId: id,
        summary: `Updated loan ${after!.name}`,
        changes,
      });
    }
    return loadLoan(ledgerId, id, tx);
  });
  res.json(updated);
});

loansRouter.delete('/:id', async (req, res) => {
  const { id } = parse(IdParam, req.params);
  const ledgerId = lid(req);
  const userId = uid(req);
  await getDb().transaction(async (tx) => {
    const [row] = await tx
      .delete(loans)
      .where(and(eq(loans.id, id), eq(loans.ledgerId, ledgerId)))
      .returning();
    if (!row) throw notFound('Loan');
    await recordAudit(tx, {
      ledgerId,
      actorUserId: userId,
      action: 'loan.delete',
      entityType: 'loan',
      entityId: id,
      summary: `Deleted loan ${row.name}`,
      changes: { name: row.name, remainingBalance: row.remainingBalance },
    });
  });
  res.status(204).end();
});

loansRouter.post('/:id/payments', async (req, res) => {
  const { id } = parse(IdParam, req.params);
  const body = parse(PaymentSchema, req.body);
  const ledgerId = lid(req);
  const userId = uid(req);
  const idempotencyKey = extractIdempotencyKey(req);

  const { statusCode, body: responseBody } = await runIdempotent(
    { ledgerId, actorUserId: userId, endpoint: `loan.payment:${id}`, key: idempotencyKey, payload: req.body, statusCode: 201 },
    async (tx) => {
      if (body.recordAsExpense && body.categoryId) await assertCategory(ledgerId, body.categoryId, 'expense', tx);

      const [loan] = await tx
        .select()
        .from(loans)
        .where(and(eq(loans.id, id), eq(loans.ledgerId, ledgerId)))
        .for('update');
      if (!loan) throw notFound('Loan');
      if (loan.status === 'paid_off' || loan.remainingBalance <= 0) {
        throw new HttpError(409, 'Loan is already paid off');
      }

      const { inMonth } = (await paymentTotals(ledgerId, monthKey(body.paymentDate), tx, id)).get(id) ?? NO_PAYMENTS;
      const split = splitPayment(
        loan.remainingBalance,
        loan.interestRate,
        body.amount,
        interestDue(loan.remainingBalance, loan.interestRate, inMonth),
      );
      const [payment] = await tx
        .insert(loanPayments)
        .values({
          ledgerId,
          loanId: id,
          userId,
          amount: split.applied,
          principalPaid: split.principalPaid,
          interestPaid: split.interestPaid,
          paymentDate: body.paymentDate,
          note: body.note || (body.isExtra ? EXTRA_NOTE : null),
        })
        .returning();

      const nextDueDate = split.paidOff
        ? null
        : !body.isExtra && loan.nextDueDate
          ? addMonths(loan.nextDueDate, 1)
          : loan.nextDueDate;
      await tx
        .update(loans)
        .set({ remainingBalance: split.newBalance, status: split.paidOff ? 'paid_off' : 'active', nextDueDate })
        .where(and(eq(loans.id, id), eq(loans.ledgerId, ledgerId)));

      let transaction = null;
      if (body.recordAsExpense) {
        const account = await resolveAccount(tx, ledgerId, body.accountId, userId);
        [transaction] = await tx
          .insert(transactions)
          .values({
            ledgerId,
            userId,
            type: 'expense',
            amount: split.applied,
            title: `${loan.name} payment`,
            note: body.note ?? `Principal ${split.principalPaid} · Interest ${split.interestPaid}`,
            categoryId: body.categoryId ?? null,
            paymentMethod: body.paymentMethod ?? (body.accountId ? paymentMethodForKind(account.kind) : 'bank'),
            accountId: account.id,
            date: body.paymentDate,
            loanPaymentId: payment!.id,
          })
          .returning();
      }

      await recordAudit(tx, {
        ledgerId,
        actorUserId: userId,
        action: 'loan.payment',
        entityType: 'loan',
        entityId: id,
        summary: `Logged ${loan.name} payment (${split.applied})`,
        changes: {
          amount: split.applied,
          principalPaid: split.principalPaid,
          interestPaid: split.interestPaid,
          remainingBalance: [loan.remainingBalance, split.newBalance],
          recordedAsExpense: Boolean(transaction),
        },
      });

      return {
        payment: payment!,
        transaction,
        overpaymentIgnored: round2(body.amount - split.applied),
        loan: await loadLoan(ledgerId, id, tx),
      };
    },
  );

  res.status(statusCode).json(responseBody);
});

loansRouter.get('/:id/simulate', async (req, res) => {
  const { id } = parse(IdParam, req.params);
  const { extraMonthly } = parse(
    z.object({ extraMonthly: z.coerce.number().min(0).max(999_999_999).default(0) }),
    req.query,
  );
  const [loan] = await getDb()
    .select()
    .from(loans)
    .where(and(eq(loans.id, id), eq(loans.ledgerId, lid(req))));
  if (!loan) throw notFound('Loan');
  res.json({
    loanId: loan.id,
    name: loan.name,
    ...simulateExtraPayment(loan.remainingBalance, loan.interestRate, loan.monthlyPayment, extraMonthly),
  });
});
