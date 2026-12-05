CREATE TABLE "om1_auto_reply_turned_off" (
	"workspace_id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"auto_approve_min_stars" smallint NOT NULL,
	"enabled_by" text,
	"enabled_at" timestamp with time zone,
	"turned_off_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "om1_auto_reply_turned_off" ADD CONSTRAINT "om1_auto_reply_turned_off_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "om1_auto_reply_turned_off" ADD CONSTRAINT "om1_auto_reply_turned_off_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
-- OM1: approving a reply now posts it to Google, so "approve automatically but a person publishes" no
-- longer exists. A workspace that had a star rule with auto_publish off chose exactly that; keeping the
-- rule would post replies with nobody's click. Record who loses what (the audit log is a signed hash chain
-- that SQL must not write to), tell the owners and admins in the app, then switch the rule off.
INSERT INTO "om1_auto_reply_turned_off" ("workspace_id", "org_id", "auto_approve_min_stars", "enabled_by", "enabled_at")
SELECT "workspace_id", "org_id", "auto_approve_min_stars", "auto_approve_enabled_by", "auto_approve_enabled_at"
  FROM "workspace_reply_settings"
 WHERE "auto_approve_min_stars" IS NOT NULL AND "auto_publish" = false;
--> statement-breakpoint
INSERT INTO "notifications" ("org_id", "user_id", "kind", "title", "link", "source_type", "source_id")
SELECT DISTINCT t."org_id", m."user_id", 'workspace.auto_replies_off',
       'Automatic replies were switched off for ' || w."name" || ' because approving now posts. Turn them on again in Reply settings if you want replies posted automatically.',
       '/settings/workspace?ws=' || t."workspace_id"::text, 'om1_auto_reply_off', t."workspace_id"::text
  FROM "om1_auto_reply_turned_off" t
  JOIN "workspaces" w ON w."id" = t."workspace_id"
  JOIN "memberships" m ON m."org_id" = t."org_id" AND m."role" IN ('owner', 'admin')
ON CONFLICT DO NOTHING;
--> statement-breakpoint
UPDATE "workspace_reply_settings"
   SET "auto_approve_min_stars" = NULL,
       "auto_approve_enabled_by" = NULL,
       "auto_approve_enabled_at" = NULL
 WHERE "auto_approve_min_stars" IS NOT NULL AND "auto_publish" = false;
