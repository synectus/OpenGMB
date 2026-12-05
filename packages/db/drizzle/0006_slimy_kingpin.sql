CREATE TABLE "account_break_emails" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"subject_id" uuid NOT NULL,
	"episode_at" timestamp with time zone NOT NULL,
	"status" text NOT NULL,
	"recipients" integer DEFAULT 0 NOT NULL,
	"recipients_failed" integer DEFAULT 0 NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sent_at" timestamp with time zone,
	"released_at" timestamp with time zone,
	CONSTRAINT "account_break_emails_episode_unique" UNIQUE("kind","subject_id","episode_at")
);
--> statement-breakpoint
ALTER TABLE "account_break_emails" ADD CONSTRAINT "account_break_emails_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "account_break_emails_org_idx" ON "account_break_emails" USING btree ("org_id","created_at");