CREATE TABLE "status_samples" (
	"slot_start" timestamp with time zone PRIMARY KEY NOT NULL,
	"web" smallint,
	"worker" smallint,
	"database" smallint,
	"google_ok" integer DEFAULT 0 NOT NULL,
	"google_failed" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
