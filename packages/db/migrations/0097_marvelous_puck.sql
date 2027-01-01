CREATE TABLE "cache_guard" (
	"site_id" uuid NOT NULL,
	"extension_id" text NOT NULL,
	"header" text NOT NULL,
	"member" text NOT NULL,
	"generation" text NOT NULL,
	"activation" text DEFAULT '' NOT NULL,
	CONSTRAINT "cache_guard_site_id_extension_id_pk" PRIMARY KEY("site_id","extension_id")
);
--> statement-breakpoint
ALTER TABLE "cache_guard" ADD CONSTRAINT "cache_guard_site_id_site_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."site"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "cache_guard_marker" ON "cache_guard" USING btree ("site_id","header","member");