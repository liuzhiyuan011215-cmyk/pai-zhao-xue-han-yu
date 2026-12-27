DROP TABLE entry_details;
--> statement-breakpoint
DROP TABLE entries;
--> statement-breakpoint
CREATE TABLE photos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  blob_key TEXT NOT NULL,
  width INTEGER NOT NULL,
  height INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE words (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  photo_id INTEGER,
  korean TEXT NOT NULL,
  chinese TEXT NOT NULL,
  romanization TEXT NOT NULL,
  example_ko TEXT NOT NULL,
  example_zh TEXT NOT NULL,
  x REAL,
  y REAL,
  stage INTEGER NOT NULL DEFAULT 0,
  next_review_at INTEGER NOT NULL,
  last_reviewed_at INTEGER,
  review_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
