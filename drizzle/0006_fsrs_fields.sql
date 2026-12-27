ALTER TABLE words ADD COLUMN stability REAL NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE words ADD COLUMN difficulty REAL NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE words ADD COLUMN lapses INTEGER NOT NULL DEFAULT 0;
