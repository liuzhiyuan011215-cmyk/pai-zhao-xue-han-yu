ALTER TABLE photos ADD COLUMN language TEXT NOT NULL DEFAULT 'ko' CHECK (language IN ('ko','en'));
--> statement-breakpoint
ALTER TABLE words ADD COLUMN language TEXT NOT NULL DEFAULT 'ko' CHECK (language IN ('ko','en'));
