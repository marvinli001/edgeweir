CREATE TABLE "site_template" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"description" text NOT NULL,
	"archived" boolean DEFAULT false NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"creator" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "site_template_name_unique" UNIQUE("name")
);
--> statement-breakpoint
CREATE TABLE "site_template_item" (
	"run_id" uuid NOT NULL,
	"site_id" uuid NOT NULL,
	"target" jsonb NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"error" text,
	"undo" jsonb,
	"revision" bigint,
	"restored_revision" bigint,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "site_template_item_run_id_site_id_pk" PRIMARY KEY("run_id","site_id")
);
--> statement-breakpoint
CREATE TABLE "site_template_run" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner" text NOT NULL,
	"request_id" uuid NOT NULL,
	"digest" text NOT NULL,
	"source" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "site_template_version" (
	"template_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"snapshot" jsonb NOT NULL,
	"digest" text NOT NULL,
	"creator" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "site_template_version_template_id_version_pk" PRIMARY KEY("template_id","version")
);
--> statement-breakpoint
ALTER TABLE "site_template_item" ADD CONSTRAINT "site_template_item_run_id_site_template_run_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."site_template_run"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "site_template_version" ADD CONSTRAINT "site_template_version_template_id_site_template_id_fk" FOREIGN KEY ("template_id") REFERENCES "public"."site_template"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "site_template_request" ON "site_template_run" USING btree ("owner","request_id");