CREATE TABLE "seo_domain_snapshots" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"domain" text NOT NULL,
	"country_iso" text NOT NULL,
	"language_code" text NOT NULL,
	"kind" text NOT NULL,
	"payload" jsonb NOT NULL,
	"provider_cost_usd" numeric(12, 6),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "seo_sites" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"location_id" uuid,
	"domain" text NOT NULL,
	"country_iso" text NOT NULL,
	"language_code" text NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "seo_runs" ADD COLUMN "site_id" uuid;--> statement-breakpoint
ALTER TABLE "seo_domain_snapshots" ADD CONSTRAINT "seo_domain_snapshots_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seo_domain_snapshots" ADD CONSTRAINT "seo_domain_snapshots_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seo_domain_snapshots" ADD CONSTRAINT "seo_domain_snapshots_run_id_seo_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."seo_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seo_sites" ADD CONSTRAINT "seo_sites_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seo_sites" ADD CONSTRAINT "seo_sites_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seo_sites" ADD CONSTRAINT "seo_sites_location_id_locations_id_fk" FOREIGN KEY ("location_id") REFERENCES "public"."locations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "seo_domain_snapshots_run_idx" ON "seo_domain_snapshots" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "seo_domain_snapshots_org_idx" ON "seo_domain_snapshots" USING btree ("org_id");--> statement-breakpoint
CREATE UNIQUE INDEX "seo_sites_ws_domain_unique" ON "seo_sites" USING btree ("workspace_id","domain");--> statement-breakpoint
CREATE INDEX "seo_sites_org_idx" ON "seo_sites" USING btree ("org_id");--> statement-breakpoint
ALTER TABLE "seo_runs" ADD CONSTRAINT "seo_runs_site_id_seo_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."seo_sites"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "seo_runs_site_idx" ON "seo_runs" USING btree ("site_id");