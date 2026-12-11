CREATE TABLE "import_batches" (
	"id" uuid PRIMARY KEY NOT NULL,
	"ledger_id" uuid NOT NULL,
	"user_id" uuid,
	"file_name" text NOT NULL,
	"file_digest" text NOT NULL,
	"affects_balance" boolean DEFAULT false NOT NULL,
	"status" text DEFAULT 'importing' NOT NULL,
	"row_count" integer NOT NULL,
	"skipped" integer NOT NULL,
	"failed" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	"undone_at" timestamp with time zone,
	CONSTRAINT "import_batches_status_check" CHECK ("status" in ('importing', 'completed', 'undone'))
);
--> statement-breakpoint
ALTER TABLE "transactions" ADD COLUMN "import_batch_id" uuid;
--> statement-breakpoint
ALTER TABLE "transactions" ADD COLUMN "affects_balance" boolean DEFAULT true NOT NULL;
--> statement-breakpoint
ALTER TABLE "import_batches" ADD CONSTRAINT "import_batches_ledger_id_ledgers_id_fk" FOREIGN KEY ("ledger_id") REFERENCES "public"."ledgers"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "import_batches" ADD CONSTRAINT "import_batches_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "import_batches_ledger_id_uq" ON "import_batches" USING btree ("ledger_id","id");
--> statement-breakpoint
CREATE INDEX "import_batches_ledger_created_idx" ON "import_batches" USING btree ("ledger_id","created_at");
--> statement-breakpoint
ALTER TABLE "transactions" ADD CONSTRAINT "transactions_ledger_import_batch_fk" FOREIGN KEY ("ledger_id","import_batch_id") REFERENCES "public"."import_batches"("ledger_id","id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "transactions_ledger_import_batch_idx" ON "transactions" USING btree ("ledger_id","import_batch_id");
