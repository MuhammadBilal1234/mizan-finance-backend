CREATE TABLE "accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"ledger_id" uuid NOT NULL,
	"user_id" uuid,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"opening_balance" numeric(14, 2),
	"is_default" boolean DEFAULT false NOT NULL,
	"source_asset_id" uuid,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "accounts_kind_check" CHECK ("accounts"."kind" in ('cash', 'bank', 'wallet', 'credit_card', 'other'))
);
--> statement-breakpoint
CREATE TABLE "account_movements" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"ledger_id" uuid NOT NULL,
	"user_id" uuid,
	"kind" text NOT NULL,
	"from_account_id" uuid,
	"to_account_id" uuid,
	"amount" numeric(14, 2) NOT NULL,
	"note" text,
	"date" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "account_movements_kind_check" CHECK ("account_movements"."kind" in ('transfer', 'adjustment')),
	CONSTRAINT "account_movements_amount_check" CHECK ("account_movements"."amount" > 0),
	CONSTRAINT "account_movements_shape_check" CHECK (("account_movements"."kind" = 'transfer' and "account_movements"."from_account_id" is not null and "account_movements"."to_account_id" is not null and "account_movements"."from_account_id" <> "account_movements"."to_account_id")
        or ("account_movements"."kind" = 'adjustment' and ("account_movements"."from_account_id" is null) <> ("account_movements"."to_account_id" is null)))
);
--> statement-breakpoint
ALTER TABLE "transactions" ADD COLUMN "account_id" uuid;
--> statement-breakpoint
ALTER TABLE "accounts" ADD CONSTRAINT "accounts_ledger_id_ledgers_id_fk" FOREIGN KEY ("ledger_id") REFERENCES "public"."ledgers"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "accounts" ADD CONSTRAINT "accounts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "accounts" ADD CONSTRAINT "accounts_source_asset_id_assets_investments_id_fk" FOREIGN KEY ("source_asset_id") REFERENCES "public"."assets_investments"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "accounts_ledger_id_uq" ON "accounts" USING btree ("ledger_id","id");
--> statement-breakpoint
CREATE UNIQUE INDEX "accounts_ledger_name_uq" ON "accounts" USING btree ("ledger_id",lower("name")) WHERE "accounts"."archived_at" is null;
--> statement-breakpoint
CREATE UNIQUE INDEX "accounts_ledger_default_uq" ON "accounts" USING btree ("ledger_id") WHERE "accounts"."is_default";
--> statement-breakpoint
ALTER TABLE "account_movements" ADD CONSTRAINT "account_movements_ledger_id_ledgers_id_fk" FOREIGN KEY ("ledger_id") REFERENCES "public"."ledgers"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "account_movements" ADD CONSTRAINT "account_movements_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "account_movements" ADD CONSTRAINT "account_movements_from_fk" FOREIGN KEY ("ledger_id","from_account_id") REFERENCES "public"."accounts"("ledger_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "account_movements" ADD CONSTRAINT "account_movements_to_fk" FOREIGN KEY ("ledger_id","to_account_id") REFERENCES "public"."accounts"("ledger_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "account_movements_ledger_date_idx" ON "account_movements" USING btree ("ledger_id","date");
--> statement-breakpoint
INSERT INTO "accounts" ("ledger_id", "user_id", "name", "kind", "opening_balance", "is_default")
SELECT "id", "owner_user_id", 'Main account', 'bank', NULL, true FROM "ledgers";
--> statement-breakpoint
UPDATE "transactions" SET "account_id" = "accounts"."id" FROM "accounts" WHERE "accounts"."ledger_id" = "transactions"."ledger_id" AND "accounts"."is_default";
--> statement-breakpoint
ALTER TABLE "transactions" ADD CONSTRAINT "transactions_ledger_account_fk" FOREIGN KEY ("ledger_id","account_id") REFERENCES "public"."accounts"("ledger_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "transactions_ledger_account_idx" ON "transactions" USING btree ("ledger_id","account_id");
