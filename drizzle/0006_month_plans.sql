CREATE TABLE "month_plans" (
	"ledger_id" uuid NOT NULL,
	"month" text NOT NULL,
	"expected_income" numeric(14, 2),
	"version" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "month_plans_ledger_id_month_pk" PRIMARY KEY ("ledger_id","month")
);
--> statement-breakpoint
ALTER TABLE "month_plans" ADD CONSTRAINT "month_plans_ledger_id_ledgers_id_fk" FOREIGN KEY ("ledger_id") REFERENCES "public"."ledgers"("id") ON DELETE cascade ON UPDATE no action;