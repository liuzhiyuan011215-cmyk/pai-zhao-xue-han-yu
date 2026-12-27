import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { and, asc, desc, eq, inArray, lte, sql } from "drizzle-orm";
import { privilegedContracts } from "@space/privileged";
import { scheduleAllGrades, scheduleWord } from "./fsrs";
import * as schema from "./schema";

// Stage 5 corresponds to FSRS stability >= 30 days (mastered).
const MASTERED_STAGE = 5;
const languageSchema = z.enum(["ko", "en"]);
const languageInput = languageSchema.default("ko");
type Language = z.infer<typeof languageSchema>;

const nextIntervalsOut = z.object({
  forgot: z.string(),
  fuzzy: z.string(),
  known: z.string(),
  easy: z.string(),
});

const wordOut = z.object({
  language: languageSchema,
  id: z.number(),
  photoId: z.number().nullable(),
  korean: z.string(),
  chinese: z.string(),
  romanization: z.string(),
  pronunciation: z.string(),
  etymology: z.string(),
  collocations: z.string(),
  exampleKo: z.string(),
  exampleZh: z.string(),
  x: z.number().nullable(),
  y: z.number().nullable(),
  w: z.number().nullable(),
  h: z.number().nullable(),
  stage: z.number(),
  stability: z.number(),
  difficulty: z.number(),
  lapses: z.number(),
  nextIntervals: nextIntervalsOut,
  due: z.boolean(),
  nextReviewAt: z.string(),
  reviewCount: z.number(),
  createdAt: z.string(),
  photoUrl: z.string().nullable(),
  photoWidth: z.number().nullable(),
  photoHeight: z.number().nullable(),
  // Transparent PNG cutout sticker URL when generated via Muse's cutout model.
  stickerUrl: z.string().nullable(),
  // How many photos this word is anchored on. >1 means the same object was
  // photographed again — still one word, one review schedule.
  photoCount: z.number(),
});

type WordRow = typeof schema.words.$inferSelect;
type AnchorRow = typeof schema.wordAnchors.$inferSelect;
type PhotoMeta = { url: string; width: number; height: number };

function wordKey(text: string, language: Language): string {
  const normalized = text.normalize("NFC").trim().toLowerCase();
  // The space in "en: " cannot occur in legacy Korean keys. Keep English word boundaries.
  return language === "en" ? "en: " + normalized.replace(/\s+/g, " ") : normalized.replace(/\s+/g, "");
}

function formatCollocations(items: { ko: string; zh: string }[] | undefined): string {
  if (!items || items.length === 0) return "";
  return items
    .map((c) => ({
      ko: c.ko.replace(/[|\r\n]+/g, " ").trim(),
      zh: c.zh.replace(/[|\r\n]+/g, " ").trim(),
    }))
    .filter((c) => c.ko && c.zh)
    .slice(0, 2)
    .map((c) => `${c.ko}|${c.zh}`)
    .join("\n");
}

function cleanPronunciation(korean: string, pronunciation: string | undefined, language: Language): string {
  const p = (pronunciation ?? "").replace(/^\[|\]$/g, "").trim();
  if (language === "en" || !p) return p;
  // Skip redundant pronunciation identical to the written Korean form.
  return wordKey(p, language) === wordKey(korean, language) ? "" : p;
}

function toWordOut(
  row: WordRow,
  anchor: AnchorRow | null,
  photo: PhotoMeta | null,
  photoCount: number,
  now: number,
  stickerUrl: string | null = null,
) {
  const preview = scheduleAllGrades(row, now);
  return {
    id: row.id,
    language: row.language,
    photoId: anchor?.photoId ?? null,
    korean: row.korean,
    chinese: row.chinese,
    romanization: row.romanization,
    pronunciation: row.pronunciation,
    etymology: row.etymology,
    collocations: row.collocations,
    exampleKo: row.exampleKo,
    exampleZh: row.exampleZh,
    x: anchor?.x ?? null,
    y: anchor?.y ?? null,
    w: anchor?.w ?? null,
    h: anchor?.h ?? null,
    stage: row.stage,
    stability: row.stability,
    difficulty: row.difficulty,
    lapses: row.lapses,
    nextIntervals: {
      forgot: preview.forgot.label,
      fuzzy: preview.fuzzy.label,
      known: preview.known.label,
      easy: preview.easy.label,
    },
    due: row.nextReviewAt.getTime() <= now,
    nextReviewAt: row.nextReviewAt.toISOString(),
    reviewCount: row.reviewCount,
    createdAt: row.createdAt.toISOString(),
    photoUrl: photo?.url ?? null,
    photoWidth: photo?.width ?? null,
    photoHeight: photo?.height ?? null,
    stickerUrl,
    photoCount,
  };
}

async function stickerUrlsFor(ctx: Ctx, rows: WordRow[]): Promise<Map<number, string>> {
  const map = new Map<number, string>();
  const withSticker = rows.filter((r) => Boolean(r.stickerBlobKey));
  if (withSticker.length === 0) return map;
  await Promise.all(
    withSticker.map(async (r) => {
      const url = await ctx.blobs.getUrl(r.stickerBlobKey).catch(() => null);
      if (url) map.set(r.id, url);
    }),
  );
  return map;
}

// Anchor context for a set of words: each word's most recent anchor (the
// freshest real object to review against), how many photos it appears in,
// and blob URLs + dimensions for the anchor photos.
async function anchorContext(ctx: Ctx, wordIds: number[]) {
  const db = ctx.db<typeof schema>();
  const latestByWord = new Map<number, AnchorRow>();
  const countByWord = new Map<number, number>();
  const photoById = new Map<number, PhotoMeta>();
  if (wordIds.length === 0) return { latestByWord, countByWord, photoById };
  const anchors = await db
    .select()
    .from(schema.wordAnchors)
    .where(inArray(schema.wordAnchors.wordId, wordIds))
    .orderBy(asc(schema.wordAnchors.id));
  for (const a of anchors) {
    latestByWord.set(a.wordId, a); // ascending id: last write is the newest
    countByWord.set(a.wordId, (countByWord.get(a.wordId) ?? 0) + 1);
  }
  const photoIds = [...new Set([...latestByWord.values()].map((a) => a.photoId))];
  if (photoIds.length > 0) {
    const photoRows = await db
      .select()
      .from(schema.photos)
      .where(inArray(schema.photos.id, photoIds));
    for (const p of photoRows) {
      photoById.set(p.id, {
        url: await ctx.blobs.getUrl(p.blobKey),
        width: p.width,
        height: p.height,
      });
    }
  }
  return { latestByWord, countByWord, photoById };
}

