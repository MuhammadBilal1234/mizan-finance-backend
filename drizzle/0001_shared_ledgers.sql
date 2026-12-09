CREATE TABLE "ledgers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text DEFAULT 'Personal Ledger' NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"currency" text DEFAULT 'USD' NOT NULL,
	"monthly_income_goal" numeric(14, 2),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ledgers_owner_user_id_unique" UNIQUE("owner_user_id"),
	CONSTRAINT "ledgers_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action
);
--> statement-breakpoint
CREATE TABLE "ledger_members" (
	"ledger_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"role" text NOT NULL,
	"invited_by" uuid,
	"joined_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ledger_members_ledger_id_user_id_pk" PRIMARY KEY("ledger_id","user_id"),
	CONSTRAINT "ledger_members_role_check" CHECK ("role" IN ('owner', 'editor', 'viewer')),
	CONSTRAINT "ledger_members_ledger_id_ledgers_id_fk" FOREIGN KEY ("ledger_id") REFERENCES "public"."ledgers"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "ledger_members_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "ledger_members_invited_by_users_id_fk" FOREIGN KEY ("invited_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action
);
--> statement-breakpoint
CREATE INDEX "ledger_members_user_idx" ON "ledger_members" USING btree ("user_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "ledger_members_single_owner_uq" ON "ledger_members" USING btree ("ledger_id") WHERE "role" = 'owner';
--> statement-breakpoint
CREATE TABLE "ledger_invites" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"ledger_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"email" text NOT NULL,
	"role" text NOT NULL,
	"created_by" uuid,
	"expires_at" timestamp with time zone NOT NULL,
	"accepted_at" timestamp with time zone,
	"accepted_by" uuid,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ledger_invites_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "ledger_invites_role_check" CHECK ("role" IN ('editor', 'viewer')),
	CONSTRAINT "ledger_invites_ledger_id_ledgers_id_fk" FOREIGN KEY ("ledger_id") REFERENCES "public"."ledgers"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "ledger_invites_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action,
	CONSTRAINT "ledger_invites_accepted_by_users_id_fk" FOREIGN KEY ("accepted_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action
);
--> statement-breakpoint
CREATE INDEX "ledger_invites_ledger_idx" ON "ledger_invites" USING btree ("ledger_id","created_at");
--> statement-breakpoint
CREATE INDEX "ledger_invites_ledger_email_idx" ON "ledger_invites" USING btree ("ledger_id","email");
--> statement-breakpoint
CREATE TABLE "audit_events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"ledger_id" uuid NOT NULL,
	"actor_user_id" uuid,
	"actor_name" text NOT NULL,
	"action" text NOT NULL,
	"entity_type" text NOT NULL,
	"entity_id" uuid,
	"summary" text NOT NULL,
	"changes" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "audit_events_ledger_id_ledgers_id_fk" FOREIGN KEY ("ledger_id") REFERENCES "public"."ledgers"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "audit_events_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action
);
--> statement-breakpoint
CREATE INDEX "audit_events_ledger_id_idx" ON "audit_events" USING btree ("ledger_id","id");
--> statement-breakpoint
CREATE INDEX "audit_events_ledger_entity_idx" ON "audit_events" USING btree ("ledger_id","entity_type","entity_id");
--> statement-breakpoint
CREATE OR REPLACE FUNCTION prevent_audit_events_update() RETURNS trigger AS $$
BEGIN
	-- Allow FK ON DELETE SET NULL on actor_user_id when no other column changes.
	IF OLD.actor_user_id IS NOT NULL
	   AND NEW.actor_user_id IS NULL
	   AND NEW.id = OLD.id
	   AND NEW.ledger_id = OLD.ledger_id
	   AND NEW.actor_name = OLD.actor_name
	   AND NEW.action = OLD.action
	   AND NEW.entity_type = OLD.entity_type
	   AND NEW.entity_id IS NOT DISTINCT FROM OLD.entity_id
	   AND NEW.summary = OLD.summary
	   AND NEW.changes IS NOT DISTINCT FROM OLD.changes
	   AND NEW.created_at = OLD.created_at THEN
		RETURN NEW;
	END IF;
	RAISE EXCEPTION 'audit_events is append-only';
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER audit_events_no_update BEFORE UPDATE ON "audit_events" FOR EACH ROW EXECUTE FUNCTION prevent_audit_events_update();
--> statement-breakpoint
CREATE TABLE "idempotency_keys" (
	"ledger_id" uuid NOT NULL,
	"actor_user_id" uuid NOT NULL,
	"endpoint" text NOT NULL,
	"key" text NOT NULL,
	"request_hash" text NOT NULL,
	"status_code" integer NOT NULL,
	"response_body" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "idempotency_keys_ledger_actor_endpoint_key_pk" PRIMARY KEY("ledger_id","actor_user_id","endpoint","key"),
	CONSTRAINT "idempotency_keys_ledger_id_ledgers_id_fk" FOREIGN KEY ("ledger_id") REFERENCES "public"."ledgers"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "idempotency_keys_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action
);
--> statement-breakpoint
INSERT INTO "ledgers" ("name", "owner_user_id", "currency", "monthly_income_goal", "created_at", "updated_at")
SELECT
	CASE
		WHEN "full_name" IS NOT NULL AND length(trim("full_name")) > 0 THEN split_part(trim("full_name"), ' ', 1) || '''s Ledger'
		ELSE 'Personal Ledger'
	END,
	"id",
	"currency",
	"monthly_income_goal",
	"created_at",
	"updated_at"
FROM "users";
--> statement-breakpoint
INSERT INTO "ledger_members" ("ledger_id", "user_id", "role", "joined_at")
SELECT "id", "owner_user_id", 'owner', "created_at" FROM "ledgers";
--> statement-breakpoint
ALTER TABLE "categories" ADD COLUMN "ledger_id" uuid;
--> statement-breakpoint
ALTER TABLE "transactions" ADD COLUMN "ledger_id" uuid;
--> statement-breakpoint
ALTER TABLE "budgets" ADD COLUMN "ledger_id" uuid;
--> statement-breakpoint
ALTER TABLE "loans" ADD COLUMN "ledger_id" uuid;
--> statement-breakpoint
ALTER TABLE "loan_payments" ADD COLUMN "ledger_id" uuid;
--> statement-breakpoint
ALTER TABLE "assets_investments" ADD COLUMN "ledger_id" uuid;
--> statement-breakpoint
ALTER TABLE "savings_goals" ADD COLUMN "ledger_id" uuid;
--> statement-breakpoint
UPDATE "categories" t SET "ledger_id" = l."id" FROM "ledgers" l WHERE l."owner_user_id" = t."user_id";
--> statement-breakpoint
UPDATE "transactions" t SET "ledger_id" = l."id" FROM "ledgers" l WHERE l."owner_user_id" = t."user_id";
--> statement-breakpoint
UPDATE "budgets" t SET "ledger_id" = l."id" FROM "ledgers" l WHERE l."owner_user_id" = t."user_id";
--> statement-breakpoint
UPDATE "loans" t SET "ledger_id" = l."id" FROM "ledgers" l WHERE l."owner_user_id" = t."user_id";
--> statement-breakpoint
UPDATE "loan_payments" t SET "ledger_id" = l."id" FROM "ledgers" l WHERE l."owner_user_id" = t."user_id";
--> statement-breakpoint
UPDATE "assets_investments" t SET "ledger_id" = l."id" FROM "ledgers" l WHERE l."owner_user_id" = t."user_id";
--> statement-breakpoint
UPDATE "savings_goals" t SET "ledger_id" = l."id" FROM "ledgers" l WHERE l."owner_user_id" = t."user_id";
--> statement-breakpoint
ALTER TABLE "categories" ALTER COLUMN "ledger_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "transactions" ALTER COLUMN "ledger_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "budgets" ALTER COLUMN "ledger_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "loans" ALTER COLUMN "ledger_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "loan_payments" ALTER COLUMN "ledger_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "assets_investments" ALTER COLUMN "ledger_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "savings_goals" ALTER COLUMN "ledger_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "categories" ALTER COLUMN "user_id" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "transactions" ALTER COLUMN "user_id" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "budgets" ALTER COLUMN "user_id" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "loans" ALTER COLUMN "user_id" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "loan_payments" ALTER COLUMN "user_id" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "assets_investments" ALTER COLUMN "user_id" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "savings_goals" ALTER COLUMN "user_id" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "categories" DROP CONSTRAINT "categories_user_id_users_id_fk";
--> statement-breakpoint
ALTER TABLE "transactions" DROP CONSTRAINT "transactions_user_id_users_id_fk";
--> statement-breakpoint
ALTER TABLE "budgets" DROP CONSTRAINT "budgets_user_id_users_id_fk";
--> statement-breakpoint
ALTER TABLE "loans" DROP CONSTRAINT "loans_user_id_users_id_fk";
--> statement-breakpoint
ALTER TABLE "loan_payments" DROP CONSTRAINT "loan_payments_user_id_users_id_fk";
--> statement-breakpoint
ALTER TABLE "assets_investments" DROP CONSTRAINT "assets_investments_user_id_users_id_fk";
--> statement-breakpoint
ALTER TABLE "savings_goals" DROP CONSTRAINT "savings_goals_user_id_users_id_fk";
--> statement-breakpoint
ALTER TABLE "categories" ADD CONSTRAINT "categories_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "transactions" ADD CONSTRAINT "transactions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "budgets" ADD CONSTRAINT "budgets_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "loans" ADD CONSTRAINT "loans_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "loan_payments" ADD CONSTRAINT "loan_payments_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "assets_investments" ADD CONSTRAINT "assets_investments_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "savings_goals" ADD CONSTRAINT "savings_goals_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "categories" ADD CONSTRAINT "categories_ledger_id_ledgers_id_fk" FOREIGN KEY ("ledger_id") REFERENCES "public"."ledgers"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "transactions" ADD CONSTRAINT "transactions_ledger_id_ledgers_id_fk" FOREIGN KEY ("ledger_id") REFERENCES "public"."ledgers"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "budgets" ADD CONSTRAINT "budgets_ledger_id_ledgers_id_fk" FOREIGN KEY ("ledger_id") REFERENCES "public"."ledgers"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "loans" ADD CONSTRAINT "loans_ledger_id_ledgers_id_fk" FOREIGN KEY ("ledger_id") REFERENCES "public"."ledgers"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "loan_payments" ADD CONSTRAINT "loan_payments_ledger_id_ledgers_id_fk" FOREIGN KEY ("ledger_id") REFERENCES "public"."ledgers"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "assets_investments" ADD CONSTRAINT "assets_investments_ledger_id_ledgers_id_fk" FOREIGN KEY ("ledger_id") REFERENCES "public"."ledgers"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "savings_goals" ADD CONSTRAINT "savings_goals_ledger_id_ledgers_id_fk" FOREIGN KEY ("ledger_id") REFERENCES "public"."ledgers"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
DROP INDEX "assets_user_idx";
--> statement-breakpoint
DROP INDEX "budgets_user_category_month_uq";
--> statement-breakpoint
DROP INDEX "budgets_user_month_idx";
--> statement-breakpoint
DROP INDEX "categories_user_idx";
--> statement-breakpoint
DROP INDEX "loan_payments_user_idx";
--> statement-breakpoint
DROP INDEX "loans_user_idx";
--> statement-breakpoint
DROP INDEX "savings_goals_user_idx";
--> statement-breakpoint
DROP INDEX "transactions_user_date_idx";
--> statement-breakpoint
DROP INDEX "transactions_user_category_idx";
--> statement-breakpoint
CREATE INDEX "categories_ledger_idx" ON "categories" USING btree ("ledger_id","type");
--> statement-breakpoint
CREATE UNIQUE INDEX "categories_ledger_id_uq" ON "categories" USING btree ("ledger_id","id");
--> statement-breakpoint
CREATE INDEX "transactions_ledger_date_idx" ON "transactions" USING btree ("ledger_id","date");
--> statement-breakpoint
CREATE INDEX "transactions_ledger_category_idx" ON "transactions" USING btree ("ledger_id","category_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "budgets_ledger_category_month_uq" ON "budgets" USING btree ("ledger_id","category_id","month");
--> statement-breakpoint
CREATE INDEX "budgets_ledger_month_idx" ON "budgets" USING btree ("ledger_id","month");
--> statement-breakpoint
CREATE INDEX "loans_ledger_idx" ON "loans" USING btree ("ledger_id","status");
--> statement-breakpoint
CREATE UNIQUE INDEX "loans_ledger_id_uq" ON "loans" USING btree ("ledger_id","id");
--> statement-breakpoint
CREATE INDEX "loan_payments_ledger_idx" ON "loan_payments" USING btree ("ledger_id");
--> statement-breakpoint
CREATE INDEX "assets_ledger_idx" ON "assets_investments" USING btree ("ledger_id","asset_class");
--> statement-breakpoint
CREATE INDEX "savings_goals_ledger_idx" ON "savings_goals" USING btree ("ledger_id");
--> statement-breakpoint
ALTER TABLE "transactions" DROP CONSTRAINT "transactions_category_id_categories_id_fk";
--> statement-breakpoint
ALTER TABLE "transactions" ADD CONSTRAINT "transactions_ledger_category_fk" FOREIGN KEY ("ledger_id","category_id") REFERENCES "public"."categories"("ledger_id","id") ON DELETE set null ("category_id") ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "budgets" DROP CONSTRAINT "budgets_category_id_categories_id_fk";
--> statement-breakpoint
ALTER TABLE "budgets" ADD CONSTRAINT "budgets_ledger_category_fk" FOREIGN KEY ("ledger_id","category_id") REFERENCES "public"."categories"("ledger_id","id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "loan_payments" DROP CONSTRAINT "loan_payments_loan_id_loans_id_fk";
--> statement-breakpoint
ALTER TABLE "loan_payments" ADD CONSTRAINT "loan_payments_ledger_loan_fk" FOREIGN KEY ("ledger_id","loan_id") REFERENCES "public"."loans"("ledger_id","id") ON DELETE cascade ON UPDATE no action;
