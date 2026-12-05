ALTER TABLE "google_media" DROP CONSTRAINT "google_media_google_media_name_unique";--> statement-breakpoint
ALTER TABLE "google_posts" DROP CONSTRAINT "google_posts_google_post_name_unique";--> statement-breakpoint
ALTER TABLE "reviews" DROP CONSTRAINT "reviews_google_review_name_unique";--> statement-breakpoint
CREATE UNIQUE INDEX "google_media_location_name_unique" ON "google_media" USING btree ("location_id","google_media_name");--> statement-breakpoint
CREATE UNIQUE INDEX "google_posts_location_name_unique" ON "google_posts" USING btree ("location_id","google_post_name");--> statement-breakpoint
CREATE UNIQUE INDEX "reviews_location_google_review_name_unique" ON "reviews" USING btree ("location_id","google_review_name");