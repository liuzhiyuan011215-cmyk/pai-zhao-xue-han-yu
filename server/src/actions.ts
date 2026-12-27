import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { and, asc, desc, eq, inArray, lte, sql } from "drizzle-orm";
import { privilegedContracts } from "@space/privileged";
import { scheduleAllGrades, scheduleWord } from "./fsrs";
import * as schema from "./schema";

// Stage 5 corresponds to FSRS stability >= 30 days (mastered).
const MASTERED_STAGE = 5;

const nextIntervalsOut = z.object({
  forgot: z.string(),
  fuzzy: z.string(),
  known: z.string(),
  easy: z.string(),
});

const wordOut = z.object({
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

// Word identity: the Korean form with all whitespace removed, NFC-normalized
// and lowercased, so 휴대폰 케이스 and 휴대폰케이스 are the same word.
function koreanKey(korean: string): string {
  return korean.normalize("NFC").trim().toLowerCase().replace(/\s+/g, "");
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

function cleanPronunciation(korean: string, pronunciation: string | undefined): string {
  const p = (pronunciation ?? "").replace(/^\[|\]$/g, "").trim();
  if (!p) return "";
  // Skip redundant pronunciation identical to the written Korean form.
  return koreanKey(p) === koreanKey(korean) ? "" : p;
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

const identifiedItem = wordFieldsSchema.extend({
  x: z.number().min(0).max(100),
  y: z.number().min(0).max(100),
  w: z.number().min(5).max(100).optional(),
  h: z.number().min(5).max(100).optional(),
});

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

async function findOrCreateWord(
  ctx: Ctx,
  item: z.infer<typeof wordFieldsSchema>,
  existingByKey: Map<string, WordRow>,
  now: Date,
  originPhotoId: number | null = null,
): Promise<{ row: WordRow; isNew: boolean }> {
  const db = ctx.db<typeof schema>();
  const key = koreanKey(item.korean);
  const cached = existingByKey.get(key);
  if (cached) return { row: cached, isNew: false };

  const [inserted] = await db
    .insert(schema.words)
    .values({
      originPhotoId,
      korean: item.korean.trim(),
      koreanKey: key,
      chinese: item.chinese.trim(),
      romanization: item.romanization.trim(),
      pronunciation: cleanPronunciation(item.korean, item.pronunciation),
      etymology: item.etymology.trim(),
      collocations: formatCollocations(item.collocations),
      exampleKo: item.example_ko.trim(),
      exampleZh: item.example_zh.trim(),
      stage: 0,
      nextReviewAt: now,
      createdAt: now,
    })
    .onConflictDoNothing({ target: schema.words.koreanKey })
    .returning();

  if (inserted) {
    existingByKey.set(key, inserted);
    return { row: inserted, isNew: true };
  }

  const [existing] = await db.select().from(schema.words).where(eq(schema.words.koreanKey, key));
  if (!existing) throw new Error("保存单词失败");
  existingByKey.set(key, existing);
  return { row: existing, isNew: false };
}

// Speech cache key from content hash: same text+kind always maps to the
// same blob. Word audio lives in muse-ko-v2: v1 word clips pronounced
// isolated loanwords in English (쇼핑백 → "shopping bag") and must never
// be served again. Sentence clips were fine and keep their v1 cache, so
// examples stay instant.
// Concurrent ensureSticker calls for the same word (e.g. phone + desktop
// opening together, both running the one-time mug repair) share one
// cutout instead of racing blob writes/deletes against each other.
const stickerInflight = new Map<number, Promise<{ ok: boolean; stickerUrl: string | null; error: string | null }>>();

async function speechBlobKey(text: string, kind: "word" | "sentence"): Promise<string> {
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
  return kind === "word" ? `tts/muse-ko-v2/${hash}.mp3` : `tts/muse-ko-v1/${hash}.mp3`;
}

export const Actions = {
  getHome: defineAction({
    description:
      "Returns recent sticker words, photo list (newest first), word totals, and due-review count for the home screen.",
    request: z.object({}),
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
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const now = Date.now();
      const [photoRows, anchorCounts, [stats], recentRows, dueRows] = await Promise.all([
        db.select().from(schema.photos).orderBy(desc(schema.photos.id)),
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
            masteredCount: sql<number>`COALESCE(SUM(CASE WHEN ${schema.words.stage} >= ${MASTERED_STAGE} THEN 1 ELSE 0 END), 0)`,
          })
          .from(schema.words),
        db.select().from(schema.words).orderBy(desc(schema.words.id)).limit(60),
        db
          .select()
          .from(schema.words)
          .where(lte(schema.words.nextReviewAt, new Date(now)))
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
      };
    },
  }),

  getPhoto: defineAction({
    description: "Returns one photo with its Korean word labels and positions.",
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
      "Identifies objects in an uploaded photo and labels each with a Korean word; words already in the library are not duplicated — the photo only gains a label anchor for them.",
    request: z.object({
      dataBase64: z.string().min(100),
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
      // Existing library, loaded before identification: the model is told
      // recent words so it prefers new objects, and the full map guarantees
      // no duplicate word row is ever inserted afterwards.
      const existingRows = await db.select().from(schema.words).orderBy(desc(schema.words.id));
      const existingByKey = new Map(existingRows.map((r) => [r.koreanKey, r]));
      const knownList = existingRows.slice(0, 200).map((r) => r.korean);
      let items: z.infer<typeof identifiedItem>[];
      try {
        const res = await ctx.inference.complete(
          [
            "这是一张学习者随手拍的生活照片。识别照片中清晰可见的实物，挑最值得学韩语的 4-8 个（优先日常用品、食物、场所设施；不要识别人脸和人物，不要识别纯背景如天空地面）。",
            WORD_FIELD_PROMPT,
            "- x / y：实物中心在照片中的位置（百分比 0-100，x 从左、y 从上）。",
            "- w / h：实物大致占照片宽高的百分比（5-100），用来把它精准裁成单物贴纸卡。",
            "如果照片里有韩语招牌、菜单、包装文字，把上面的词也作为条目识别出来，位置标在文字处。",
            knownList.length > 0
              ? `学习者的词库里已经有这些词：${knownList.join("、")}。优先挑照片里没学过的新物品；已学过的物品只有在画面里新物品不足、或它是画面主体时才选，不要为了凑数把学过的词再选一遍。`
              : "",
            "同一个词不要重复。位置要贴准实物，不要都堆在画面中央。",
          ]
            .filter(Boolean)
            .join("\n"),
          {
            schema: z.object({ items: z.array(identifiedItem).max(8) }),
            images: [{ dataBase64: args.dataBase64, mimeType: args.mimeType }],
            timeout_secs: 120,
          },
        );
        items = res.items;
      } catch {
        return fail("识别失败，网络或服务暂时不可用，照片还在，点重试即可");
      }
      // Dedupe within the photo itself (same word spotted twice).
      const seenKeys = new Set<string>();
      items = items.filter((it) => {
        const key = koreanKey(it.korean);
        if (!key || seenKeys.has(key)) return false;
        seenKeys.add(key);
        return true;
      });
      if (items.length === 0) {
        return fail("没识别出可学的物品，换一张物品更清楚的照片试试");
      }
      const ext = args.mimeType === "image/png" ? "png" : "jpg";
      const blobKey = `photos/${Date.now()}-${Math.random().toString(36).slice(2, 10)}.${ext}`;
      const bytes = Uint8Array.from(atob(args.dataBase64), (c) => c.charCodeAt(0));
      await ctx.blobs.put(blobKey, bytes, { contentType: args.mimeType });
      let photoIdSaved: number | null = null;
      try {
        const [photo] = await db
          .insert(schema.photos)
          .values({ blobKey, width: args.width, height: args.height })
          .returning();
        if (!photo) throw new Error("保存照片失败");
        photoIdSaved = photo.id;
        const now = new Date();
        let newWordCount = 0;
        let knownWordCount = 0;
        const anchorValues: {
          wordId: number;
          photoId: number;
          x: number;
          y: number;
          w: number | null;
          h: number | null;
          createdAt: Date;
        }[] = [];
        for (const it of items) {
          const { row, isNew } = await findOrCreateWord(ctx, it, existingByKey, now, photo.id);
          if (isNew) newWordCount += 1;
          else knownWordCount += 1;
          anchorValues.push({
            wordId: row.id,
            photoId: photo.id,
            x: Math.min(96, Math.max(4, it.x)),
            y: Math.min(96, Math.max(4, it.y)),
            w: it.w != null ? Math.min(100, Math.max(5, it.w)) : null,
            h: it.h != null ? Math.min(100, Math.max(5, it.h)) : null,
            createdAt: now,
          });
        }
        await db.insert(schema.wordAnchors).values(anchorValues).onConflictDoNothing();
        ctx.invalidateQueries();
        return {
          ok: true,
          photoId: photo.id,
          wordCount: items.length,
          newWordCount,
          knownWordCount,
          error: null,
        };
      } catch (err) {
        if (photoIdSaved == null) {
          await ctx.blobs.delete(blobKey).catch(() => undefined);
        }
        throw err;
      }
    },
  }),

  pinWordAtPoint: defineAction({
    description:
      "Identifies a single object marked by the user on an existing photo and pins its Korean word anchor there.",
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

      let item: z.infer<typeof wordFieldsSchema> & { w?: number; h?: number };
      try {
        item = await ctx.inference.complete(
          [
            `照片上画了一个醒目的蓝色准星圆圈（大约在左起 ${Math.round(args.x)}%、上起 ${Math.round(args.y)}% 的位置）。请只识别圆圈中心指着的那个实物（或圆圈处的韩语文字），不要识别周围其他物体。`,
            WORD_FIELD_PROMPT,
            "- w / h：该实物大致占照片宽高的百分比（5-100）。",
          ].join("\n"),
          {
            schema: wordFieldsSchema.extend({
              w: z.number().min(5).max(100).optional(),
              h: z.number().min(5).max(100).optional(),
            }),
            images: [{ dataBase64: args.dataBase64, mimeType: args.mimeType }],
            timeout_secs: 90,
          },
        );
      } catch {
        return fail("识别失败，换个更清楚的位置再点一次");
      }

      const key = koreanKey(item.korean);
      if (!key) return fail("没看清这里是什么，再点一次试试");

      const existingRows = await db.select().from(schema.words).where(eq(schema.words.koreanKey, key));
      const existingByKey = new Map(existingRows.map((r) => [r.koreanKey, r]));
      const now = new Date();
      const { row, isNew } = await findOrCreateWord(ctx, item, existingByKey, now, args.photoId);

      const cx = Math.min(96, Math.max(4, args.x));
      const cy = Math.min(96, Math.max(4, args.y));
      const cw = item.w != null ? Math.min(100, Math.max(5, item.w)) : null;
      const ch = item.h != null ? Math.min(100, Math.max(5, item.h)) : null;
      const [existingAnchor] = await db
        .select()
        .from(schema.wordAnchors)
        .where(and(eq(schema.wordAnchors.photoId, args.photoId), eq(schema.wordAnchors.wordId, row.id)));

      let anchor: AnchorRow;
      if (existingAnchor) {
        const [updated] = await db
          .update(schema.wordAnchors)
          .set({ x: cx, y: cy, w: cw, h: ch })
          .where(eq(schema.wordAnchors.id, existingAnchor.id))
          .returning();
        anchor = updated ?? { ...existingAnchor, x: cx, y: cy, w: cw, h: ch };
      } else {
        const [inserted] = await db
          .insert(schema.wordAnchors)
          .values({ wordId: row.id, photoId: args.photoId, x: cx, y: cy, w: cw, h: ch, createdAt: now })
          .returning();
        if (!inserted) return fail("钉标签失败，请重试");
        anchor = inserted;
      }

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
      await db
        .delete(schema.wordAnchors)
        .where(and(eq(schema.wordAnchors.photoId, args.photoId), eq(schema.wordAnchors.wordId, args.wordId)));
      let wordDeleted = false;
      if (args.discardIfNew) {
        const [word] = await db.select().from(schema.words).where(eq(schema.words.id, args.wordId));
        if (word && word.originPhotoId === args.photoId && word.reviewCount === 0) {
          const [other] = await db
            .select({ id: schema.wordAnchors.id })
            .from(schema.wordAnchors)
            .where(eq(schema.wordAnchors.wordId, args.wordId))
            .limit(1);
          if (!other) {
            await db.delete(schema.words).where(eq(schema.words.id, args.wordId));
            if (word.stickerBlobKey) {
              await ctx.blobs.delete(word.stickerBlobKey).catch(() => undefined);
            }
            wordDeleted = true;
          }
        }
      }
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
      const inflight = stickerInflight.get(args.wordId);
      if (inflight) return inflight;
      const promise = (async () => {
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
      let dataBase64: string;
      try {
        ({ dataBase64 } = await ctx.executePrivileged(privilegedContracts.cutOutSticker, {
          photoBase64: args.dataBase64,
          mimeType: args.mimeType,
          korean: word.korean,
          chinese: word.chinese,
          x: anchor.x,
          y: anchor.y,
        }));
      } catch {
        return fail("贴纸抠图失败，稍后再试");
      }
      const bytes = Uint8Array.from(atob(dataBase64), (c) => c.charCodeAt(0));
      if (bytes.length === 0) return fail("贴纸抠图失败，稍后再试");
      const blobKey = `stickers/word-${word.id}-${Date.now()}.png`;
      // Fail soft: a read-only viewer (or a transient blob error) must not
      // turn this background backfill into a 500; the crop badge stays and
      // a later session retries.
      try {
        await ctx.blobs.put(blobKey, bytes, { contentType: "image/png" });
        let stickerUrl: string | null = null;
        for (let attempt = 0; attempt < 5 && !stickerUrl; attempt++) {
          stickerUrl = await ctx.blobs.getUrl(blobKey).catch(() => null);
          if (!stickerUrl) await new Promise((r) => setTimeout(r, 200));
        }
        if (!stickerUrl) return fail("贴纸抠图失败，稍后再试");
        const oldKey = word.stickerBlobKey;
        await db
          .update(schema.words)
          .set({ stickerBlobKey: blobKey })
          .where(eq(schema.words.id, word.id));
        if (oldKey && oldKey !== blobKey) {
          await ctx.blobs.delete(oldKey).catch(() => undefined);
        }
        ctx.invalidateQueries();
        return { ok: true, stickerUrl, error: null };
      } catch {
        return fail("贴纸抠图失败，稍后再试");
      }
      })();
      stickerInflight.set(args.wordId, promise);
      try {
        return await promise;
      } finally {
        stickerInflight.delete(args.wordId);
      }
    },
  }),

  listWords: defineAction({
    description: "Lists all saved Korean words, optionally filtered by a search query, soonest review first.",
    request: z.object({ query: z.string().max(100).default("") }),
    response: z.object({ words: z.array(wordOut) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const now = Date.now();
      const rows = await db.select().from(schema.words).orderBy(asc(schema.words.nextReviewAt));
      const q = args.query.trim().toLowerCase();
      const filtered = q
        ? rows.filter(
            (r) =>
              r.korean.toLowerCase().includes(q) ||
              r.chinese.includes(q) ||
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
    request: z.object({}),
    response: z.object({ words: z.array(wordOut), nextDueAt: z.string().nullable() }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const now = new Date();
      const due = await db
        .select()
        .from(schema.words)
        .where(lte(schema.words.nextReviewAt, now))
        .orderBy(asc(schema.words.nextReviewAt));
      const [upcoming] = await db
        .select({ nextReviewAt: schema.words.nextReviewAt })
        .from(schema.words)
        .where(sql`${schema.words.nextReviewAt} > ${now.getTime()}`)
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
      "Adds a Korean word manually (refusing duplicates already in the library); AI fills in pronunciation, etymology, collocations, and an example sentence.",
    request: z.object({
      korean: z.string().trim().min(1).max(60),
      chinese: z.string().trim().max(100).default(""),
    }),
    response: z.object({ ok: z.boolean(), wordId: z.number().nullable(), error: z.string().nullable() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const key = koreanKey(args.korean);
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
        const res = await ctx.inference.complete(
          [
            `韩语词「${args.korean}」${chinese ? `（中文意思：${chinese}）` : ""}。请补全以下信息：`,
            WORD_FIELD_PROMPT,
          ].join("\n"),
          {
            schema: z.object({
              chinese: z.string(),
              romanization: z.string(),
              pronunciation: z.string().default(""),
              etymology: z.string().default(""),
              collocations: z.array(collocationSchema).max(2).default([]),
              example_ko: z.string(),
              example_zh: z.string(),
            }),
            timeout_secs: 60,
          },
        );
        chinese = chinese || res.chinese;
        romanization = res.romanization;
        pronunciation = cleanPronunciation(args.korean, res.pronunciation);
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
    description: "Corrects a word's Korean, Chinese meaning, pronunciation, etymology, collocations, or example sentence.",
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
      const key = koreanKey(args.korean);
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
      const [current] = await db.select().from(schema.words).where(eq(schema.words.id, args.wordId));
      if (!current) return { ok: false, error: "词条已删除" };
      const identityChanged = current.koreanKey !== key || current.chinese !== args.chinese;
      await db
        .update(schema.words)
        .set({
          korean: args.korean,
          koreanKey: key,
          chinese: args.chinese,
          romanization: args.romanization,
          pronunciation: cleanPronunciation(args.korean, args.pronunciation),
          etymology: args.etymology,
          collocations: args.collocations,
          exampleKo: args.exampleKo,
          exampleZh: args.exampleZh,
          ...(identityChanged ? { stickerBlobKey: "" } : {}),
        })
        .where(eq(schema.words.id, args.wordId));
      if (identityChanged && current.stickerBlobKey) {
        await ctx.blobs.delete(current.stickerBlobKey).catch(() => undefined);
      }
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
      const [word] = await db.select().from(schema.words).where(eq(schema.words.id, args.wordId));
      await db.delete(schema.wordAnchors).where(eq(schema.wordAnchors.wordId, args.wordId));
      await db.delete(schema.words).where(eq(schema.words.id, args.wordId));
      if (word?.stickerBlobKey) {
        await ctx.blobs.delete(word.stickerBlobKey).catch(() => undefined);
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  deletePhoto: defineAction({
    description:
      "Deletes a photo and its labels; words that also appear in other photos stay in the library, words only on this photo are removed with it.",
    request: z.object({ photoId: z.number().int().positive() }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [photo] = await db.select().from(schema.photos).where(eq(schema.photos.id, args.photoId));
      const anchors = await db
        .select()
        .from(schema.wordAnchors)
        .where(eq(schema.wordAnchors.photoId, args.photoId));
      await db.delete(schema.wordAnchors).where(eq(schema.wordAnchors.photoId, args.photoId));
      // Words left with no anchor anywhere came only from this photo.
      const candidateIds = [...new Set(anchors.map((a) => a.wordId))];
      if (candidateIds.length > 0) {
        const remaining = await db
          .select()
          .from(schema.wordAnchors)
          .where(inArray(schema.wordAnchors.wordId, candidateIds));
        const stillAnchored = new Set(remaining.map((a) => a.wordId));
        const orphanIds = candidateIds.filter((id) => !stillAnchored.has(id));
        if (orphanIds.length > 0) {
          // Only delete words that originated from a photo (NULL protects manual & pre-0008 legacy words).
          const orphanWords = await db
            .select({
              id: schema.words.id,
              originPhotoId: schema.words.originPhotoId,
              stickerBlobKey: schema.words.stickerBlobKey,
            })
            .from(schema.words)
            .where(inArray(schema.words.id, orphanIds));
          const removable = orphanWords.filter((w) => w.originPhotoId != null);
          if (removable.length > 0) {
            await db.delete(schema.words).where(inArray(schema.words.id, removable.map((w) => w.id)));
            await Promise.all(
              removable
                .filter((w) => Boolean(w.stickerBlobKey))
                .map((w) => ctx.blobs.delete(w.stickerBlobKey).catch(() => undefined)),
            );
          }
        }
      }
      await db.delete(schema.photos).where(eq(schema.photos.id, args.photoId));
      if (photo) await ctx.blobs.delete(photo.blobKey).catch(() => undefined);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  getSpeech: defineAction({
    description:
      "Returns Korean text read aloud by Muse's own TTS voice, synthesized server-side for whoever opens the space, so playback works on phones without a Korean system voice and for read-only viewers too.",
    request: z.object({
      text: z.string().trim().min(1).max(200),
      // "word" items are read as a Korean chunk (쇼핑백이에요) so loanwords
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
    privileged: [privilegedContracts.synthesizeKoreanSpeech],
    async handler(ctx, args) {
      const text = args.text.trim();
      const kind = args.kind;
      const blobKey = await speechBlobKey(text, kind);
      const cached = await ctx.blobs.head(blobKey).catch(() => null);
      if (cached) {
        const url = await ctx.blobs.getUrl(blobKey).catch(() => null);
        if (url) return { ok: true, url, dataBase64: null, error: null };
        // Fall through and re-synthesize inline rather than 500.
      }
      let dataBase64: string;
      try {
        ({ dataBase64 } = await ctx.executePrivileged(
          privilegedContracts.synthesizeKoreanSpeech,
          { text, kind },
        ));
      } catch {
        return { ok: false, url: null, dataBase64: null, error: "发音合成失败，检查网络后重试" };
      }
      const bytes = Uint8Array.from(atob(dataBase64), (c) => c.charCodeAt(0));
      if (bytes.length === 0) {
        return { ok: false, url: null, dataBase64: null, error: "发音合成失败，稍后再点一次" };
      }
      // Cache best-effort. A read-only viewer can't write blobs; that must
      // not silence pronunciation, so fall back to inline audio.
      try {
        await ctx.blobs.put(blobKey, bytes, { contentType: "audio/mpeg" });
        return { ok: true, url: await ctx.blobs.getUrl(blobKey), dataBase64: null, error: null };
      } catch {
        return { ok: true, url: null, dataBase64, error: null };
      }
    },
  }),

  warmSpeechCache: defineAction({
    description:
      "Pre-generates Korean pronunciation audio for every word in the library that lacks a cached clip, so taps play instantly instead of waiting on live synthesis.",
    request: z.object({}),
    response: z.object({
      ok: z.boolean(),
      warmed: z.number(),
      skipped: z.number(),
      failed: z.number(),
    }),
    privileged: [privilegedContracts.synthesizeKoreanSpeech],
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select({ korean: schema.words.korean }).from(schema.words);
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
            const blobKey = await speechBlobKey(text, "word");
            if (await ctx.blobs.head(blobKey).catch(() => null)) {
              skipped += 1;
              continue;
            }
            const { dataBase64 } = await ctx.executePrivileged(
              privilegedContracts.synthesizeKoreanSpeech,
              { text, kind: "word" as const },
            );
            const bytes = Uint8Array.from(atob(dataBase64), (c) => c.charCodeAt(0));
            if (bytes.length === 0) throw new Error("empty audio");
            await ctx.blobs.put(blobKey, bytes, { contentType: "audio/mpeg" });
            warmed += 1;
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
    description: "Returns due-review count and the due Korean words, for the daily review reminder.",
    request: z.object({}),
    response: z.object({
      dueCount: z.number(),
      totalWords: z.number(),
      dueWords: z.array(z.string()),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const now = new Date();
      const [due, [total]] = await Promise.all([
        db
          .select({ korean: schema.words.korean })
          .from(schema.words)
          .where(lte(schema.words.nextReviewAt, now))
          .orderBy(asc(schema.words.nextReviewAt)),
        db.select({ count: sql<number>`count(*)` }).from(schema.words),
      ]);
      return {
        dueCount: due.length,
        totalWords: Number(total?.count ?? 0),
        dueWords: due.slice(0, 10).map((w) => w.korean),
      };
    },
  }),
} satisfies ActionsModule;
