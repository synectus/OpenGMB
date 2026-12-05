CREATE TABLE "site_rank_checks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"config_id" uuid NOT NULL,
	"site_id" uuid,
	"status" text NOT NULL,
	"skip_reason" text,
	"keyword_count" integer NOT NULL,
	"keywords" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"data_source" text NOT NULL,
	"byo" boolean DEFAULT false NOT NULL,
	"charge_estimate_usd" numeric(12, 4) NOT NULL,
	"sov_model" text,
	"sov_basis" text,
	"sov_percent" numeric(5, 2),
	"sov_counted" integer,
	"results_missing" integer,
	"requested_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"settled_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "grid_configs" DROP CONSTRAINT "grid_configs_grid_size_check";--> statement-breakpoint
ALTER TABLE "grid_configs" DROP CONSTRAINT "grid_configs_kind_location_check";--> statement-breakpoint
ALTER TABLE "grid_configs" DROP CONSTRAINT "grid_configs_quick_scan_manual_check";--> statement-breakpoint
ALTER TABLE "grid_configs" ALTER COLUMN "center_lat" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "grid_configs" ALTER COLUMN "center_lng" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "grid_configs" ADD COLUMN "site_id" uuid;--> statement-breakpoint
ALTER TABLE "grid_configs" ADD COLUMN "country_iso" text;--> statement-breakpoint
ALTER TABLE "grid_configs" ADD COLUMN "search_location_code" integer;--> statement-breakpoint
ALTER TABLE "grid_configs" ADD COLUMN "search_location_name" text;--> statement-breakpoint
ALTER TABLE "grid_configs" ADD COLUMN "rank_schedule" text;--> statement-breakpoint
ALTER TABLE "grid_runs" ADD COLUMN "check_id" uuid;--> statement-breakpoint
ALTER TABLE "site_rank_checks" ADD CONSTRAINT "site_rank_checks_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "site_rank_checks" ADD CONSTRAINT "site_rank_checks_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "site_rank_checks" ADD CONSTRAINT "site_rank_checks_config_id_grid_configs_id_fk" FOREIGN KEY ("config_id") REFERENCES "public"."grid_configs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "site_rank_checks" ADD CONSTRAINT "site_rank_checks_requested_by_users_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "site_rank_checks_config_idx" ON "site_rank_checks" USING btree ("config_id","created_at");--> statement-breakpoint
CREATE INDEX "site_rank_checks_org_idx" ON "site_rank_checks" USING btree ("org_id");--> statement-breakpoint
ALTER TABLE "grid_configs" ADD CONSTRAINT "grid_configs_site_id_seo_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."seo_sites"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "grid_runs" ADD CONSTRAINT "grid_runs_check_id_site_rank_checks_id_fk" FOREIGN KEY ("check_id") REFERENCES "public"."site_rank_checks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "grid_configs_site_rank_site_unique" ON "grid_configs" USING btree ("site_id") WHERE "grid_configs"."kind" = 'site_rank';--> statement-breakpoint
CREATE INDEX "grid_runs_check_idx" ON "grid_runs" USING btree ("check_id");--> statement-breakpoint
ALTER TABLE "grid_configs" ADD CONSTRAINT "grid_configs_center_check" CHECK (("grid_configs"."kind" = 'site_rank' AND "grid_configs"."center_lat" IS NULL AND "grid_configs"."center_lng" IS NULL) OR ("grid_configs"."kind" <> 'site_rank' AND "grid_configs"."center_lat" IS NOT NULL AND "grid_configs"."center_lng" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "grid_configs" ADD CONSTRAINT "grid_configs_rank_schedule_check" CHECK (("grid_configs"."kind" = 'site_rank') = ("grid_configs"."rank_schedule" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "grid_configs" ADD CONSTRAINT "grid_configs_grid_size_check" CHECK (("grid_configs"."kind" IN ('keyword_rank', 'site_rank') AND "grid_configs"."grid_size" = 1) OR ("grid_configs"."kind" NOT IN ('keyword_rank', 'site_rank') AND "grid_configs"."grid_size" BETWEEN 3 AND 13 AND "grid_configs"."grid_size" % 2 = 1));--> statement-breakpoint
ALTER TABLE "grid_configs" ADD CONSTRAINT "grid_configs_kind_location_check" CHECK (("grid_configs"."kind" NOT IN ('quick_scan', 'site_rank')) = ("grid_configs"."location_id" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "grid_configs" ADD CONSTRAINT "grid_configs_quick_scan_manual_check" CHECK ("grid_configs"."kind" NOT IN ('quick_scan', 'site_rank') OR "grid_configs"."schedule" = 'manual');