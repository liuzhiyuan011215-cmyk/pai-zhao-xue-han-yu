# Muse Photo Vocab (Muse 拍照背单词)

<p align="center">
  <a href="./README.md">简体中文</a> · <a href="./README.ko.md">한국어</a> · <b>English</b>
</p>

> Learn Korean or English from photos in a Muse Space. Tap the gear on the home screen and choose 韩语 (Korean) or 英语 (English) under 学习语言. The interface and translations stay in Chinese.

The device remembers your selection and starts in Korean by default. Korean cards include sound changes, Hanja, romanization and TOPIK 3–5 examples. English cards include American IPA, usage notes, common phrases and everyday examples.

Each language has its own photos, vocabulary, FSRS-5 reviews and Anki TSV exports. Repeat captures add photo labels to existing words. Retries and new pins keep the original photo language. Both modes support tap-to-speak stickers, playback from a word to the next punctuation mark and recorded shadowing.

## How Sticker Cutouts Work (Important)

Home wall stickers are **not** raw segmentation masks from the original photo; they use a **"model re-render + chroma-key"** pipeline:

1. Muse's built-in image editing model (`cutOutSticker` in `server/src/privileged.ts`) receives the original photo, bilingual object name, and anchor coordinates, then re-renders the isolated object onto a flat solid magenta (`#FF00FF`) backdrop (or green `#00FF00` for pink/purple objects), since the model does not output an alpha channel directly.
2. `server/src/sticker-image.ts` runs border flood-fill keying plus enclosed-hole seeding (e.g., mug handle cutouts), edge feathering & color despilling, trimming/resizing, and pure-JS transparent PNG encoding.
3. Results are cached in `ctx.blobs` and saved to `words.sticker_blob_key`; the frontend adds a crisp white die-cut outline around the transparent silhouette via CSS.

Clearly visible objects match the original closely, while heavily occluded or low-detail objects (like an egg) may be cleanly reconstructed by the model.

## Project Structure

- `client/src/App.tsx` — Complete React 19 UI (CapWords-style frameless date-grouped sticker wall, white-bordered die-cut stickers, mini sticker filmstrip, lyrics-style highlighted examples, tap-to-pin on photos, shadowing recorder, automatic background sticker backfill queue)
- `client/src/learning.ts` — English and Korean sentence tokenization, punctuation-bounded playback slicing, 200-char TTS chunking, and particle/copula (`이에요`/`예요`/`입니다`) target highlighting
- `client/src/components/liquid-glass/` — Liquid Glass UI components (WebGL2 real-time refraction)
- `client/src/theme.css` — Design tokens (warm journal light / charcoal dark themes, sticker outlines, warm orange highlights, scan & boing animations)
- `server/src/actions.ts` — All server actions (photo identification, tap-to-pin, anchor removal, vocabulary library, FSRS review, TTS caching, `ensureSticker` generation & caching)
- `server/src/fsrs.ts` — Zero-dependency Anki open-source FSRS-5 scheduler (official 19 weights, 90% target retention, 4-grade dynamic interval previews)
- `server/src/schema.ts` — Drizzle SQLite schema (`photos` / `words` / `word_anchors` / `blob_cleanup`)
- `server/src/privileged.ts` — Privileged capabilities (Korean and English TTS synthesis & single-object sticker re-rendering via Muse built-in CLIs)
- `server/src/sticker-image.ts` — Pure-JS magenta/green chroma-keying, enclosed-hole removal, edge despilling, and transparent PNG encoder
- `drizzle/` — SQL migrations (`0003` deduplication, `0004` pronunciation/etymology/collocations, `0005` anchor bounding boxes, `0006` FSRS fields, `0007` sticker blob keys, `0008` `origin_photo_id` ownership, `0009` upload deduplication & blob cleanup retry table, `0010` learning language)
- `DATA-PLAN.md` — Data architecture and design decision log
- `space.json` / `package.json` — Muse artifact metadata and dependencies

## Runtime Notes

This repository is a **Muse platform TypeScript Space artifact**, not a standalone deployable web app:

- The client calls server actions via `@hatch/space-sdk/client`.
- The server depends on host-injected `ctx.db` (SQLite/Drizzle), `ctx.blobs`, `ctx.inference` (vision), and privileged TTS / image-editing CLIs. It cannot be run directly via `bun run` outside the Muse runtime — keep these interfaces intact when modifying code.
- Sync changes back to your Muse Space to run native platform build, audit, and deployment.

## Syncing to Muse

Back up the SQLite database and blobs first, and verify migration history on a copy. Sync client and server together. Historical migrations `0001`–`0008`, journal timestamps, and Korean copula TTS phrasing (`쇼핑백이에요`, etc.) remain unchanged.

- Apply `0010_learning_language` after mainline `0009`. Apply any missing earlier migrations in order. Existing words and photos default to Korean. Keep the Space slug and regenerate the privileged contracts in Muse.
- Verify the default `en-US` voice on the host. For English, pass `{"language":"en"}` to `getReviewStats` and `warmSpeechCache`. Both default to Korean.
- Retrying a failed photo upload reuses its `uploadId` to prevent duplicate photo rows.
- Deleting a photo preserves manually added words, legacy words without `origin_photo_id`, reviewed words, and words still anchored on other photos.
- Korean word audio keeps the `muse-ko-v2` cache namespace with 4-way prefetch, Cache Storage persistence, and a 40-item in-memory LRU cap. Use `warmSpeechCache` to pre-generate audio for the selected library.
- Only for two legacy edge-case DB states (an early `0008` with timestamp `1798379000000`, or a DB stuck on `0001`), prepare an offline migration directory from a standalone SQLite snapshot using `node tools/legacy-migrations.mjs <export.sqlite> <out-dir>` (requires Node 24.4+; never point directly at live `app.db`).

### Verification

With the project's Drizzle and Zod dependencies installed, run the automated unit & migration suite:

```sh
node --test tests/*.test.mjs
```

Official builds, platform audits, and iOS touch/audio checks are performed inside the Muse host environment.

## License

Released under the [MIT License](./LICENSE).

## Excluded Content

No personal or runtime data is included in this repository: user photos, SQLite databases (`app.db` / `blobs`), audit screenshots, build artifacts, `node_modules`, and icon binaries are all excluded.
