import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ChangeEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { SafeAreaTopScrim, bytesToBase64, setFailureNoticeText } from "@hatch/space-sdk/client";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import {
  BookOpen,
  Camera,
  Check,
  ChevronLeft,
  Crosshair,
  Download,
  Eye,
  ImagePlus,
  Loader2,
  Mic,
  MoreHorizontal,
  Pencil,
  Play,
  Plus,
  RotateCcw,
  Search,
  Settings,
  Square,
  Trash2,
  Volume2,
  X,
} from "lucide-react";
import type { Actions } from "../../server/src/actions";
import { api, type ApiResponse } from "./api";
import { GlassCard } from "./components/liquid-glass/glass-card";
import { sentenceTokens, sliceToPunctuation, speechChunks, targetTokens } from "./learning";

const FIELDS = actionFields<typeof Actions>();

setFailureNoticeText((_error, message) =>
  /[一-鿿]/.test(message) ? message : "操作失败，请重试",
);

type Word = ApiResponse<typeof api, "listWords">["words"][number];
type Language = Word["language"];
const LANGUAGE_NAMES = { ko: "韩语", en: "英语" };
const LANGUAGE_STORAGE_KEY = "pzxhy-language";
type PhotoMeta = ApiResponse<typeof api, "getHome">["photos"][number];
type Tab = "photos" | "review" | "library";
type HomeViewMode = "stickers" | "album";
type LibraryFilter = "all" | "due" | "mastered";

const MASTERED_STAGE = 5;
const PENDING_STORAGE_KEY = "pzxhy-pending-v1";
const ANALYZE_STAGES = [
  "正在框选画面里的物品…",
  "正在整理发音与常用搭配…",
  "正在生成贴纸与生活例句…",
];

// ---------- pure helpers ----------

function parseCollocations(raw: string): { ko: string; zh: string }[] {
  if (!raw.trim()) return [];
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const idx = line.indexOf("|");
      if (idx === -1) return { ko: line, zh: "" };
      return { ko: line.slice(0, idx).trim(), zh: line.slice(idx + 1).trim() };
    })
    .filter((item) => item.ko.length > 0);
}

type PlacedLabel = {
  word: Word;
  ax: number;
  ay: number;
  lx: number;
  ly: number;
  shifted: boolean;
};

/**
 * Light 2D label repulsion in percentage coordinates so pills near adjacent
 * objects never stack on top of each other and remain tappable.
 */
function layoutLabels(words: Word[]): PlacedLabel[] {
  const items = words
    .filter((w) => w.x != null && w.y != null)
    .map((word) => {
      const ax = Math.min(96, Math.max(4, word.x ?? 50));
      const ay = Math.min(96, Math.max(4, word.y ?? 50));
      const halfW = word.language === "en"
        ? Math.min(24, Math.max(13, word.korean.length * 1.2 + 9))
        : Math.min(18, Math.max(9, word.korean.length * 2.1 + 5));
      const halfH = 5.2;
      return {
        word,
        ax,
        ay,
        lx: Math.min(100 - halfW, Math.max(halfW, ax)),
        ly: Math.min(92, Math.max(8, ay)),
        halfW,
        halfH,
      };
    });

  for (let iter = 0; iter < 18; iter++) {
    for (let i = 0; i < items.length; i++) {
      for (let j = i + 1; j < items.length; j++) {
        const a = items[i];
        const b = items[j];
        if (!a || !b) continue;
        const dx = b.lx - a.lx;
        const dy = b.ly - a.ly;
        const needX = a.halfW + b.halfW + 1.5;
        const needY = a.halfH + b.halfH + 1.5;
        const overlapX = needX - Math.abs(dx);
        const overlapY = needY - Math.abs(dy);
        if (overlapX > 0 && overlapY > 0) {
          if (overlapY <= overlapX) {
            const dir = dy === 0 ? (i % 2 === 0 ? 1 : -1) : Math.sign(dy);
            const push = overlapY * 0.55;
            a.ly -= dir * push;
            b.ly += dir * push;
          } else {
            const dir = dx === 0 ? (i % 2 === 0 ? 1 : -1) : Math.sign(dx);
            const push = overlapX * 0.55;
            a.lx -= dir * push;
            b.lx += dir * push;
          }
        }
      }
    }
    for (const it of items) {
      it.lx = Math.min(100 - it.halfW, Math.max(it.halfW, it.lx));
      it.ly = Math.min(92, Math.max(8, it.ly));
    }
  }

  return items.map((it) => ({
    word: it.word,
    ax: it.ax,
    ay: it.ay,
    lx: it.lx,
    ly: it.ly,
    shifted: Math.hypot(it.lx - it.ax, it.ly - it.ay) > 3.5,
  }));
}

function buildAnkiTsv(words: Word[], language: Language): string {
  const esc = (s: string) => s.replace(/[\t\r\n]+/g, " ").trim();
  const header = language === "en"
    ? ["英语", "美式音标", "中文", "构词与用法", "常用搭配", "英语例句", "例句翻译"].join("\t")
    : ["韩语", "音变读音", "中文", "词源/汉字拆解", "常用搭配", "韩语例句", "例句翻译", "罗马音"].join("\t");
  const rows = words.map((w) => {
    const colls = parseCollocations(w.collocations)
      .map((c) => (c.zh ? `${c.ko} (${c.zh})` : c.ko))
      .join(" / ");
    return [
      w.korean,
      w.pronunciation ? `[${w.pronunciation}]` : "",
      w.chinese,
      w.etymology,
      colls,
      w.exampleKo,
      w.exampleZh,
      ...(language === "ko" ? [w.romanization] : []),
    ]
      .map(esc)
      .join("\t");
  });
  // UTF-8 BOM keeps Chinese/Korean clean when opened directly in Excel, and
  // TSV imports cleanly into Anki without extra quoting.
  return `\uFEFF${header}\n${rows.join("\n")}\n`;
}

// ---------- spring motion ----------
// Apple-style liquid motion, integrated as real damped springs:
// press ω=16, ζ=0.6; on release/hover the X axis (ω=17, ζ=0.42) and Y axis
// (ω=12, ζ=0.34) settle out of phase, so the control wobbles like liquid.

type Spring = { x: number; v: number };

function stepSpring(s: Spring, target: number, omega: number, zeta: number, dt: number) {
  const accel = -omega * omega * (s.x - target) - 2 * zeta * omega * s.v;
  s.v += accel * dt;
  s.x += s.v * dt;
}

function springSettled(s: Spring, target: number) {
  return Math.abs(s.x - target) < 0.0005 && Math.abs(s.v) < 0.005;
}

