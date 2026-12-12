import { relations, sql } from 'drizzle-orm';
import {
  bigserial,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

/** numeric(14,2) parsed as JS number (amounts never exceed 2^53 cents). */
const money = (name: string) => numeric(name, { precision: 14, scale: 2, mode: 'number' });
/** numeric(15,2) for derived totals that add several amounts together. */
const money15 = (name: string) => numeric(name, { precision: 15, scale: 2, mode: 'number' });
const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

export const LEDGER_ROLES = ['owner', 'editor', 'viewer'] as const;
export type LedgerRole = (typeof LEDGER_ROLES)[number];
export const INVITABLE_ROLES = ['editor', 'viewer'] as const;
export type InvitableRole = (typeof INVITABLE_ROLES)[number];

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

export const ledgers = pgTable('ledgers', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull().default('Personal Ledger'),
  ownerUserId: uuid('owner_user_id')
    .notNull()
    .unique()
    .references(() => users.id, { onDelete: 'cascade' }),
  currency: text('currency').notNull().default('USD'),
  monthlyIncomeGoal: money('monthly_income_goal'),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const ledgerMembers = pgTable(
  'ledger_members',
  {
    ledgerId: uuid('ledger_id')
      .notNull()
      .references(() => ledgers.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: text('role', { enum: LEDGER_ROLES }).notNull(),
    invitedBy: uuid('invited_by').references(() => users.id, { onDelete: 'set null' }),
    joinedAt: ts('joined_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.ledgerId, t.userId] }),
    index('ledger_members_user_idx').on(t.userId),
    uniqueIndex('ledger_members_single_owner_uq')
      .on(t.ledgerId)
      .where(sql`${t.role} = 'owner'`),
  ],
);

export const ledgerInvites = pgTable(
  'ledger_invites',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ledgerId: uuid('ledger_id')
      .notNull()
      .references(() => ledgers.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull().unique(),
    email: text('email').notNull(),
    role: text('role', { enum: INVITABLE_ROLES }).notNull(),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    expiresAt: ts('expires_at').notNull(),
    acceptedAt: ts('accepted_at'),
    acceptedBy: uuid('accepted_by').references(() => users.id, { onDelete: 'set null' }),
    revokedAt: ts('revoked_at'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    index('ledger_invites_ledger_idx').on(t.ledgerId, t.createdAt),
    index('ledger_invites_ledger_email_idx').on(t.ledgerId, t.email),
  ],
);

export const auditEvents = pgTable(
  'audit_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    ledgerId: uuid('ledger_id')
      .notNull()
      .references(() => ledgers.id, { onDelete: 'cascade' }),
    actorUserId: uuid('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
    actorName: text('actor_name').notNull(),
    action: text('action').notNull(),
    entityType: text('entity_type').notNull(),
    entityId: uuid('entity_id'),
    summary: text('summary').notNull(),
    changes: jsonb('changes').$type<Record<string, unknown> | null>(),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    index('audit_events_ledger_id_idx').on(t.ledgerId, t.id),
    index('audit_events_ledger_entity_idx').on(t.ledgerId, t.entityType, t.entityId),
  ],
);

export const idempotencyKeys = pgTable(
  'idempotency_keys',
  {
    ledgerId: uuid('ledger_id')
      .notNull()
      .references(() => ledgers.id, { onDelete: 'cascade' }),
    actorUserId: uuid('actor_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    endpoint: text('endpoint').notNull(),
    key: text('key').notNull(),
    requestHash: text('request_hash').notNull(),
    statusCode: integer('status_code').notNull(),
    responseBody: jsonb('response_body').notNull(),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.ledgerId, t.actorUserId, t.endpoint, t.key] })],
);

export const categories = pgTable(
  'categories',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ledgerId: uuid('ledger_id')
      .notNull()
      .references(() => ledgers.id, { onDelete: 'cascade' }),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    name: text('name').notNull(),
    type: text('type', { enum: ['expense', 'income'] }).notNull(),
    icon: text('icon').notNull().default('tag'),
    color: text('color').notNull().default('#9AA4B2'),
    isDefault: boolean('is_default').notNull().default(false),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    index('categories_ledger_idx').on(t.ledgerId, t.type),
    uniqueIndex('categories_ledger_id_uq').on(t.ledgerId, t.id),
  ],
);

export const ACCOUNT_KINDS = ['cash', 'bank', 'wallet', 'credit_card', 'other'] as const;
export type AccountKind = (typeof ACCOUNT_KINDS)[number];

/** Balance is never stored: opening_balance + transactions + movements. NULL opening = not yet confirmed. */
export const accounts = pgTable(
  'accounts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ledgerId: uuid('ledger_id')
      .notNull()
      .references(() => ledgers.id, { onDelete: 'cascade' }),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    name: text('name').notNull(),
    kind: text('kind', { enum: ACCOUNT_KINDS }).notNull(),
    openingBalance: money('opening_balance'),
    isDefault: boolean('is_default').notNull().default(false),
    sourceAssetId: uuid('source_asset_id').references(() => assetsInvestments.id, { onDelete: 'set null' }),
    archivedAt: ts('archived_at'),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    check('accounts_kind_check', sql`${t.kind} in ('cash', 'bank', 'wallet', 'credit_card', 'other')`),
    uniqueIndex('accounts_ledger_id_uq').on(t.ledgerId, t.id),
    uniqueIndex('accounts_ledger_name_uq')
      .on(t.ledgerId, sql`lower(${t.name})`)
      .where(sql`${t.archivedAt} is null`),
    uniqueIndex('accounts_ledger_default_uq')
      .on(t.ledgerId)
      .where(sql`${t.isDefault}`),
  ],
);

/** Transfers between accounts and balance adjustments; kept out of `transactions` so reports ignore them. */
export const accountMovements = pgTable(
  'account_movements',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ledgerId: uuid('ledger_id')
      .notNull()
      .references(() => ledgers.id, { onDelete: 'cascade' }),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    kind: text('kind', { enum: ['transfer', 'adjustment'] }).notNull(),
    fromAccountId: uuid('from_account_id'),
    toAccountId: uuid('to_account_id'),
    amount: money('amount').notNull(),
    note: text('note'),
    date: ts('date').notNull(),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: 'account_movements_from_fk',
      columns: [t.ledgerId, t.fromAccountId],
      foreignColumns: [accounts.ledgerId, accounts.id],
    }).onDelete('no action'),
    foreignKey({
      name: 'account_movements_to_fk',
      columns: [t.ledgerId, t.toAccountId],
      foreignColumns: [accounts.ledgerId, accounts.id],
    }).onDelete('no action'),
    check('account_movements_kind_check', sql`${t.kind} in ('transfer', 'adjustment')`),
    check('account_movements_amount_check', sql`${t.amount} > 0`),
    check(
      'account_movements_shape_check',
      sql`(${t.kind} = 'transfer' and ${t.fromAccountId} is not null and ${t.toAccountId} is not null and ${t.fromAccountId} <> ${t.toAccountId})
        or (${t.kind} = 'adjustment' and (${t.fromAccountId} is null) <> (${t.toAccountId} is null))`,
    ),
    index('account_movements_ledger_date_idx').on(t.ledgerId, t.date),
  ],
);

