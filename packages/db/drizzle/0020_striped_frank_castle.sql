ALTER TYPE "public"."review_reply_status" ADD VALUE 'review_gone';--> statement-breakpoint
ALTER TABLE "reviews" ADD COLUMN "gone_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "reviews" ADD COLUMN "gone_checked_at" timestamp with time zone;