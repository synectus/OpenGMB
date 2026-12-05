CREATE TABLE "seo_keyword_lists" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"location_id" uuid,
	"name" text NOT NULL,
	"country_iso" text NOT NULL,
	"city_location_name" text,
	"language_code" text NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "seo_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"location_id" uuid,
	"list_id" uuid,
	"kind" text NOT NULL,
	"keyword" text,
	"country_iso" text NOT NULL,
	"city_location_name" text,
	"language_code" text NOT NULL,
	"target_name" text,
	"target_domain" text,
	"cache_key" text NOT NULL,
	"data_source" text NOT NULL,
	"byo" boolean DEFAULT false NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"estimate_charge_usd" numeric(12, 4) NOT NULL,
	"provider_estimate_usd" numeric(12, 6) NOT NULL,
	"provider_cost_usd" numeric(12, 6),
	"charged_usd" numeric(12, 4),
	"spend_id" uuid,
	"result" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"note" text,
	"error" text,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"completed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "seo_saved_keywords" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"list_id" uuid NOT NULL,
	"keyword" text NOT NULL,
	"metrics" jsonb,
	"metrics_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "seo_keyword_lists" ADD CONSTRAINT "seo_keyword_lists_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seo_keyword_lists" ADD CONSTRAINT "seo_keyword_lists_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seo_keyword_lists" ADD CONSTRAINT "seo_keyword_lists_location_id_locations_id_fk" FOREIGN KEY ("location_id") REFERENCES "public"."locations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seo_runs" ADD CONSTRAINT "seo_runs_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seo_runs" ADD CONSTRAINT "seo_runs_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seo_runs" ADD CONSTRAINT "seo_runs_location_id_locations_id_fk" FOREIGN KEY ("location_id") REFERENCES "public"."locations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seo_runs" ADD CONSTRAINT "seo_runs_list_id_seo_keyword_lists_id_fk" FOREIGN KEY ("list_id") REFERENCES "public"."seo_keyword_lists"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seo_saved_keywords" ADD CONSTRAINT "seo_saved_keywords_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seo_saved_keywords" ADD CONSTRAINT "seo_saved_keywords_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seo_saved_keywords" ADD CONSTRAINT "seo_saved_keywords_list_id_seo_keyword_lists_id_fk" FOREIGN KEY ("list_id") REFERENCES "public"."seo_keyword_lists"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "seo_kw_lists_ws_name_unique" ON "seo_keyword_lists" USING btree ("workspace_id",lower("name"));--> statement-breakpoint
CREATE INDEX "seo_kw_lists_org_idx" ON "seo_keyword_lists" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "seo_runs_ws_idx" ON "seo_runs" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "seo_runs_cache_idx" ON "seo_runs" USING btree ("cache_key","created_at");--> statement-breakpoint
CREATE INDEX "seo_runs_org_idx" ON "seo_runs" USING btree ("org_id","created_at");--> statement-breakpoint
CREATE INDEX "seo_runs_list_idx" ON "seo_runs" USING btree ("list_id");--> statement-breakpoint
CREATE UNIQUE INDEX "seo_saved_kw_list_kw_unique" ON "seo_saved_keywords" USING btree ("list_id","keyword");--> statement-breakpoint
CREATE INDEX "seo_saved_kw_org_idx" ON "seo_saved_keywords" USING btree ("org_id");