function prefersReducedMotion() {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * A button that squashes under the finger and wobbles back on release.
 * Pressed: spreads sideways, flattens vertically. Heights follow the
 * 32 / 40 / 48 px control scale via the caller's className.
 */
function Press({
  children,
  className = "",
  onClick,
  onPressStart,
  ariaLabel,
  disabled,
  type = "button",
}: {
  children: ReactNode;
  className?: string;
  onClick?: () => void;
  onPressStart?: () => void;
  ariaLabel?: string;
  disabled?: boolean;
  type?: "button" | "submit";
}) {
  const elRef = useRef<HTMLButtonElement>(null);
  const sx = useRef<Spring>({ x: 1, v: 0 });
  const sy = useRef<Spring>({ x: 1, v: 0 });
  const pressed = useRef(false);
  const hovered = useRef(false);
  const raf = useRef(0);
  const last = useRef(0);

  const run = () => {
    if (prefersReducedMotion()) return;
    cancelAnimationFrame(raf.current);
    last.current = performance.now();
    const tick = (now: number) => {
      const dt = Math.min(0.032, (now - last.current) / 1000);
      last.current = now;
      const tx = pressed.current ? 1.035 : hovered.current ? 1.015 : 1;
      const ty = pressed.current ? 0.92 : hovered.current ? 1.015 : 1;
      if (pressed.current) {
        stepSpring(sx.current, tx, 16, 0.6, dt);
        stepSpring(sy.current, ty, 16, 0.6, dt);
      } else {
        stepSpring(sx.current, tx, 17, 0.42, dt);
        stepSpring(sy.current, ty, 12, 0.34, dt);
      }
      const el = elRef.current;
      if (el) el.style.transform = `scale(${sx.current.x}, ${sy.current.x})`;
      if (!springSettled(sx.current, tx) || !springSettled(sy.current, ty)) {
        raf.current = requestAnimationFrame(tick);
      } else if (el && tx === 1 && ty === 1) {
        el.style.transform = "";
      }
    };
    raf.current = requestAnimationFrame(tick);
  };

  useEffect(() => () => cancelAnimationFrame(raf.current), []);

  const release = () => {
    if (!pressed.current) return;
    pressed.current = false;
    run();
  };

  return (
    <button
      ref={elRef}
      type={type}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={onClick}
      onPointerDown={(e: ReactPointerEvent) => {
        if (disabled || (e.pointerType === "mouse" && e.button !== 0)) return;
        pressed.current = true;
        onPressStart?.();
        run();
      }}
      onPointerUp={release}
      onPointerCancel={release}
      onPointerEnter={(e: ReactPointerEvent) => {
        if (e.pointerType !== "mouse" || disabled) return;
        hovered.current = true;
        run();
      }}
      onPointerLeave={() => {
        hovered.current = false;
        release();
        run();
      }}
      className={`touch-manipulation select-none will-change-transform disabled:opacity-50 ${className}`}
    >
      {children}
    </button>
  );
}

/**
 * iOS segmented control: the selection is a frosted-glass lens that slides
 * under the selected segment. Segments are equal-width (flex-1), so the lens
 * position is derived straight from the selected index and animated with a
 * CSS transition — it always follows `value`, with no measurement or
 * animation-frame loop that a re-render could cancel mid-slide (the old
 * spring-measured lens stayed parked on the first tab). Used for the
 * floating tab bar, filters, and speed toggle.
 */
function Segmented<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
  variant,
  className = "",
}: {
  options: { value: T; label: ReactNode; ariaLabel?: string }[];
  value: T;
  onChange: (v: T) => void;
  ariaLabel: string;
  variant: "nav" | "small";
  className?: string;
}) {
  const segRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const selectedIndex = Math.max(
    0,
    options.findIndex((o) => o.value === value),
  );
  const count = Math.max(1, options.length);

  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      className={`relative flex rounded-full p-1 ${
        variant === "nav" ? "glass-chrome h-12" : "h-8 shrink-0 bg-[var(--fill)]"
      } ${className}`}
    >
      <span
        aria-hidden="true"
        className={`absolute bottom-1 left-1 top-1 rounded-full transition-transform duration-500 ease-[cubic-bezier(0.34,1.25,0.5,1)] motion-reduce:transition-none ${
          variant === "nav"
            ? "bg-[var(--fill)] shadow-[inset_0_1px_0_var(--glass-rim),inset_0_-1px_0_var(--glass-edge)]"
            : "bg-[var(--lens)] shadow-[0_2px_8px_rgba(0,0,0,0.14),inset_0_1px_0_var(--glass-rim)]"
        }`}
        style={{
          width: `calc((100% - 0.5rem) / ${count})`,
          transform: `translateX(${selectedIndex * 100}%)`,
        }}
      />
      {options.map((opt, i) => {
        const selected = opt.value === value;
        return (
          <button
            key={opt.value}
            ref={(el) => {
              segRefs.current[i] = el;
            }}
            type="button"
            role="radio"
            aria-checked={selected}
            aria-label={opt.ariaLabel}
            onClick={() => onChange(opt.value)}
            onKeyDown={(e) => {
              if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
              const dir = e.key === "ArrowRight" ? 1 : -1;
              const next = options[(i + dir + options.length) % options.length];
              if (next) {
                onChange(next.value);
                segRefs.current[(i + dir + options.length) % options.length]?.focus();
              }
            }}
            className={`relative z-10 flex min-h-0 flex-1 touch-manipulation items-center justify-center whitespace-nowrap rounded-full ${
              variant === "nav" ? "text-[10px] font-medium leading-none" : "px-2.5 text-sm font-medium"
            } ${selected ? "text-[var(--accent)]" : "text-[var(--dim)]"}`}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

/** iOS search field: grey capsule; the clear button pinches out as a droplet when there is text. */
function SearchField({
  language,
  value,
  onChange,
}: {
  language: Language;
  value: string;
  onChange: (v: string) => void;
}) {
  const clearRef = useRef<HTMLButtonElement>(null);
  const scale = useRef<Spring>({ x: value ? 1 : 0, v: 0 });
  const raf = useRef(0);
  const last = useRef(0);
  const hasText = value.length > 0;

  useEffect(() => {
    const target = hasText ? 1 : 0;
    if (prefersReducedMotion()) {
      scale.current = { x: target, v: 0 };
      if (clearRef.current) {
        clearRef.current.style.transform = `scale(${target})`;
        clearRef.current.style.opacity = String(target);
      }
      return;
    }
    cancelAnimationFrame(raf.current);
    last.current = performance.now();
    const tick = (now: number) => {
      const dt = Math.min(0.032, (now - last.current) / 1000);
      last.current = now;
      stepSpring(scale.current, target, 17, 0.42, dt);
      const el = clearRef.current;
      if (el) {
        el.style.transform = `scale(${Math.max(0, scale.current.x)})`;
        el.style.opacity = String(Math.min(1, Math.max(0, scale.current.x)));
      }
      if (!springSettled(scale.current, target)) raf.current = requestAnimationFrame(tick);
    };
    raf.current = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf.current);
  }, [hasText]);

  return (
    <div className="flex h-10 items-center gap-2 rounded-full bg-[var(--fill)] pl-3.5 pr-1.5">
      <Search size={17} className="shrink-0 text-[var(--dim)]" aria-hidden="true" />
      <input
        {...FIELDS.listWords.query}
        aria-label="搜索单词"
        placeholder={language === "en" ? "搜英语 / 中文 / 音标" : "搜韩语 / 中文 / 汉字词 / 罗马音"}
        className="min-h-0 min-w-0 flex-1 bg-transparent text-base text-[var(--text)] outline-none placeholder:text-[var(--dim)]"
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
      <button
        ref={clearRef}
        type="button"
        aria-label="清除搜索"
        tabIndex={hasText ? 0 : -1}
        onClick={() => onChange("")}
        className="flex h-6 min-h-6 w-6 shrink-0 touch-manipulation items-center justify-center rounded-full bg-[var(--fill-strong)] text-[var(--dim)] will-change-transform"
        style={{ pointerEvents: hasText ? "auto" : "none", opacity: hasText ? 1 : 0 }}
      >
        <X size={13} strokeWidth={2.5} />
      </button>
    </div>
  );
}

// ---------- speech ----------
// Pronunciation audio is synthesized server-side by Muse's own TTS voice
// for whoever opens the space; the phone's system voices are never used
// (the user's phone has no Korean voice, so device TTS was silent).

type SpeechStatus =
  | { kind: "idle"; activeKey: null }
  | { kind: "loading"; activeKey: string }
  | { kind: "playing"; activeKey: string }
  | { kind: "error"; activeKey: null; message: string };

let speechStatus: SpeechStatus = { kind: "idle", activeKey: null };
const speechListeners = new Set<() => void>();
let speechErrorTimer: number | undefined;

function setSpeechStatus(next: SpeechStatus) {
  speechStatus = next;
  for (const listener of speechListeners) listener();
  window.clearTimeout(speechErrorTimer);
  if (next.kind === "error") {
    speechErrorTimer = window.setTimeout(() => setSpeechStatus({ kind: "idle", activeKey: null }), 4000);
  }
}

function useSpeechStatus(): SpeechStatus {
  return useSyncExternalStore(
    (onChange) => {
      speechListeners.add(onChange);
      return () => speechListeners.delete(onChange);
    },
    () => speechStatus,
  );
}

// "word" = a lone vocabulary item. The TTS voice code-switches isolated
// loanwords to English (쇼핑백 came out as "shopping bag"), so the server
// reads word items as a Korean chunk (쇼핑백이에요) to lock the
// pronunciation to Korean; sentences already carry Korean context and are
// read as-is. The kind is part of every cache key below.
type SpeechKind = "word" | "sentence";

const speechUrlCache = new Map<string, string>();
const speechInflight = new Map<string, Promise<string | Blob>>();
const SPEECH_MEMORY_LIMIT = 40;

function rememberSpeech(key: string, url: string) {
  speechUrlCache.delete(key);
  speechUrlCache.set(key, url);
  if (speechUrlCache.size <= SPEECH_MEMORY_LIMIT) return;
  for (const [oldKey, oldUrl] of speechUrlCache) {
    if (oldUrl === speechAudio?.src || oldKey === key) continue;
    speechUrlCache.delete(oldKey);
    if (oldUrl.startsWith("blob:")) URL.revokeObjectURL(oldUrl);
    break;
  }
}
const speechKey = (language: Language, text: string, kind: SpeechKind) => `${language}:${kind}:${text}`;

// Audio bytes persist across sessions in Cache Storage, so a word heard
// once plays from local storage on the next open — no server round-trip,
// no MP3 download at tap time. v2 abandons the v1 entries whose isolated
// loanwords were pronounced in English.
const SPEECH_CACHE_NAME = { ko: "pai-zhao-tts-v2", en: "pai-zhao-tts-en-v1" };
const speechCacheKey = (text: string, kind: SpeechKind) =>
  `https://tts.local/${kind}/${encodeURIComponent(text)}`;

async function readSpeechCache(language: Language, text: string, kind: SpeechKind): Promise<Blob | null> {
  try {
    const cache = await caches.open(SPEECH_CACHE_NAME[language]);
    const hit = await cache.match(speechCacheKey(text, kind));
    if (!hit) return null;
    return await hit.blob();
  } catch {
    return null;
  }
}

async function writeSpeechCache(language: Language, text: string, kind: SpeechKind, blob: Blob) {
  try {
    const cache = await caches.open(SPEECH_CACHE_NAME[language]);
    await cache.put(
      speechCacheKey(text, kind),
      new Response(blob, { headers: { "Content-Type": "audio/mpeg" } }),
    );
  } catch {
    // Cache Storage unavailable (private mode etc.); memory cache still works.
  }
}

function fetchSpeechSource(language: Language, text: string, kind: SpeechKind): Promise<string | Blob> {
  const key = speechKey(language, text, kind);
  const cached = speechUrlCache.get(key);
  if (cached) return Promise.resolve(cached);
  const inflight = speechInflight.get(key);
  if (inflight) return inflight;
  const promise = (async () => {
    const local = await readSpeechCache(language, text, kind);
    if (local) return local;
    const res = await api.getSpeech({ language, text, kind });
    if (!res.ok) throw new Error(res.error ?? "发音合成失败");
    let blob: Blob | null = null;
    if (res.dataBase64) {
      const bytes = Uint8Array.from(atob(res.dataBase64), (c) => c.charCodeAt(0));
      blob = new Blob([bytes], { type: "audio/mpeg" });
    } else if (res.url) {
      // Download the bytes now (prefetch time), not at tap time: playing a
      // remote URL made taps wait on the MP3 download.
      try {
        const downloaded = await fetch(res.url);
        if (downloaded.ok) blob = await downloaded.blob();
      } catch {
        blob = null;
      }
      if (!blob) return res.url;
    }
    if (!blob) throw new Error(res.error ?? "发音合成失败");
    void writeSpeechCache(language, text, kind, blob);
    return blob;
  })().finally(() => speechInflight.delete(key));
  speechInflight.set(key, promise);
  return promise;
}

async function fetchSpeechUrl(language: Language, text: string, kind: SpeechKind): Promise<string> {
  const key = speechKey(language, text, kind);
  const media = await fetchSpeechSource(language, text, kind);
  const cached = speechUrlCache.get(key);
  if (cached) return cached;
  const url = typeof media === "string" ? media : URL.createObjectURL(media);
  rememberSpeech(key, url);
  return url;
}

// Prefetch warms the cache in the background with a small parallel pool:
// the old serial chain took ~3s per word, so most of the sticker wall was
// still cold when tapped and the tap waited on live synthesis. A tap that
// lands before its prefetch starts fetches directly, bypassing the queue.
const PREFETCH_CONCURRENCY = 4;
let prefetchActive = 0;
type SpeechJob = { language: Language; text: string; kind: SpeechKind };
const prefetchQueue: SpeechJob[] = [];
const prefetchQueued = new Set<string>();
const backgroundWords = new Map<string, SpeechJob>();
let scheduledWords = new WeakSet<Word>();

function warmLibrary(words: Word[]) {
  words.forEach((word, i) => {
    if (scheduledWords.has(word)) return;
    scheduledWords.add(word);
    if (i < 12) prefetchSpeech(word.language, word.korean, "word");
    else if ("caches" in globalThis) {
      const text = word.korean.trim();
      backgroundWords.set(speechKey(word.language, text, "word"), { language: word.language, text, kind: "word" });
    }
  });
  pumpPrefetchQueue();
}

function pumpPrefetchQueue() {
  while (prefetchActive < PREFETCH_CONCURRENCY) {
    const job = prefetchQueue.shift();
    const next = job ?? backgroundWords.values().next().value;
    if (!next) return;
    const { language, text, kind } = next;
    const key = speechKey(language, text, kind);
    prefetchQueued.delete(key);
    backgroundWords.delete(key);
    if (speechUrlCache.has(key)) continue;
    prefetchActive += 1;
    // Off-screen audio goes to Cache Storage without allocating a permanent object URL.
    const request = job ? fetchSpeechUrl(language, text, kind) : fetchSpeechSource(language, text, kind);
    void request.catch(() => undefined).finally(() => {
      prefetchActive -= 1;
      pumpPrefetchQueue();
    });
  }
}

function prefetchSpeech(language: Language, text: string, kind: SpeechKind = "sentence", priority = false) {
  const chunks = kind === "word" ? [text.trim()] : speechChunks(text);
  for (const chunk of chunks) {
    if (!chunk) continue;
    const key = speechKey(language, chunk, kind);
    if (speechUrlCache.has(key) || prefetchQueued.has(key)) continue;
    prefetchQueued.add(key);
    if (priority) prefetchQueue.unshift({ language, text: chunk, kind });
    else prefetchQueue.push({ language, text: chunk, kind });
  }
  pumpPrefetchQueue();
}

// Keep the next screen warm without reloading an entire library on every query refresh.
const visibleSpeech = typeof IntersectionObserver === "undefined" ? null : new IntersectionObserver(
  (entries) => {
    for (const entry of entries) {
      const { speech, language } = (entry.target as HTMLElement).dataset;
      if (entry.isIntersecting && speech && (language === "ko" || language === "en")) {
        prefetchSpeech(language, speech, "word", true);
      }
    }
  },
  { rootMargin: "240px" },
);

function observeSpeech(el: HTMLElement | null) {
  if (!el || !visibleSpeech) return;
  visibleSpeech.observe(el);
  return () => visibleSpeech.unobserve(el);
}

let speechAudio: HTMLAudioElement | null = null;
let speechRate = 1;
let speechSeq = 0;

function stopSpeech() {
  speechSeq += 1;
  if (speechAudio) {
    speechAudio.onended = null;
    speechAudio.pause();
  }
  if (speechStatus.kind !== "idle") setSpeechStatus({ kind: "idle", activeKey: null });
}

function hapticTap() {
  try {
    if (typeof navigator !== "undefined" && "vibrate" in navigator) navigator.vibrate(10);
  } catch {
    // ignore unsupported environments
  }
}

function speak(
  language: Language,
  text: string,
  rate: number,
  activeKey?: string,
  restartOnTap = false,
  kind: SpeechKind = "sentence",
) {
  const t = text.trim();
  if (!t) return;
  const key = activeKey ?? t;

  // Tapping the currently playing speaker stops it — except in playful sticker
  // tap mode (`restartOnTap`), where rapid taps restart from 0s every time.
  if (
    !restartOnTap &&
    speechStatus.kind === "playing" &&
    speechStatus.activeKey === key &&
    speechAudio &&
    !speechAudio.paused
  ) {
    stopSpeech();
    return;
  }

  speechRate = rate;
  const seq = ++speechSeq;
  if (!speechAudio) speechAudio = new Audio();
  const audio = speechAudio;
  const parts = kind === "word" ? [t] : speechChunks(t);
  if (parts.length === 0) return;

  const playUrl = (url: string) => {
    if (audio.src !== url) audio.src = url;
    audio.currentTime = 0;
    audio.playbackRate = speechRate;
    return audio.play();
  };

  const playFrom = (index: number) => {
    const chunk = parts[index];
    if (!chunk) {
      if (seq === speechSeq) setSpeechStatus({ kind: "idle", activeKey: null });
      return;
    }
    const nextChunk = parts[index + 1];
    if (nextChunk) prefetchSpeech(language, nextChunk, kind, true);
    audio.onended = () => {
      if (seq !== speechSeq) return;
      if (index + 1 < parts.length) playFrom(index + 1);
      else setSpeechStatus({ kind: "idle", activeKey: null });
    };

    const cached = speechUrlCache.get(speechKey(language, chunk, kind));
    if (cached) {
      rememberSpeech(speechKey(language, chunk, kind), cached);
      // Synchronous play inside the tap handler: iOS allows this.
      setSpeechStatus({ kind: "playing", activeKey: key });
      playUrl(cached).catch(() => {
        if (seq === speechSeq) {
          setSpeechStatus({ kind: "error", activeKey: null, message: "播放失败，再点一次" });
        }
      });
      return;
    }

    audio.pause();
    setSpeechStatus({ kind: "loading", activeKey: key });
    fetchSpeechUrl(language, chunk, kind)
      .then(async (url) => {
        if (seq !== speechSeq) return;
        try {
          await playUrl(url);
          if (seq === speechSeq) setSpeechStatus({ kind: "playing", activeKey: key });
        } catch (err) {
          if (seq !== speechSeq) return;
          // iOS may refuse playback that starts after an async fetch; the
          // audio is cached now, so the next tap plays synchronously.
          setSpeechStatus({
            kind: "error",
            activeKey: null,
            message:
              err instanceof DOMException && err.name === "NotAllowedError"
                ? "发音已就绪，再戳一下播放"
                : "播放失败，再点一次",
          });
        }
      })
      .catch(() => {
        if (seq === speechSeq) {
          setSpeechStatus({ kind: "error", activeKey: null, message: "发音合成失败，检查网络后重试" });
        }
      });
  };

  playFrom(0);
}

function applySpeechRate(rate: number) {
  speechRate = rate;
  if (speechAudio && !speechAudio.paused) speechAudio.playbackRate = rate;
}

// ---------- image compression & pin-mark helpers ----------

type PendingPayload = {
  language: Language;
  uploadId: string;
  dataBase64: string;
  mimeType: string;
  width: number;
  height: number;
};

function base64ToBlobUrl(dataBase64: string, mimeType: string): string {
  const bytes = Uint8Array.from(atob(dataBase64), (c) => c.charCodeAt(0));
  return URL.createObjectURL(new Blob([bytes], { type: mimeType }));
}

function savePendingToStorage(p: PendingPayload | null): boolean {
  try {
    if (!p) sessionStorage.removeItem(PENDING_STORAGE_KEY);
    else sessionStorage.setItem(PENDING_STORAGE_KEY, JSON.stringify(p));
  } catch {
    return false;
  }
  return true;
}

function loadPendingFromStorage(): PendingPayload | null {
  try {
    const raw = sessionStorage.getItem(PENDING_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PendingPayload>;
    if (!parsed.dataBase64 || !parsed.mimeType || !parsed.width || !parsed.height) return null;
    return {
      language: parsed.language === "en" ? "en" : "ko",
      dataBase64: parsed.dataBase64,
      mimeType: parsed.mimeType,
      width: parsed.width,
      height: parsed.height,
      uploadId: parsed.uploadId || crypto.randomUUID(),
    };
  } catch {
    return null;
  }
}

async function compressImage(file: File, language: Language): Promise<PendingPayload> {
  const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  try {
    const maxSide = 1280;
    const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
    const width = Math.round(bitmap.width * scale);
    const height = Math.round(bitmap.height * scale);
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("图片处理失败");
    ctx.drawImage(bitmap, 0, 0, width, height);
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, "image/jpeg", 0.85),
    );
    if (!blob) throw new Error("图片处理失败");
    const buf = new Uint8Array(await blob.arrayBuffer());
    return {
      dataBase64: bytesToBase64(buf),
      mimeType: "image/jpeg",
      width,
      height,
      language,
      uploadId: crypto.randomUUID(),
    };
  } finally {
    bitmap.close();
  }
}

/**
 * Fetches an existing photo, draws a high-contrast target ring at (x%, y%),
 * and encodes a JPEG so the vision model knows the exact object tapped.
 */
async function renderMarkedPhoto(
  photoUrl: string,
  xPct: number,
  yPct: number,
): Promise<{ dataBase64: string; mimeType: string }> {
  const res = await fetch(photoUrl);
  if (!res.ok) throw new Error("读取照片失败");
  const blob = await res.blob();
  const bitmap = await createImageBitmap(blob, { imageOrientation: "from-image" });
  try {
    const maxSide = 1280;
    const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
    const width = Math.round(bitmap.width * scale);
    const height = Math.round(bitmap.height * scale);
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("图片处理失败");
    ctx.drawImage(bitmap, 0, 0, width, height);

    const cx = (xPct / 100) * width;
    const cy = (yPct / 100) * height;
    const radius = Math.max(18, Math.min(width, height) * 0.045);

    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.lineWidth = Math.max(5, radius * 0.22);
    ctx.strokeStyle = "#ffffff";
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.lineWidth = Math.max(3, radius * 0.13);
    ctx.strokeStyle = "#3291ff";
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(cx, cy, Math.max(4, radius * 0.16), 0, Math.PI * 2);
    ctx.fillStyle = "#3291ff";
    ctx.fill();

    const outBlob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, "image/jpeg", 0.85),
    );
    if (!outBlob) throw new Error("图片处理失败");
    const buf = new Uint8Array(await outBlob.arrayBuffer());
    return { dataBase64: bytesToBase64(buf), mimeType: "image/jpeg" };
  } finally {
    bitmap.close();
  }
}

/**
 * Sticker cutout backfill (invisible plumbing, no UI of its own): words
 * without a transparent sticker are cut out automatically, 3 at a time,
 * each attempted once per session. Actions cannot read blob bytes back, so
 * the client fetches its own photo and hands the bytes to ensureSticker;
 * the server caches the PNG on the word row, so this runs once per word
 * ever — backfilling the existing library on first open, then only new
 * photographed / pinned words. Cards swap from the crop badge to the
 * die-cut sticker as each cutout lands and queries refresh.
 */
const photoBytesCache = new Map<string, Promise<{ dataBase64: string; mimeType: string }>>();
function fetchPhotoBytes(photoUrl: string): Promise<{ dataBase64: string; mimeType: string }> {
  let cached = photoBytesCache.get(photoUrl);
  if (!cached) {
    cached = (async () => {
      const res = await fetch(photoUrl);
      if (!res.ok) throw new Error("读取照片失败");
      const blob = await res.blob();
      const buf = new Uint8Array(await blob.arrayBuffer());
      return {
        dataBase64: bytesToBase64(buf),
        mimeType: blob.type === "image/png" ? "image/png" : "image/jpeg",
      };
    })();
    photoBytesCache.set(photoUrl, cached);
    cached.catch(() => photoBytesCache.delete(photoUrl));
  }
  return cached;
}

const stickerAttempted = new Set<string>();
const stickerQueue: { word: Word; force: boolean; doneKey: string | null }[] = [];
let stickerRunning = 0;
let onStickerDone: (() => void) | null = null;

function pumpStickerQueue() {
  while (stickerRunning < 3 && stickerQueue.length > 0) {
    const item = stickerQueue.shift();
    if (!item) break;
    const { word, force, doneKey } = item;
    stickerRunning++;
    void (async () => {
      try {
        if (!word.photoUrl || word.photoId == null) return;
        const photo = await fetchPhotoBytes(word.photoUrl);
        const res = await api.ensureSticker({
          wordId: word.id,
          photoId: word.photoId,
          dataBase64: photo.dataBase64,
          mimeType: photo.mimeType,
          force,
        });
        if (res.ok) {
          if (doneKey) {
            try {
              localStorage.setItem(doneKey, "1");
            } catch {
              // Storage unavailable: the repair may repeat next session, harmless.
            }
          }
          onStickerDone?.();
        }
      } catch {
        // Silent: the crop badge stays, next session retries.
      } finally {
        if (word.photoUrl && !stickerQueue.some((job) => job.word.photoUrl === word.photoUrl)) {
          photoBytesCache.delete(word.photoUrl);
        }
        stickerRunning--;
        pumpStickerQueue();
      }
    })();
  }
}

// One-time repair (2026-12-27): the 머그컵 sticker generated before the
// enclosed-pocket keying fix kept a magenta blob inside the mug handle.
// Regenerate just that sticker once per device; the flag is set only after
// a successful regeneration, so a failure retries next session.
const MUG_STICKER_REPAIR_KEY = "pzxhy-sticker-repair-mug-v2";

function enqueueSticker(word: Word) {
  if (!word.photoUrl || word.photoId == null) return;
  if (word.stickerUrl) {
    if (word.korean !== "머그컵") return;
    try {
      if (localStorage.getItem(MUG_STICKER_REPAIR_KEY)) return;
    } catch {
      return;
    }
    const attemptKey = `${word.id}:repair`;
    if (stickerAttempted.has(attemptKey)) return;
    stickerAttempted.add(attemptKey);
    stickerQueue.push({ word, force: true, doneKey: MUG_STICKER_REPAIR_KEY });
    pumpStickerQueue();
    return;
  }
  const attemptKey = JSON.stringify([word.id, word.korean, word.chinese, word.photoId, word.x, word.y]);
  if (stickerAttempted.has(attemptKey)) return;
  stickerAttempted.add(attemptKey);
  stickerQueue.push({ word, force: false, doneKey: word.korean === "머그컵" ? MUG_STICKER_REPAIR_KEY : null });
  pumpStickerQueue();
}

function fmtDate(iso: string): string {
  const d = new Date(iso);
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

/** Editorial short date matching CapWords ("5月07", "12月27"). */
function fmtEditorialDate(iso: string): string {
  const d = new Date(iso);
  const dd = String(d.getDate()).padStart(2, "0");
  return `${d.getMonth() + 1}月${dd}`;
}

function dateBucketKey(iso: string): string {
  const d = new Date(iso);
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

function groupWordsByDate(words: Word[]): { key: string; label: string; words: Word[] }[] {
  const groups: { key: string; label: string; words: Word[] }[] = [];
  const byKey = new Map<string, { key: string; label: string; words: Word[] }>();
  for (const w of words) {
    const key = dateBucketKey(w.createdAt);
    let g = byKey.get(key);
    if (!g) {
      g = { key, label: fmtEditorialDate(w.createdAt), words: [] };
      byKey.set(key, g);
      groups.push(g);
    }
    g.words.push(w);
  }
  return groups;
}

function dueLabel(iso: string): string {
  const d = new Date(iso);
  if (d.getTime() <= Date.now()) return "待复习";
  const day = d.toDateString() === new Date().toDateString() ? "今天" : fmtDate(iso);
  const time = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return `${day} ${time}`;
}

function nextReviewLabel(word: Word): string {
  return word.due ? "待复习" : dueLabel(word.nextReviewAt);
}

// ---------- shared bits ----------

function SpeedToggle({
  speed,
  setSpeed,
}: {
  speed: number;
  setSpeed: (s: number) => void;
}) {
  return (
    <Segmented
      variant="small"
      ariaLabel="朗读速度"
      value={String(speed)}
      onChange={(v) => setSpeed(Number(v))}
      options={[
        { value: "0.7", label: "0.7×", ariaLabel: "语速 0.7 倍" },
        { value: "1", label: "1×", ariaLabel: "语速 1 倍" },
      ]}
    />
  );
}

/**
 * Client-only shadowing recorder: record yourself repeating the phrase,
 * then A/B compare your own voice against the TTS audio. Zero server cost.
 */
function ShadowingBar({
  language,
  compareText,
  speed,
}: {
  language: Language;
  compareText: string;
  speed: number;
}) {
  const supported =
    typeof window !== "undefined" &&
    typeof MediaRecorder !== "undefined" &&
    Boolean(navigator.mediaDevices?.getUserMedia);
  const [recording, setRecording] = useState(false);
  const [seconds, setSeconds] = useState(0);
  const [recUrl, setRecUrl] = useState<string | null>(null);
  const [playingMine, setPlayingMine] = useState(false);
  const [recError, setRecError] = useState("");
  const mediaRef = useRef<{ recorder: MediaRecorder; stream: MediaStream } | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const timerRef = useRef<number | undefined>(undefined);
  const openingRef = useRef(false);
  const sessionRef = useRef(0);

  const cleanupRecording = () => {
    sessionRef.current += 1;
    openingRef.current = false;
    window.clearInterval(timerRef.current);
    if (mediaRef.current) {
      mediaRef.current.stream.getTracks().forEach((t) => t.stop());
      mediaRef.current = null;
    }
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current = null;
    }
    setPlayingMine(false);
  };

  useEffect(() => {
    return () => {
      cleanupRecording();
    };
  }, []);

  useEffect(() => {
    return () => {
      if (recUrl) URL.revokeObjectURL(recUrl);
    };
  }, [recUrl]);

  useEffect(() => {
    // Reset recording when moving to another word.
    cleanupRecording();
    setRecording(false);
    setSeconds(0);
    setRecError("");
    setRecUrl(null);
  }, [compareText]);

  if (!supported) return null;

  const stopRec = () => {
    window.clearInterval(timerRef.current);
    if (mediaRef.current && mediaRef.current.recorder.state !== "inactive") {
      mediaRef.current.recorder.stop();
    }
    setRecording(false);
  };

  const startRec = async () => {
    if (openingRef.current || recording || mediaRef.current) return;
    openingRef.current = true;
    const mySession = ++sessionRef.current;
    let acquired: MediaStream | undefined;
    stopSpeech();
    if (audioRef.current) {
      audioRef.current.pause();
      setPlayingMine(false);
    }
    setRecError("");
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      acquired = stream;
      // Release the mic stream immediately if the user navigated away while awaiting permission.
      if (mySession !== sessionRef.current) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      const chunks: BlobPart[] = [];
      const recorder = new MediaRecorder(stream);
      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) chunks.push(e.data);
      };
      recorder.onstop = () => {
        stream.getTracks().forEach((t) => t.stop());
        if (mediaRef.current?.recorder === recorder) {
          mediaRef.current = null;
          window.clearInterval(timerRef.current);
          setRecording(false);
        }
        if (mySession === sessionRef.current && chunks.length > 0) {
          const blob = new Blob(chunks, { type: recorder.mimeType || "audio/webm" });
          setRecUrl(URL.createObjectURL(blob));
        }
      };
      mediaRef.current = { recorder, stream };
      recorder.start();
      setRecording(true);
      setSeconds(0);
      const started = Date.now();
      timerRef.current = window.setInterval(() => {
        const elapsed = Math.floor((Date.now() - started) / 1000);
        setSeconds(elapsed);
        if (elapsed >= 15) stopRec();
      }, 250);
    } catch {
      acquired?.getTracks().forEach((track) => track.stop());
      if (mySession === sessionRef.current) {
        mediaRef.current = null;
        setRecording(false);
        setRecError("无法打开麦克风，检查权限后再试");
      }
    } finally {
      if (mySession === sessionRef.current) openingRef.current = false;
    }
  };

  const togglePlayMine = () => {
    if (!recUrl) return;
    stopSpeech();
    if (!audioRef.current || audioRef.current.src !== recUrl) {
      audioRef.current = new Audio(recUrl);
      audioRef.current.onended = () => setPlayingMine(false);
    }
    if (playingMine) {
      audioRef.current.pause();
      setPlayingMine(false);
    } else {
      audioRef.current.currentTime = 0;
      audioRef.current
        .play()
        .then(() => setPlayingMine(true))
        .catch(() => setRecError("回放失败，请重录"));
    }
  };

  return (
    <div className="mt-3 border-t border-[var(--border)] pt-3">
      <div className="flex flex-wrap items-center gap-2">
        {recording ? (
          <Press
            onClick={stopRec}
            className="flex h-8 items-center gap-1.5 rounded-full bg-[var(--danger)] px-3.5 text-xs font-semibold text-white"
          >
            <Square size={12} fill="currentColor" />
            录音中 {seconds}s · 点此停止
          </Press>
        ) : recUrl ? (
          <>
            <Press
              onClick={togglePlayMine}
              className={`flex h-8 items-center gap-1.5 rounded-full px-3.5 text-xs font-semibold ${
                playingMine ? "bg-[var(--accent)] text-white" : "bg-[var(--surface)] text-[var(--text)]"
              }`}
            >
              {playingMine ? <Square size={12} fill="currentColor" /> : <Play size={12} fill="currentColor" />}
              {playingMine ? "停止回放" : "听自己"}
            </Press>
            <Press
              onClick={() => {
                if (audioRef.current) {
                  audioRef.current.pause();
                  setPlayingMine(false);
                }
                speak(language, compareText, speed, `shadow:${compareText}`);
              }}
              className="flex h-8 items-center gap-1.5 rounded-full bg-[var(--surface)] px-3.5 text-xs font-medium text-[var(--accent)]"
            >
              <Volume2 size={13} /> 听原声
            </Press>
            <Press
              onClick={startRec}
              className="flex h-8 items-center gap-1 rounded-full px-2.5 text-xs text-[var(--dim)]"
            >
              <Mic size={13} /> 重录
            </Press>
          </>
        ) : (
          <Press
            onClick={startRec}
            className="flex h-8 items-center gap-1.5 rounded-full bg-[var(--surface)] px-3.5 text-xs font-medium text-[var(--text)]"
          >
            <Mic size={13} className="text-[var(--accent)]" /> 跟读录音对比
          </Press>
        )}
      </div>
      {recError && <p className="mt-1.5 text-xs text-[var(--danger)]">{recError}</p>}
    </div>
  );
}

