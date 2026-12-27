import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { asc, desc, eq, inArray, lte } from "drizzle-orm";
import { speechContracts } from "@space/privileged";
import * as schema from "./schema";

// SRS intervals in days by stage. New words are due immediately (first
// review right after learning), then 1 / 3 / 7 / 14 / 30 days.
const INTERVAL_DAYS = [1, 3, 7, 14, 30, 60];
const DAY_MS = 24 * 60 * 60 * 1000;

const wordOut = z.object({
  id: z.number(),
  photoId: z.number().nullable(),
  korean: z.string(),
  chinese: z.string(),
  romanization: z.string(),
  exampleKo: z.string(),
  exampleZh: z.string(),
  x: z.number().nullable(),
  y: z.number().nullable(),
  stage: z.number(),
  due: z.boolean(),
  nextReviewAt: z.string(),
  reviewCount: z.number(),
  createdAt: z.string(),
  photoUrl: z.string().nullable(),
  // How many photos this word is anchored on. >1 means the same object was
  // photographed again — still one word, one review schedule.
  photoCount: z.number(),
});

type WordRow = typeof schema.words.$inferSelect;
type AnchorRow = typeof schema.wordAnchors.$inferSelect;

// Word identity: the Korean form with all whitespace removed, NFC-normalized
// and lowercased, so 휴대폰 케이스 and 휴대폰케이스 are the same word.
function koreanKey(korean: string): string {
  return korean.normalize("NFC").trim().toLowerCase().replace(/\s+/g, "");
}

function toWordOut(
  row: WordRow,
  anchor: AnchorRow | null,
  photoUrl: string | null,
  photoCount: number,
  now: number,
) {
  return {
    id: row.id,
    photoId: anchor?.photoId ?? null,
    korean: row.korean,
    chinese: row.chinese,
    romanization: row.romanization,
    exampleKo: row.exampleKo,
    exampleZh: row.exampleZh,
    x: anchor?.x ?? null,
    y: anchor?.y ?? null,
    stage: row.stage,
    due: row.nextReviewAt.getTime() <= now,
    nextReviewAt: row.nextReviewAt.toISOString(),
    reviewCount: row.reviewCount,
    createdAt: row.createdAt.toISOString(),
    photoUrl,
    photoCount,
  };
}

// Anchor context for a set of words: each word's most recent anchor (the
// freshest real object to review against), how many photos it appears in,
// and blob URLs for the anchor photos.
async function anchorContext(ctx: Ctx, wordIds: number[]) {
  const db = ctx.db<typeof schema>();
  const latestByWord = new Map<number, AnchorRow>();
  const countByWord = new Map<number, number>();
  const urlByPhoto = new Map<number, string>();
  if (wordIds.length === 0) return { latestByWord, countByWord, urlByPhoto };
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
      urlByPhoto.set(p.id, await ctx.blobs.getUrl(p.blobKey));
    }
  }
  return { latestByWord, countByWord, urlByPhoto };
}

function wordOutWithAnchor(
  row: WordRow,
  ctxAnchors: Awaited<ReturnType<typeof anchorContext>>,
  now: number,
) {
  const anchor = ctxAnchors.latestByWord.get(row.id) ?? null;
  return toWordOut(
    row,
    anchor,
    anchor ? (ctxAnchors.urlByPhoto.get(anchor.photoId) ?? null) : null,
    ctxAnchors.countByWord.get(row.id) ?? 0,
    now,
  );
}

const identifiedItem = z.object({
  korean: z.string().min(1),
  chinese: z.string().min(1),
  romanization: z.string(),
  example_ko: z.string(),
  example_zh: z.string(),
  x: z.number().min(0).max(100),
  y: z.number().min(0).max(100),
});