export const importBatches = pgTable(
  'import_batches',
  {
    id: uuid('id').primaryKey(),
    ledgerId: uuid('ledger_id').notNull().references(() => ledgers.id, { onDelete: 'cascade' }),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    fileName: text('file_name').notNull(),
    fileDigest: text('file_digest').notNull(),
    affectsBalance: boolean('affects_balance').notNull().default(false),
    status: text('status', { enum: ['importing', 'completed', 'undone'] }).notNull().default('importing'),
    rowCount: integer('row_count').notNull(),
    skipped: integer('skipped').notNull(),
    failed: integer('failed').notNull(),
    createdAt: ts('created_at').notNull().defaultNow(),
    completedAt: ts('completed_at'),
    undoneAt: ts('undone_at'),
  },
  (t) => [
    check('import_batches_status_check', sql`${t.status} in ('importing', 'completed', 'undone')`),
    uniqueIndex('import_batches_ledger_id_uq').on(t.ledgerId, t.id),
    index('import_batches_ledger_created_idx').on(t.ledgerId, t.createdAt),
  ],
);

export const transactions = pgTable(
  'transactions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ledgerId: uuid('ledger_id')
      .notNull()
      .references(() => ledgers.id, { onDelete: 'cascade' }),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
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
    /** NULL means the ledger's default account. */
    accountId: uuid('account_id'),
    importBatchId: uuid('import_batch_id'),
    affectsBalance: boolean('affects_balance').notNull().default(true),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    index('transactions_ledger_date_idx').on(t.ledgerId, t.date),
    index('transactions_ledger_category_idx').on(t.ledgerId, t.categoryId),
    foreignKey({
      name: 'transactions_ledger_account_fk',
      columns: [t.ledgerId, t.accountId],
      foreignColumns: [accounts.ledgerId, accounts.id],
    }).onDelete('no action'),
    index('transactions_ledger_account_idx').on(t.ledgerId, t.accountId),
    foreignKey({
      name: 'transactions_ledger_import_batch_fk',
      columns: [t.ledgerId, t.importBatchId],
      foreignColumns: [importBatches.ledgerId, importBatches.id],
    }).onDelete('cascade'),
    index('transactions_ledger_import_batch_idx').on(t.ledgerId, t.importBatchId),
  ],
);

