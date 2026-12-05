ALTER TABLE "locations" ADD COLUMN "primary_category" text;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "account_kind" text;--> statement-breakpoint
ALTER TABLE "organizations" ADD CONSTRAINT "organizations_account_kind_check" CHECK ("organizations"."account_kind" IS NULL OR "organizations"."account_kind" IN ('own_business', 'agency'));