function wordOutWithAnchor(
  row: WordRow,
  ctxAnchors: Awaited<ReturnType<typeof anchorContext>>,
  now: number,
  stickers?: Map<number, string>,
) {
  const anchor = ctxAnchors.latestByWord.get(row.id) ?? null;
  return toWordOut(
    row,
    anchor,
    anchor ? (ctxAnchors.photoById.get(anchor.photoId) ?? null) : null,
    ctxAnchors.countByWord.get(row.id) ?? 0,
    now,
    stickers?.get(row.id) ?? null,
  );
}

const collocationSchema = z.object({
  ko: z.string().max(74),
  zh: z.string().max(74),
});

const wordFieldsSchema = z.object({
  korean: z.string().trim().min(1).max(60),
  chinese: z.string().trim().min(1).max(100),
  romanization: z.string().max(100),
  pronunciation: z.string().max(100).default(""),
  etymology: z.string().max(160).default(""),
  collocations: z.array(collocationSchema).max(2).default([]),
  example_ko: z.string().max(300),
  example_zh: z.string().max(300),
});

const bounds = {
  x: z.number().min(0).max(100),
  y: z.number().min(0).max(100),
  w: z.number().min(5).max(100).optional(),
  h: z.number().min(5).max(100).optional(),
};
const identifiedItem = wordFieldsSchema.extend(bounds);

// Give the model English field names. Translate once at the existing storage boundary.
const englishFields = z.object({
  english: z.string().trim().min(1).max(60).regex(/[a-zA-Z]/),
  chinese: wordFieldsSchema.shape.chinese,
  pronunciation: z.string().trim().min(1).max(100),
  etymology: wordFieldsSchema.shape.etymology,
  collocations: z.array(z.object({ en: z.string().max(74).regex(/[a-zA-Z]/), zh: z.string().max(74) })).max(2).default([]),
  example_en: z.string().trim().min(1).max(300).regex(/[a-zA-Z]/),
  example_zh: z.string().trim().min(1).max(300),
});

function englishCard<T extends z.infer<typeof englishFields>>(item: T) {
  return {
    ...item, korean: item.english, romanization: "", example_ko: item.example_en,
    collocations: item.collocations.map(({ en, zh }) => ({ ko: en, zh })),
  };
}

const ENGLISH_FIELD_PROMPT = [
  "生成日常美式英语学习卡。只用英语和简体中文。",
  "- english：常用英语单词或短语，普通名词用小写单数，保留常用复数形式，不加冠词。",
  "- chinese：简明中文释义。pronunciation：美式英语国际音标 IPA，不加斜线或方括号。",
  "- etymology：用中文简述构词或用法，不确定时留空，不要编造词源。",
  "- collocations：1-2 个常用英语搭配，en 为英语，zh 为中文。",
  "- example_en：一句自然的生活口语，用到这个单词或短语的原形。example_zh：对应的中文翻译。",
].join("\n");

const WORD_FIELD_PROMPT = [
  "每个实物给出：",
  "- korean：韩语词（词典形，名词为主，带空格的短语也可以）",
  "- chinese：中文意思",
  "- romanization：罗马音拼写",
  "- pronunciation：仅在有连音/紧音化/鼻音化等实际音变时给韩文读音（如 책쌍、궁물，不带方括号），无音变留空字符串",
  "- etymology：汉字词给汉字拆解（如「冷(냉) 藏(장) 庫(고)」），外来词写「外来词 ← 英文原词」，固有词写「固有词」",
  "- collocations：1-2 个最常用的动宾或生活搭配（ko 为韩语短语、zh 为中文意思，如 충전기를 꽂다 / 插充电器）",
  "- example_ko / example_zh：一句自然的韩语例句（TOPIK 3-5 级难度，口语化、能直接在生活中用，例句里要用到这个词）和中文翻译",
].join("\n");

// Only immutable, unreferenced keys enter this retry list.
async function cleanBlobs(ctx: Ctx, keys: string[]) {
  const db = ctx.db<typeof schema>();
  const pending = await db.select().from(schema.blobCleanup).limit(16);
  const retry = new Set(pending.map((r) => r.blobKey));
  for (const key of keys) if (key) retry.add(key);
  await Promise.all([...retry].map(async (blobKey) => {
    try {
      await ctx.blobs.delete(blobKey);
      if (pending.some((r) => r.blobKey === blobKey)) {
        await db.delete(schema.blobCleanup).where(eq(schema.blobCleanup.blobKey, blobKey));
      }
    } catch {
      await db.insert(schema.blobCleanup).values({ blobKey }).onConflictDoNothing();
    }
  }));
}

const noAnchors = sql`NOT EXISTS (SELECT 1 FROM word_anchors WHERE word_id = words.id)`;

async function removeNewWords(ctx: Ctx, photoId: number, ids: number[]) {
  if (!ids.length) return false;
  const removed = await ctx.db<typeof schema>().delete(schema.words).where(and(
    inArray(schema.words.id, ids), eq(schema.words.originPhotoId, photoId),
    eq(schema.words.reviewCount, 0), noAnchors,
  )).returning({ key: schema.words.stickerBlobKey });
  await cleanBlobs(ctx, removed.map((r) => r.key));
  return removed.length > 0;
}

async function saveLabels(ctx: Ctx, photoId: number, language: Language, items: z.infer<typeof identifiedItem>[]) {
  const db = ctx.db<typeof schema>();
  const now = new Date();
  const added = await db.insert(schema.words).values(items.map((item) => ({
    originPhotoId: photoId,
    language,
    korean: item.korean.trim(),
    koreanKey: wordKey(item.korean, language),
    chinese: item.chinese.trim(),
    romanization: item.romanization.trim(),
    pronunciation: cleanPronunciation(item.korean, item.pronunciation, language),
    etymology: item.etymology.trim(),
    collocations: formatCollocations(item.collocations),
    exampleKo: item.example_ko.trim(),
    exampleZh: item.example_zh.trim(),
    stage: 0,
    nextReviewAt: now,
    createdAt: now,
  }))).onConflictDoNothing({ target: schema.words.koreanKey }).returning({ id: schema.words.id });
  try {
    // Resolve both parents inside the write. A missing parent aborts the entire NOT NULL batch.
    const anchors = await db.insert(schema.wordAnchors).values(items.map((item) => ({
      wordId: sql`(SELECT id FROM words WHERE korean_key = ${wordKey(item.korean, language)})`,
      photoId: sql`(SELECT id FROM photos WHERE id = ${photoId})`,
      x: Math.min(96, Math.max(4, item.x)),
      y: Math.min(96, Math.max(4, item.y)),
      w: item.w != null ? Math.min(100, Math.max(5, item.w)) : null,
      h: item.h != null ? Math.min(100, Math.max(5, item.h)) : null,
      createdAt: now,
    }))).onConflictDoUpdate({
      target: [schema.wordAnchors.wordId, schema.wordAnchors.photoId],
      set: { x: sql`excluded.x`, y: sql`excluded.y`, w: sql`excluded.w`, h: sql`excluded.h` },
    }).returning();
    return { anchors, added };
  } catch (err) {
    await removeNewWords(ctx, photoId, added.map((r) => r.id));
    throw err;
  }
}