export const budgets = pgTable(
  'budgets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ledgerId: uuid('ledger_id')
      .notNull()
      .references(() => ledgers.id, { onDelete: 'cascade' }),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    categoryId: uuid('category_id')
      .notNull()
      .references(() => categories.id, { onDelete: 'cascade' }),
    month: text('month').notNull(),
    limitAmount: money('limit_amount').notNull(),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('budgets_ledger_category_month_uq').on(t.ledgerId, t.categoryId, t.month),
    index('budgets_ledger_month_idx').on(t.ledgerId, t.month),
  ],
);

/** Per (ledger, month) plan header: expected income + optimistic-concurrency version. Planned category amounts live in `budgets`. */
export const monthPlans = pgTable(
  'month_plans',
  {
    ledgerId: uuid('ledger_id')
      .notNull()
      .references(() => ledgers.id, { onDelete: 'cascade' }),
    month: text('month').notNull(),
    expectedIncome: money('expected_income'),
    version: integer('version').notNull().default(0),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.ledgerId, t.month] })],
);

/** One net-worth point per ledger per month. Past months are frozen ('estimated'); the running month is re-recorded. */
export const netWorthSnapshots = pgTable(
  'net_worth_snapshots',
  {
    ledgerId: uuid('ledger_id')
      .notNull()
      .references(() => ledgers.id, { onDelete: 'cascade' }),
    month: text('month').notNull(),
    assetsTotal: money15('assets_total').notNull(),
    liabilitiesTotal: money15('liabilities_total').notNull(),
    netWorth: money15('net_worth').notNull(),
    source: text('source', { enum: ['recorded', 'estimated'] }).notNull(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.ledgerId, t.month] }),
    check('net_worth_snapshots_source_check', sql`${t.source} in ('recorded', 'estimated')`),
  ],
);

export const LOAN_TYPES = ['mortgage', 'auto', 'personal', 'student', 'credit', 'other'] as const;

export const loans = pgTable(
  'loans',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ledgerId: uuid('ledger_id')
      .notNull()
      .references(() => ledgers.id, { onDelete: 'cascade' }),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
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
  (t) => [
    index('loans_ledger_idx').on(t.ledgerId, t.status),
    uniqueIndex('loans_ledger_id_uq').on(t.ledgerId, t.id),
  ],
);

export const loanPayments = pgTable(
  'loan_payments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ledgerId: uuid('ledger_id')
      .notNull()
      .references(() => ledgers.id, { onDelete: 'cascade' }),
    loanId: uuid('loan_id')
      .notNull()
      .references(() => loans.id, { onDelete: 'cascade' }),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    amount: money('amount').notNull(),
    principalPaid: money('principal_paid').notNull(),
    interestPaid: money('interest_paid').notNull(),
    paymentDate: ts('payment_date').notNull(),
    note: text('note'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    index('loan_payments_loan_date_idx').on(t.loanId, t.paymentDate),
    index('loan_payments_ledger_idx').on(t.ledgerId),
  ],
);

