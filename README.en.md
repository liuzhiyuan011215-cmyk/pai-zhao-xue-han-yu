# Muse Photo Vocab (Muse 拍照背单词)

<p align="center">
  <a href="./README.md">简体中文</a> · <a href="./README.ko.md">한국어</a> · <b>English</b>
</p>

> A CapWords-inspired photo-to-vocabulary Korean learning app built as a Muse Space (TypeScript Web Artifact).

Snap photos of everyday objects and let AI identify them, cut them out into transparent die-cut stickers, and generate rich Korean study cards — including Hangul, sound-change pronunciation, Chinese meaning, Hanja/etymology breakdown, collocations, romanization, and natural TOPIK 3–5 example sentences. Features server-side Korean TTS (4-way parallel prefetch + local Cache Storage), bouncy tap-to-speak stickers, tap-any-word-to-punctuation playback, client-side shadowing recorder, tap-photo-to-pin missed items, **Anki's open-source FSRS-5** spaced repetition scheduler, and Anki TSV export.

Each Korean word is stored once globally: photographing the same object again only adds an anchor on the new photo without duplicating vocabulary entries or review schedules.

## How Sticker Cutouts Work (Important)

Home wall stickers are **not** raw segmentation masks from the original photo; they use a **"model re-render + chroma-key"** pipeline:

1. Muse's built-in image editing model (`cutOutSticker` in `server/src/privileged.ts`) receives the original photo, bilingual object name, and anchor coordinates, then re-renders the isolated object onto a flat solid magenta (`#FF00FF`) backdrop (or green `#00FF00` for pink/purple objects), since the model does not output an alpha channel directly.
2. `server/src/sticker-image.ts` runs border flood-fill keying plus enclosed-hole seeding (e.g., mug handle cutouts), edge feathering & color despilling, trimming/resizing, and pure-JS transparent PNG encoding.
3. Results are cached in `ctx.blobs` and saved to `words.sticker_blob_key`; the frontend adds a crisp white die-cut outline around the transparent silhouette via CSS.

Clearly visible objects match the original closely, while heavily occluded or low-detail objects (like an egg) may be cleanly reconstructed by the model.

## Project Structure

- `client/src/App.tsx` — Complete React 19 UI (CapWords-style frameless date-grouped sticker wall, white-bordered die-cut stickers, mini sticker filmstrip, lyrics-style highlighted examples, tap-to-pin on photos, shadowing recorder, automatic background sticker backfill queue)
- `client/src/learning.ts` — Korean sentence tokenization, punctuation-bounded playback slicing, 200-char TTS chunking, and particle/copula (`이에요`/`예요`/`입니다`) target highlighting
- `client/src/components/liquid-glass/` — Liquid Glass UI components (WebGL2 real-time refraction)
- `client/src/theme.css` — Design tokens (warm journal light / charcoal dark themes, sticker outlines, warm orange highlights, scan & boing animations)
- `server/src/actions.ts` — All server actions (photo identification, tap-to-pin, anchor removal, vocabulary library, FSRS review, TTS caching, `ensureSticker` generation & caching)
- `server/src/fsrs.ts` — Zero-dependency Anki open-source FSRS-5 scheduler (official 19 weights, 90% target retention, 4-grade dynamic interval previews)
- `server/src/schema.ts` — Drizzle SQLite schema (`photos` / `words` / `word_anchors` / `blob_cleanup`)
- `server/src/privileged.ts` — Privileged capabilities (Korean TTS synthesis & single-object sticker re-rendering via Muse built-in CLIs)
- `server/src/sticker-image.ts` — Pure-JS magenta/green chroma-keying, enclosed-hole removal, edge despilling, and transparent PNG encoder
- `drizzle/` — SQL migrations (`0003` deduplication, `0004` pronunciation/etymology/collocations, `0005` anchor bounding boxes, `0006` FSRS fields, `0007` sticker blob keys, `0008` `origin_photo_id` ownership, `0009` upload deduplication & blob cleanup retry table)
- `DATA-PLAN.md` — Data architecture and design decision log
- `space.json` / `package.json` — Muse artifact metadata and dependencies

## Runtime Notes

This repository is a **Muse platform TypeScript Space artifact**, not a standalone deployable web app:

- The client calls server actions via `@hatch/space-sdk/client`.
- The server depends on host-injected `ctx.db` (SQLite/Drizzle), `ctx.blobs`, `ctx.inference` (vision), and privileged TTS / image-editing CLIs. It cannot be run directly via `bun run` outside the Muse runtime — keep these interfaces intact when modifying code.
- Sync changes back to your Muse Space to run native platform build, audit, and deployment.

## Syncing from `332447a` to Muse

Back up the SQLite database and blobs first, and verify migration history on a copy. Sync client and server together. Historical migrations `0001`–`0008`, journal timestamps, and Korean copula TTS phrasing (`쇼핑백이에요`, etc.) remain unchanged.

- Databases already on mainline `0008` only need to apply the trigger-free `0009_capture_retry.sql`.
- Retrying a failed photo upload reuses its `uploadId` to prevent duplicate photo rows.
- Deleting a photo preserves manually added words, legacy words without `origin_photo_id`, reviewed words, and words still anchored on other photos.
- Word audio keeps the `muse-ko-v2` cache namespace with 4-way prefetch, Cache Storage persistence, and a 40-item in-memory LRU cap. Use `warmSpeechCache` to pre-generate audio for the entire library.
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
