import { randomUUID } from 'node:crypto';
import { count, eq } from 'drizzle-orm';
import { getDb } from '../../src/db/client.js';
import { DEFAULT_CATEGORIES } from '../../src/db/defaults.js';
import {
  accountMovements,
  accounts,
  assetValuations,
  assetsInvestments,
  budgets,
  categories,
  ledgerMembers,
  loanPayments,
  loans,
  savingsGoals,
  transactions,
} from '../../src/db/schema.js';
import { addMonths, currentMonth, lastMonths, monthRange } from '../../src/lib/dates.js';
import { HttpError } from '../../src/lib/http.js';
import { round2 } from '../../src/lib/money.js';
import { recordAudit } from '../../src/services/audit.js';
import { amortizedPayment, splitPayment } from '../../src/services/loanMath.js';

/** Deterministic PRNG so a ledger's demo data is stable across resets. */
function mulberry32(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const hash = (s: string) => [...s].reduce((h, c) => (Math.imul(31, h) + c.charCodeAt(0)) | 0, 7);

type CatName = (typeof DEFAULT_CATEGORIES)[number]['name'];
type TxInsert = typeof transactions.$inferInsert;

const MERCHANTS: Record<string, string[]> = {
  'Food & Dining': ['Whole Foods', "Trader Joe's", 'Blue Bottle Coffee', 'Sweetgreen', 'Chipotle', 'Local Bistro', 'Farmers Market', 'Sushi Ota'],
  Transport: ['Shell Fuel', 'Uber', 'Metro Card Top-up', 'Parking Garage', 'Lyft'],
  Shopping: ['Amazon', 'Uniqlo', 'IKEA', 'Target', 'Apple Store'],
  Entertainment: ['Cinema Tickets', 'Spotify', 'Concert Tickets', 'Steam', 'Bowling Night'],
  Healthcare: ['CVS Pharmacy', 'Dental Checkup', 'Physiotherapy', 'Optometrist'],
  Education: ['Coursera', 'O’Reilly Books', 'Udemy Course', 'Language Class'],
};

export async function seedDemo(ledgerId: string, actorUserId: string, now = new Date()) {
  const rnd = mulberry32(hash(ledgerId));
  const between = (min: number, max: number) => round2(min + rnd() * (max - min));
  const pick = <T>(xs: T[]) => xs[Math.floor(rnd() * xs.length)]!;
  const months = lastMonths(currentMonth(now), 6);

  return getDb().transaction(async (tx) => {
    const [memberCount] = await tx
      .select({ n: count() })
      .from(ledgerMembers)
      .where(eq(ledgerMembers.ledgerId, ledgerId));
    if ((memberCount?.n ?? 0) > 1) {
      throw new HttpError(403, 'Demo seeding is disabled on shared ledgers');
    }

    // Reset: wipe this ledger's data (payments cascade from loans) and restore default categories.
    // Movements and transactions reference accounts, so they go first.
    await tx.delete(accountMovements).where(eq(accountMovements.ledgerId, ledgerId));
    await tx.delete(transactions).where(eq(transactions.ledgerId, ledgerId));
    await tx.delete(accounts).where(eq(accounts.ledgerId, ledgerId));
    await tx.delete(budgets).where(eq(budgets.ledgerId, ledgerId));
    await tx.delete(loans).where(eq(loans.ledgerId, ledgerId));
    await tx.delete(assetsInvestments).where(eq(assetsInvestments.ledgerId, ledgerId));
    await tx.delete(savingsGoals).where(eq(savingsGoals.ledgerId, ledgerId));
    await tx.delete(categories).where(eq(categories.ledgerId, ledgerId));
    const cats = await tx
      .insert(categories)
      .values(DEFAULT_CATEGORIES.map((c) => ({ ...c, ledgerId, userId: actorUserId, isDefault: true })))
      .returning();
    const cat = (n: CatName) => cats.find((c) => c.name === n)!.id;

    const rows: TxInsert[] = [];
    const add = (
      type: 'expense' | 'income',
      c: CatName,
      title: string,
      amount: number,
      date: Date,
      extra: Partial<TxInsert> = {},
    ) => {
      if (date > now) return;
      rows.push({
        ledgerId,
        userId: actorUserId,
        type,
        categoryId: cat(c),
        title,
        amount: round2(amount),
        date,
        paymentMethod: 'card',
        ...extra,
      });
    };
    const day = (month: string, d: number, hour = 12) => {
      const { start } = monthRange(month);
      return new Date(start.getTime() + (d - 1) * 86_400_000 + hour * 3_600_000);
    };

    months.forEach((m, idx) => {
      const recurring = { isRecurring: true, recurringInterval: 'monthly' as const, paymentMethod: 'bank' };
      add('income', 'Salary', 'Monthly Salary — Northwind Labs', 6800, day(m, 1, 9), recurring);
      if (rnd() < 0.7) {
        add('income', 'Freelance', pick(['Brand identity project', 'Landing page build', 'UX audit']), between(450, 1400), day(m, 8 + Math.floor(rnd() * 15)), { paymentMethod: 'bank' });
      }
      if (idx % 3 === 2) add('income', 'Investments', 'VOO quarterly dividend', between(95, 140), day(m, 20), { paymentMethod: 'bank' });

      add('expense', 'Housing', 'Apartment Rent', 1950, day(m, 3, 10), recurring);
      add('expense', 'Utilities', 'Electricity — City Power', between(95, 165), day(m, 6), { ...recurring });
      add('expense', 'Utilities', 'Fiber Internet', 65, day(m, 10), recurring);
      add('expense', 'Utilities', 'Mobile Plan', 45, day(m, 12), recurring);
      add('expense', 'Entertainment', 'Netflix', 15.49, day(m, 14), recurring);
      add('expense', 'Entertainment', 'Spotify Family', 16.99, day(m, 16), recurring);

      const burst = (c: CatName, n: [number, number], amt: [number, number]) => {
        const countN = n[0] + Math.floor(rnd() * (n[1] - n[0] + 1));
        for (let i = 0; i < countN; i++) {
          add('expense', c, pick(MERCHANTS[c]!), between(amt[0], amt[1]), day(m, 1 + Math.floor(rnd() * 28), 8 + Math.floor(rnd() * 12)), {
            paymentMethod: pick(['card', 'card', 'card', 'wallet', 'cash']),
          });
        }
      };
      burst('Food & Dining', [12, 18], [9, 95]);
      burst('Transport', [5, 9], [12, 65]);
      burst('Shopping', [2, 6], [18, 240]);
      burst('Entertainment', [1, 4], [12, 85]);
      burst('Healthcare', [0, 2], [20, 180]);
      burst('Education', [0, 1], [25, 120]);
    });

    const loanSpecs = [
      { name: 'Toyota Corolla Loan', lender: 'Chase Auto', loanType: 'auto' as const, principal: 24000, apr: 6.9, term: 60, monthsAgo: 14, category: 'Transport' as CatName },
      { name: 'Graduate Student Loan', lender: 'Sallie Mae', loanType: 'student' as const, principal: 38000, apr: 5.5, term: 120, monthsAgo: 30, category: 'Education' as CatName },
    ];
    const windowStart = monthRange(months[0]!).start;
    const loanRows: (typeof loans.$inferInsert)[] = [];
    const paymentRows: (typeof loanPayments.$inferInsert)[] = [];
    for (const s of loanSpecs) {
      const loanId = randomUUID();
      const startMonth = monthRange(lastMonths(currentMonth(now), s.monthsAgo + 1)[0]!).start;
      const startDate = new Date(startMonth.getTime() + 14 * 86_400_000);
      const emi = amortizedPayment(s.principal, s.apr, s.term);
      let balance = s.principal;
      let due = addMonths(startDate, 1);
      while (due <= now && balance > 0) {
        const split = splitPayment(balance, s.apr, emi);
        const paymentId = randomUUID();
        paymentRows.push({
          id: paymentId,
          ledgerId,
          loanId,
          userId: actorUserId,
          amount: split.applied,
          principalPaid: split.principalPaid,
          interestPaid: split.interestPaid,
          paymentDate: due,
          note: 'Scheduled EMI',
        });
        if (due >= windowStart) {
          add('expense', s.category, `${s.name} payment`, split.applied, due, {
            loanPaymentId: paymentId,
            paymentMethod: 'bank',
            isRecurring: true,
            recurringInterval: 'monthly',
          });
        }
        balance = split.newBalance;
        due = addMonths(due, 1);
      }
      loanRows.push({
        id: loanId,
        ledgerId,
        userId: actorUserId,
        name: s.name,
        lender: s.lender,
        loanType: s.loanType,
        principalAmount: s.principal,
        remainingBalance: balance,
        interestRate: s.apr,
        monthlyPayment: emi,
        termMonths: s.term,
        startDate,
        nextDueDate: balance > 0 ? due : null,
        status: balance <= 0 ? 'paid_off' : 'active',
      });
    }
    await tx.insert(loans).values(loanRows);
    if (paymentRows.length) await tx.insert(loanPayments).values(paymentRows);
    const paymentCount = paymentRows.length;

    // Accounts: transactions follow their payment method; opening balances are solved so today's balances are tidy.
    const acct = { main: randomUUID(), cash: randomUUID(), card: randomUUID() };
    const accountFor = (method: string | undefined) => (method === 'cash' ? acct.cash : method === 'card' ? acct.card : acct.main);
    for (const r of rows) r.accountId = accountFor(r.paymentMethod);
    const transfers: (typeof accountMovements.$inferInsert)[] = [];
    for (const m of months) {
      const move = (from: string, to: string, amount: number, d: number, note: string) => {
        const date = day(m, d, 11);
        if (date <= now) transfers.push({ ledgerId, userId: actorUserId, kind: 'transfer', fromAccountId: from, toAccountId: to, amount, note, date });
      };
      move(acct.main, acct.cash, 200, 5, 'ATM withdrawal');
      move(acct.main, acct.card, 900, 25, 'Card bill payment');
    }
    const flow = new Map<string, number>();
    const bump = (id: string, n: number) => flow.set(id, (flow.get(id) ?? 0) + n);
    for (const r of rows) bump(r.accountId!, r.type === 'income' ? r.amount : -r.amount);
    for (const t of transfers) {
      bump(t.fromAccountId!, -t.amount);
      bump(t.toAccountId!, t.amount);
    }
    const opening = (id: string, target: number) => round2(target - (flow.get(id) ?? 0));
    await tx.insert(accounts).values([
      { id: acct.main, ledgerId, userId: actorUserId, name: 'Main account', kind: 'bank', isDefault: true, openingBalance: opening(acct.main, 4850), createdAt: now },
      { id: acct.cash, ledgerId, userId: actorUserId, name: 'Cash', kind: 'cash', openingBalance: opening(acct.cash, 140), createdAt: new Date(now.getTime() + 1) },
      { id: acct.card, ledgerId, userId: actorUserId, name: 'Credit card', kind: 'credit_card', openingBalance: opening(acct.card, -620), createdAt: new Date(now.getTime() + 2) },
    ]);
    if (rows.length) await tx.insert(transactions).values(rows);
    if (transfers.length) await tx.insert(accountMovements).values(transfers);

    const assetRows = await tx.insert(assetsInvestments).values([
      { ledgerId, userId: actorUserId, name: 'Vanguard S&P 500 ETF', symbol: 'VOO', assetClass: 'etf', quantity: 42, costBasis: 17800, currentValue: 21450 },
      { ledgerId, userId: actorUserId, name: 'Apple Inc.', symbol: 'AAPL', assetClass: 'stock', quantity: 30, costBasis: 4900, currentValue: 6820 },
      { ledgerId, userId: actorUserId, name: 'Bitcoin', symbol: 'BTC', assetClass: 'crypto', quantity: 0.15, costBasis: 6200, currentValue: 9300 },
      { ledgerId, userId: actorUserId, name: 'High-Yield Savings', symbol: null, assetClass: 'cash', quantity: 1, costBasis: 18500, currentValue: 18500, notes: 'Emergency fund @ 4.3% APY' },
      { ledgerId, userId: actorUserId, name: 'Gold Bullion (2 oz)', symbol: 'XAU', assetClass: 'gold', quantity: 2, costBasis: 3900, currentValue: 5200 },
    ]).returning();

    // Six monthly valuations per asset, drifting up to today's value (deterministic, no RNG draw).
    const drift: Record<string, number> = { etf: 0.02, stock: 0.03, crypto: 0.06, cash: 0.012, gold: 0.015 };
    await tx.insert(assetValuations).values(
      assetRows.flatMap((a) =>
        months.map((m, i) => {
          const back = months.length - 1 - i;
          const wobble = back === 0 ? 0 : (((i * 7) % 3) - 1) * 0.01;
          return {
            ledgerId,
            assetId: a.id,
            month: m,
            value: round2(a.currentValue * (1 - back * (drift[a.assetClass] ?? 0.02) + wobble)),
            quantity: a.quantity,
            costBasis: a.costBasis,
            recordedAt: back === 0 ? now : new Date(monthRange(m).end.getTime() - 86_400_000),
          };
        }),
      ),
    );

    const month = currentMonth(now);
    await tx.insert(budgets).values([
      { ledgerId, userId: actorUserId, categoryId: cat('Food & Dining'), month, limitAmount: 650 },
      { ledgerId, userId: actorUserId, categoryId: cat('Shopping'), month, limitAmount: 300 },
      { ledgerId, userId: actorUserId, categoryId: cat('Entertainment'), month, limitAmount: 150 },
    ]);

    await tx.insert(savingsGoals).values([
      { ledgerId, userId: actorUserId, name: 'Emergency Fund', targetAmount: 25000, currentAmount: 18500, deadline: addMonths(now, 8), icon: 'shield', color: '#2DD4A0' },
      { ledgerId, userId: actorUserId, name: 'Japan Trip', targetAmount: 6000, currentAmount: 2350, deadline: addMonths(now, 5), icon: 'plane', color: '#56CCF2' },
      { ledgerId, userId: actorUserId, name: 'New Laptop', targetAmount: 2500, currentAmount: 1900, deadline: addMonths(now, 2), icon: 'laptop', color: '#E5C17B' },
    ]);

    await recordAudit(tx, {
      ledgerId,
      actorUserId,
      action: 'ledger.demo_seeded',
      entityType: 'ledger',
      entityId: ledgerId,
      summary: 'Reset ledger with 6-month demo data',
      changes: { transactions: rows.length, loans: loanSpecs.length, assets: 5, budgets: 3, goals: 3 },
    });

    return {
      months,
      categories: cats.length,
      transactions: rows.length,
      loans: loanSpecs.length,
      loanPayments: paymentCount,
      accounts: 3,
      transfers: transfers.length,
      assets: 5,
      budgets: 3,
      goals: 3,
    };
  });
}
