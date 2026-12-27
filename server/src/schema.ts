import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const photos = sqliteTable("photos", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  language: text("language", { enum: ["ko", "en"] }).notNull().default("ko"),
  blobKey: text("blob_key").notNull(),
  uploadId: text("upload_id").unique(),
  width: integer("width").notNull(),
  height: integer("height").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// One row per word per language. Keep the original column names for both languages
// so existing cards, anchors, sticker keys and review history stay in place.
export const words = sqliteTable("words", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  // Photo that originally created this word; NULL for manual and pre-0008 words (never auto-deleted with a photo).
  originPhotoId: integer("origin_photo_id"),
  language: text("language", { enum: ["ko", "en"] }).notNull().default("ko"),
  korean: text("korean").notNull(),
  koreanKey: text("korean_key").notNull().unique(),
  chinese: text("chinese").notNull(),
  romanization: text("romanization").notNull(),
  // Korean sound changes (책상 → 책쌍) or English IPA.
  pronunciation: text("pronunciation").notNull().default(""),
  // Hanja breakdown or origin (e.g. 冷(냉) 藏(장) 庫(고) / 固有词 / 外来词 ← monitor).
  etymology: text("etymology").notNull().default(""),
  // Newline-separated "target|zh" high-frequency collocations.
  collocations: text("collocations").notNull().default(""),
  exampleKo: text("example_ko").notNull(),
  exampleZh: text("example_zh").notNull(),
  // Optional transparent PNG cutout sticker blob key (populated by Muse cutout model).
  stickerBlobKey: text("sticker_blob_key").notNull().default(""),
  // Derived mastery tier 0..5 from FSRS stability (stage 5 = stability >= 30d).
  stage: integer("stage").notNull().default(0),
  // FSRS-5 memory state: stability (days until 90% retrievability), difficulty (1..10), lapses.
  stability: real("stability").notNull().default(0),
  difficulty: real("difficulty").notNull().default(0),
  lapses: integer("lapses").notNull().default(0),
  nextReviewAt: integer("next_review_at", { mode: "timestamp_ms" }).notNull(),
  lastReviewedAt: integer("last_reviewed_at", { mode: "timestamp_ms" }),
  reviewCount: integer("review_count").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const blobCleanup = sqliteTable("blob_cleanup", {
  blobKey: text("blob_key").primaryKey(),
});

// Where a word's label sits on one photo. A word seen in three photos has
// three anchors but still one word row and one review schedule. Manually
// added words have no anchors.
export const wordAnchors = sqliteTable("word_anchors", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  wordId: integer("word_id").notNull(),
  photoId: integer("photo_id").notNull(),
  x: real("x").notNull(),
  y: real("y").notNull(),
  // Optional bounding box width/height (% of photo, 0-100) for tight sticker crops.
  w: real("w"),
  h: real("h"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});
