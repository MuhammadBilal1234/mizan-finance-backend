import { relations } from 'drizzle-orm';
import {
  boolean,
  index,
  integer,
  numeric,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

/** numeric(14,2) parsed as JS number (amounts never exceed 2^53 cents). */
const money = (name: string) => numeric(name, { precision: 14, scale: 2, mode: 'number' });
const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

export const users = pgTable('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  clerkId: text('clerk_id').notNull().unique(),
  email: text('email'),
  fullName: text('full_name'),
  currency: text('currency').notNull().default('USD'),
  monthlyIncomeGoal: money('monthly_income_goal'),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const categories = pgTable(
  'categories',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    type: text('type', { enum: ['expense', 'income'] }).notNull(),
    icon: text('icon').notNull().default('tag'),
    color: text('color').notNull().default('#9AA4B2'),
    isDefault: boolean('is_default').notNull().default(false),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [index('categories_user_idx').on(t.userId, t.type)],
);

export const transactions = pgTable(
  'transactions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    categoryId: uuid('category_id').references(() => categories.id, { onDelete: 'set null' }),
    type: text('type', { enum: ['expense', 'income'] }).notNull(),
    amount: money('amount').notNull(),
    title: text('title').notNull(),
    note: text('note'),
    paymentMethod: text('payment_method').notNull().default('card'),
    date: ts('date').notNull(),
    isRecurring: boolean('is_recurring').notNull().default(false),
    recurringInterval: text('recurring_interval', { enum: ['monthly', 'weekly', 'yearly'] }),
    loanPaymentId: uuid('loan_payment_id'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    index('transactions_user_date_idx').on(t.userId, t.date),
    index('transactions_user_category_idx').on(t.userId, t.categoryId),
  ],
);

export const budgets = pgTable(
  'budgets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    categoryId: uuid('category_id')
      .notNull()
      .references(() => categories.id, { onDelete: 'cascade' }),
    month: text('month').notNull(),
    limitAmount: money('limit_amount').notNull(),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('budgets_user_category_month_uq').on(t.userId, t.categoryId, t.month),
    index('budgets_user_month_idx').on(t.userId, t.month),
  ],
);

export const LOAN_TYPES = ['mortgage', 'auto', 'personal', 'student', 'credit', 'other'] as const;

export const loans = pgTable(
  'loans',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    lender: text('lender'),
    loanType: text('loan_type', { enum: LOAN_TYPES }).notNull().default('other'),
    principalAmount: money('principal_amount').notNull(),
    remainingBalance: money('remaining_balance').notNull(),
    interestRate: numeric('interest_rate', { precision: 6, scale: 3, mode: 'number' }).notNull().default(0),
    monthlyPayment: money('monthly_payment').notNull(),
    termMonths: integer('term_months').notNull(),
    startDate: ts('start_date').notNull(),
    nextDueDate: ts('next_due_date'),
    status: text('status', { enum: ['active', 'paid_off'] }).notNull().default('active'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [index('loans_user_idx').on(t.userId, t.status)],
);

export const loanPayments = pgTable(
  'loan_payments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    loanId: uuid('loan_id')
      .notNull()
      .references(() => loans.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    amount: money('amount').notNull(),
    principalPaid: money('principal_paid').notNull(),
    interestPaid: money('interest_paid').notNull(),
    paymentDate: ts('payment_date').notNull(),
    note: text('note'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    index('loan_payments_loan_date_idx').on(t.loanId, t.paymentDate),
    index('loan_payments_user_idx').on(t.userId),
  ],
);

export const ASSET_CLASSES = ['stock', 'etf', 'crypto', 'real_estate', 'gold', 'cash', 'vehicle', 'other'] as const;

export const assetsInvestments = pgTable(
  'assets_investments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    symbol: text('symbol'),
    assetClass: text('asset_class', { enum: ASSET_CLASSES }).notNull().default('other'),
    quantity: numeric('quantity', { precision: 18, scale: 6, mode: 'number' }).notNull().default(1),
    costBasis: money('cost_basis').notNull(),
    currentValue: money('current_value').notNull(),
    notes: text('notes'),
    lastValuedAt: ts('last_valued_at').notNull().defaultNow(),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [index('assets_user_idx').on(t.userId, t.assetClass)],
);

export const savingsGoals = pgTable(
  'savings_goals',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    targetAmount: money('target_amount').notNull(),
    currentAmount: money('current_amount').notNull().default(0),
    deadline: ts('deadline'),
    icon: text('icon').notNull().default('target'),
    color: text('color').notNull().default('#2DD4A0'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [index('savings_goals_user_idx').on(t.userId)],
);

// ---------- Relations ----------
export const usersRelations = relations(users, ({ many }) => ({
  categories: many(categories),
  transactions: many(transactions),
  budgets: many(budgets),
  loans: many(loans),
  loanPayments: many(loanPayments),
  assets: many(assetsInvestments),
  savingsGoals: many(savingsGoals),
}));

export const categoriesRelations = relations(categories, ({ one, many }) => ({
  user: one(users, { fields: [categories.userId], references: [users.id] }),
  transactions: many(transactions),
  budgets: many(budgets),
}));

export const transactionsRelations = relations(transactions, ({ one }) => ({
  user: one(users, { fields: [transactions.userId], references: [users.id] }),
  category: one(categories, { fields: [transactions.categoryId], references: [categories.id] }),
}));

export const budgetsRelations = relations(budgets, ({ one }) => ({
  user: one(users, { fields: [budgets.userId], references: [users.id] }),
  category: one(categories, { fields: [budgets.categoryId], references: [categories.id] }),
}));

export const loansRelations = relations(loans, ({ one, many }) => ({
  user: one(users, { fields: [loans.userId], references: [users.id] }),
  payments: many(loanPayments),
}));

export const loanPaymentsRelations = relations(loanPayments, ({ one }) => ({
  loan: one(loans, { fields: [loanPayments.loanId], references: [loans.id] }),
  user: one(users, { fields: [loanPayments.userId], references: [users.id] }),
}));

export const assetsRelations = relations(assetsInvestments, ({ one }) => ({
  user: one(users, { fields: [assetsInvestments.userId], references: [users.id] }),
}));

export const savingsGoalsRelations = relations(savingsGoals, ({ one }) => ({
  user: one(users, { fields: [savingsGoals.userId], references: [users.id] }),
}));

export type User = typeof users.$inferSelect;
export type Category = typeof categories.$inferSelect;
export type Transaction = typeof transactions.$inferSelect;
export type Budget = typeof budgets.$inferSelect;
export type Loan = typeof loans.$inferSelect;
export type LoanPayment = typeof loanPayments.$inferSelect;
export type Asset = typeof assetsInvestments.$inferSelect;
export type SavingsGoal = typeof savingsGoals.$inferSelect;