export const Actions = {
  getHome: defineAction({
    description: "Returns photo list (newest first) plus word totals and due-review count for the home screen.",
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
      totalWords: z.number(),
      dueCount: z.number(),
      masteredCount: z.number(),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const now = Date.now();
      const photoRows = await db.select().from(schema.photos).orderBy(desc(schema.photos.id));
      const wordRows = await db.select().from(schema.words);
      const anchorRows = await db.select().from(schema.wordAnchors);
      const photos = await Promise.all(
        photoRows.map(async (p) => ({
          id: p.id,
          url: await ctx.blobs.getUrl(p.blobKey),
          width: p.width,
          height: p.height,
          wordCount: anchorRows.filter((a) => a.photoId === p.id).length,
          createdAt: p.createdAt.toISOString(),
        })),
      );
      return {
        photos,
        totalWords: wordRows.length,
        dueCount: wordRows.filter((w) => w.nextReviewAt.getTime() <= now).length,
        masteredCount: wordRows.filter((w) => w.stage >= 4).length,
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
              .select()
              .from(schema.wordAnchors)
              .where(inArray(schema.wordAnchors.wordId, wordIds))
          : [];
      const countByWord = new Map<number, number>();
      for (const a of allAnchors) {
        countByWord.set(a.wordId, (countByWord.get(a.wordId) ?? 0) + 1);
      }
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
          return row ? [toWordOut(row, a, url, countByWord.get(row.id) ?? 1, now)] : [];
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
      // what is already known so it prefers new objects, and the same map
      // guarantees no duplicate word row is ever inserted afterwards.
      const existingRows = await db.select().from(schema.words).orderBy(desc(schema.words.id));
      const existingByKey = new Map(existingRows.map((r) => [r.koreanKey, r]));
      const knownList = existingRows.slice(0, 500).map((r) => r.korean);
      let items: z.infer<typeof identifiedItem>[];
      try {
        const res = await ctx.inference.complete(
          [
            "这是一张学习者随手拍的生活照片。识别照片中清晰可见的实物，挑最值得学韩语的 4-8 个（优先日常用品、食物、场所设施；不要识别人脸和人物，不要识别纯背景如天空地面）。",
            "每个实物给出：韩语词（词典形，名词为主，带空格的短语也可以）、中文意思、罗马音拼写、一句自然的韩语例句（TOPIK 3-5 级难度，口语化、能直接在生活中用，例句里要用到这个词）、例句的中文翻译、实物中心在照片中的位置 x/y（百分比 0-100，x 从左、y 从上）。",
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
      const blobKey = `photos/${Date.now()}-${Math.random().toString(36).slice(2, 10)}.jpg`;
      const bytes = Uint8Array.from(atob(args.dataBase64), (c) => c.charCodeAt(0));
      await ctx.blobs.put(blobKey, bytes, { contentType: args.mimeType });
      const [photo] = await db
        .insert(schema.photos)
        .values({ blobKey, width: args.width, height: args.height })
        .returning();
      if (!photo) throw new Error("保存照片失败");
      const now = new Date();
      let newWordCount = 0;
      let knownWordCount = 0;
      const anchorValues: { wordId: number; photoId: number; x: number; y: number; createdAt: Date }[] =
        [];
      for (const it of items) {
        const key = koreanKey(it.korean);
        const existing = existingByKey.get(key);
        let wordId: number;
        if (existing) {
          // Already learned: keep the one word row and its review schedule,
          // just pin a label on this photo too.
          wordId = existing.id;
          knownWordCount += 1;
        } else {
          const [row] = await db
            .insert(schema.words)
            .values({
              korean: it.korean.trim(),
              koreanKey: key,
              chinese: it.chinese.trim(),
              romanization: it.romanization.trim(),
              exampleKo: it.example_ko.trim(),
              exampleZh: it.example_zh.trim(),
              stage: 0,
              nextReviewAt: now,
              createdAt: now,
            })
            .returning();
          if (!row) throw new Error("保存单词失败");
          wordId = row.id;
          existingByKey.set(key, row);
          newWordCount += 1;
        }
        anchorValues.push({
          wordId,
          photoId: photo.id,
          x: Math.min(96, Math.max(4, it.x)),
          y: Math.min(96, Math.max(4, it.y)),
          createdAt: now,
        });
      }
      await db.insert(schema.wordAnchors).values(anchorValues);
      ctx.invalidateQueries();
      return {
        ok: true,
        photoId: photo.id,
        wordCount: items.length,
        newWordCount,
        knownWordCount,
        error: null,
      };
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
              r.romanization.toLowerCase().includes(q),
          )
        : rows;
      const anchors = await anchorContext(ctx, filtered.map((r) => r.id));
      return {
        words: filtered.map((r) => wordOutWithAnchor(r, anchors, now)),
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
      const all = await db.select().from(schema.words).orderBy(asc(schema.words.nextReviewAt));
      const upcoming = all.find((w) => w.nextReviewAt.getTime() > now.getTime());
      const anchors = await anchorContext(ctx, due.map((r) => r.id));
      return {
        words: due.map((r) => wordOutWithAnchor(r, anchors, now.getTime())),
        nextDueAt: upcoming ? upcoming.nextReviewAt.toISOString() : null,
      };
    },
  }),

  gradeWord: defineAction({
    description: "Grades a reviewed word (forgot / fuzzy / known) and schedules its next spaced review.",
    request: z.object({
      wordId: z.number().int().positive(),
      grade: z.enum(["forgot", "fuzzy", "known"]),
    }),
    response: z.object({ ok: z.boolean(), nextReviewAt: z.string().nullable() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [row] = await db.select().from(schema.words).where(eq(schema.words.id, args.wordId));
      if (!row) return { ok: false, nextReviewAt: null };
      const now = Date.now();
      let stage = row.stage;
      let next: number;
      if (args.grade === "forgot") {
        stage = 0;
        next = now + 10 * 60 * 1000; // relearn in 10 minutes
      } else if (args.grade === "fuzzy") {
        next = now + (INTERVAL_DAYS[Math.min(stage, INTERVAL_DAYS.length - 1)] ?? 1) * DAY_MS;
      } else {
        stage = Math.min(stage + 1, INTERVAL_DAYS.length - 1);
        next = now + (INTERVAL_DAYS[stage] ?? 1) * DAY_MS;
      }
      await db
        .update(schema.words)
        .set({
          stage,
          nextReviewAt: new Date(next),
          lastReviewedAt: new Date(now),
          reviewCount: row.reviewCount + 1,
        })
        .where(eq(schema.words.id, args.wordId));
      ctx.invalidateQueries();
      return { ok: true, nextReviewAt: new Date(next).toISOString() };
    },
  }),

  addWord: defineAction({
    description:
      "Adds a Korean word manually (refusing duplicates already in the library); AI fills in romanization and an example sentence when not provided.",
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
      let exampleKo = "";
      let exampleZh = "";
      try {
        const res = await ctx.inference.complete(
          `韩语词「${args.korean}」${chinese ? `（中文意思：${chinese}）` : ""}。给出：中文意思、罗马音拼写、一句自然的韩语例句（TOPIK 3-5 级，口语化，用到这个词）、例句中文翻译。`,
          {
            schema: z.object({
              chinese: z.string(),
              romanization: z.string(),
              example_ko: z.string(),
              example_zh: z.string(),
            }),
            timeout_secs: 60,
          },
        );
        chinese = chinese || res.chinese;
        romanization = res.romanization;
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
          exampleKo,
          exampleZh,
          stage: 0,
          nextReviewAt: now,
          createdAt: now,
        })
        .returning();
      ctx.invalidateQueries();
      return { ok: true, wordId: row?.id ?? null, error: null };
    },
  }),

  updateWord: defineAction({
    description: "Corrects a word's Korean, Chinese meaning, romanization, or example sentence.",
    request: z.object({
      wordId: z.number().int().positive(),
      korean: z.string().trim().min(1).max(60),
      chinese: z.string().trim().min(1).max(100),
      romanization: z.string().trim().max(100),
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
      await db
        .update(schema.words)
        .set({
          korean: args.korean,
          koreanKey: key,
          chinese: args.chinese,
          romanization: args.romanization,
          exampleKo: args.exampleKo,
          exampleZh: args.exampleZh,
        })
        .where(eq(schema.words.id, args.wordId));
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
      await db.delete(schema.wordAnchors).where(eq(schema.wordAnchors.wordId, args.wordId));
      await db.delete(schema.words).where(eq(schema.words.id, args.wordId));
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
          await db.delete(schema.words).where(inArray(schema.words.id, orphanIds));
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
    request: z.object({ text: z.string().trim().min(1).max(200) }),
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
    privileged: [speechContracts.synthesizeKoreanSpeech],
    async handler(ctx, args) {
      const text = args.text.trim();
      // Cache key from content hash: same text always maps to same blob.
      // The muse-ko-v1 namespace pins the voice; bump it if the voice changes.
      let hash: string;
      try {
        const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
        hash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
      } catch {
        let h1 = 0x811c9dc5;
        let h2 = 5381;
        for (let i = 0; i < text.length; i++) {
          const c = text.charCodeAt(i);
          h1 = Math.imul(h1 ^ c, 0x01000193);
          h2 = Math.imul(h2, 33) ^ c;
        }
        hash = `${(h1 >>> 0).toString(16)}-${(h2 >>> 0).toString(16)}-${text.length}`;
      }
      const blobKey = `tts/muse-ko-v1/${hash}.mp3`;
      const cached = await ctx.blobs.head(blobKey).catch(() => null);
      if (cached) {
        return { ok: true, url: await ctx.blobs.getUrl(blobKey), dataBase64: null, error: null };
      }
      let dataBase64: string;
      try {
        ({ dataBase64 } = await ctx.executePrivileged(
          speechContracts.synthesizeKoreanSpeech,
          { text },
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
      const all = await db.select().from(schema.words);
      const due = all
        .filter((w) => w.nextReviewAt.getTime() <= now.getTime())
        .sort((a, b) => a.nextReviewAt.getTime() - b.nextReviewAt.getTime());
      return {
        dueCount: due.length,
        totalWords: all.length,
        dueWords: due.slice(0, 10).map((w) => w.korean),
      };
    },
  }),
} satisfies ActionsModule;
