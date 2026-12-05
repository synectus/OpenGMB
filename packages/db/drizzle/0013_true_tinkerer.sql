ALTER TABLE "locations" ADD COLUMN "connection_lost_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "locations" ADD COLUMN "connection_lost_account_id" text;
--> statement-breakpoint
-- FX6: locations already without a connection start their claim window now (their Google account is unknown).
UPDATE "locations" SET "connection_lost_at" = now() WHERE "connection_id" IS NULL;
