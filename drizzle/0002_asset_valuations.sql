ALTER TABLE "assets_investments" ADD COLUMN "disposed_at" timestamp with time zone;
--> statement-breakpoint
CREATE UNIQUE INDEX "assets_ledger_id_uq" ON "assets_investments" USING btree ("ledger_id","id");
--> statement-breakpoint
CREATE TABLE "asset_valuations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"ledger_id" uuid NOT NULL,
	"asset_id" uuid NOT NULL,
	"month" text NOT NULL,
	"value" numeric(14, 2) NOT NULL,
	"quantity" numeric(18, 6) NOT NULL,
	"cost_basis" numeric(14, 2) NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "asset_valuations_month_check" CHECK ("month" ~ '^\d{4}-(0[1-9]|1[0-2])$'),
	CONSTRAINT "asset_valuations_ledger_id_ledgers_id_fk" FOREIGN KEY ("ledger_id") REFERENCES "public"."ledgers"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "asset_valuations_ledger_asset_fk" FOREIGN KEY ("ledger_id","asset_id") REFERENCES "public"."assets_investments"("ledger_id","id") ON DELETE cascade ON UPDATE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX "asset_valuations_asset_month_uq" ON "asset_valuations" USING btree ("asset_id","month");
--> statement-breakpoint
CREATE INDEX "asset_valuations_ledger_month_idx" ON "asset_valuations" USING btree ("ledger_id","month");
--> statement-breakpoint
INSERT INTO "asset_valuations" ("ledger_id","asset_id","month","value","quantity","cost_basis","recorded_at")
SELECT "ledger_id","id",to_char("last_valued_at" AT TIME ZONE 'UTC','YYYY-MM'),"current_value","quantity","cost_basis","last_valued_at"
FROM "assets_investments"
ON CONFLICT ("asset_id","month") DO NOTHING;
