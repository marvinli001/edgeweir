CREATE TABLE "key_network_policy" (
	"kind" text NOT NULL,
	"key_id" text NOT NULL,
	"revision" integer NOT NULL,
	"mode" text NOT NULL,
	"cidrs" text[] NOT NULL,
	"last_denied_at" timestamp with time zone,
	"last_unknown_at" timestamp with time zone,
	CONSTRAINT "key_network_policy_kind_key_id_revision_pk" PRIMARY KEY("kind","key_id","revision")
);
--> statement-breakpoint
CREATE UNIQUE INDEX "key_network_policy_current" ON "key_network_policy" USING btree ("kind","key_id");