ALTER TABLE words ADD COLUMN pronunciation TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE words ADD COLUMN etymology TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE words ADD COLUMN collocations TEXT NOT NULL DEFAULT '';