const stickerInflight = new Map<string, Promise<{ ok: boolean; stickerUrl: string | null; error: string | null }>>();

// Keep the existing Korean word chunks on v2 and sentence clips on v1.
async function speechBlobKey(text: string, kind: "word" | "sentence", language: Language): Promise<string> {
  const hashInput = kind === "word" ? `word:${text}` : text;
  let hash: string;
  try {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(hashInput));
    hash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  } catch {
    let h1 = 0x811c9dc5;
    let h2 = 5381;
    for (let i = 0; i < hashInput.length; i++) {
      const c = hashInput.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 0x01000193);
      h2 = Math.imul(h2, 33) ^ c;
    }
    hash = `${(h1 >>> 0).toString(16)}-${(h2 >>> 0).toString(16)}-${hashInput.length}`;
  }
  if (language === "en") return `tts/muse-en-v1/${kind}/${hash}.mp3`;
  return kind === "word" ? `tts/muse-ko-v2/${hash}.mp3` : `tts/muse-ko-v1/${hash}.mp3`;
}

const speechInflight = new Map<string, Promise<{ dataBase64: string; stored: boolean }>>();

async function speechClip(ctx: Ctx, text: string, kind: "word" | "sentence", language: Language) {
  const key = await speechBlobKey(text, kind, language);
  if (await ctx.blobs.head(key).catch(() => null)) {
    const url = await ctx.blobs.getUrl(key).catch(() => null);
    if (url) return { url, dataBase64: null, cached: true };
  }
  // Share bytes, never a different request's signed URL.
  let task = speechInflight.get(key);
  if (!task) {
    task = (async () => {
      const { dataBase64 } = language === "en"
        ? await ctx.executePrivileged(privilegedContracts.synthesizeEnglishSpeech, { text })
        : await ctx.executePrivileged(privilegedContracts.synthesizeKoreanSpeech, { text, kind });
      const bytes = Uint8Array.from(atob(dataBase64), (c) => c.charCodeAt(0));
      if (!bytes.length) throw new Error("empty audio");
      try {
        await ctx.blobs.put(key, bytes, { contentType: "audio/mpeg" });
        return { dataBase64, stored: true };
      } catch {
        return { dataBase64, stored: false };
      }
    })().finally(() => speechInflight.delete(key));
    speechInflight.set(key, task);
  }
  const { dataBase64, stored } = await task;
  const url = stored ? await ctx.blobs.getUrl(key).catch(() => null) : null;
  return { url, dataBase64: url ? null : dataBase64, cached: false };
}

