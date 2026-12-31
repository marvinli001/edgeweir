CREATE TABLE "certificate_batch" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"site_id" uuid NOT NULL,
	"creator" text NOT NULL,
	"request_key" uuid NOT NULL,
	"digest" text NOT NULL,
	"revision" text NOT NULL,
	"grouping" text NOT NULL,
	"bind" boolean NOT NULL,
	"supervised" boolean NOT NULL,
	"previous" text[] NOT NULL,
	"replace_ids" text[] NOT NULL,
	"total" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "certificate_batch_item" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"batch_id" uuid NOT NULL,
	"certificate_id" uuid,
	"names" text[] NOT NULL,
	"lines" integer[] NOT NULL,
	"status" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"error" text DEFAULT '' NOT NULL,
	"retry_at" timestamp with time zone,
	"revision" integer,
	"confirmed" integer DEFAULT 0 NOT NULL,
	"targets" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "certificate_budget" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"keys" text[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "certificate" ADD COLUMN "order_envelope" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "certificate" ADD COLUMN "order_uncertain" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "certificate" ADD COLUMN "batch_item_id" uuid;--> statement-breakpoint
ALTER TABLE "certificate_batch_item" ADD CONSTRAINT "certificate_batch_item_batch_id_certificate_batch_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."certificate_batch"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "certificate_batch_key" ON "certificate_batch" USING btree ("creator","request_key");--> statement-breakpoint
CREATE INDEX "certificate_batch_queue" ON "certificate_batch_item" USING btree ("status","retry_at");--> statement-breakpoint
CREATE INDEX "certificate_batch_items" ON "certificate_batch_item" USING btree ("batch_id");--> statement-breakpoint
CREATE INDEX "certificate_budget_time" ON "certificate_budget" USING btree ("created_at");