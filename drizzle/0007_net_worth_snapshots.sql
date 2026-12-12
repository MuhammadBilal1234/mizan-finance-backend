CREATE TABLE "net_worth_snapshots" (
	"ledger_id" uuid NOT NULL,
	"month" text NOT NULL,
	"assets_total" numeric(15, 2) NOT NULL,
	"liabilities_total" numeric(15, 2) NOT NULL,
	"net_worth" numeric(15, 2) NOT NULL,
	"source" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "net_worth_snapshots_ledger_id_month_pk" PRIMARY KEY ("ledger_id","month"),
	CONSTRAINT "net_worth_snapshots_source_check" CHECK ("net_worth_snapshots"."source" in ('recorded', 'estimated'))
);
--> statement-breakpoint
ALTER TABLE "net_worth_snapshots" ADD CONSTRAINT "net_worth_snapshots_ledger_id_ledgers_id_fk" FOREIGN KEY ("ledger_id") REFERENCES "public"."ledgers"("id") ON DELETE cascade ON UPDATE no action;