export const ASSET_CLASSES = ['stock', 'etf', 'crypto', 'real_estate', 'gold', 'cash', 'vehicle', 'other'] as const;

export const assetsInvestments = pgTable(
  'assets_investments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ledgerId: uuid('ledger_id')
      .notNull()
      .references(() => ledgers.id, { onDelete: 'cascade' }),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    name: text('name').notNull(),
    symbol: text('symbol'),
    assetClass: text('asset_class', { enum: ASSET_CLASSES }).notNull().default('other'),
    quantity: numeric('quantity', { precision: 18, scale: 6, mode: 'number' }).notNull().default(1),
    costBasis: money('cost_basis').notNull(),
    currentValue: money('current_value').notNull(),
    notes: text('notes'),
    lastValuedAt: ts('last_valued_at').notNull().defaultNow(),
    /** Soft-dispose: hidden from listings/totals, kept for asset history and net-worth trend. */
    disposedAt: ts('disposed_at'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    index('assets_ledger_idx').on(t.ledgerId, t.assetClass),
    uniqueIndex('assets_ledger_id_uq').on(t.ledgerId, t.id),
  ],
);

/** One value snapshot per asset per UTC month (latest write in the month wins). */
export const assetValuations = pgTable(
  'asset_valuations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ledgerId: uuid('ledger_id')
      .notNull()
      .references(() => ledgers.id, { onDelete: 'cascade' }),
    assetId: uuid('asset_id').notNull(),
    month: text('month').notNull(),
    value: money('value').notNull(),
    quantity: numeric('quantity', { precision: 18, scale: 6, mode: 'number' }).notNull(),
    costBasis: money('cost_basis').notNull(),
    recordedAt: ts('recorded_at').notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: 'asset_valuations_ledger_asset_fk',
      columns: [t.ledgerId, t.assetId],
      foreignColumns: [assetsInvestments.ledgerId, assetsInvestments.id],
    }).onDelete('cascade'),
    check('asset_valuations_month_check', sql`${t.month} ~ '^\\d{4}-(0[1-9]|1[0-2])$'`),
    uniqueIndex('asset_valuations_asset_month_uq').on(t.assetId, t.month),
    index('asset_valuations_ledger_month_idx').on(t.ledgerId, t.month),
  ],
);