/**
 * Example sentence with tap-a-word playback: tap any word to hear from that
 * word to the next punctuation mark, with active phrase highlighting.
 */
function ExampleSentence({
  language,
  ko,
  zh,
  speed,
  highlightWord,
}: {
  language: Language;
  ko: string;
  zh: string;
  speed: number;
  highlightWord?: string;
}) {
  const speech = useSpeechStatus();
  if (!ko) return null;
  const tokens = sentenceTokens(ko);
  const targets = targetTokens(tokens, highlightWord ?? "", language);
  const fullKey = `full:${ko}`;
  const isFullPlaying = speech.kind === "playing" && speech.activeKey === fullKey;

  let activeRange: [number, number] | null = null;
  if (speech.kind === "playing" && speech.activeKey?.startsWith(`slice:${ko}:`)) {
    const parts = speech.activeKey.slice(`slice:${ko}:`.length).split(":");
    const s = Number(parts[0]);
    const e = Number(parts[1]);
    if (!Number.isNaN(s) && !Number.isNaN(e)) activeRange = [s, e];
  } else if (isFullPlaying) {
    activeRange = [0, tokens.length - 1];
  }

  return (
    <div className="flex items-start gap-3">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-x-1 gap-y-0.5" lang={language}>
          {tokens.map((tok, i) => {
            const playing = activeRange != null && i >= activeRange[0] && i <= activeRange[1];
            const isTarget = targets.has(i);
            return (
              <button
                key={`${i}-${tok}`}
                type="button"
                aria-label={`从 ${tok} 念到下一个标点`}
                onClick={() => {
                  const { endIndex, text } = sliceToPunctuation(tokens, i);
                  speak(language, text, speed, `slice:${ko}:${i}:${endIndex}`);
                }}
                className={`min-h-0 max-w-full [overflow-wrap:anywhere] rounded-md px-0.5 py-0.5 text-[19px] font-semibold leading-snug transition-colors active:bg-[var(--fill-strong)] ${
                  playing
                    ? "bg-[var(--warm)]/15 text-[var(--warm)]"
                    : isTarget
                      ? "text-[var(--warm)]"
                      : "text-[var(--text)]"
                }`}
              >
                {tok}
              </button>
            );
          })}
        </div>
        {zh && <p className="mt-2 text-[15px] leading-relaxed text-[var(--text)]/80">{zh}</p>}
      </div>
      <Press
        ariaLabel={isFullPlaying ? "停止朗读例句" : "朗读整句例句"}
        onClick={() => speak(language, ko, speed, fullKey)}
        className={`mt-1 flex h-9 w-9 shrink-0 items-center justify-center rounded-full transition-colors ${
          isFullPlaying
            ? "bg-[var(--warm)] text-white"
            : "bg-[var(--warm)]/12 text-[var(--warm)]"
        }`}
      >
        {isFullPlaying ? <Square size={12} fill="currentColor" /> : <Volume2 size={18} />}
      </Press>
    </div>
  );
}

/** High-frequency collocations, each tappable for TTS. */
function CollocationsBlock({
  language,
  raw,
  speed,
}: {
  language: Language;
  raw: string;
  speed: number;
}) {
  const speech = useSpeechStatus();
  const list = parseCollocations(raw);
  if (list.length === 0) return null;
  return (
    <div className="mt-4 rounded-[18px] bg-[var(--fill)] p-3.5 text-left">
      <p className="mb-2 text-xs text-[var(--dim)]">常用搭配 · 点一下听读音</p>
      <div className="flex flex-col gap-1.5">
        {list.map((c, idx) => {
          const key = `col:${c.ko}`;
          const playing = speech.kind === "playing" && speech.activeKey === key;
          return (
            <button
              key={`${idx}-${c.ko}`}
              type="button"
              onClick={() => speak(language, c.ko, speed, key)}
              className={`flex min-h-0 items-center justify-between gap-3 rounded-[12px] px-2.5 py-2 text-left transition-colors ${
                playing ? "bg-[var(--accent)]/15" : "bg-[var(--surface)]/80 active:bg-[var(--fill-strong)]"
              }`}
            >
              <span className="min-w-0 flex-1">
                <span lang={language} className={`block text-[15px] font-medium ${playing ? "text-[var(--accent)]" : "text-[var(--text)]"}`}>
                  {c.ko}
                </span>
                {c.zh && <span className="block text-xs text-[var(--dim)]">{c.zh}</span>}
              </span>
              <Volume2 size={15} className="shrink-0 text-[var(--accent)]" />
            </button>
          );
        })}
      </div>
    </div>
  );
}

function StageDots({ stage }: { stage: number }) {
  return (
    <span className="inline-flex shrink-0 gap-1" aria-label={`掌握程度 ${Math.min(stage, 5)}/5`}>
      {[0, 1, 2, 3, 4].map((i) => (
        <span
          key={i}
          className={`h-1.5 w-1.5 rounded-full ${i < stage ? "bg-[var(--accent)]" : "bg-[var(--fill-strong)]"}`}
        />
      ))}
    </span>
  );
}

/** Round speaker button; filled blue for the main word, grey fill in lists. */
function SpeakerButton({
  word,
  speed,
  filled,
}: {
  word: Word;
  speed: number;
  filled?: boolean;
}) {
  const speech = useSpeechStatus();
  const key = `word:${word.id}:${word.korean}`;
  const playing = speech.kind === "playing" && speech.activeKey === key;
  return (
    <Press
      ariaLabel={playing ? `停止朗读 ${word.korean}` : `朗读 ${word.korean}`}
      onPressStart={() => prefetchSpeech(word.language, word.korean, "word")}
      onClick={() => speak(word.language, word.korean, speed, key, false, "word")}
      className={
        filled
          ? "glass-tinted flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-[var(--accent)] text-white"
          : `flex h-10 w-10 shrink-0 items-center justify-center rounded-full ${
              playing ? "bg-[var(--accent)] text-white" : "bg-[var(--fill)] text-[var(--accent)]"
            }`
      }
    >
      {playing ? <Square size={filled ? 16 : 13} fill="currentColor" /> : <Volume2 size={filled ? 21 : 18} />}
    </Press>
  );
}

/**
 * Computes a safe zoom factor >= 1 so an `object-cover` photo scaled around
 * `transform-origin: x% y%` frames the object tightly and never exposes empty
 * borders at any edge.
 */
function stickerZoom(word: Pick<Word, "w" | "h">): number {
  const span = Math.max(word.w ?? 0, word.h ?? 0);
  if (span <= 0) return 1.4;
  return Math.min(2.6, Math.max(1.12, 74 / span));
}

/** Focused object thumbnail: prefers transparent cutout sticker, falls back to anchor crop. */
function AnchorThumb({
  word,
  sizeClass,
  roundedClass = "rounded-[12px]",
}: {
  word: Word;
  sizeClass: string;
  roundedClass?: string;
}) {
  if (word.stickerUrl) {
    return (
      <span className={`flex shrink-0 items-center justify-center overflow-visible ${sizeClass}`}>
        <img
          src={word.stickerUrl}
          alt=""
          loading="lazy"
          className="max-h-full max-w-full object-contain drop-shadow-[0_2px_4px_rgba(20,24,38,0.16)]"
        />
      </span>
    );
  }
  if (!word.photoUrl) {
    return (
      <span className={`flex shrink-0 items-center justify-center bg-[var(--fill)] text-[var(--dim)] ${roundedClass} ${sizeClass}`}>
        <BookOpen size={18} />
      </span>
    );
  }
  const x = word.x ?? 50;
  const y = word.y ?? 50;
  const zoom = stickerZoom(word);
  return (
    <span className={`block shrink-0 overflow-hidden bg-[var(--fill)] ${roundedClass} ${sizeClass}`}>
      <img
        src={word.photoUrl}
        alt=""
        loading="lazy"
        style={{
          objectPosition: `${x}% ${y}%`,
          transformOrigin: `${x}% ${y}%`,
          transform: `scale(${zoom})`,
        }}
        className="h-full w-full object-cover"
      />
    </span>
  );
}

/** CapWords-style four-color segmented floating ring (capture button & scanning indicator). */
function CapRing({ size = 64, fast = false }: { size?: number; fast?: boolean }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill="none"
      aria-hidden="true"
      className={fast ? "ring-orbit-fast" : "ring-orbit"}
    >
      <circle cx="32" cy="32" r="27" stroke="#d08be8" strokeWidth="4.5" strokeLinecap="round" strokeDasharray="34 136" strokeDashoffset="0" />
      <circle cx="32" cy="32" r="27" stroke="#f4c84c" strokeWidth="4.5" strokeLinecap="round" strokeDasharray="34 136" strokeDashoffset="-42.5" />
      <circle cx="32" cy="32" r="27" stroke="#6bd39b" strokeWidth="4.5" strokeLinecap="round" strokeDasharray="34 136" strokeDashoffset="-85" />
      <circle cx="32" cy="32" r="27" stroke="#78aef8" strokeWidth="4.5" strokeLinecap="round" strokeDasharray="34 136" strokeDashoffset="-127.5" />
    </svg>
  );
}

/**
 * Fullscreen CapWords-style viewfinder scanning overlay shown while a newly
 * captured photo is being analyzed — corner brackets, sweeping light beam, and
 * orbiting four-color ring instead of a boxed spinner.
 */
