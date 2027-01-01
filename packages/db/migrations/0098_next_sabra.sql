CREATE TABLE "site_diagnostic" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"site_id" uuid NOT NULL,
	"domain_id" uuid NOT NULL,
	"host" text NOT NULL,
	"mode" text NOT NULL,
	"state" text DEFAULT 'running' NOT NULL,
	"checks" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"plan" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "site_diagnostic" ADD CONSTRAINT "site_diagnostic_site_id_site_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."site"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "site_diagnostic" ADD CONSTRAINT "site_diagnostic_domain_id_site_domain_id_fk" FOREIGN KEY ("domain_id") REFERENCES "public"."site_domain"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "site_diagnostic_created_idx" ON "site_diagnostic" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "site_diagnostic_expires_idx" ON "site_diagnostic" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "site_diagnostic_site_idx" ON "site_diagnostic" USING btree ("site_id","host");