export const savingsGoals = pgTable(
  'savings_goals',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ledgerId: uuid('ledger_id')
      .notNull()
      .references(() => ledgers.id, { onDelete: 'cascade' }),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    name: text('name').notNull(),
    targetAmount: money('target_amount').notNull(),
    currentAmount: money('current_amount').notNull().default(0),
    deadline: ts('deadline'),
    icon: text('icon').notNull().default('target'),
    color: text('color').notNull().default('#2DD4A0'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [index('savings_goals_ledger_idx').on(t.ledgerId)],
);

// ---------- Relations ----------
export const usersRelations = relations(users, ({ one, many }) => ({
  ownedLedger: one(ledgers, { fields: [users.id], references: [ledgers.ownerUserId] }),
  memberships: many(ledgerMembers),
}));

export const ledgersRelations = relations(ledgers, ({ one, many }) => ({
  owner: one(users, { fields: [ledgers.ownerUserId], references: [users.id] }),
  members: many(ledgerMembers),
  invites: many(ledgerInvites),
  auditEvents: many(auditEvents),
  categories: many(categories),
  transactions: many(transactions),
  budgets: many(budgets),
  monthPlans: many(monthPlans),
  netWorthSnapshots: many(netWorthSnapshots),
  loans: many(loans),
  loanPayments: many(loanPayments),
  assets: many(assetsInvestments),
  assetValuations: many(assetValuations),
  savingsGoals: many(savingsGoals),
}));

export const ledgerMembersRelations = relations(ledgerMembers, ({ one }) => ({
  ledger: one(ledgers, { fields: [ledgerMembers.ledgerId], references: [ledgers.id] }),
  user: one(users, { fields: [ledgerMembers.userId], references: [users.id] }),
}));

export const ledgerInvitesRelations = relations(ledgerInvites, ({ one }) => ({
  ledger: one(ledgers, { fields: [ledgerInvites.ledgerId], references: [ledgers.id] }),
}));

export const auditEventsRelations = relations(auditEvents, ({ one }) => ({
  ledger: one(ledgers, { fields: [auditEvents.ledgerId], references: [ledgers.id] }),
  actor: one(users, { fields: [auditEvents.actorUserId], references: [users.id] }),
}));

export const categoriesRelations = relations(categories, ({ one, many }) => ({
  ledger: one(ledgers, { fields: [categories.ledgerId], references: [ledgers.id] }),
  creator: one(users, { fields: [categories.userId], references: [users.id] }),
  transactions: many(transactions),
  budgets: many(budgets),
}));

export const transactionsRelations = relations(transactions, ({ one }) => ({
  ledger: one(ledgers, { fields: [transactions.ledgerId], references: [ledgers.id] }),
  creator: one(users, { fields: [transactions.userId], references: [users.id] }),
  category: one(categories, { fields: [transactions.categoryId], references: [categories.id] }),
}));

export const budgetsRelations = relations(budgets, ({ one }) => ({
  ledger: one(ledgers, { fields: [budgets.ledgerId], references: [ledgers.id] }),
  creator: one(users, { fields: [budgets.userId], references: [users.id] }),
  category: one(categories, { fields: [budgets.categoryId], references: [categories.id] }),
}));

export const monthPlansRelations = relations(monthPlans, ({ one }) => ({
  ledger: one(ledgers, { fields: [monthPlans.ledgerId], references: [ledgers.id] }),
}));

export const netWorthSnapshotsRelations = relations(netWorthSnapshots, ({ one }) => ({
  ledger: one(ledgers, { fields: [netWorthSnapshots.ledgerId], references: [ledgers.id] }),
}));

export const loansRelations = relations(loans, ({ one, many }) => ({
  ledger: one(ledgers, { fields: [loans.ledgerId], references: [ledgers.id] }),
  creator: one(users, { fields: [loans.userId], references: [users.id] }),
  payments: many(loanPayments),
}));

export const loanPaymentsRelations = relations(loanPayments, ({ one }) => ({
  ledger: one(ledgers, { fields: [loanPayments.ledgerId], references: [ledgers.id] }),
  loan: one(loans, { fields: [loanPayments.loanId], references: [loans.id] }),
  creator: one(users, { fields: [loanPayments.userId], references: [users.id] }),
}));

export const assetsRelations = relations(assetsInvestments, ({ one, many }) => ({
  ledger: one(ledgers, { fields: [assetsInvestments.ledgerId], references: [ledgers.id] }),
  creator: one(users, { fields: [assetsInvestments.userId], references: [users.id] }),
  valuations: many(assetValuations),
}));

export const assetValuationsRelations = relations(assetValuations, ({ one }) => ({
  ledger: one(ledgers, { fields: [assetValuations.ledgerId], references: [ledgers.id] }),
  asset: one(assetsInvestments, { fields: [assetValuations.assetId], references: [assetsInvestments.id] }),
}));

export const savingsGoalsRelations = relations(savingsGoals, ({ one }) => ({
  ledger: one(ledgers, { fields: [savingsGoals.ledgerId], references: [ledgers.id] }),
  creator: one(users, { fields: [savingsGoals.userId], references: [users.id] }),
}));

export type User = typeof users.$inferSelect;
export type Ledger = typeof ledgers.$inferSelect;
export type LedgerMember = typeof ledgerMembers.$inferSelect;
export type LedgerInvite = typeof ledgerInvites.$inferSelect;
export type AuditEvent = typeof auditEvents.$inferSelect;
export type Category = typeof categories.$inferSelect;
export type Account = typeof accounts.$inferSelect;
export type AccountMovement = typeof accountMovements.$inferSelect;
export type Transaction = typeof transactions.$inferSelect;
export type Budget = typeof budgets.$inferSelect;
export type MonthPlan = typeof monthPlans.$inferSelect;
export type NetWorthSnapshot = typeof netWorthSnapshots.$inferSelect;
export type Loan = typeof loans.$inferSelect;
export type LoanPayment = typeof loanPayments.$inferSelect;
export type Asset = typeof assetsInvestments.$inferSelect;
export type AssetValuation = typeof assetValuations.$inferSelect;
export type SavingsGoal = typeof savingsGoals.$inferSelect;
