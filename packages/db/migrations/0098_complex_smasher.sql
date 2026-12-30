ALTER TABLE "cluster" ADD COLUMN "l4_relay_pool" jsonb;--> statement-breakpoint
ALTER TABLE "l4_app" ADD COLUMN "access" jsonb;--> statement-breakpoint
ALTER TABLE "l4_app" ADD COLUMN "bandwidth" jsonb;--> statement-breakpoint
ALTER TABLE "l4_app" ADD COLUMN "relay" jsonb;--> statement-breakpoint
ALTER TABLE "l4_minute_stats" ADD COLUMN "source_refused" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "l4_minute_stats" ADD COLUMN "list_refused" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "l4_minute_stats" ADD COLUMN "geo_refused" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "l4_minute_stats" ADD COLUMN "node_refused" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "l4_minute_stats" ADD COLUMN "ip_refused" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "l4_minute_stats" ADD COLUMN "capacity_refused" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "l4_minute_stats" ADD COLUMN "wait_ms" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "l4_minute_stats" ADD COLUMN "udp_drops" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "l4_minute_stats" ADD COLUMN "relay_failures" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "l4_minute_stats" ADD COLUMN "direct_fallbacks" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "l4_minute_stats" ADD COLUMN "relay_bytes" bigint DEFAULT 0 NOT NULL;