function CaptureScanOverlay({
  previewUrl,
  isPending,
  stageText,
  errorText,
  onRetry,
  onCancel,
}: {
  previewUrl: string;
  isPending: boolean;
  stageText: string;
  errorText: string;
  onRetry: () => void;
  onCancel: () => void;
}) {
  const todayLabel = fmtEditorialDate(new Date().toISOString());
  return (
    <div
      className="fixed inset-0 z-50 flex flex-col overflow-y-auto overscroll-contain bg-black text-white"
      role="dialog"
      aria-modal="true"
      aria-label="正在识别物品"
    >
      <img
        src={previewUrl || undefined}
        alt="正在识别的照片"
        className="absolute inset-0 h-full w-full object-cover opacity-85"
      />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0"
        style={{
          background:
            "radial-gradient(circle at 50% 44%, rgba(0,0,0,0.06) 18%, rgba(0,0,0,0.68) 82%)",
        }}
      />

      {/* Top bar: serif date + cancel */}
      <div
        className="relative z-10 mx-auto flex w-full max-w-lg items-center justify-between px-5 pb-2"
        style={{ paddingTop: "calc(env(safe-area-inset-top, 0px) + 0.9rem)" }}
      >
        <span className="date-serif text-[22px] font-medium text-white/95 drop-shadow">
          {todayLabel}
        </span>
        <button
          type="button"
          onClick={onCancel}
          aria-label={isPending ? "后台继续识别，成功后保存到原图" : "放弃识别"}
          className="flex h-9 min-h-0 items-center rounded-full bg-black/35 px-3.5 text-xs font-medium text-white/90 backdrop-blur-md active:scale-95"
        >
          {isPending ? "后台继续" : "放弃"}
        </button>
      </div>

      {/* Center CapWords viewfinder brackets + sweeping light beam */}
      <div className="relative z-10 flex min-h-0 flex-1 items-center justify-center px-8 [container-type:size]">
        <div className={`scan-frame relative aspect-square w-full overflow-hidden rounded-[28px] ${isPending ? "bracket-breathe" : ""}`}>
          <span aria-hidden="true" className="absolute left-0 top-0 h-9 w-9 rounded-tl-[22px] border-l-[3.5px] border-t-[3.5px] border-white/90" />
          <span aria-hidden="true" className="absolute right-0 top-0 h-9 w-9 rounded-tr-[22px] border-r-[3.5px] border-t-[3.5px] border-white/90" />
          <span aria-hidden="true" className="absolute bottom-0 left-0 h-9 w-9 rounded-bl-[22px] border-b-[3.5px] border-l-[3.5px] border-white/90" />
          <span aria-hidden="true" className="absolute bottom-0 right-0 h-9 w-9 rounded-br-[22px] border-b-[3.5px] border-r-[3.5px] border-white/90" />
          {isPending && (
            <div className="pointer-events-none absolute inset-x-3 inset-y-4 overflow-hidden">
              <div className="scan-beam h-full w-full">
                <div
                  className="h-14 w-full rounded-full"
                  style={{
                    background:
                      "linear-gradient(180deg, rgba(255,255,255,0) 0%, rgba(255,244,214,0.48) 50%, rgba(255,255,255,0) 100%)",
                  }}
                />
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Bottom status: orbiting 4-color CapWords ring or retry actions */}
      <div
        className="relative z-10 mx-auto flex w-full max-w-lg flex-col items-center px-6 text-center"
        style={{ paddingBottom: "calc(env(safe-area-inset-bottom, 0px) + 2.2rem)" }}
      >
        {isPending ? (
          <>
            <div className="relative flex h-16 w-16 items-center justify-center rounded-full bg-white/15 backdrop-blur-md">
              <CapRing size={58} fast />
              <Camera size={22} className="absolute text-white/95" />
            </div>
            <p className="mt-4 text-[15px] font-medium text-white drop-shadow">{stageText}</p>
            <p className="mt-1 text-xs text-white/70">识别成功后将自动保存到原图</p>
          </>
        ) : (
          <>
            <p role="alert" className="max-w-xs text-sm font-medium text-white drop-shadow">
              {errorText || "识别没有成功，再试一次吧"}
            </p>
            <div className="mt-5 flex items-center gap-6">
              <Press
                onClick={onCancel}
                ariaLabel="放弃这张照片"
                className="flex h-14 w-14 items-center justify-center rounded-full bg-white/20 text-white backdrop-blur-md"
              >
                <X size={24} />
              </Press>
              <Press
                onClick={onRetry}
                ariaLabel="重试识别"
                className="flex h-16 items-center gap-2 rounded-full bg-white px-7 text-base font-semibold text-[#1c222e] shadow-lg"
              >
                <RotateCcw size={18} /> 重试识别
              </Press>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

/** Animated warm-orange sound wave icon matching CapWords ("Dish Soap ((( "). */
function SoundWaveIcon({ active, size = 20 }: { active: boolean; size?: number }) {
  return (
    <span
      aria-hidden="true"
      className="inline-flex items-center gap-[2.5px] text-[var(--warm)]"
      style={{ height: size }}
    >
      <span
        className={`block w-[2.5px] rounded-full bg-current ${active ? "wave-bar" : ""}`}
        style={{ height: Math.round(size * 0.42), animationDelay: "0ms" }}
      />
      <span
        className={`block w-[2.5px] rounded-full bg-current ${active ? "wave-bar" : ""}`}
        style={{ height: Math.round(size * 0.78), animationDelay: "120ms" }}
      />
      <span
        className={`block w-[2.5px] rounded-full bg-current ${active ? "wave-bar" : ""}`}
        style={{ height: Math.round(size * 0.56), animationDelay: "240ms" }}
      />
    </span>
  );
}

/**
 * CapWords-style playful frameless sticker tile:
 * - Tapping the sticker image bounces it in place with a warm glow burst and
 *   rapid-fires pronunciation on every tap (no jarring navigation).
 * - Tapping the white paper label below opens the full CapWords stage & lyrics sheet.
 */
function StickerTile({
  word,
  index,
  speed,
  onSelect,
}: {
  word: Word;
  index: number;
  speed: number;
  onSelect: (w: Word) => void;
}) {
  const [tapTick, setTapTick] = useState(0);
  const tilt = index % 3 === 0 ? "-rotate-[1.4deg]" : index % 3 === 1 ? "rotate-[1.3deg]" : "-rotate-[0.5deg]";
  const x = word.x ?? 50;
  const y = word.y ?? 50;
  const zoom = stickerZoom(word);
  const boingClass = tapTick === 0 ? "" : tapTick % 2 === 1 ? "sticker-boing-l" : "sticker-boing-r";

  const pokeSticker = () => {
    setTapTick((n) => n + 1);
    hapticTap();
    speak(word.language, word.korean, speed, `word:${word.id}:${word.korean}`, true, "word");
  };

  return (
    <div ref={observeSpeech} data-speech={word.korean} data-language={word.language} className={`relative flex w-full flex-col items-center px-1 pt-1 text-center ${tilt}`}>
      <button
        type="button"
        aria-label={`戳一下听发音 ${word.korean}，${word.chinese}`}
        onPointerDown={() => prefetchSpeech(word.language, word.korean, "word")}
        onClick={pokeSticker}
        className="relative flex h-36 min-h-0 w-full cursor-pointer items-center justify-center focus:outline-none"
      >
        {tapTick > 0 && (
          <span
            key={`g-${tapTick}`}
            aria-hidden="true"
            className="sticker-glow glow-burst pointer-events-none absolute inset-1 rounded-full"
          />
        )}
        <span className={`relative flex h-32 w-full items-center justify-center ${boingClass}`}>
          {word.stickerUrl ? (
            <img
              src={word.stickerUrl}
              alt={word.chinese}
              loading="lazy"
              className="sticker-cutout max-h-32 max-w-[88%] object-contain"
            />
          ) : word.photoUrl ? (
            <span className="sticker-badge block h-28 w-28 overflow-hidden rounded-[28px] bg-[var(--surface)]">
              <img
                src={word.photoUrl}
                alt={word.chinese}
                loading="lazy"
                style={{
                  objectPosition: `${x}% ${y}%`,
                  transformOrigin: `${x}% ${y}%`,
                  transform: `scale(${zoom})`,
                }}
                className="h-full w-full object-cover"
              />
            </span>
          ) : (
            <span className="sticker-badge flex h-24 w-24 items-center justify-center rounded-[26px] bg-[var(--surface)]">
              <span lang={word.language} className="text-3xl font-extrabold text-[var(--text)]">
                {word.korean.slice(0, 2)}
              </span>
            </span>
          )}
        </span>
      </button>

      <button
        type="button"
        aria-label={`打开 ${word.korean} 贴纸舞台与例句`}
        onPointerDown={() => {
          prefetchSpeech(word.language, word.korean, "word");
          if (word.exampleKo) prefetchSpeech(word.language, word.exampleKo);
        }}
        onClick={() => {
          speak(word.language, word.korean, speed, `word:${word.id}:${word.korean}`, true, "word");
          onSelect(word);
        }}
        className="sticker-label relative -mt-2.5 inline-flex min-h-0 max-w-[96%] items-center gap-1.5 rounded-[14px] px-3 py-1 transition-transform active:scale-95"
      >
        {word.due && (
          <span
            aria-label="待复习"
            className="absolute -right-1 -top-1 h-2.5 w-2.5 rounded-full bg-[var(--warm)] ring-2 ring-white"
          />
        )}
        <span lang={word.language} className="min-w-0 max-w-full [overflow-wrap:anywhere] text-[16px] font-extrabold leading-snug tracking-tight">
          {word.korean}
        </span>
      </button>
    </div>
  );
}

/** iOS grouped form rows: white card, hairline separators, 48px rows. */
function FormGroup({ children }: { children: ReactNode }) {
  return (
    <div className="overflow-hidden rounded-[20px] bg-[var(--surface)] [&>*+*]:border-t [&>*+*]:border-[var(--border)]">
      {children}
    </div>
  );
}

function FormRow({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <label className="flex min-h-12 items-center gap-3 px-4 py-2">
      <span className="w-[4.5rem] shrink-0 text-[15px] text-[var(--dim)]">{label}</span>
      {children}
    </label>
  );
}

const formInputCls =
  "min-h-0 min-w-0 flex-1 bg-transparent text-base text-[var(--text)] outline-none placeholder:text-[var(--dim)]";

// ---------- word detail sheet ----------

function WordSheet({
  word,
  siblings,
  photoContextId,
  revealMode,
  revealPosition,
  onKeepReveal,
  onDiscardReveal,
  onRetakeReveal,
  onOpenOriginalPhoto,
  speed,
  setSpeed,
  onSelectWord,
  onClose,
}: {
  word: Word;
  siblings: Word[];
  photoContextId: number | null;
  revealMode?: boolean;
  revealPosition?: { current: number; total: number } | null;
  onKeepReveal?: () => void;
  onDiscardReveal?: () => void;
  onRetakeReveal?: () => void;
  onOpenOriginalPhoto?: () => void;
  speed: number;
  setSpeed: (s: number) => void;
  onSelectWord: (w: Word) => void;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const { language } = word;
  const name = LANGUAGE_NAMES[language];
  const phoneticLabel = language === "en" ? "美式音标" : "音变读音";
  const [editing, setEditing] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [pokeTick, setPokeTick] = useState(0);
  const detailsRef = useRef<HTMLDivElement>(null);
  const [form, setForm] = useState({
    korean: word.korean,
    chinese: word.chinese,
    pronunciation: word.pronunciation,
    etymology: word.etymology,
    collocations: word.collocations,
    romanization: word.romanization,
    exampleKo: word.exampleKo,
    exampleZh: word.exampleZh,
  });
  const [formError, setFormError] = useState("");
  const speech = useSpeechStatus();
  const collocations = useMemo(() => parseCollocations(word.collocations), [word.collocations]);
  const invalidate = () => queryClient.invalidateQueries();
  const headPlayKey = `word:${word.id}:${word.korean}`;
  const isHeadPlaying = speech.kind === "playing" && speech.activeKey === headPlayKey;
  const boingClass = pokeTick === 0 ? "" : pokeTick % 2 === 1 ? "sticker-boing-l" : "sticker-boing-r";

  useEffect(() => {
    prefetchSpeech(word.language, word.korean, "word", true);
    if (word.exampleKo) prefetchSpeech(word.language, word.exampleKo, "sentence", true);
  }, [word.language, word.korean, word.exampleKo]);

  const pokeHero = () => {
    setPokeTick((n) => n + 1);
    hapticTap();
    speak(word.language, word.korean, speed, headPlayKey, true, "word");
  };

  const update = useMutation({
    mutationFn: () => api.updateWord({ wordId: word.id, ...form }),
    onSuccess: (res) => {
      if (!res.ok) {
        setFormError(res.error ?? "保存失败，请重试");
        return;
      }
      setEditing(false);
      invalidate();
    },
    onError: () => setFormError("保存失败，请重试"),
  });
  const remove = useMutation({
    mutationFn: () => api.deleteWord({ wordId: word.id }),
    onSuccess: () => {
      invalidate();
      onClose();
    },
    onError: () => setFormError("删除失败，请重试"),
  });
  const unpin = useMutation({
    mutationFn: (discardIfNew: boolean) => {
      if (photoContextId == null) throw new Error("缺少照片信息");
      return api.removeAnchor({ photoId: photoContextId, wordId: word.id, discardIfNew });
    },
    onSuccess: () => {
      invalidate();
      if (revealMode && onDiscardReveal) onDiscardReveal();
      else onClose();
    },
    onError: () => setFormError("移出标签失败，请重试"),
  });

  const stripWords = useMemo(() => {
    if (revealMode || siblings.length <= 1) return [];
    return siblings.some((w) => w.id === word.id) ? siblings : [word, ...siblings];
  }, [revealMode, siblings, word]);

  const x = word.x ?? 50;
  const y = word.y ?? 50;
  const zoom = stickerZoom(word);

  return (
    <div
      className="fixed inset-0 z-40 flex flex-col bg-[var(--bg)]"
      role="dialog"
      aria-modal="true"
      aria-label={`单词 ${word.korean}`}
    >
      <SafeAreaTopScrim backgroundColor="var(--bg)" />
      {/* Editorial top bar matching CapWords: back, serif date + count, overflow menu */}
      <div
        className="mx-auto flex w-full max-w-lg items-center justify-between px-4 pb-2"
        style={{ paddingTop: "calc(env(safe-area-inset-top, 0px) + 0.75rem)" }}
      >
        <Press
          ariaLabel="返回"
          onClick={onClose}
          className="flex h-10 w-10 items-center justify-center rounded-full text-[var(--text)]"
        >
          <ChevronLeft size={24} strokeWidth={2.2} />
        </Press>
        <div className="text-center">
          <p className="date-serif text-[22px] font-medium leading-tight text-[var(--text)]">
            {fmtEditorialDate(word.createdAt)}
          </p>
          <p className="text-[11px] text-[var(--dim)]">
            {revealMode && revealPosition
              ? `新贴纸 ${revealPosition.current} / ${revealPosition.total}`
              : stripWords.length > 1
                ? `${stripWords.length} 个单词`
                : nextReviewLabel(word)}
          </p>
        </div>
        <div className="relative flex items-center gap-1.5">
          {revealMode && onOpenOriginalPhoto && (
            <Press
              onClick={onOpenOriginalPhoto}
              className="flex h-9 items-center rounded-full bg-[var(--surface)] px-3 text-xs font-medium text-[var(--dim)] shadow-sm"
            >
              原图
            </Press>
          )}
          <Press
            ariaLabel="更多操作"
            onClick={() => {
              setMenuOpen((v) => !v);
              setConfirmDelete(false);
            }}
            className="flex h-10 w-10 items-center justify-center rounded-full bg-[var(--surface)] text-[var(--text)] shadow-sm"
          >
            <MoreHorizontal size={19} />
          </Press>
          {menuOpen && !editing && (
            <>
              <button
                type="button"
                aria-label="关闭菜单"
                onClick={() => setMenuOpen(false)}
                className="fixed inset-0 z-10 cursor-default"
              />
              <div className="glass-chrome absolute right-0 top-12 z-20 w-48 overflow-hidden rounded-[18px] p-1.5 text-left">
                <div className="flex items-center justify-between px-2.5 py-1.5">
                  <span className="text-xs text-[var(--dim)]">朗读语速</span>
                  <SpeedToggle speed={speed} setSpeed={setSpeed} />
                </div>
                <div className="my-1 border-t border-[var(--border)]" />
                <button
                  type="button"
                  onClick={() => {
                    setForm({
                      korean: word.korean,
                      chinese: word.chinese,
                      pronunciation: word.pronunciation,
                      etymology: word.etymology,
                      collocations: word.collocations,
                      romanization: word.romanization,
                      exampleKo: word.exampleKo,
                      exampleZh: word.exampleZh,
                    });
                    setMenuOpen(false);
                    setEditing(true);
                  }}
                  className="flex min-h-0 w-full items-center gap-2 rounded-[12px] px-3 py-2 text-sm text-[var(--text)] active:bg-[var(--fill)]"
                >
                  <Pencil size={14} /> 纠正词条
                </button>
                {photoContextId != null && (
                  <button
                    type="button"
                    disabled={unpin.isPending}
                    onClick={() => {
                      setMenuOpen(false);
                      unpin.mutate(false);
                    }}
                    className="flex min-h-0 w-full items-center gap-2 rounded-[12px] px-3 py-2 text-sm text-[var(--dim)] active:bg-[var(--fill)]"
                  >
                    <X size={14} /> 仅移出本图
                  </button>
                )}
                {confirmDelete ? (
                  <button
                    type="button"
                    disabled={remove.isPending}
                    onClick={() => remove.mutate()}
                    className="flex min-h-0 w-full items-center gap-2 rounded-[12px] bg-[var(--danger)] px-3 py-2 text-sm font-semibold text-white"
                  >
                    <Trash2 size={14} /> 确认永久删除
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmDelete(true)}
                    className="flex min-h-0 w-full items-center gap-2 rounded-[12px] px-3 py-2 text-sm text-[var(--danger)] active:bg-[var(--fill)]"
                  >
                    <Trash2 size={14} /> 删除单词
                  </button>
                )}
              </div>
            </>
          )}
        </div>
      </div>

      {/* Horizontal mini sticker filmstrip (CapWords top ribbon) */}
      {stripWords.length > 1 && !editing && (
        <div className="mx-auto w-full max-w-lg px-4 pb-1 pt-0.5">
          <div className="no-scrollbar flex items-center gap-3 overflow-x-auto py-1">
            {stripWords.map((item) => {
              const active = item.id === word.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  ref={observeSpeech}
                  data-speech={item.korean} data-language={item.language}
                  aria-label={`切换到 ${item.korean}`}
                  aria-current={active ? "true" : undefined}
                  onClick={() => {
                    if (item.id !== word.id) {
                      stopSpeech();
                      onSelectWord(item);
                      speak(item.language, item.korean, speed, `word:${item.id}:${item.korean}`, true, "word");
                    }
                  }}
                  className={`relative flex h-11 min-h-0 w-11 shrink-0 items-center justify-center transition-all ${
                    active ? "scale-110 opacity-100" : "opacity-45 hover:opacity-80"
                  }`}
                >
                  <AnchorThumb
                    word={item}
                    sizeClass="h-10 w-10"
                    roundedClass="rounded-[12px]"
                  />
                  {active && (
                    <span className="absolute -bottom-1.5 h-1 w-4 rounded-full bg-[var(--warm)]" />
                  )}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Main scrollable content: Stage first (CapWords video hero), lyrics & TOPIK details below */}
      <div className="mx-auto min-h-0 w-full max-w-lg flex-1 overflow-y-auto overscroll-y-contain px-6 pb-safe">
        {!editing ? (
          <div className="pb-12">
            {/* Hero interactive sticker toy stage (matches CapWords Dish Soap video screen) */}
            <section className="flex min-h-[70dvh] flex-col items-center justify-between py-4 text-center">
              <div className="flex flex-1 flex-col items-center justify-center">
                <button
                  type="button"
                  aria-label={`戳一戳朗读 ${word.korean}`}
                  onPointerDown={() => prefetchSpeech(word.language, word.korean, "word")}
                  onClick={pokeHero}
                  className="relative flex h-64 w-64 cursor-pointer items-center justify-center focus:outline-none"
                >
                  <span
                    key={`halo-${pokeTick}`}
                    aria-hidden="true"
                    className={`sticker-glow pointer-events-none absolute inset-0 rounded-full ${pokeTick > 0 ? "glow-burst" : "halo-bloom"}`}
                  />
                  <span
                    className={`relative flex h-56 w-56 items-center justify-center ${pokeTick > 0 ? boingClass : "sticker-pop-in"}`}
                  >
                    {word.stickerUrl ? (
                      <img
                        src={word.stickerUrl}
                        alt={word.chinese}
                        className="sticker-cutout max-h-56 max-w-56 -rotate-[4deg] object-contain"
                      />
                    ) : word.photoUrl ? (
                      <span className="sticker-badge block h-44 w-44 -rotate-[3deg] overflow-hidden rounded-[36px] bg-[var(--surface)]">
                        <img
                          src={word.photoUrl}
                          alt={word.chinese}
                          style={{
                            objectPosition: `${x}% ${y}%`,
                            transformOrigin: `${x}% ${y}%`,
                            transform: `scale(${zoom})`,
                          }}
                          className="h-full w-full object-cover"
                        />
                      </span>
                    ) : (
                      <span className="sticker-badge flex h-40 w-40 items-center justify-center rounded-[36px] bg-[var(--surface)]">
                        <span lang={language} className="text-5xl font-extrabold text-[var(--text)]">
                          {word.korean.slice(0, 2)}
                        </span>
                      </span>
                    )}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={pokeHero}
                  className="mt-2 inline-flex min-h-0 max-w-full flex-col items-center focus:outline-none"
                >
                  <span className="inline-flex max-w-full items-center gap-2.5">
                    <h2 lang={language} className="min-w-0 [overflow-wrap:anywhere] text-[32px] font-extrabold leading-tight tracking-tight text-[var(--text)]">
                      {word.korean}
                    </h2>
                    <SoundWaveIcon active={isHeadPlaying} size={22} />
                  </span>
                  <span className="mt-1 flex flex-wrap items-center justify-center gap-2">
                    <span className="text-[17px] font-medium text-[var(--dim)]">{word.chinese}</span>
                    {word.pronunciation && (
                      <span lang={language} className="rounded-full bg-[var(--warm)]/12 px-2 py-0.5 text-xs font-semibold text-[var(--warm)]">
                        [{word.pronunciation}]
                      </span>
                    )}
                  </span>
                </button>

                <p className="mt-3 text-xs text-[var(--dim)] opacity-70">
                  点一点贴纸，听它反复读给你听
                </p>
              </div>

              {/* Signature circular action buttons matching CapWords video */}
              <div className="mt-6 flex flex-col items-center">
                <div className="flex items-center justify-center gap-7">
                  {revealMode ? (
                    <>
                      <Press
                        disabled={unpin.isPending}
                        ariaLabel="重拍一张"
                        onClick={() => onRetakeReveal?.()}
                        className="flex h-14 w-14 items-center justify-center rounded-full bg-[var(--surface)] text-[var(--dim)] shadow-md"
                      >
                        <RotateCcw size={21} strokeWidth={2.2} />
                      </Press>
                      <Press
                        ariaLabel={
                          revealPosition && revealPosition.current < revealPosition.total
                            ? "收下贴纸，看下一张"
                            : "收下全部贴纸"
                        }
                        disabled={unpin.isPending}
                        onClick={() => onKeepReveal?.()}
                        className="flex h-[72px] w-[72px] items-center justify-center rounded-full bg-[var(--surface)] text-[var(--warm)] shadow-lg"
                      >
                        <Check size={31} strokeWidth={2.8} />
                      </Press>
                      <Press
                        ariaLabel="不要这张贴纸"
                        disabled={unpin.isPending}
                        onClick={() => { stopSpeech(); unpin.mutate(true); }}
                        className="flex h-14 w-14 items-center justify-center rounded-full bg-[var(--surface)] text-[var(--dim)] shadow-md"
                      >
                        <X size={24} strokeWidth={2.2} />
                      </Press>
                    </>
                  ) : (
                    <>
                      <Press
                        ariaLabel="查看例句与跟读"
                        onClick={() => detailsRef.current?.scrollIntoView({ behavior: "smooth", block: "start" })}
                        className="flex h-14 items-center gap-1.5 rounded-full bg-[var(--surface)] px-5 text-sm font-semibold text-[var(--text)] shadow-sm"
                      >
                        <BookOpen size={16} className="text-[var(--warm)]" /> 例句 · 词源
                      </Press>
                      <Press
                        ariaLabel="收好返回"
                        onClick={onClose}
                        className="flex h-14 w-14 items-center justify-center rounded-full bg-[var(--surface)] text-[var(--warm)] shadow-sm"
                      >
                        <Check size={24} strokeWidth={2.6} />
                      </Press>
                    </>
                  )}
                </div>
                {revealMode && (
                  <button
                    type="button"
                    onClick={() => {
                      setForm({
                        korean: word.korean,
                        chinese: word.chinese,
                        pronunciation: word.pronunciation,
                        etymology: word.etymology,
                        collocations: word.collocations,
                        romanization: word.romanization,
                        exampleKo: word.exampleKo,
                        exampleZh: word.exampleZh,
                      });
                      setEditing(true);
                    }}
                    className="mt-4 inline-flex min-h-0 items-center gap-1.5 rounded-full px-3 py-1 text-xs text-[var(--dim)] opacity-80 active:opacity-100"
                  >
                    <Pencil size={12} /> 和你知道的物品名称不一样？点此调整
                  </button>
                )}
              </div>
            </section>

            {/* Lyrics-style study details below the stage */}
            <div ref={detailsRef} className="border-t border-[var(--border)] pt-7 text-left">
              {(word.etymology || word.romanization) && (
                <div className="mb-5 flex flex-wrap items-center gap-2 text-xs text-[var(--dim)]">
                  {word.etymology && (
                    <span className="rounded-full bg-[var(--surface)] px-3 py-1 font-medium text-[var(--text)]/80 shadow-sm">
                      {word.etymology}
                    </span>
                  )}
                  {word.romanization && <span className="opacity-75">[{word.romanization}]</span>}
                </div>
              )}

              {collocations.length > 0 && (
                <div className="mb-6 space-y-3">
                  {collocations.map((c, idx) => {
                    const key = `col:${c.ko}`;
                    const playing = speech.kind === "playing" && speech.activeKey === key;
                    return (
                      <button
                        key={`${idx}-${c.ko}`}
                        type="button"
                        onClick={() => speak(language, c.ko, speed, key)}
                        className={`block w-full min-h-0 text-left transition-opacity ${
                          playing ? "opacity-100" : "opacity-55 hover:opacity-85"
                        }`}
                      >
                        <p lang={language} className={`text-[17px] font-semibold leading-snug ${playing ? "text-[var(--warm)]" : "text-[var(--text)]"}`}>
                          {c.ko}
                        </p>
                        {c.zh && <p className="mt-0.5 text-sm text-[var(--dim)]">{c.zh}</p>}
                      </button>
                    );
                  })}
                </div>
              )}

              {word.exampleKo && (
                <div className={collocations.length > 0 ? "border-t border-[var(--border)] pt-6" : ""}>
                  <ExampleSentence
                    language={word.language}
                    ko={word.exampleKo}
                    zh={word.exampleZh}
                    speed={speed}
                    highlightWord={word.korean}
                  />
                  <p className="mt-2 text-[11px] text-[var(--dim)] opacity-75">
                    点例句任意词从该词念到下一个标点
                  </p>
                  <ShadowingBar language={word.language} compareText={word.exampleKo} speed={speed} />
                </div>
              )}

              <div className="mt-8 flex flex-wrap items-center gap-2 text-xs text-[var(--dim)]">
                <StageDots stage={word.stage} />
                <span>{nextReviewLabel(word)}</span>
                {word.reviewCount > 0 && <span>· 已复习 {word.reviewCount} 次</span>}
                {word.photoCount > 1 && <span>· 出现在 {word.photoCount} 张照片</span>}
              </div>

              {formError && <p role="alert" className="mt-3 text-sm text-[var(--danger)]">{formError}</p>}
            </div>
          </div>
        ) : (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!form.korean.trim() || !form.chinese.trim()) {
                setFormError(`${name}和中文意思不能为空`);
                return;
              }
              setFormError("");
              update.mutate();
            }}
            className="pb-10"
          >
            <div className="rounded-[20px] bg-[var(--surface)] [&>*+*]:border-t [&>*+*]:border-[var(--border)]">
              <FormRow label={name}>
                <input {...FIELDS.updateWord.korean} aria-label={name} className={formInputCls} value={form.korean} onChange={(e) => setForm({ ...form, korean: e.target.value })} />
              </FormRow>
              <FormRow label={phoneticLabel}>
                <input {...FIELDS.updateWord.pronunciation} aria-label={phoneticLabel} placeholder={language === "en" ? "如 kʌp" : "无音变可留空，如 책쌍"} className={formInputCls} value={form.pronunciation} onChange={(e) => setForm({ ...form, pronunciation: e.target.value })} />
              </FormRow>
              <FormRow label="中文意思">
                <input {...FIELDS.updateWord.chinese} aria-label="中文意思" className={formInputCls} value={form.chinese} onChange={(e) => setForm({ ...form, chinese: e.target.value })} />
              </FormRow>
              <FormRow label={language === "en" ? "构词用法" : "词源拆解"}>
                <input {...FIELDS.updateWord.etymology} aria-label={language === "en" ? "构词用法" : "词源拆解"} placeholder={language === "en" ? "如 tooth + brush" : "如 冷(냉) 藏(장) 庫(고)"} className={formInputCls} value={form.etymology} onChange={(e) => setForm({ ...form, etymology: e.target.value })} />
              </FormRow>
              {language === "ko" && (
                <FormRow label="罗马音">
                  <input {...FIELDS.updateWord.romanization} aria-label="罗马音" className={formInputCls} value={form.romanization} onChange={(e) => setForm({ ...form, romanization: e.target.value })} />
                </FormRow>
              )}
              <FormRow label="常用搭配">
                <textarea
                  {...FIELDS.updateWord.collocations}
                  aria-label={`常用搭配（每行 ${name}|中文）`}
                  rows={2}
                  placeholder={`每行一条：${name}搭配|中文`}
                  className={`${formInputCls} resize-none py-1 text-sm leading-snug`}
                  value={form.collocations}
                  onChange={(e) => setForm({ ...form, collocations: e.target.value })}
                />
              </FormRow>
              <FormRow label={`${name}例句`}>
                <input {...FIELDS.updateWord.exampleKo} aria-label={`${name}例句`} className={formInputCls} value={form.exampleKo} onChange={(e) => setForm({ ...form, exampleKo: e.target.value })} />
              </FormRow>
              <FormRow label="例句翻译">
                <input {...FIELDS.updateWord.exampleZh} aria-label="例句翻译" className={formInputCls} value={form.exampleZh} onChange={(e) => setForm({ ...form, exampleZh: e.target.value })} />
              </FormRow>
            </div>
            {formError && <p role="alert" className="mt-3 text-sm text-[var(--danger)]">{formError}</p>}
            <div className="mt-5 flex gap-3">
              <Press onClick={() => setEditing(false)} className="flex h-12 flex-1 items-center justify-center rounded-full bg-[var(--surface)] font-medium text-[var(--text)]">
                取消
              </Press>
              <Press
                type="submit"
                disabled={update.isPending}
                className="glass-tinted flex h-12 flex-1 items-center justify-center rounded-full bg-[var(--accent)] font-semibold text-white"
              >
                {update.isPending ? "保存中…" : "保存"}
              </Press>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}

// ---------- labeled photo ----------

function LabeledPhoto({
  url,
  width,
  height,
  alt,
  words,
  onWord,
  highlightId,
  marker,
  pinMode,
  pinPending,
  onPickPoint,
}: {
  url: string;
  width?: number | null;
  height?: number | null;
  alt: string;
  words: Word[];
  onWord?: (w: Word) => void;
  highlightId?: number;
  marker?: Word;
  pinMode?: boolean;
  pinPending?: { x: number; y: number } | null;
  onPickPoint?: (x: number, y: number) => void;
}) {
  const frameRef = useRef<HTMLDivElement>(null);
  const placed = useMemo(() => layoutLabels(words), [words]);
  const isLandscape = width != null && height != null && width >= height;

  const handleFrameClick = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (!pinMode || !onPickPoint || !frameRef.current) return;
    const rect = frameRef.current.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const x = Math.min(96, Math.max(4, ((e.clientX - rect.left) / rect.width) * 100));
    const y = Math.min(96, Math.max(4, ((e.clientY - rect.top) / rect.height) * 100));
    onPickPoint(x, y);
  };

  return (
    <div className="flex justify-center overflow-hidden rounded-[24px] bg-black">
      {/* The inner inline-block wraps the rendered <img> edge-to-edge so
          percentage coordinates stay locked to the actual photo pixels with
          zero letterbox drift on portrait photos. */}
      <div
        ref={frameRef}
        onClick={handleFrameClick}
        className={`relative inline-block max-w-full leading-none ${
          isLandscape ? "w-full" : ""
        } ${pinMode ? "cursor-crosshair" : ""}`}
      >
        <img
          src={url}
          alt={alt}
          width={width ?? undefined}
          height={height ?? undefined}
          className={`block max-h-[62dvh] max-w-full ${isLandscape ? "h-auto w-full" : "h-auto w-auto"}`}
        />

        {/* Connector lines when a pill had to shift away from a crowded anchor. */}
        {placed.some((p) => p.shifted) && (
          <svg
            aria-hidden="true"
            viewBox="0 0 100 100"
            preserveAspectRatio="none"
            className="pointer-events-none absolute inset-0 h-full w-full"
          >
            {placed
              .filter((p) => p.shifted)
              .map((p) => (
                <line
                  key={`line-${p.word.id}`}
                  x1={p.ax}
                  y1={p.ay}
                  x2={p.lx}
                  y2={p.ly}
                  stroke="rgba(255,255,255,0.85)"
                  strokeWidth="0.6"
                  vectorEffect="non-scaling-stroke"
                />
              ))}
          </svg>
        )}

        {placed
          .filter((p) => p.shifted)
          .map((p) => (
            <span
              key={`dot-${p.word.id}`}
              aria-hidden="true"
              className="pointer-events-none absolute h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white bg-[var(--accent)] shadow-sm"
              style={{ left: `${p.ax}%`, top: `${p.ay}%` }}
            />
          ))}

        {marker && marker.x != null && marker.y != null && (
          <span
            aria-hidden="true"
            className="pulse-dot pointer-events-none absolute flex h-8 w-8 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border-[3px] border-white bg-black/45 shadow-[0_2px_10px_rgba(0,0,0,0.5)]"
            style={{ left: `${marker.x}%`, top: `${marker.y}%` }}
          >
            <span className="h-2.5 w-2.5 rounded-full bg-[var(--accent)]" />
          </span>
        )}

        {pinPending && (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute flex h-9 w-9 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border-2 border-white bg-[var(--accent)]/85 text-white shadow-lg"
            style={{ left: `${pinPending.x}%`, top: `${pinPending.y}%` }}
          >
            <Loader2 size={16} className="animate-spin" />
          </span>
        )}

        {!pinMode &&
          placed.map(({ word: w, lx, ly }) => (
            <span
              key={w.id}
              className="absolute w-max -translate-x-1/2 -translate-y-1/2"
              style={{ left: `${lx}%`, top: `${ly}%`, maxWidth: `${2 * Math.min(lx, 100 - lx)}%` }}
            >
              <button
                type="button"
                lang={w.language}
                aria-label={`单词 ${w.korean}，${w.chinese}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onWord?.(w);
                }}
                style={
                  highlightId === w.id
                    ? { outline: "2px solid var(--accent)", outlineOffset: 1 }
                    : undefined
                }
                className="photo-pill flex h-8 max-w-full min-h-8 items-center gap-1.5 whitespace-nowrap rounded-full px-3 text-sm font-semibold text-[#1d1d1f] active:scale-95"
              >
                <span className={`h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent)] ${highlightId === w.id ? "pulse-dot" : ""}`} />
                <span className="truncate">{w.korean}</span>
                <Volume2 size={13} className="shrink-0 opacity-55" />
              </button>
            </span>
          ))}
      </div>
    </div>
  );
}

function PhotoView({
  photoId,
  speed,
  onBack,
  onWord,
}: {
  photoId: number;
  speed: number;
  onBack: () => void;
  onWord: (w: Word, fromPhotoId: number) => void;
}) {
  const queryClient = useQueryClient();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [pinMode, setPinMode] = useState(false);
  const [pinPending, setPinPending] = useState<{ x: number; y: number } | null>(null);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const detail = useQuery({
    queryKey: ["photo", photoId],
    queryFn: () => api.getPhoto({ photoId }),
  });
  // Newly photographed / pinned words start cutting their sticker right away.
  useEffect(() => {
    for (const word of detail.data?.words ?? []) enqueueSticker(word);
  }, [detail.data]);
  const remove = useMutation({
    mutationFn: () => api.deletePhoto({ photoId }),
    onSuccess: () => {
      queryClient.invalidateQueries();
      onBack();
    },
    onError: () => setError("删除失败，请重试"),
  });
  const pinPoint = useMutation({
    mutationFn: async (pt: { x: number; y: number; url: string }) => {
      const marked = await renderMarkedPhoto(pt.url, pt.x, pt.y);
      return api.pinWordAtPoint({
        photoId,
        dataBase64: marked.dataBase64,
        mimeType: marked.mimeType,
        x: pt.x,
        y: pt.y,
      });
    },
    onSuccess: (res) => {
      setPinPending(null);
      if (!res.ok || !res.word) {
        setError(res.error ?? "没认出这个位置，换个清楚的点再试");
        return;
      }
      setError("");
      setPinMode(false);
      setNotice(
        res.isNew
          ? `已钉上新词「${res.word.korean}」（${res.word.chinese}）`
          : `「${res.word.korean}」已在词库，已把标签钉在这张照片上`,
      );
      queryClient.invalidateQueries();
    },
    onError: () => {
      setPinPending(null);
      setError("点图识别失败，请稍后重试或去词库手动加词");
    },
  });

  const photo = detail.data?.photo;
  const words = detail.data?.words ?? [];

  useEffect(() => {
    for (const w of detail.data?.words ?? []) prefetchSpeech(w.language, w.korean, "word");
  }, [detail.data]);

  return (
    <div>
      <div className="mb-3 flex h-10 items-center justify-between gap-2">
        <Press
          onClick={onBack}
          ariaLabel="返回照片列表"
          className="glass-plain flex h-10 items-center gap-0.5 rounded-full bg-[var(--surface)] pl-2 pr-3.5 font-medium text-[var(--accent)]"
        >
          <ChevronLeft size={20} /> 返回
        </Press>
        {photo && (
          <div className="flex items-center gap-2">
            <span className="text-xs text-[var(--dim)]">{fmtDate(photo.createdAt)} · {words.length} 词</span>
            <Press
              onClick={() => {
                setError("");
                setNotice("");
                setPinMode((v) => !v);
              }}
              disabled={pinPoint.isPending}
              className={`flex h-9 items-center gap-1 rounded-full px-3 text-xs font-medium ${
                pinMode
                  ? "glass-tinted bg-[var(--accent)] text-white"
                  : "glass-plain bg-[var(--surface)] text-[var(--accent)]"
              }`}
            >
              <Crosshair size={14} /> {pinMode ? "取消补标" : "点图加词"}
            </Press>
          </div>
        )}
      </div>

      {detail.isPending && <p className="py-16 text-center text-[var(--dim)]">加载中…</p>}
      {detail.isError && <p className="py-16 text-center text-[var(--dim)]">加载失败，下拉重试</p>}
      {photo && (
        <>
          {pinMode && (
            <p role="status" className="mb-2.5 rounded-[14px] bg-[var(--accent)]/12 px-3.5 py-2 text-center text-xs font-medium text-[var(--accent)]">
              直接点照片里想学的那个物品，AI 会单独识别并钉上标签
            </p>
          )}
          <LabeledPhoto
            url={photo.url}
            width={photo.width}
            height={photo.height}
            alt="学习照片，单词标签钉在物品上"
            words={words}
            onWord={(w) => onWord(w, photo.id)}
            pinMode={pinMode}
            pinPending={pinPending}
            onPickPoint={(x, y) => {
              if (pinPoint.isPending) return;
              setError("");
              setPinPending({ x, y });
              pinPoint.mutate({ x, y, url: photo.url });
            }}
          />
          <p className="mt-2.5 text-center text-[13px] text-[var(--dim)]">
            {pinPoint.isPending ? "正在识别你点的物品…" : "点标签看词卡、听发音，没标到的可点右上角「点图加词」"}
          </p>
          {notice && (
            <p role="status" className="mt-3 rounded-[14px] bg-[var(--surface)] px-3.5 py-2.5 text-sm text-[var(--text)]">
              {notice}
            </p>
          )}
          <div className="mt-4 overflow-hidden rounded-[20px] bg-[var(--surface)] [&>*+*]:border-t [&>*+*]:border-[var(--border)]">
            {words.map((w) => (
              <div key={w.id} className="flex items-center gap-2 py-2 pl-4 pr-2.5">
                <button
                  type="button"
                  onClick={() => onWord(w, photo.id)}
                  aria-label={`查看 ${w.korean}`}
                  className="min-w-0 flex-1 py-1 text-left"
                >
                  <span lang={w.language} className="block truncate text-lg font-semibold text-[var(--text)]">
                    {w.korean}
                    {w.pronunciation && <span className="ml-1.5 text-sm font-normal text-[var(--accent)]">[{w.pronunciation}]</span>}
                  </span>
                  <span className="block truncate text-sm text-[var(--dim)]">
                    {w.chinese}
                    {w.etymology ? ` · ${w.etymology}` : ""} · {nextReviewLabel(w)}
                  </span>
                </button>
                <SpeakerButton word={w} speed={speed} />
              </div>
            ))}
          </div>
          {error && <p role="alert" className="mt-3 text-sm text-[var(--danger)]">{error}</p>}
          <Press
            onClick={() => (confirmDelete ? remove.mutate() : setConfirmDelete(true))}
            disabled={remove.isPending}
            className={`mt-5 flex h-12 w-full items-center justify-center gap-2 rounded-full font-medium ${
              confirmDelete
                ? "bg-[var(--danger)] text-white"
                : "glass-plain bg-[var(--surface)] text-[var(--danger)]"
            }`}
          >
            <Trash2 size={16} /> {confirmDelete ? "确认删图（未复习且无其他照片的拍照词也会删）" : "删除这张照片"}
          </Press>
        </>
      )}
    </div>
  );
}

// ---------- review ----------

function ReviewView({ language, speed, setSpeed }: { language: Language; speed: number; setSpeed: (s: number) => void }) {
  const queryClient = useQueryClient();
  const name = LANGUAGE_NAMES[language];
  const queue = useQuery({ queryKey: ["reviewQueue", language], queryFn: () => api.reviewQueue({ language }) });
  const [session, setSession] = useState<(Word & { practice?: boolean })[] | null>(null);
  const [index, setIndex] = useState(0);
  const [revealed, setRevealed] = useState(false);
  const [showHint, setShowHint] = useState(false);
  const [requeuedCounts, setRequeuedCounts] = useState<Record<number, number>>({});
  const [requeueNotice, setRequeueNotice] = useState("");
  const [doneCount, setDoneCount] = useState(0);
  const [error, setError] = useState("");

  const advanceReview = (nextNotice = "") => {
    stopSpeech();
    setError("");
    setRevealed(false);
    setShowHint(false);
    setRequeueNotice(nextNotice);
    setIndex((i) => i + 1);
  };

  const grade = useMutation({
    mutationFn: async (g: "forgot" | "fuzzy" | "known" | "easy") => {
      const current = session?.[index];
      if (!current) throw new Error("没有正在复习的词");
      // Tail re-practice after "忘了" does not re-score FSRS or inflate reviewCount.
      if (current.practice) return { res: { ok: true, nextReviewAt: null, nextIntervals: null }, grade: g, word: current };
      const res = await api.gradeWord({
        wordId: current.id,
        grade: g,
        expectedReviewCount: current.reviewCount,
      });
      return { res, grade: g, word: current };
    },
    onSuccess: ({ res, grade: g, word }) => {
      if (!word.practice) {
        for (const key of ["home", "reviewQueue", "words"]) {
          queryClient.invalidateQueries({ queryKey: [key] });
        }
      }
      if (!res.ok) {
        advanceReview("词条已变化或已在别处评分，已跳过，不计入本轮。");
        return;
      }
      if (!word.practice) setDoneCount((c) => c + 1);
      let nextNotice = "";
      if (g === "forgot") {
        const seen = requeuedCounts[word.id] ?? 0;
        if (seen < 2) {
          const refreshed = {
            ...word,
            nextReviewAt: res.nextReviewAt ?? word.nextReviewAt,
            practice: true,
          };
          setRequeuedCounts((prev) => ({ ...prev, [word.id]: seen + 1 }));
          setSession((prev) => (prev ? [...prev, refreshed] : prev));
          nextNotice = "已排到本轮末尾巩固一次（不重复计分）";
        }
      }
      advanceReview(nextNotice);
    },
    onError: () => setError("保存失败，再点一次"),
  });

  const due = queue.data?.words ?? [];
  const current = session?.[index];
  const nextWord = session?.[index + 1];

  useEffect(() => {
    if (current) {
      prefetchSpeech(current.language, current.korean, "word", true);
      if (current.exampleKo) prefetchSpeech(current.language, current.exampleKo);
    }
    if (nextWord) prefetchSpeech(nextWord.language, nextWord.korean, "word", true);
  }, [current, nextWord]);

  if (session && !current) {
    return (
      <div className="py-16 text-center">
        <span className="glass-tinted mx-auto mb-5 flex h-16 w-16 items-center justify-center rounded-full bg-[var(--accent)] text-white">
          <Check size={30} strokeWidth={2.5} />
        </span>
        <h2 className="text-2xl font-bold tracking-tight text-[var(--text)]">复习完成</h2>
        <p className="mt-2 text-[var(--dim)]">本轮已评分 {doneCount} 个词，巩固练习不重复计分。</p>
        {requeueNotice && <p role="status" className="mt-2 text-sm">{requeueNotice}</p>}
        <Press
          onClick={() => {
            setSession(null);
            setIndex(0);
            setDoneCount(0);
            setRequeuedCounts({});
            setRequeueNotice("");
            queryClient.invalidateQueries();
          }}
          className="glass-tinted mt-7 h-12 rounded-full bg-[var(--accent)] px-8 font-semibold text-white"
        >
          完成
        </Press>
      </div>
    );
  }

  if (!session) {
    return (
      <div>
        <h2 className="text-[34px] font-bold leading-tight tracking-tight text-[var(--text)]">今日复习</h2>
        {queue.isPending && <p className="py-12 text-center text-[var(--dim)]">加载中…</p>}
        {queue.isError && <p className="py-12 text-center text-[var(--dim)]">加载失败，请重试</p>}
        {queue.data && due.length === 0 && (
          <div className="py-16 text-center">
            <p className="text-lg font-medium text-[var(--text)]">现在没有待复习的词</p>
            <p className="mt-2 text-[var(--dim)]">
              {queue.data.nextDueAt
                ? `下一批 ${dueLabel(queue.data.nextDueAt)} 到期。`
                : "先去拍张照片，词会自动排进复习。"}
            </p>
          </div>
        )}
        {queue.data && due.length > 0 && (
          <>
            <p className="mt-1.5 text-[15px] leading-relaxed text-[var(--dim)]">
              {due.length} 个词到期。先看贴纸说出{name}，想不起来再点中文提示。
            </p>
            <Press
              onClick={() => {
                setSession(due);
                setIndex(0);
                setDoneCount(0);
                setRevealed(false);
                setShowHint(false);
                setRequeuedCounts({});
                setRequeueNotice("");
              }}
              className="glass-tinted mt-6 h-12 w-full rounded-full bg-[var(--accent)] text-[17px] font-semibold text-white"
            >
              开始复习（{due.length} 个）
            </Press>
            <div className="mt-6 overflow-hidden rounded-[20px] bg-[var(--surface)] [&>*+*]:border-t [&>*+*]:border-[var(--border)]">
              {due.slice(0, 20).map((w) => (
                <div key={w.id} className="flex items-center gap-3 px-4 py-2.5">
                  <AnchorThumb word={w} sizeClass="h-10 w-10" />
                  <span className="flex-1 text-[var(--text)]">{w.chinese}</span>
                  <StageDots stage={w.stage} />
                </div>
              ))}
            </div>
          </>
        )}
      </div>
    );
  }

  // active session
  if (!current) return null;
  return (
    <div>
      <div className="mb-3 flex h-8 items-center justify-between">
        <span className="text-sm font-medium text-[var(--dim)]">{index + 1} / {session.length}</span>
        <SpeedToggle speed={speed} setSpeed={setSpeed} />
      </div>
      <div className="mb-4 h-1 overflow-hidden rounded-full bg-[var(--fill-strong)]">
        <div
          className="h-full rounded-full bg-[var(--accent)] transition-all duration-300"
          style={{ width: `${(index / session.length) * 100}%` }}
        />
      </div>

      {requeueNotice && !revealed && (
        <p role="status" className="mb-3 text-center text-xs text-[var(--accent)]">{requeueNotice}</p>
      )}

      {current.stickerUrl ? (
        <div className="flex justify-center py-4">
          <div className="sticker-glow flex h-56 w-56 items-center justify-center rounded-full p-4">
            <img
              src={current.stickerUrl}
              alt={`复习物品贴纸，看实物想${name}`}
              className="sticker-cutout max-h-48 max-w-48 object-contain"
            />
          </div>
        </div>
      ) : current.photoUrl ? (
        <LabeledPhoto
          url={current.photoUrl}
          width={current.photoWidth}
          height={current.photoHeight}
          alt={`复习照片，看标记处物品想${name}`}
          words={revealed ? [current] : []}
          highlightId={current.id}
          marker={revealed ? undefined : current}
        />
      ) : (
        <div className="flex h-48 items-center justify-center rounded-[24px] bg-[var(--surface)]">
          <span className="text-3xl font-bold tracking-tight text-[var(--text)]">{current.chinese}</span>
        </div>
      )}

      {!revealed ? (
        <>
          <div className="mt-5 text-center">
            <p className="text-xl font-medium text-[var(--text)]">
              {current.photoUrl
                ? showHint
                  ? `标记处是「${current.chinese}」，${name}怎么说？`
                  : `标记处的物品，${name}怎么说？`
                : `这个词用${name}怎么说？`}
            </p>
            {current.photoUrl && !showHint && (
              <button
                type="button"
                onClick={() => setShowHint(true)}
                className="mt-2 inline-flex min-h-0 items-center gap-1 rounded-full bg-[var(--fill)] px-3 py-1 text-xs font-medium text-[var(--dim)]"
              >
                <Eye size={13} /> 看中文提示
              </button>
            )}
          </div>
          <Press
            onClick={() => {
              setRevealed(true);
              speak(current.language, current.korean, speed, `word:${current.id}:${current.korean}`, false, "word");
            }}
            className="glass-tinted mt-5 h-12 w-full rounded-full bg-[var(--accent)] text-[17px] font-semibold text-white"
          >
            想好了，翻开看
          </Press>
        </>
      ) : (
        <>
          <div className="mt-4 rounded-[24px] bg-[var(--surface)] p-5 text-center">
            <div className="flex items-center justify-center gap-3">
              <span lang={language} className="min-w-0 [overflow-wrap:anywhere] text-4xl font-bold tracking-tight text-[var(--text)]">{current.korean}</span>
              <SpeakerButton word={current} speed={speed} filled />
            </div>
            {current.pronunciation && (
              <p lang={language} className="mt-1 text-sm font-medium text-[var(--accent)]">[{current.pronunciation}]</p>
            )}
            <div className="mt-2 flex flex-wrap items-center justify-center gap-2">
              <span className="text-base font-medium text-[var(--text)]">{current.chinese}</span>
              {current.etymology && (
                <span className="rounded-full bg-[var(--fill)] px-2.5 py-0.5 text-xs text-[var(--dim)]">
                  {current.etymology}
                </span>
              )}
            </div>
            {current.romanization && <p className="mt-1 text-xs text-[var(--dim)]">[{current.romanization}]</p>}

            <CollocationsBlock language={current.language} raw={current.collocations} speed={speed} />

            {current.exampleKo && (
              <div className="mt-4 rounded-[16px] bg-[var(--fill)] p-3.5 text-left">
                <ExampleSentence
                  language={current.language}
                  ko={current.exampleKo}
                  zh={current.exampleZh}
                  speed={speed}
                  highlightWord={current.korean}
                />
                <ShadowingBar language={current.language} compareText={current.exampleKo} speed={speed} />
              </div>
            )}
          </div>
          {error && <p role="alert" className="mt-3 text-center text-sm text-[var(--danger)]">{error}</p>}
          <div className="review-grades mt-4">
            {current.practice ? (
              <div className="grid grid-cols-2 gap-2.5">
                <Press
                  disabled={grade.isPending}
                  onClick={() => grade.mutate("forgot")}
                  className="glass-plain flex h-12 items-center justify-center rounded-[20px] bg-[var(--surface)] text-[15px] font-semibold text-[var(--danger)]"
                >
                  {(requeuedCounts[current.id] ?? 0) < 2 ? "还是忘了，再练一次" : "到期再练"}
                </Press>
                <Press
                  disabled={grade.isPending}
                  onClick={() => grade.mutate("known")}
                  className="glass-tinted flex h-12 items-center justify-center rounded-[20px] bg-[var(--accent)] text-[15px] font-semibold text-white"
                >
                  记住了，下一个
                </Press>
              </div>
            ) : (
              <div className="grid grid-cols-4 gap-2">
                <Press
                  disabled={grade.isPending}
                  onClick={() => grade.mutate("forgot")}
                  className="glass-plain flex h-14 flex-col items-center justify-center rounded-[20px] bg-[var(--surface)] text-[var(--danger)]"
                >
                  <span className="text-[15px] font-semibold leading-tight">忘了</span>
                  <span className="mt-0.5 text-[11px] opacity-80">{current.nextIntervals.forgot}</span>
                </Press>
                <Press
                  disabled={grade.isPending}
                  onClick={() => grade.mutate("fuzzy")}
                  className="glass-plain flex h-14 flex-col items-center justify-center rounded-[20px] bg-[var(--surface)] text-[var(--text)]"
                >
                  <span className="text-[15px] font-medium leading-tight">模糊</span>
                  <span className="mt-0.5 text-[11px] text-[var(--dim)]">{current.nextIntervals.fuzzy}</span>
                </Press>
                <Press
                  disabled={grade.isPending}
                  onClick={() => grade.mutate("known")}
                  className="glass-tinted flex h-14 flex-col items-center justify-center rounded-[20px] bg-[var(--accent)] text-white"
                >
                  <span className="text-[15px] font-semibold leading-tight">认识</span>
                  <span className="mt-0.5 text-[11px] opacity-90">{current.nextIntervals.known}</span>
                </Press>
                <Press
                  disabled={grade.isPending}
                  onClick={() => grade.mutate("easy")}
                  className="glass-plain flex h-14 flex-col items-center justify-center rounded-[20px] bg-[var(--surface)] text-[var(--accent)]"
                >
                  <span className="text-[15px] font-medium leading-tight">简单</span>
                  <span className="mt-0.5 text-[11px] opacity-80">{current.nextIntervals.easy}</span>
                </Press>
              </div>
            )}
          </div>
          <p className="mt-2 text-center text-xs text-[var(--dim)]">
            {current.practice ? `本轮巩固练习 · 下次复习 ${dueLabel(current.nextReviewAt)}` : "Anki FSRS-5 动态排期 · 目标记住率 90%"}
          </p>
        </>
      )}
    </div>
  );
}

// ---------- library ----------

function LibraryView({
  language,
  speed,
  onWord,
}: {
  language: Language;
  speed: number;
  onWord: (w: Word) => void;
}) {
  const queryClient = useQueryClient();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<LibraryFilter>("all");
  const [showAdd, setShowAdd] = useState(false);
  const name = LANGUAGE_NAMES[language];
  const [newKorean, setNewKorean] = useState("");
  const [newChinese, setNewChinese] = useState("");
  const [addError, setAddError] = useState("");

  // Fetch once and filter client-side: IME composition for Korean stays
  // instantaneous with zero redundant RPC round-trips.
  const words = useQuery({
    queryKey: ["words", language, ""],
    queryFn: () => api.listWords({ language, query: "" }),
  });

  useEffect(() => {
    for (const word of words.data?.words ?? []) enqueueSticker(word);
    warmLibrary(words.data?.words ?? []);
  }, [words.data]);

  const add = useMutation({
    mutationFn: () => api.addWord({ language, korean: newKorean.trim(), chinese: newChinese.trim() }),
    onSuccess: (res) => {
      if (!res.ok) {
        setAddError(res.error ?? "添加失败");
        return;
      }
      setNewKorean("");
      setNewChinese("");
      setAddError("");
      setShowAdd(false);
      queryClient.invalidateQueries();
    },
    onError: () => setAddError("添加失败，请重试"),
  });

  const all = words.data?.words ?? [];
  const counts = useMemo(
    () => ({
      all: all.length,
      due: all.filter((w) => w.due).length,
      mastered: all.filter((w) => w.stage >= MASTERED_STAGE).length,
    }),
    [all],
  );

  const list = useMemo(() => {
    const q = query.trim().toLowerCase();
    return all.filter((w) => {
      if (filter === "due" && !w.due) return false;
      if (filter === "mastered" && w.stage < MASTERED_STAGE) return false;
      if (!q) return true;
      return (
        w.korean.toLowerCase().includes(q) ||
        w.chinese.includes(q) ||
        w.pronunciation.toLowerCase().includes(q) ||
        w.romanization.toLowerCase().includes(q) ||
        w.etymology.toLowerCase().includes(q)
      );
    });
  }, [all, filter, query]);

  const exportTsv = () => {
    if (all.length === 0) return;
    const tsv = buildAnkiTsv(all, language);
    const url = URL.createObjectURL(new Blob([tsv], { type: "text/tab-separated-values;charset=utf-8" }));
    const a = document.createElement("a");
    const today = new Date().toISOString().slice(0, 10).replace(/-/g, "");
    a.href = url;
    a.download = `拍照学${name}-词库-${today}.tsv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  return (
    <div>
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-[34px] font-bold leading-tight tracking-tight text-[var(--text)]">词库</h2>
        <div className="flex items-center gap-2">
          {all.length > 0 && (
            <Press
              onClick={exportTsv}
              ariaLabel="导出 Anki TSV 词表"
              className="glass-plain flex h-10 items-center gap-1 rounded-full bg-[var(--surface)] px-3.5 text-sm font-medium text-[var(--text)]"
            >
              <Download size={15} /> 导出
            </Press>
          )}
          <Press
            onClick={() => setShowAdd((v) => !v)}
            className="glass-tinted flex h-10 items-center gap-1 rounded-full bg-[var(--accent)] px-4 font-medium text-white"
          >
            <Plus size={17} strokeWidth={2.5} /> 加词
          </Press>
        </div>
      </div>

      {showAdd && (
        <form
          className="mt-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (!newKorean.trim()) {
              setAddError(`先填${name}词`);
              return;
            }
            setAddError("");
            add.mutate();
          }}
        >
          <FormGroup>
            <FormRow label={`${name}词`}>
              <input {...FIELDS.addWord.korean} aria-label={`${name}词`} placeholder={language === "en" ? "如 shopping bag" : "如 냉장고"} className={formInputCls} value={newKorean} onChange={(e) => setNewKorean(e.target.value)} />
            </FormRow>
            <FormRow label="中文意思">
              <input {...FIELDS.addWord.chinese} aria-label="中文意思（可空，自动补全）" placeholder="可空，自动补全词源与例句" className={formInputCls} value={newChinese} onChange={(e) => setNewChinese(e.target.value)} />
            </FormRow>
          </FormGroup>
          {addError && <p role="alert" className="mt-2.5 text-sm text-[var(--danger)]">{addError}</p>}
          <Press
            type="submit"
            disabled={add.isPending}
            className="glass-tinted mt-3 flex h-12 w-full items-center justify-center rounded-full bg-[var(--accent)] font-semibold text-white"
          >
            {add.isPending ? "补全词源与例句中…" : "加入词库"}
          </Press>
        </form>
      )}

      <div className="mt-4">
        <SearchField language={language} value={query} onChange={setQuery} />
      </div>

      {all.length > 0 && (
        <div className="mt-3">
          <Segmented<LibraryFilter>
            variant="small"
            ariaLabel="词库筛选"
            value={filter}
            onChange={setFilter}
            options={[
              { value: "all", label: `全部 ${counts.all}` },
              { value: "due", label: `待复习 ${counts.due}` },
              { value: "mastered", label: `已掌握 ${counts.mastered}` },
            ]}
          />
        </div>
      )}

      {words.isPending && <p className="py-12 text-center text-[var(--dim)]">加载中…</p>}
      {words.data && list.length === 0 && (
        <p className="py-12 text-center text-[var(--dim)]">
          {query ? "没搜到这个词" : filter === "due" ? "目前没有待复习的词" : filter === "mastered" ? "还没有已掌握的词，继续复习吧" : "词库还是空的，去拍第一张照片吧"}
        </p>
      )}
      {list.length > 0 && (
        <div className="mt-4 overflow-hidden rounded-[20px] bg-[var(--surface)] [&>*+*]:border-t [&>*+*]:border-[var(--border)]">
          {list.map((w) => (
            <div key={w.id} ref={observeSpeech} data-speech={w.korean} data-language={w.language} className="flex items-center gap-3 py-2 pl-3 pr-2.5">
              <button
                type="button"
                onClick={() => onWord(w)}
                aria-label={`查看 ${w.korean}`}
                className="flex min-w-0 flex-1 items-center gap-3 py-0.5 text-left"
              >
                <AnchorThumb word={w} sizeClass="h-12 w-12" />
                <span className="min-w-0 flex-1">
                  <span lang={w.language} className="block truncate text-lg font-semibold text-[var(--text)]">
                    {w.korean}
                    <span className="ml-2 text-sm font-normal text-[var(--dim)]">{w.chinese}</span>
                  </span>
                  <span className="mt-0.5 flex items-center gap-2 text-sm text-[var(--dim)]">
                    <StageDots stage={w.stage} />
                    <span className={`shrink-0 whitespace-nowrap ${w.due ? "font-semibold text-[var(--accent)]" : ""}`}>{nextReviewLabel(w)}</span>
                    {w.etymology && <span className="min-w-0 truncate">· {w.etymology}</span>}
                  </span>
                </span>
              </button>
              <SpeakerButton word={w} speed={speed} />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ---------- app ----------

export function App() {
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<Tab>("photos");
  const [homeView, setHomeView] = useState<HomeViewMode>("stickers");
  const [photoId, setPhotoId] = useState<number | null>(null);
  const [selectedWordId, setSelectedWordId] = useState<number | null>(null);
  const [selectedPhotoContextId, setSelectedPhotoContextId] = useState<number | null>(null);
  const [speed, setSpeedState] = useState<number>(() => {
    try {
      return localStorage.getItem("tts-speed") === "0.7" ? 0.7 : 1;
    } catch {
      return 1;
    }
  });
  const setSpeed = (s: number) => {
    setSpeedState(s);
    try {
      localStorage.setItem("tts-speed", String(s));
    } catch {
      // Storage can be disabled in a WebView.
    }
    applySpeechRate(s);
  };
  const speechStatus = useSpeechStatus();
  const [pending, setPending] = useState<PendingPayload | null>(loadPendingFromStorage);
  const [language, setLanguage] = useState<Language>(() => {
    if (pending) return pending.language;
    try {
      return localStorage.getItem(LANGUAGE_STORAGE_KEY) === "en" ? "en" : "ko";
    } catch {
      return "ko";
    }
  });
  const [settingsOpen, setSettingsOpen] = useState(false);
  const name = LANGUAGE_NAMES[language];
  const [previewUrl, setPreviewUrl] = useState("");
  const [stored, setStored] = useState(true);
  const restoredUpload = useRef(pending);
  const [compressing, setCompressing] = useState(false);
  const uploadLock = useRef<string | null>(pending?.uploadId ?? null);
  const [uploadError, setUploadError] = useState(pending ? "上次照片还没识别完成，可以直接点重试" : "");
  const [revealQueue, setRevealQueue] = useState<{
    photoId: number;
    ids: number[];
    index: number;
  } | null>(null);
  const [analyzeStep, setAnalyzeStep] = useState(0);
  const [analyzeNotice, setAnalyzeNotice] = useState("");
  const cameraRef = useRef<HTMLInputElement>(null);
  const albumRef = useRef<HTMLInputElement>(null);

  function changeLanguage(next: Language) {
    if (next === language || uploadLock.current) return;
    stopSpeech();
    prefetchQueue.length = 0;
    prefetchQueued.clear();
    backgroundWords.clear();
    scheduledWords = new WeakSet<Word>();
    setLanguage(next);
    setHomeView("stickers");
    setAnalyzeNotice("");
    setUploadError("");
    try {
      localStorage.setItem(LANGUAGE_STORAGE_KEY, next);
    } catch {
      // The current session still works when WebView storage is disabled.
    }
  }

  const home = useQuery({ queryKey: ["home", language], queryFn: () => api.getHome({ language }) });
  const nextDueAt = home.data?.nextDueAt;
  useEffect(() => {
    const refresh = () => {
      if (document.hidden) return;
      for (const key of ["home", "reviewQueue", "words", "photo"]) {
        queryClient.invalidateQueries({ queryKey: [key] });
      }
    };
    const delay = nextDueAt ? Date.parse(nextDueAt) - Date.now() + 250 : null;
    const timer = delay == null ? undefined : window.setTimeout(refresh, Math.min(2_147_000_000, Math.max(1000, delay)));
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [nextDueAt, home.dataUpdatedAt, queryClient]);
  // Keep the open word sheet in sync with fresh data after edits.
  const allWords = useQuery({
    queryKey: ["words", language, ""],
    queryFn: () => api.listWords({ language, query: "" }),
    enabled: selectedWordId != null && selectedPhotoContextId == null,
  });
  const contextId = revealQueue?.photoId ?? selectedPhotoContextId;
  const contextPhoto = useQuery({
    queryKey: ["photo", contextId],
    queryFn: () => api.getPhoto({ photoId: contextId! }),
    enabled: contextId != null,
  });

  useEffect(() => {
    if (!pending) return;
    let url: string;
    try {
      url = base64ToBlobUrl(pending.dataBase64, pending.mimeType);
    } catch {
      setUploadError("暂存照片不完整，请放弃后重新选取");
      return;
    }
    if (restoredUpload.current === pending) {
      setStored(savePendingToStorage(pending));
      restoredUpload.current = null;
    }
    setPreviewUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [pending]);

  const analyze = useMutation({
    mutationFn: (p: PendingPayload) => api.analyzePhoto(p),
    onSuccess: async (res, p) => {
      if (uploadLock.current !== p.uploadId) {
        if (res.ok) queryClient.invalidateQueries();
        return;
      }
      if (!res.ok || res.photoId == null) {
        setUploadError(res.error ?? "识别失败，请重试");
        return;
      }
      const id = res.photoId;
      queryClient.invalidateQueries();
      const detail = await queryClient.fetchQuery({
        queryKey: ["photo", id], queryFn: () => api.getPhoto({ photoId: id }),
      }).catch(() => null);
      if (uploadLock.current !== p.uploadId) return;
      uploadLock.current = null;
      setUploadError("");
      savePendingToStorage(null);
      setPending(null);
      setPreviewUrl("");
      setAnalyzeNotice(res.knownWordCount > 0
        ? `识别 ${res.wordCount} 个词，新词 ${res.newWordCount} 个，${res.knownWordCount} 个已在词库。` : "");
      stopSpeech();
      setSelectedWordId(null);
      setTab("photos");
      if (detail?.words.length) {
        setRevealQueue({ photoId: id, ids: detail.words.map((word) => word.id), index: 0 });
        setPhotoId(null);
      } else {
        setPhotoId(id);
      }
    },
    onError: (_error, p) => {
      if (uploadLock.current === p.uploadId) setUploadError("识别失败，可以直接重试");
    },
  });

  // Gentle staged progress copy while waiting ~20s for vision inference.
  useEffect(() => {
    if (!analyze.isPending) {
      setAnalyzeStep(0);
      return;
    }
    const t1 = window.setTimeout(() => setAnalyzeStep(1), 4000);
    const t2 = window.setTimeout(() => setAnalyzeStep(2), 11000);
    return () => {
      window.clearTimeout(t1);
      window.clearTimeout(t2);
    };
  }, [analyze.isPending]);

  async function handleFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || uploadLock.current || analyze.isPending) return;
    uploadLock.current = "compressing";
    setSettingsOpen(false);
    stopSpeech();
    setCompressing(true);
    setUploadError("");
    try {
      const compressed = await compressImage(file, language);
      uploadLock.current = compressed.uploadId;
      setStored(savePendingToStorage(compressed));
      setPending(compressed);
      analyze.mutate(compressed);
    } catch {
      uploadLock.current = null;
      setUploadError("这张照片读不出来，换一张试试");
    } finally {
      setCompressing(false);
    }
  }

  function dismissScan() {
    uploadLock.current = null;
    analyze.reset();
    savePendingToStorage(null);
    setPending(null);
    setPreviewUrl("");
    setUploadError("");
  }

  const photos: PhotoMeta[] = home.data?.photos ?? [];
  const recentWords: Word[] = home.data?.recentWords ?? [];
  const duePreview: Word[] = home.data?.duePreview ?? [];
  const totalWords = home.data?.totalWords ?? 0;
  const dueCount = home.data?.dueCount ?? 0;
  const dateGroups = useMemo(() => groupWordsByDate(recentWords), [recentWords]);

  // Auto-cut stickers for every word on the home wall that lacks one
  // (backfills the existing library on first open, then only new words).
  useEffect(() => {
    onStickerDone = () => {
      queryClient.invalidateQueries({ queryKey: ["home"] });
      queryClient.invalidateQueries({ queryKey: ["words"] });
      queryClient.invalidateQueries({ queryKey: ["photo"] });
    };
    return () => {
      onStickerDone = null;
    };
  }, [queryClient]);
  useEffect(() => {
    for (const word of [...recentWords, ...duePreview]) enqueueSticker(word);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [home.data]);

  useEffect(() => {
    for (const w of duePreview) prefetchSpeech(w.language, w.korean, "word", true);
    warmLibrary(recentWords);
  }, [recentWords, duePreview]);

  const photoWords = contextPhoto.data?.words;
  const revealId = revealQueue?.ids[revealQueue.index];
  const revealWord = photoWords?.find((w) => w.id === revealId);
  const advanceReveal = () => {
    setRevealQueue((q) => {
      if (!q || q.photoId !== revealQueue?.photoId || q.ids[q.index] !== revealId) return q;
      return q.index + 1 < q.ids.length ? { ...q, index: q.index + 1 } : null;
    });
  };
  useEffect(() => {
    if (!revealQueue || !photoWords) return;
    if (!revealWord) {
      stopSpeech();
      advanceReveal();
      return;
    }
    const next = photoWords.find((w) => w.id === revealQueue.ids[revealQueue.index + 1]);
    if (next) {
      enqueueSticker(next);
      prefetchSpeech(next.language, next.korean, "word", true);
    }
    enqueueSticker(revealWord);
    prefetchSpeech(revealWord.language, revealWord.korean, "word", true);
    for (const w of photoWords) enqueueSticker(w);
  }, [revealQueue, photoWords, revealWord]);

  // Selected word may come from photo detail before library query loads;
  // fall back to a snapshot passed through onWord.
  const [wordSnapshot, setWordSnapshot] = useState<Word | null>(null);
  const [wordSiblings, setWordSiblings] = useState<Word[]>([]);
  const openWord = (w: Word, fromPhotoId: number | null = null, siblings: Word[] = []) => {
    setWordSnapshot(w);
    setSelectedWordId(w.id);
    setSelectedPhotoContextId(fromPhotoId);
    setWordSiblings(siblings);
  };
  const sourceWords = selectedPhotoContextId == null ? allWords.data?.words : photoWords;
  const sheetWord = sourceWords?.find((w) => w.id === selectedWordId) ?? wordSnapshot;
  const activeSiblings = selectedPhotoContextId != null
    ? (photoWords ?? [])
    : wordSiblings.length > 0 ? wordSiblings : (allWords.data?.words ?? recentWords);

  useEffect(() => {
    if (selectedWordId == null) {
      setWordSnapshot(null);
      setSelectedPhotoContextId(null);
      setWordSiblings([]);
    }
  }, [selectedWordId]);

  const sheetOpen = !!revealQueue || selectedWordId != null || (tab === "photos" && !photoId && !!pending);
  useEffect(() => {
    if (!sheetOpen) return;
    const root = document.documentElement;
    const rootOverflow = root.style.overflowY;
    const bodyOverflow = document.body.style.overflowY;
    root.style.overflowY = document.body.style.overflowY = "hidden";
    return () => {
      root.style.overflowY = rootOverflow;
      document.body.style.overflowY = bodyOverflow;
    };
  }, [sheetOpen]);

  const navLabel = (icon: ReactNode, text: string, badge?: number) => (
    <span className="relative flex flex-col items-center gap-0.5">
      {icon}
      <span>{text}</span>
      {badge != null && badge > 0 && (
        <span className="absolute -right-5 -top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-[var(--accent)] px-1 text-[10px] font-bold leading-none text-white">
          {badge}
        </span>
      )}
    </span>
  );

  return (
    <div className="min-h-dvh bg-[var(--bg)]">
      <SafeAreaTopScrim backgroundColor="var(--bg)" />
      <main className="mx-auto w-full max-w-lg px-4 pb-32 pt-3">
        {tab === "photos" && photoId != null ? (
          <>
            {analyzeNotice && (
              <p
                role="status"
                className="mb-3 rounded-[16px] bg-[var(--surface)] px-4 py-3 text-sm leading-relaxed text-[var(--dim)]"
              >
                {analyzeNotice}
              </p>
            )}
            <PhotoView
              photoId={photoId}
              speed={speed}
              onBack={() => {
                stopSpeech();
                setPhotoId(null);
                setAnalyzeNotice("");
              }}
              onWord={(w, fromPhotoId) => { stopSpeech(); openWord(w, fromPhotoId); }}
            />
          </>
        ) : tab === "review" ? (
          <ReviewView language={language} speed={speed} setSpeed={setSpeed} />
        ) : tab === "library" ? (
          <LibraryView language={language} speed={speed} onWord={(w) => { stopSpeech(); openWord(w, null); }} />
        ) : (
          <div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Segmented<HomeViewMode>
                variant="small"
                ariaLabel="首页展示切换"
                value={homeView}
                onChange={setHomeView}
                options={[
                  { value: "stickers", label: "贴纸墙" },
                  { value: "album", label: `原图 ${photos.length}` },
                ]}
              />
              <div className="flex shrink-0 items-center gap-2">
                <Press
                  disabled={compressing}
                  onClick={() => albumRef.current?.click()}
                  ariaLabel="从相册选照片"
                  className="flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full bg-[var(--surface)] px-3 text-xs font-medium text-[var(--text)] shadow-sm"
                >
                  <ImagePlus size={15} className="text-[var(--warm)]" /> 相册
                </Press>
                <button
                  type="button"
                  aria-label={`设置，当前学习${name}`}
                  aria-expanded={settingsOpen}
                  disabled={compressing || !!pending}
                  onClick={() => setSettingsOpen((open) => !open)}
                  className="flex h-9 items-center gap-1.5 rounded-full bg-[var(--surface)] px-3 text-xs font-semibold text-[var(--text)] shadow-sm active:scale-95"
                >
                  <Settings size={16} className="text-[var(--dim)]" /> {name}
                </button>
              </div>
            </div>

            {settingsOpen && (
              <section aria-label="设置" className="mt-4 rounded-[22px] bg-[var(--surface)] px-4 pb-4 pt-2 text-[var(--text)] shadow-sm">
                <div className="flex items-center justify-between">
                  <h2 className="text-lg font-bold">设置</h2>
                  <button type="button" aria-label="关闭设置" onClick={() => setSettingsOpen(false)}
                    className="-mr-2 flex h-10 w-10 items-center justify-center text-[var(--dim)]">
                    <X size={18} />
                  </button>
                </div>
                <div className="flex min-h-14 items-center justify-between gap-3">
                  <span className="text-[15px] font-medium">学习语言</span>
                  <Segmented<Language>
                    variant="small"
                    className="w-36"
                    ariaLabel="学习语言"
                    value={language}
                    onChange={changeLanguage}
                    options={[{ value: "ko", label: "韩语" }, { value: "en", label: "英语" }]}
                  />
                </div>
                <div className="flex min-h-14 items-center justify-between gap-3 border-t border-[var(--border)]">
                  <span className="text-[15px] font-medium">朗读速度</span>
                  <SpeedToggle speed={speed} setSpeed={setSpeed} />
                </div>
                <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
                  照片、单词和复习进度按语言分开保存。切换后，原来的记录都会保留。
                </p>
              </section>
            )}

            <input ref={cameraRef} type="file" accept="image/*" capture="environment" aria-label="拍照" className="hidden" onChange={handleFile} />
            <input ref={albumRef} type="file" accept="image/*" aria-label="从相册选照片" className="hidden" onChange={handleFile} />

            {pending ? (
              <CaptureScanOverlay
                previewUrl={previewUrl}
                isPending={analyze.isPending}
                stageText={`${name} · ${ANALYZE_STAGES[analyzeStep] ?? ANALYZE_STAGES[0]}`}
                errorText={stored ? uploadError : `${uploadError}。照片仅在本页保留，请勿刷新`}
                onRetry={() => {
                  if (analyze.isPending || uploadLock.current !== pending.uploadId) return;
                  setUploadError("");
                  analyze.mutate(pending);
                }}
                onCancel={dismissScan}
              />
            ) : (
              uploadError && <p role="alert" className="mt-3 text-sm text-[var(--danger)]">{uploadError}</p>
            )}

            {dueCount > 0 && !pending && (
              <button
                type="button"
                onClick={() => { stopSpeech(); setTab("review"); }}
                className="mt-4 flex w-full items-center gap-3 rounded-full bg-[var(--surface)] py-2 pl-2.5 pr-4 text-left shadow-sm transition-transform active:scale-[0.98]"
              >
                {duePreview.length > 0 && (
                  <span className="flex shrink-0 -space-x-1.5">
                    {duePreview.slice(0, 3).map((w) => (
                      <span
                        key={w.id}
                        className="flex h-8 w-8 items-center justify-center rounded-full bg-[var(--bg)] p-1 ring-2 ring-[var(--surface)]"
                      >
                        <AnchorThumb word={w} sizeClass="h-full w-full" roundedClass="rounded-full" />
                      </span>
                    ))}
                  </span>
                )}
                <span className="min-w-0 flex-1 truncate text-sm font-medium text-[var(--text)]">
                  今日待复习 <strong className="text-[var(--warm)]">{dueCount}</strong> 个单词
                </span>
                <span className="shrink-0 text-xs font-semibold text-[var(--warm)]">开始 →</span>
              </button>
            )}

            {home.isPending && <p className="py-12 text-center text-[var(--dim)]">加载中…</p>}
            {home.isError && <p className="py-12 text-center text-[var(--dim)]">加载失败，请重新打开</p>}

            {home.data && totalWords === 0 && photos.length === 0 && !pending && (
              <div className="py-20 text-center">
                <p className="date-serif text-2xl font-medium text-[var(--text)]">拍下身边的第一个物品</p>
                <p className="mx-auto mt-2.5 max-w-xs text-sm leading-relaxed text-[var(--dim)]">
                  点下彩色快门，把身边的物品变成{name}贴纸。点贴纸听发音，点单词看例句。
                </p>
              </div>
            )}

            {(recentWords.length > 0 || photos.length > 0) && (
              <div className="mt-6 pb-16">
                {homeView === "stickers" ? (
                  dateGroups.length > 0 ? (
                    <div className="space-y-9">
                      {dateGroups.map((group) => (
                        <section key={group.key}>
                          <header className="mb-5 px-1">
                            <h2 className="date-serif text-[28px] font-medium leading-tight tracking-tight text-[var(--text)]">
                              {group.label}
                            </h2>
                            <p className="mt-0.5 text-xs text-[var(--dim)]">{group.words.length} 个单词</p>
                          </header>
                          <div className="grid grid-cols-2 gap-x-5 gap-y-8">
                            {group.words.map((w, i) => (
                              <StickerTile
                                key={w.id}
                                word={w}
                                index={i}
                                speed={speed}
                                onSelect={(word) => openWord(word, null, group.words)}
                              />
                            ))}
                          </div>
                        </section>
                      ))}
                      {totalWords > recentWords.length && (
                        <Press
                          onClick={() => { stopSpeech(); setTab("library"); }}
                          className="glass-plain flex h-11 w-full items-center justify-center rounded-full bg-[var(--surface)] text-sm font-medium text-[var(--text)]"
                        >
                          查看全部 {totalWords} 个词 →
                        </Press>
                      )}
                    </div>
                  ) : (
                    <p className="py-10 text-center text-sm text-[var(--dim)]">还没有收集到贴纸，点下方快门拍一张试试</p>
                  )
                ) : photos.length > 0 ? (
                  <div className="grid grid-cols-2 gap-3.5">
                    {photos.map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => {
                          setAnalyzeNotice("");
                          stopSpeech();
                          setPhotoId(p.id);
                        }}
                        aria-label={`${fmtDate(p.createdAt)}的照片，${p.wordCount} 个词`}
                        className="text-left"
                      >
                        <span className="block overflow-hidden rounded-[20px] bg-black">
                          <img src={p.url} alt="" className="aspect-[4/5] w-full object-cover" loading="lazy" />
                        </span>
                        <span className="mt-1.5 block px-0.5 text-[13px] text-[var(--dim)]">
                          {p.wordCount} 个词 · {fmtDate(p.createdAt)}
                        </span>
                      </button>
                    ))}
                  </div>
                ) : (
                  <p className="py-10 text-center text-sm text-[var(--dim)]">暂无原图照片</p>
                )}
              </div>
            )}

            {/* Floating CapWords-style four-color orbiting shutter above the bottom nav */}
            {!pending && (
              <div
                className="pointer-events-none fixed inset-x-0 z-30 flex justify-center"
                style={{ bottom: "calc(env(safe-area-inset-bottom, 0px) + 5.75rem)" }}
              >
                <button
                  type="button"
                  disabled={compressing}
                  aria-label={compressing ? "正在处理照片" : `拍照学${name}`}
                  onClick={() => cameraRef.current?.click()}
                  className="pointer-events-auto relative flex h-[70px] w-[70px] items-center justify-center rounded-full bg-[var(--surface)] shadow-[0_10px_28px_rgba(20,24,38,0.18)] transition-transform active:scale-90"
                >
                  <CapRing size={66} />
                  <Camera size={24} strokeWidth={2.1} className="absolute text-[var(--text)]" />
                </button>
              </div>
            )}
          </div>
        )}
      </main>

      <nav aria-label="主导航" className="fixed inset-x-0 bottom-safe-offset-3 z-30 px-4">
        <Segmented
          variant="nav"
          ariaLabel="主导航"
          className="mx-auto w-full max-w-[26rem]"
          value={tab}
          onChange={(key) => {
            stopSpeech();
            setSettingsOpen(false);
            setTab(key);
            if (key === "photos") {
              setPhotoId(null);
              setAnalyzeNotice("");
            }
          }}
          options={[
            { value: "photos", label: navLabel(<Camera size={20} />, "贴纸"), ariaLabel: "贴纸首页" },
            {
              value: "review",
              label: navLabel(<RotateCcw size={20} />, "复习", dueCount),
              ariaLabel: dueCount > 0 ? `复习，${dueCount} 个待复习` : "复习",
            },
            { value: "library", label: navLabel(<BookOpen size={20} />, "词库"), ariaLabel: "词库" },
          ]}
        />
      </nav>

      {(speechStatus.kind === "loading" || speechStatus.kind === "error") && (
        <div
          role="status"
          aria-live="polite"
          className="fixed inset-x-0 bottom-24 z-50 mx-auto w-fit max-w-[90vw]"
        >
          <GlassCard material="tinted" className="rounded-full bg-white/85">
            <span className="flex items-center gap-2 px-4 py-2.5 text-sm font-medium text-[#1d1d1f]">
              {speechStatus.kind === "loading" ? (
                <>
                  <Loader2 size={16} className="animate-spin" />
                  正在生成发音…
                </>
              ) : (
                <>
                  <Volume2 size={16} />
                  {speechStatus.message}
                </>
              )}
            </span>
          </GlassCard>
        </div>
      )}

      {revealWord && revealQueue ? (
        <WordSheet
          key={`reveal-${revealWord.id}`}
          word={revealWord}
          siblings={[]}
          photoContextId={revealQueue.photoId}
          revealMode
          revealPosition={{ current: revealQueue.index + 1, total: revealQueue.ids.length }}
          onKeepReveal={() => { stopSpeech(); advanceReveal(); }}
          onDiscardReveal={advanceReveal}
          onRetakeReveal={() => {
            stopSpeech();
            setRevealQueue(null);
            cameraRef.current?.click();
          }}
          onOpenOriginalPhoto={() => {
            stopSpeech();
            const targetId = revealQueue.photoId;
            setRevealQueue(null);
            setPhotoId(targetId);
          }}
          speed={speed}
          setSpeed={setSpeed}
          onSelectWord={() => undefined}
          onClose={() => { stopSpeech(); setRevealQueue(null); }}
        />
      ) : sheetWord && selectedWordId != null ? (
        <WordSheet
          key={sheetWord.id}
          word={sheetWord}
          siblings={activeSiblings}
          photoContextId={selectedPhotoContextId}
          speed={speed}
          setSpeed={setSpeed}
          onSelectWord={(next) => {
            setWordSnapshot(next);
            setSelectedWordId(next.id);
          }}
          onClose={() => { stopSpeech(); setSelectedWordId(null); }}
        />
      ) : null}
    </div>
  );
}