export const Actions = {
  getHome: defineAction({
    description:
      "Returns recent sticker words, photo list (newest first), word totals, and due-review count for the home screen.",
    request: z.object({ language: languageInput }),
    response: z.object({
      photos: z.array(
        z.object({
          id: z.number(),
          url: z.string(),
          width: z.number(),
          height: z.number(),
          wordCount: z.number(),
          createdAt: z.string(),
        }),
      ),
      recentWords: z.array(wordOut),
      duePreview: z.array(wordOut),
      totalWords: z.number(),
      dueCount: z.number(),
      masteredCount: z.number(),
      nextDueAt: z.string().nullable(),
    }),
    async handler(ctx, { language }) {
      const db = ctx.db<typeof schema>();
      const now = Date.now();
      const [photoRows, anchorCounts, [stats], recentRows, dueRows] = await Promise.all([
        db.select().from(schema.photos).where(eq(schema.photos.language, language)).orderBy(desc(schema.photos.id)),
        db
          .select({
            photoId: schema.wordAnchors.photoId,
            wordCount: sql<number>`count(*)`,
          })
          .from(schema.wordAnchors)
          .groupBy(schema.wordAnchors.photoId),
        db
          .select({
            totalWords: sql<number>`count(*)`,
            dueCount: sql<number>`COALESCE(SUM(CASE WHEN ${schema.words.nextReviewAt} <= ${now} THEN 1 ELSE 0 END), 0)`,
            nextDueAt: sql<number | null>`min(case when ${schema.words.nextReviewAt} > ${now} then ${schema.words.nextReviewAt} end)`,
            masteredCount: sql<number>`COALESCE(SUM(CASE WHEN ${schema.words.stage} >= ${MASTERED_STAGE} THEN 1 ELSE 0 END), 0)`,
          })
          .from(schema.words).where(eq(schema.words.language, language)),
        db.select().from(schema.words).where(eq(schema.words.language, language)).orderBy(desc(schema.words.id)).limit(60),
        db
          .select()
          .from(schema.words)
          .where(and(eq(schema.words.language, language), lte(schema.words.nextReviewAt, new Date(now))))
          .orderBy(asc(schema.words.nextReviewAt))
          .limit(4),
      ]);
      const countByPhoto = new Map(anchorCounts.map((r) => [r.photoId, Number(r.wordCount)]));
      const photos = await Promise.all(
        photoRows.map(async (p) => ({
          id: p.id,
          url: await ctx.blobs.getUrl(p.blobKey),
          width: p.width,
          height: p.height,
          wordCount: countByPhoto.get(p.id) ?? 0,
          createdAt: p.createdAt.toISOString(),
        })),
      );
      const previewRows = [...recentRows, ...dueRows];
      const previewIds = [...new Set(previewRows.map((r) => r.id))];
      const [anchors, stickers] = await Promise.all([
        anchorContext(ctx, previewIds),
        stickerUrlsFor(ctx, previewRows),
      ]);
      return {
        photos,
        recentWords: recentRows.map((r) => wordOutWithAnchor(r, anchors, now, stickers)),
        duePreview: dueRows.map((r) => wordOutWithAnchor(r, anchors, now, stickers)),
        totalWords: Number(stats?.totalWords ?? 0),
        dueCount: Number(stats?.dueCount ?? 0),
        masteredCount: Number(stats?.masteredCount ?? 0),
        nextDueAt: stats?.nextDueAt ? new Date(stats.nextDueAt).toISOString() : null,
      };
    },
  }),

  getPhoto: defineAction({
    description: "Returns one photo with its word labels and positions.",
    request: z.object({ photoId: z.number().int().positive() }),
    response: z.object({
      photo: z
        .object({
          id: z.number(),
          url: z.string(),
          width: z.number(),
          height: z.number(),
          createdAt: z.string(),
        })
        .nullable(),
      words: z.array(wordOut),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const now = Date.now();
      const [photo] = await db.select().from(schema.photos).where(eq(schema.photos.id, args.photoId));
      if (!photo) return { photo: null, words: [] };
      const url = await ctx.blobs.getUrl(photo.blobKey);
      const photoMeta: PhotoMeta = { url, width: photo.width, height: photo.height };
      const anchors = await db
        .select()
        .from(schema.wordAnchors)
        .where(eq(schema.wordAnchors.photoId, args.photoId))
        .orderBy(asc(schema.wordAnchors.id));
      const wordIds = anchors.map((a) => a.wordId);
      const rows =
        wordIds.length > 0
          ? await db.select().from(schema.words).where(inArray(schema.words.id, wordIds))
          : [];
      const rowById = new Map(rows.map((r) => [r.id, r]));
      const allAnchors =
        wordIds.length > 0
          ? await db
              .select({
                wordId: schema.wordAnchors.wordId,
                count: sql<number>`count(*)`,
              })
              .from(schema.wordAnchors)
              .where(inArray(schema.wordAnchors.wordId, wordIds))
              .groupBy(schema.wordAnchors.wordId)
          : [];
      const countByWord = new Map(allAnchors.map((a) => [a.wordId, Number(a.count)]));
      const stickers = await stickerUrlsFor(ctx, rows);
      return {
        photo: {
          id: photo.id,
          url,
          width: photo.width,
          height: photo.height,
          createdAt: photo.createdAt.toISOString(),
        },
        words: anchors.flatMap((a) => {
          const row = rowById.get(a.wordId);
          return row
            ? [toWordOut(row, a, photoMeta, countByWord.get(row.id) ?? 1, now, stickers.get(row.id) ?? null)]
            : [];
        }),
      };
    },
  }),

  analyzePhoto: defineAction({
    description:
      "Identifies objects in an uploaded photo and labels each with a word; words already in the library are not duplicated — the photo only gains a label anchor for them.",
    request: z.object({
      language: languageInput,
      uploadId: z.string().min(1).max(80),
      dataBase64: z.string().min(100).max(12_000_000),
      mimeType: z.string(),
      width: z.number().int().positive().max(10000),
      height: z.number().int().positive().max(10000),
    }),
    response: z.object({
      ok: z.boolean(),
      photoId: z.number().nullable(),
      wordCount: z.number(),
      newWordCount: z.number(),
      knownWordCount: z.number(),
      error: z.string().nullable(),
    }),
    async handler(ctx, args) {
      const fail = (error: string) => ({
        ok: false,
        photoId: null,
        wordCount: 0,
        newWordCount: 0,
        knownWordCount: 0,
        error,
      });
      if (args.mimeType !== "image/jpeg" && args.mimeType !== "image/png") {
        return fail("只支持 JPG / PNG 照片");
      }
      const db = ctx.db<typeof schema>();
      const { language } = args;
      const existingUpload = async () => {
        const [photo] = await db.select().from(schema.photos).where(eq(schema.photos.uploadId, args.uploadId));
        if (!photo) return null;
        if (photo.language !== language) return fail("照片的学习语言已确定，请重新选图");
        const rows = await db.select({ origin: schema.words.originPhotoId }).from(schema.wordAnchors)
          .innerJoin(schema.words, eq(schema.words.id, schema.wordAnchors.wordId))
          .where(eq(schema.wordAnchors.photoId, photo.id));
        if (!rows.length) return fail("照片还在保存或标签已移除，请稍后再试");
        const count = rows.filter((r) => r.origin === photo.id).length;
        return { ok: true, photoId: photo.id, wordCount: rows.length, newWordCount: count,
          knownWordCount: rows.length - count, error: null };
      };
      const saved = await existingUpload();
      if (saved) return saved;
      const knownList = (await db.select({ korean: schema.words.korean }).from(schema.words)
        .where(eq(schema.words.language, language)).orderBy(desc(schema.words.id)).limit(200)).map((r) => r.korean);
      let items: z.infer<typeof identifiedItem>[];
      try {
        const target = language === "en" ? "英语" : "韩语";
        const prompt = [
          `这是一张学习者随手拍的生活照片。识别照片中清晰可见的实物，挑最值得学${target}的 4-8 个（优先日常用品、食物、场所设施；不要识别人脸和人物，不要识别纯背景如天空地面）。`,
          language === "en" ? ENGLISH_FIELD_PROMPT : WORD_FIELD_PROMPT,
          "- x / y：实物中心在照片中的位置（百分比 0-100，x 从左、y 从上）。",
          "- w / h：实物大致占照片宽高的百分比（5-100），用来把它精准裁成单物贴纸卡。",
          `如果照片里有${target}招牌、菜单、包装文字，把上面的词也作为条目识别出来，位置标在文字处。`,
          knownList.length > 0
            ? `学习者的词库里已经有这些词：${knownList.join("、")}。优先挑照片里没学过的新物品；已学过的物品只有在画面里新物品不足、或它是画面主体时才选，不要为了凑数把学过的词再选一遍。`
            : "",
          "同一个词不要重复。位置要贴准实物，不要都堆在画面中央。",
        ]
          .filter(Boolean)
          .join("\n");
        const options = {
          images: [{ dataBase64: args.dataBase64, mimeType: args.mimeType }],
          timeout_secs: 120,
        };
        if (language === "en") {
          const res = await ctx.inference.complete(prompt, {
            ...options, schema: z.object({ items: z.array(englishFields.extend(bounds)).max(8) }),
          });
          items = res.items.map(englishCard);
        } else {
          const res = await ctx.inference.complete(prompt, {
            ...options, schema: z.object({ items: z.array(identifiedItem).max(8) }),
          });
          items = res.items;
        }
      } catch {
        return fail("识别失败，网络或服务暂时不可用，照片还在，点重试即可");
      }
      // Dedupe within the photo itself (same word spotted twice).
      const seenKeys = new Set<string>();
      items = items.filter((it) => {
        const key = wordKey(it.korean, language);
        if (!key || seenKeys.has(key)) return false;
        seenKeys.add(key);
        return true;
      });
      if (items.length === 0) {
        return fail("没识别出可学的物品，换一张物品更清楚的照片试试");
      }
      const ext = args.mimeType === "image/png" ? "png" : "jpg";
      const blobKey = `photos/${crypto.randomUUID()}.${ext}`;
      const bytes = Uint8Array.from(atob(args.dataBase64), (c) => c.charCodeAt(0));
      await ctx.blobs.put(blobKey, bytes, { contentType: args.mimeType });
      try {
        const [photo] = await db.insert(schema.photos)
          .values({ blobKey, language, uploadId: args.uploadId, width: args.width, height: args.height })
          .onConflictDoNothing({ target: schema.photos.uploadId }).returning();
        if (!photo) {
          await cleanBlobs(ctx, [blobKey]);
          return (await existingUpload()) ?? fail("照片正在保存，请稍后重试");
        }
        const { added } = await saveLabels(ctx, photo.id, language, items);
        ctx.invalidateQueries();
        return { ok: true, photoId: photo.id, wordCount: items.length,
          newWordCount: added.length, knownWordCount: items.length - added.length, error: null };
      } catch (err) {
        // An acknowledgement may be lost after the anchor batch commits.
        await db.delete(schema.photos).where(and(eq(schema.photos.blobKey, blobKey),
          sql`NOT EXISTS (SELECT 1 FROM word_anchors WHERE photo_id = photos.id)`));
        const [owner] = await db.select({ id: schema.photos.id }).from(schema.photos)
          .where(eq(schema.photos.blobKey, blobKey));
        if (!owner) await cleanBlobs(ctx, [blobKey]);
        throw err;
      }
    },
  }),

  pinWordAtPoint: defineAction({
    description:
      "Identifies a single object marked by the user on an existing photo and pins its word anchor there.",
    request: z.object({
      photoId: z.number().int().positive(),
      dataBase64: z.string().min(100),
      mimeType: z.string(),
      x: z.number().min(0).max(100),
      y: z.number().min(0).max(100),
    }),
    response: z.object({
      ok: z.boolean(),
      word: wordOut.nullable(),
      isNew: z.boolean(),
      error: z.string().nullable(),
    }),
    async handler(ctx, args) {
      const fail = (error: string) => ({ ok: false, word: null, isNew: false, error });
      if (args.mimeType !== "image/jpeg" && args.mimeType !== "image/png") {
        return fail("图片格式不支持");
      }
      const db = ctx.db<typeof schema>();
      const [photo] = await db.select().from(schema.photos).where(eq(schema.photos.id, args.photoId));
      if (!photo) return fail("照片不存在");

      const { language } = photo;
      let item: z.infer<typeof wordFieldsSchema> & { w?: number; h?: number };
      try {
        const prompt = [
          `照片上画了一个醒目的蓝色准星圆圈（大约在左起 ${Math.round(args.x)}%、上起 ${Math.round(args.y)}% 的位置）。请只识别圆圈中心指着的那个实物（或圆圈处的${language === "en" ? "英语" : "韩语"}文字），不要识别周围其他物体。`,
          language === "en" ? ENGLISH_FIELD_PROMPT : WORD_FIELD_PROMPT,
          "- w / h：该实物大致占照片宽高的百分比（5-100）。",
        ].join("\n");
        const size = { w: bounds.w, h: bounds.h };
        const options = {
          images: [{ dataBase64: args.dataBase64, mimeType: args.mimeType }],
          timeout_secs: 90,
        };
        item = language === "en"
          ? englishCard(await ctx.inference.complete(prompt, { ...options, schema: englishFields.extend(size) }))
          : await ctx.inference.complete(prompt, { ...options, schema: wordFieldsSchema.extend(size) });
      } catch {
        return fail("识别失败，换个更清楚的位置再点一次");
      }

      const key = wordKey(item.korean, language);
      if (!key) return fail("没看清这里是什么，再点一次试试");

      const [present] = await db.select({ id: schema.photos.id }).from(schema.photos)
        .where(eq(schema.photos.id, args.photoId));
      if (!present) return fail("照片已移除");
      const { anchors, added } = await saveLabels(ctx, args.photoId, language, [{ ...item, x: args.x, y: args.y }]);
      const anchor = anchors[0];
      if (!anchor) return fail("钉标签失败，请重试");
      const [row] = await db.select().from(schema.words).where(eq(schema.words.id, anchor.wordId));
      if (!row) return fail("词条已移除");
      const isNew = added.length > 0;
      const now = new Date();

      const [countRow] = await db
        .select({ count: sql<number>`count(*)` })
        .from(schema.wordAnchors)
        .where(eq(schema.wordAnchors.wordId, row.id));
      const [url, stickerUrl] = await Promise.all([
        ctx.blobs.getUrl(photo.blobKey),
        row.stickerBlobKey ? ctx.blobs.getUrl(row.stickerBlobKey).catch(() => null) : Promise.resolve(null),
      ]);
      ctx.invalidateQueries();
      return {
        ok: true,
        word: toWordOut(
          row,
          anchor,
          { url, width: photo.width, height: photo.height },
          Number(countRow?.count ?? 1),
          now.getTime(),
          stickerUrl,
        ),
        isNew,
        error: null,
      };
    },
  }),

  removeAnchor: defineAction({
    description:
      "Removes a word label from one photo; when discardIfNew is true (e.g. rejecting a freshly captured sticker), also removes the word if it was newly created by this photo, has zero reviews, and is not shared with any other photo.",
    request: z.object({
      photoId: z.number().int().positive(),
      wordId: z.number().int().positive(),
      discardIfNew: z.boolean().optional(),
    }),
    response: z.object({ ok: z.boolean(), wordDeleted: z.boolean().optional() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [removed] = await db.delete(schema.wordAnchors)
        .where(and(eq(schema.wordAnchors.photoId, args.photoId), eq(schema.wordAnchors.wordId, args.wordId)))
        .returning({ wordId: schema.wordAnchors.wordId });
      const wordDeleted = removed && args.discardIfNew
        ? await removeNewWords(ctx, args.photoId, [removed.wordId])
        : false;
      ctx.invalidateQueries();
      return { ok: true, wordDeleted };
    },
  }),

  ensureSticker: defineAction({
    description:
      "Generates (once, then cached in words.sticker_blob_key) the background-removed die-cut sticker PNG for a word from its anchored photo, using Muse's built-in image-edit model; the client supplies the photo bytes because blobs are write-only from actions.",
    request: z.object({
      wordId: z.number().int().positive(),
      photoId: z.number().int().positive(),
      dataBase64: z.string().min(100).max(12_000_000),
      mimeType: z.string(),
      force: z.boolean().default(false),
    }),
    response: z.object({
      ok: z.boolean(),
      stickerUrl: z.string().nullable(),
      error: z.string().nullable(),
    }),
    privileged: [privilegedContracts.cutOutSticker],
    async handler(ctx, args) {
      const fail = (error: string) => ({ ok: false, stickerUrl: null, error });
      if (args.mimeType !== "image/jpeg" && args.mimeType !== "image/png") {
        return fail("图片格式不支持");
      }
      const db = ctx.db<typeof schema>();
      const [word] = await db.select().from(schema.words).where(eq(schema.words.id, args.wordId));
      if (!word) return fail("这个词不存在了");
      if (word.stickerBlobKey && !args.force) {
        const existing = await ctx.blobs.getUrl(word.stickerBlobKey).catch(() => null);
        if (existing) return { ok: true, stickerUrl: existing, error: null };
        // Row points at a missing blob: fall through and regenerate.
      }
      const [anchor] = await db
        .select()
        .from(schema.wordAnchors)
        .where(and(eq(schema.wordAnchors.photoId, args.photoId), eq(schema.wordAnchors.wordId, args.wordId)));
      if (!anchor) return fail("这个词不在这张照片上");
      const oldKey = word.stickerBlobKey;
      const key = JSON.stringify([word.id, word.korean, word.chinese, oldKey, anchor.id, anchor.x, anchor.y]);
      const inflight = stickerInflight.get(key);
      if (inflight) return inflight;
      const mimeType = args.mimeType;
      const promise = (async () => {
        const blobKey = `stickers/word-${word.id}-${crypto.randomUUID()}.png`;
        let uploaded = false;
        let committed = false;
        try {
          const { dataBase64 } = await ctx.executePrivileged(privilegedContracts.cutOutSticker, {
            photoBase64: args.dataBase64, mimeType, korean: word.korean, chinese: word.chinese,
            x: anchor.x, y: anchor.y,
          });
          const bytes = Uint8Array.from(atob(dataBase64), (c) => c.charCodeAt(0));
          if (!bytes.length) return fail("贴纸抠图失败，稍后再试");
          await ctx.blobs.put(blobKey, bytes, { contentType: "image/png" });
          uploaded = true;
          let stickerUrl: string | null = null;
          for (let attempt = 0; attempt < 5 && !stickerUrl; attempt++) {
            if (attempt) await new Promise((r) => setTimeout(r, 200));
            stickerUrl = await ctx.blobs.getUrl(blobKey).catch(() => null);
          }
          if (!stickerUrl) return fail("贴纸读取失败，稍后再试");
          const [updated] = await db.update(schema.words).set({ stickerBlobKey: blobKey }).where(and(
            eq(schema.words.id, word.id), eq(schema.words.stickerBlobKey, oldKey),
            eq(schema.words.korean, word.korean), eq(schema.words.chinese, word.chinese),
            sql`EXISTS (SELECT 1 FROM word_anchors a JOIN photos p ON p.id = a.photo_id
              WHERE a.id = ${anchor.id} AND a.word_id = ${word.id} AND a.photo_id = ${args.photoId}
              AND a.x = ${anchor.x} AND a.y = ${anchor.y})`,
          )).returning({ id: schema.words.id });
          if (!updated) return fail("词条或照片已变化");
          committed = true;
          ctx.invalidateQueries();
          await cleanBlobs(ctx, [oldKey]);
          return { ok: true, stickerUrl, error: null };
        } catch {
          return fail("贴纸抠图失败，稍后再试");
        } finally {
          if (uploaded && !committed) {
            const [owner] = await db.select({ id: schema.words.id }).from(schema.words)
              .where(eq(schema.words.stickerBlobKey, blobKey));
            if (!owner) await cleanBlobs(ctx, [blobKey]);
          }
        }
      })();
      stickerInflight.set(key, promise);
      try {
        return await promise;
      } finally {
        stickerInflight.delete(key);
      }
    },
  }),

  listWords: defineAction({
    description: "Lists all saved words, optionally filtered by a search query, soonest review first.",
    request: z.object({ language: languageInput, query: z.string().max(100).default("") }),
    response: z.object({ words: z.array(wordOut) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const now = Date.now();
      const rows = await db.select().from(schema.words).where(eq(schema.words.language, args.language)).orderBy(asc(schema.words.nextReviewAt));
      const q = args.query.trim().toLowerCase();
      const filtered = q
        ? rows.filter(
            (r) =>
              r.korean.toLowerCase().includes(q) ||
              r.chinese.includes(q) ||
              r.pronunciation.toLowerCase().includes(q) ||
              r.romanization.toLowerCase().includes(q) ||
              r.etymology.toLowerCase().includes(q),
          )
        : rows;
      const [anchors, stickers] = await Promise.all([
        anchorContext(ctx, filtered.map((r) => r.id)),
        stickerUrlsFor(ctx, filtered),
      ]);
      return {
        words: filtered.map((r) => wordOutWithAnchor(r, anchors, now, stickers)),
      };
    },
  }),

  reviewQueue: defineAction({
    description: "Returns words due for spaced review now, oldest due first, with their photo anchors.",
    request: z.object({ language: languageInput }),
    response: z.object({ words: z.array(wordOut), nextDueAt: z.string().nullable() }),
    async handler(ctx, { language }) {
      const db = ctx.db<typeof schema>();
      const now = new Date();
      const due = await db
        .select()
        .from(schema.words)
        .where(and(eq(schema.words.language, language), lte(schema.words.nextReviewAt, now)))
        .orderBy(asc(schema.words.nextReviewAt));
      const [upcoming] = await db
        .select({ nextReviewAt: schema.words.nextReviewAt })
        .from(schema.words)
        .where(and(eq(schema.words.language, language), sql`${schema.words.nextReviewAt} > ${now.getTime()}`))
        .orderBy(asc(schema.words.nextReviewAt))
        .limit(1);
      const [anchors, stickers] = await Promise.all([
        anchorContext(ctx, due.map((r) => r.id)),
        stickerUrlsFor(ctx, due),
      ]);
      return {
        words: due.map((r) => wordOutWithAnchor(r, anchors, now.getTime(), stickers)),
        nextDueAt: upcoming ? upcoming.nextReviewAt.toISOString() : null,
      };
    },
  }),

  gradeWord: defineAction({
    description:
      "Grades a reviewed word using Anki's open-source FSRS-5 scheduler (forgot / fuzzy / known / easy) and schedules its next review.",
    request: z.object({
      wordId: z.number().int().positive(),
      grade: z.enum(["forgot", "fuzzy", "known", "easy"]),
      expectedReviewCount: z.number().int().nonnegative().optional(),
    }),
    response: z.object({
      ok: z.boolean(),
      nextReviewAt: z.string().nullable(),
      nextIntervals: nextIntervalsOut.nullable(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [row] = await db.select().from(schema.words).where(eq(schema.words.id, args.wordId));
      if (!row) return { ok: false, nextReviewAt: null, nextIntervals: null };
      if (args.expectedReviewCount != null && row.reviewCount !== args.expectedReviewCount) {
        return { ok: false, nextReviewAt: null, nextIntervals: null };
      }
      const now = Date.now();
      const next = scheduleWord(row, args.grade, now);
      const lastReviewedAt = new Date(now);
      const whereClause =
        args.expectedReviewCount != null
          ? and(eq(schema.words.id, args.wordId), eq(schema.words.reviewCount, args.expectedReviewCount))
          : eq(schema.words.id, args.wordId);
      const [saved] = await db
        .update(schema.words)
        .set({
          stage: next.stage,
          stability: next.stability,
          difficulty: next.difficulty,
          lapses: next.lapses,
          nextReviewAt: new Date(next.nextReviewAt),
          lastReviewedAt,
          reviewCount: row.reviewCount + 1,
        })
        .where(whereClause)
        .returning({ id: schema.words.id });
      if (!saved) return { ok: false, nextReviewAt: null, nextIntervals: null };
      const updatedPreview = scheduleAllGrades(
        {
          stability: next.stability,
          difficulty: next.difficulty,
          lapses: next.lapses,
          stage: next.stage,
          reviewCount: row.reviewCount + 1,
          lastReviewedAt,
        },
        now,
      );
      ctx.invalidateQueries();
      return {
        ok: true,
        nextReviewAt: new Date(next.nextReviewAt).toISOString(),
        nextIntervals: {
          forgot: updatedPreview.forgot.label,
          fuzzy: updatedPreview.fuzzy.label,
          known: updatedPreview.known.label,
          easy: updatedPreview.easy.label,
        },
      };
    },
  }),

  addWord: defineAction({
    description:
      "Adds a word manually (refusing duplicates already in the library); AI fills in pronunciation, etymology, collocations, and an example sentence.",
    request: z.object({
      language: languageInput,
      korean: z.string().trim().min(1).max(60),
      chinese: z.string().trim().max(100).default(""),
    }),
    response: z.object({ ok: z.boolean(), wordId: z.number().nullable(), error: z.string().nullable() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const { language } = args;
      const key = wordKey(args.korean, language);
      const [existing] = await db
        .select()
        .from(schema.words)
        .where(eq(schema.words.koreanKey, key));
      if (existing) {
        return {
          ok: false,
          wordId: existing.id,
          error: `「${existing.korean}」（${existing.chinese}）已经在词库里了，不用重复加`,
        };
      }
      let chinese = args.chinese;
      let romanization = "";
      let pronunciation = "";
      let etymology = "";
      let collocations = "";
      let exampleKo = "";
      let exampleZh = "";
      try {
        const prompt = [
          `${language === "en" ? "英语" : "韩语"}词「${args.korean}」${chinese ? `（中文意思：${chinese}）` : ""}。请补全以下信息：`,
          language === "en" ? ENGLISH_FIELD_PROMPT : WORD_FIELD_PROMPT,
        ].join("\n");
        const res = language === "en"
          ? englishCard(await ctx.inference.complete(prompt, { schema: englishFields, timeout_secs: 60 }))
          : await ctx.inference.complete(prompt, { schema: wordFieldsSchema.omit({ korean: true }), timeout_secs: 60 });
        chinese = chinese || res.chinese;
        romanization = res.romanization;
        pronunciation = cleanPronunciation(args.korean, res.pronunciation, language);
        etymology = res.etymology.trim();
        collocations = formatCollocations(res.collocations);
        exampleKo = res.example_ko;
        exampleZh = res.example_zh;
      } catch {
        if (!chinese) return { ok: false, wordId: null, error: "自动补全失败，把中文意思填上再试" };
      }
      const now = new Date();
      const [row] = await db
        .insert(schema.words)
        .values({
          korean: args.korean,
          koreanKey: key,
          language,
          chinese,
          romanization,
          pronunciation,
          etymology,
          collocations,
          exampleKo,
          exampleZh,
          stage: 0,
          nextReviewAt: now,
          createdAt: now,
        })
        .onConflictDoNothing({ target: schema.words.koreanKey })
        .returning();
      if (!row) {
        return { ok: false, wordId: null, error: `「${args.korean}」已经在词库里了` };
      }
      ctx.invalidateQueries();
      return { ok: true, wordId: row.id, error: null };
    },
  }),

  updateWord: defineAction({
    description: "Corrects a word's spelling, Chinese meaning, pronunciation, etymology, collocations, or example sentence.",
    request: z.object({
      wordId: z.number().int().positive(),
      korean: z.string().trim().min(1).max(60),
      chinese: z.string().trim().min(1).max(100),
      romanization: z.string().trim().max(100),
      pronunciation: z.string().trim().max(100).default(""),
      etymology: z.string().trim().max(160).default(""),
      collocations: z.string().trim().max(300).default(""),
      exampleKo: z.string().trim().max(300),
      exampleZh: z.string().trim().max(300),
    }),
    response: z.object({ ok: z.boolean(), error: z.string().nullable() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [current] = await db.select().from(schema.words).where(eq(schema.words.id, args.wordId));
      if (!current) return { ok: false, error: "词条已删除" };
      const key = wordKey(args.korean, current.language);
      const [clash] = await db
        .select()
        .from(schema.words)
        .where(eq(schema.words.koreanKey, key));
      if (clash && clash.id !== args.wordId) {
        return {
          ok: false,
          error: `词库里已经有「${clash.korean}」（${clash.chinese}），不能改成重复的词`,
        };
      }
      const identityChanged = current.koreanKey !== key || current.chinese !== args.chinese;
      const [updated] = await db
        .update(schema.words)
        .set({
          korean: args.korean,
          koreanKey: key,
          chinese: args.chinese,
          romanization: current.language === "en" ? "" : args.romanization,
          pronunciation: cleanPronunciation(args.korean, args.pronunciation, current.language),
          etymology: args.etymology,
          collocations: args.collocations,
          exampleKo: args.exampleKo,
          exampleZh: args.exampleZh,
          ...(identityChanged ? { stickerBlobKey: "" } : {}),
        })
        .where(and(eq(schema.words.id, args.wordId), eq(schema.words.koreanKey, current.koreanKey),
          eq(schema.words.chinese, current.chinese), eq(schema.words.stickerBlobKey, current.stickerBlobKey)))
        .returning({ id: schema.words.id });
      if (!updated) return { ok: false, error: "词条已变化，请重新保存" };
      if (identityChanged && current.stickerBlobKey) await cleanBlobs(ctx, [current.stickerBlobKey]);
      ctx.invalidateQueries();
      return { ok: true, error: null };
    },
  }),

  deleteWord: defineAction({
    description: "Deletes one saved word and its label anchors on every photo.",
    request: z.object({ wordId: z.number().int().positive() }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [word] = await db.delete(schema.words).where(eq(schema.words.id, args.wordId))
        .returning({ key: schema.words.stickerBlobKey });
      await db.delete(schema.wordAnchors).where(eq(schema.wordAnchors.wordId, args.wordId));
      await cleanBlobs(ctx, [word?.key ?? ""]);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  deletePhoto: defineAction({
    description:
      "Deletes a photo and its labels; words that also appear in other photos stay in the library, only unreviewed photo-created words without remaining anchors are removed.",
    request: z.object({ photoId: z.number().int().positive() }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      // Stop new pins before collecting the exact set of removed anchors.
      const [photo] = await db.delete(schema.photos).where(eq(schema.photos.id, args.photoId))
        .returning({ key: schema.photos.blobKey });
      const anchors = await db.delete(schema.wordAnchors).where(eq(schema.wordAnchors.photoId, args.photoId))
        .returning({ wordId: schema.wordAnchors.wordId });
      const removed = anchors.length ? await db.delete(schema.words).where(and(
        inArray(schema.words.id, anchors.map((a) => a.wordId)),
        sql`${schema.words.originPhotoId} IS NOT NULL`, eq(schema.words.reviewCount, 0), noAnchors,
      )).returning({ key: schema.words.stickerBlobKey }) : [];
      await cleanBlobs(ctx, [photo?.key ?? "", ...removed.map((w) => w.key)]);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  getSpeech: defineAction({
    description:
      "Returns Muse TTS audio in the chosen language, including for read-only viewers.",
    request: z.object({
      language: languageInput,
      text: z.string().trim().min(1).max(200),
      // Korean "word" items are read as a chunk (쇼핑백이에요) so loanwords
      // are not pronounced in English; sentences are read as-is.
      kind: z.enum(["word", "sentence"]).default("sentence"),
    }),
    response: z.object({
      ok: z.boolean(),
      url: z.string().nullable(),
      // Inline MP3 when the cache blob can't be written (e.g. a read-only
      // viewer the space was shared with): synthesis still happens on the
      // host serving this space, and playback never depends on the owner
      // having generated or cached the audio first.
      dataBase64: z.string().nullable(),
      error: z.string().nullable(),
    }),
    privileged: [privilegedContracts.synthesizeKoreanSpeech, privilegedContracts.synthesizeEnglishSpeech],
    async handler(ctx, args) {
      try {
        const { url, dataBase64 } = await speechClip(ctx, args.text.trim(), args.kind, args.language);
        return { ok: true, url, dataBase64, error: null };
      } catch {
        return { ok: false, url: null, dataBase64: null, error: "发音合成失败，检查网络后重试" };
      }
    },
  }),

  warmSpeechCache: defineAction({
    description:
      "Pre-generates pronunciation audio for every word in the selected library that lacks a cached clip, so taps play instantly instead of waiting on live synthesis.",
    request: z.object({ language: languageInput }),
    response: z.object({
      ok: z.boolean(),
      warmed: z.number(),
      skipped: z.number(),
      failed: z.number(),
    }),
    privileged: [privilegedContracts.synthesizeKoreanSpeech, privilegedContracts.synthesizeEnglishSpeech],
    async handler(ctx, { language }) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select({ korean: schema.words.korean }).from(schema.words).where(eq(schema.words.language, language));
      let warmed = 0;
      let skipped = 0;
      let failed = 0;
      let index = 0;
      // Small parallel pool: synthesis takes ~2-3s per word, and warming
      // the whole library serially would leave early taps waiting.
      const worker = async () => {
        while (index < rows.length) {
          const row = rows[index++];
          if (!row) break;
          const text = row.korean.trim();
          if (!text) continue;
          try {
            const clip = await speechClip(ctx, text, "word", language);
            if (clip.cached) skipped += 1;
            else if (clip.url) warmed += 1;
            else failed += 1;
          } catch {
            failed += 1;
          }
        }
      };
      await Promise.all([worker(), worker(), worker(), worker()]);
      return { ok: failed === 0, warmed, skipped, failed };
    },
  }),

  getReviewStats: defineAction({
    description: "Returns due-review count and the due words, for the daily review reminder.",
    request: z.object({ language: languageInput }),
    response: z.object({
      dueCount: z.number(),
      totalWords: z.number(),
      dueWords: z.array(z.string()),
    }),
    async handler(ctx, { language }) {
      const db = ctx.db<typeof schema>();
      const now = new Date();
      const [due, [total]] = await Promise.all([
        db
          .select({ korean: schema.words.korean })
          .from(schema.words)
          .where(and(eq(schema.words.language, language), lte(schema.words.nextReviewAt, now)))
          .orderBy(asc(schema.words.nextReviewAt)),
        db.select({ count: sql<number>`count(*)` }).from(schema.words).where(eq(schema.words.language, language)),
      ]);
      return {
        dueCount: due.length,
        totalWords: Number(total?.count ?? 0),
        dueWords: due.slice(0, 10).map((w) => w.korean),
      };
    },
  }),
} satisfies ActionsModule;
