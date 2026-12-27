# Data Plan

## Context provenance
- `这个方法的核心是把单词和现实里的实物绑定…拍到的物品会自动配上英文、音标，支持发音播放、跟读校对，还有配套例句…软件还会定时提醒复习` (user-shared screenshot of 豆包 describing a 拍照学英语 space; the method to replicate, adapted to Korean)
- `这个方法对你正合适，而且不用学英语，学韩语。核心就是你一直用的理解型学习：单词绑实物，不靠死记硬背…要不要我给你搭一个这样的空间？拍照上传，自动出韩语标签加发音，还能定时提醒复习。` (assistant proposal explicitly accepted by user's `ok`)
- User context (standing): TOPIK 3级备考 TOPIK II, 理解型学习强、死记硬背弱, 偏好极简黑白 UI + 液态玻璃, 练韩语讲稿要逐句可点播、可调倍速、点单个词从该词念到下一个标点. Shapes: example sentences at TOPIK 3-5 level, chunk-based examples, black/white UI, per-word tap-to-speak with speed control.

## Tested sources
### ctx.inference vision (photo object identification)
**Used by**: `analyzePhoto` action
**Test command**: `bun /opt/muse/assets/spaces/ts-runtime/dist/probe-ctx.js < /tmp/probe2.ts` with base64 of a crop of the user's shared screenshot (tennis-ball Christmas tree), schema {items:[{korean,chinese,romanization,example_ko,example_zh,x,y}]}
**Sample output**: 6 items in ~25s: 산타 모자/圣诞帽 (45,12), 테니스공/网球 (48,36), 크리스마스 트리/圣诞树 (45,58), 커튼/幕帘 (20,24), 네트/球网 (82,42), 리본/蝴蝶结 (86,93), each with natural Korean example + Chinese translation.
**Processing**: client compresses photo to max 1280px JPEG before upload; server stores bytes via ctx.blobs, runs inference, persists photo + word rows with x/y label positions. Inference failure keeps the photo saved with a retry-identification action, never fabricates words.

### Pronunciation playback (Muse TTS, server-side)
**Used by**: `getSpeech` action + `server/src/privileged.ts`
**Test command**: `/opt/hatch/bin/tts speak --language ko --voice avocado_v2:MAI_03_ko_kr --output /tmp/pai-zhao-tts-ko.mp3 --text-stdin` with `냉장고. 냉장고에 우유가 있어요.` → ok, 68,708-byte MP3 in ~2.8s (2026-12-23).
**Processing**: Device `speechSynthesis` was silent on the user's phone (no Korean system voice, user-reported 2026-12-23), and the user explicitly chose Muse's own TTS model. The `getSpeech` action checks a blob cache (`tts/muse-ko-v1/<sha256>.mp3`); on a miss it calls the privileged `synthesizeKoreanSpeech` handler, which runs the bundled `/opt/hatch/bin/tts` CLI with a fixed Korean voice (`avocado_v2:MAI_03_ko_kr`, `--language ko`, text via stdin), stores the MP3 via `ctx.blobs`, and returns its URL. The client plays the MP3 with an `<audio>` element, speed toggle 0.7x/1x via `playbackRate`, tap-a-word-in-example speaks from that word to sentence end (each suffix synthesized once, then cached). Word/example audio is prefetched when a word sheet, photo, or review card opens so taps usually play instantly; a toast shows 生成中 / failure, and if iOS blocks post-fetch playback the toast asks for a second tap (now cached, plays synchronously).

## Long-term data behavior
- **Refresh policy**: no external feed; data is user-created photos/words only. Starts empty, no seed rows.
- **Growth**: one photo row + up to 8 label anchors per upload. Words are globally unique by normalized Korean form (`korean_key`: NFC, whitespace removed, lowercased — 휴대폰 케이스 = 휴대폰케이스); photographing the same object again adds only a `word_anchors` row (label position on that photo), never a second word, so library / review queue / counts / reminder never repeat a word. Identification is told the existing library and prefers new objects; server-side dedup guarantees uniqueness regardless. Manual add and word edit refuse duplicates. Deleting a photo removes words anchored only there; words in other photos stay. Migration 0003 merged pre-existing duplicates (user-reported 2026-12-27: 모니터/키보드 twice), keeping max stage, summed review count, and the most-progressed row's next-review time.
- **Ordering**: photos newest first; library by next-review date then newest; review queue = due words oldest-due first.
- **Time semantics**: Anki open-source FSRS-5 scheduler (`server/src/fsrs.ts`, 19 official default weights, target retention 90%, zero npm deps). Each word stores `stability`, `difficulty`, `lapses`; `stage` (0..5) mirrors stability tiers (`>=30d` = mastered). Grades: 忘了(Again)→requeue at end of session + 10min relearn, 模糊(Hard) / 认识(Good) / 简单(Easy)→dynamic FSRS intervals with real-time previews on the 4 review buttons. Legacy rows without FSRS fields smoothly seed stability from prior `stage`.
- **2026-12-27 upgrade (migration 0004)**: Added `pronunciation` (sound-change reading), `etymology` (Hanja breakdown / origin), and `collocations` (`ko|zh` lines) to `words` (default `''` for existing rows). Added `pinWordAtPoint` (tap photo to identify & pin one missed object) and `removeAnchor` (unpin without deleting word). Fixed portrait photo label drift, added 2D label collision repulsion with connector lines, tap-word-to-next-punctuation TTS with highlight/stop, client-side `MediaRecorder` shadowing A/B playback, focused anchor thumbnails, hidden-by-default Chinese hint in photo review, client-side library filtering + Anki TSV export, and `sessionStorage` pending-photo retry persistence.
- **Reminder**: daily 20:30 KST agent schedule (owner space:pai-zhao-xue-han-yu) checks due count via action and messages only if due > 0, per accepted proposal's 定时提醒复习.

## Rejected approaches
- **Tried**: pre-recorded TTS audio per word via build-time speech tool
  **Why rejected**: words are created at runtime from user photos; cannot pre-record.
- **Tried**: device ko-KR `speechSynthesis`
  **Why rejected**: silent on the user's phone (no Korean system voice); replaced 2026-12-23 by server-side Muse TTS with blob caching, per user's explicit choice.
- **Tried**: English labels as in the screenshot
  **Why rejected**: accepted proposal explicitly adapts to Korean (不用学英语，学韩语).
