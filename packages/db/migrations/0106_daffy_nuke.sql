CREATE TABLE "defense_bucket" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"site_id" uuid NOT NULL,
	"node_id" uuid NOT NULL,
	"revision" uuid NOT NULL,
	"boot" text NOT NULL,
	"sequence" bigint NOT NULL,
	"shard" integer NOT NULL,
	"start" bigint NOT NULL,
	"fault" text NOT NULL,
	"counts" jsonb NOT NULL,
	"missing" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "defense_event" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"site_id" uuid NOT NULL,
	"cluster_id" uuid NOT NULL,
	"revision" uuid NOT NULL,
	"end" bigint NOT NULL,
	"dimension" text NOT NULL,
	"value" text NOT NULL,
	"reason" text NOT NULL,
	"decision" text NOT NULL,
	"contributions" jsonb NOT NULL,
	"expected" integer NOT NULL,
	"missing" integer NOT NULL,
	"threshold" integer NOT NULL,
	"expires" bigint NOT NULL,
	"cooldown" bigint NOT NULL,
	"revoked" boolean DEFAULT false NOT NULL,
	"applied" jsonb DEFAULT '[]'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "defense_policy" (
	"site_id" uuid PRIMARY KEY NOT NULL,
	"cluster_id" uuid NOT NULL,
	"revision" uuid NOT NULL,
	"settings" jsonb NOT NULL,
	"paused" boolean NOT NULL,
	"closed" bigint NOT NULL,
	"epoch" text NOT NULL,
	"since" bigint NOT NULL
);
--> statement-breakpoint
ALTER TABLE "defense_bucket" ADD CONSTRAINT "defense_bucket_site_id_site_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."site"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "defense_bucket" ADD CONSTRAINT "defense_bucket_node_id_node_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."node"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "defense_event" ADD CONSTRAINT "defense_event_site_id_site_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."site"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "defense_event" ADD CONSTRAINT "defense_event_cluster_id_cluster_id_fk" FOREIGN KEY ("cluster_id") REFERENCES "public"."cluster"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "defense_policy" ADD CONSTRAINT "defense_policy_site_id_site_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."site"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "defense_policy" ADD CONSTRAINT "defense_policy_cluster_id_cluster_id_fk" FOREIGN KEY ("cluster_id") REFERENCES "public"."cluster"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "defense_delivery" ON "defense_bucket" USING btree ("node_id","boot","sequence","shard");--> statement-breakpoint
CREATE UNIQUE INDEX "defense_slot" ON "defense_bucket" USING btree ("site_id","revision","start","node_id");--> statement-breakpoint
CREATE INDEX "defense_retention" ON "defense_bucket" USING btree ("start");--> statement-breakpoint
CREATE UNIQUE INDEX "defense_decision" ON "defense_event" USING btree ("site_id","revision","end","value");--> statement-breakpoint
CREATE INDEX "defense_expiry" ON "defense_event" USING btree ("cluster_id","expires");--> statement-breakpoint
CREATE INDEX "defense_event_time" ON "defense_event" USING btree ("end");