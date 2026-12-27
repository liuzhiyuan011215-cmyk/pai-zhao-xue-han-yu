CREATE TABLE word_anchors (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  word_id INTEGER NOT NULL,
  photo_id INTEGER NOT NULL,
  x REAL NOT NULL,
  y REAL NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
INSERT INTO word_anchors (word_id, photo_id, x, y, created_at)
SELECT id, photo_id, COALESCE(x, 50), COALESCE(y, 50), created_at
FROM words
WHERE photo_id IS NOT NULL;
--> statement-breakpoint
ALTER TABLE words ADD COLUMN korean_key TEXT;
--> statement-breakpoint
UPDATE words
SET korean_key = lower(replace(replace(replace(replace(replace(korean, ' ', ''), char(9), ''), char(10), ''), char(13), ''), char(12288), ''));
--> statement-breakpoint
CREATE TEMP TABLE word_merge AS
SELECT
  korean_key,
  MIN(id) AS survivor_id,
  MAX(stage) AS stage,
  SUM(review_count) AS review_count,
  MAX(last_reviewed_at) AS last_reviewed_at,
  MIN(created_at) AS created_at,
  (
    SELECT w.next_review_at
    FROM words w
    WHERE w.korean_key = words.korean_key
    ORDER BY w.stage DESC, w.next_review_at ASC
    LIMIT 1
  ) AS next_review_at
FROM words
GROUP BY korean_key;
--> statement-breakpoint
UPDATE word_anchors
SET word_id = (
  SELECT m.survivor_id
  FROM word_merge m
  JOIN words w ON w.korean_key = m.korean_key
  WHERE w.id = word_anchors.word_id
);
--> statement-breakpoint
DELETE FROM word_anchors
WHERE id NOT IN (SELECT MIN(id) FROM word_anchors GROUP BY word_id, photo_id);
--> statement-breakpoint
UPDATE words
SET
  stage = (SELECT m.stage FROM word_merge m WHERE m.survivor_id = words.id),
  review_count = (SELECT m.review_count FROM word_merge m WHERE m.survivor_id = words.id),
  last_reviewed_at = (SELECT m.last_reviewed_at FROM word_merge m WHERE m.survivor_id = words.id),
  created_at = (SELECT m.created_at FROM word_merge m WHERE m.survivor_id = words.id),
  next_review_at = (SELECT m.next_review_at FROM word_merge m WHERE m.survivor_id = words.id)
WHERE id IN (SELECT survivor_id FROM word_merge);
--> statement-breakpoint
DELETE FROM words
WHERE id NOT IN (SELECT survivor_id FROM word_merge);
--> statement-breakpoint
DROP TABLE word_merge;
--> statement-breakpoint
CREATE TABLE words_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  korean TEXT NOT NULL,
  korean_key TEXT NOT NULL UNIQUE,
  chinese TEXT NOT NULL,
  romanization TEXT NOT NULL,
  example_ko TEXT NOT NULL,
  example_zh TEXT NOT NULL,
  stage INTEGER NOT NULL DEFAULT 0,
  next_review_at INTEGER NOT NULL,
  last_reviewed_at INTEGER,
  review_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
INSERT INTO words_new (id, korean, korean_key, chinese, romanization, example_ko, example_zh, stage, next_review_at, last_reviewed_at, review_count, created_at)
SELECT id, korean, korean_key, chinese, romanization, example_ko, example_zh, stage, next_review_at, last_reviewed_at, review_count, created_at
FROM words;
--> statement-breakpoint
DROP TABLE words;
--> statement-breakpoint
ALTER TABLE words_new RENAME TO words;
--> statement-breakpoint
CREATE UNIQUE INDEX word_anchors_word_photo_idx ON word_anchors (word_id, photo_id);
--> statement-breakpoint
CREATE INDEX word_anchors_photo_idx ON word_anchors (photo_id);
