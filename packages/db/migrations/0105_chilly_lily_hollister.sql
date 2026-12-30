ALTER TABLE "node_config_status" ADD COLUMN "tier_probes" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "tier_latency" ADD COLUMN "samples" jsonb;--> statement-breakpoint
ALTER TABLE "tier_latency" ADD COLUMN "family" integer;--> statement-breakpoint
ALTER TABLE "tier_selection" ADD COLUMN "path_state" jsonb;