import {
  useEffect,
  useLayoutEffect,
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
  Pencil,
  Play,
  Plus,
  RotateCcw,
  Search,
  Square,
  Trash2,
  Volume2,
  X,
} from "lucide-react";
import type { Actions } from "../../server/src/actions";
import { api, type ApiResponse } from "./api";
import { GlassCard } from "./components/liquid-glass/glass-card";

const FIELDS = actionFields<typeof Actions>();

setFailureNoticeText((_error, message) =>
  /[一-鿿]/.test(message) ? message : "操作失败，请重试",
);

type Word = ApiResponse<typeof api, "listWords">["words"][number];
type PhotoMeta = ApiResponse<typeof api, "getHome">["photos"][number];
type Tab = "photos" | "review" | "library";
type HomeViewMode = "stickers" | "album";
type LibraryFilter = "all" | "due" | "mastered";

const MASTERED_STAGE = 5;
const PENDING_STORAGE_KEY = "pzxhy-pending-v1";
const ANALYZE_STAGES = [
  "正在上传并识别画面物品…",
  "正在拆分汉字词、音变与高频搭配…",
  "正在生成生活例句并钉上标签…",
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

/**
 * Slices an example sentence from `startIndex` up to and including the next
 * punctuation token (comma / period / question / exclamation), matching the
 * tap-a-word-to-next-punctuation reading habit.
 */
function sliceToPunctuation(tokens: string[], startIndex: number): { endIndex: number; text: string } {
  const punct = /[,.;:?!，。；：？！…]["'”’)\]]*$/;
  let endIndex = tokens.length - 1;
  for (let i = startIndex; i < tokens.length; i++) {
    if (punct.test(tokens[i] ?? "")) {
      endIndex = i;
      break;
    }
  }
  return { endIndex, text: tokens.slice(startIndex, endIndex + 1).join(" ") };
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
      const halfW = Math.min(18, Math.max(9, word.korean.length * 2.1 + 5));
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

function buildAnkiTsv(words: Word[]): string {
  const esc = (s: string) => s.replace(/[\t\r\n]+/g, " ").trim();
  const header = ["韩语", "音变读音", "中文", "词源/汉字拆解", "常用搭配", "韩语例句", "例句翻译", "罗马音"].join("\t");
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
      w.romanization,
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
 * iOS segmented control: the selection is a glass lens that slides and
 * settles with a spring. Used for the floating tab bar, filters, and speed toggle.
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
  const lensRef = useRef<HTMLSpanElement>(null);
  const lx = useRef<Spring>({ x: 0, v: 0 });
  const lw = useRef<Spring>({ x: 0, v: 0 });
  const placed = useRef(false);
  const raf = useRef(0);
  const last = useRef(0);
  const target = useRef({ left: 0, width: 0 });

  const paint = () => {
    const lens = lensRef.current;
    if (lens) {
      lens.style.transform = `translateX(${lx.current.x}px)`;
      lens.style.width = `${lw.current.x}px`;
    }
  };

  const measure = () => {
    const idx = options.findIndex((o) => o.value === value);
    const seg = segRefs.current[idx];
    if (!seg) return;
    target.current = { left: seg.offsetLeft, width: seg.offsetWidth };
    if (!placed.current || prefersReducedMotion()) {
      lx.current = { x: target.current.left, v: 0 };
      lw.current = { x: target.current.width, v: 0 };
      placed.current = true;
      paint();
      return;
    }
    cancelAnimationFrame(raf.current);
    last.current = performance.now();
    const tick = (now: number) => {
      const dt = Math.min(0.032, (now - last.current) / 1000);
      last.current = now;
      stepSpring(lx.current, target.current.left, 16, 0.72, dt);
      stepSpring(lw.current, target.current.width, 16, 0.72, dt);
      paint();
      if (!springSettled(lx.current, target.current.left) || !springSettled(lw.current, target.current.width)) {
        raf.current = requestAnimationFrame(tick);
      }
    };
    raf.current = requestAnimationFrame(tick);
  };

  useLayoutEffect(measure, [value, options]);
  useEffect(() => {
    const onResize = () => {
      placed.current = false;
      measure();
    };
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      cancelAnimationFrame(raf.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value, options]);

  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      className={`relative flex rounded-full p-1 ${
        variant === "nav" ? "glass-chrome h-12" : "h-8 bg-[var(--fill)]"
      } ${className}`}
    >
      <span
        ref={lensRef}
        aria-hidden="true"
        className={`absolute bottom-1 left-0 top-1 rounded-full ${
          variant === "nav"
            ? "bg-[var(--fill)] shadow-[inset_0_1px_0_var(--glass-rim),inset_0_-1px_0_var(--glass-edge)]"
            : "bg-[var(--lens)] shadow-[0_2px_8px_rgba(0,0,0,0.14),inset_0_1px_0_var(--glass-rim)]"
        }`}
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
            className={`relative z-10 flex min-h-0 flex-1 touch-manipulation items-center justify-center rounded-full ${
              variant === "nav" ? "text-[10px] font-medium leading-none" : "px-3 text-sm font-medium"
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
  value,
  onChange,
}: {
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
        placeholder="搜韩语 / 中文 / 汉字词 / 罗马音"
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

const speechUrlCache = new Map<string, string>();
const speechInflight = new Map<string, Promise<string>>();

function fetchSpeechUrl(text: string): Promise<string> {
  const cached = speechUrlCache.get(text);
  if (cached) return Promise.resolve(cached);
  const inflight = speechInflight.get(text);
  if (inflight) return inflight;
  const promise = api
    .getSpeech({ text })
    .then((res) => {
      if (!res.ok) throw new Error(res.error ?? "发音合成失败");
      let url = res.url;
      if (!url && res.dataBase64) {
        const bytes = Uint8Array.from(atob(res.dataBase64), (c) => c.charCodeAt(0));
        url = URL.createObjectURL(new Blob([bytes], { type: "audio/mpeg" }));
      }
      if (!url) throw new Error(res.error ?? "发音合成失败");
      speechUrlCache.set(text, url);
      return url;
    })
    .finally(() => speechInflight.delete(text));
  speechInflight.set(text, promise);
  return promise;
}

// Prefetch runs one synthesis at a time in the background so the first tap
// on a word usually plays instantly from cache.
let prefetchChain: Promise<void> = Promise.resolve();
function prefetchSpeech(text: string) {
  const t = text.trim();
  if (!t || speechUrlCache.has(t) || speechInflight.has(t)) return;
  prefetchChain = prefetchChain
    .then(() => fetchSpeechUrl(t))
    .then(
      () => undefined,
      () => undefined,
    );
}

let speechAudio: HTMLAudioElement | null = null;
let speechSeq = 0;

function stopSpeech() {
  speechSeq += 1;
  if (speechAudio) speechAudio.pause();
  if (speechStatus.kind !== "idle") setSpeechStatus({ kind: "idle", activeKey: null });
}

function speak(text: string, rate: number, activeKey?: string) {
  const t = text.trim();
  if (!t) return;
  const key = activeKey ?? t;

  // Tapping the currently playing speaker stops it.
  if (speechStatus.kind === "playing" && speechStatus.activeKey === key && speechAudio && !speechAudio.paused) {
    stopSpeech();
    return;
  }

  const seq = ++speechSeq;
  if (!speechAudio) {
    speechAudio = new Audio();
    speechAudio.onended = () => {
      if (speechStatus.kind === "playing") setSpeechStatus({ kind: "idle", activeKey: null });
    };
  }
  const audio = speechAudio;
  audio.pause();

  const play = (url: string) => {
    audio.src = url;
    audio.playbackRate = rate;
    return audio.play();
  };

  const cached = speechUrlCache.get(t);
  if (cached) {
    // Synchronous play inside the tap handler: iOS allows this.
    setSpeechStatus({ kind: "playing", activeKey: key });
    play(cached).catch(() => {
      if (seq === speechSeq) {
        setSpeechStatus({ kind: "error", activeKey: null, message: "播放失败，再点一次喇叭" });
      }
    });
    return;
  }

  setSpeechStatus({ kind: "loading", activeKey: key });
  fetchSpeechUrl(t)
    .then(async (url) => {
      if (seq !== speechSeq) return;
      try {
        await play(url);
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
              ? "发音已生成，再点一次喇叭播放"
              : "播放失败，再点一次喇叭",
        });
      }
    })
    .catch(() => {
      if (seq === speechSeq) {
        setSpeechStatus({ kind: "error", activeKey: null, message: "发音合成失败，检查网络后重试" });
      }
    });
}

function applySpeechRate(rate: number) {
  if (speechAudio && !speechAudio.paused) speechAudio.playbackRate = rate;
}

// ---------- image compression & pin-mark helpers ----------

type PendingPayload = {
  dataBase64: string;
  mimeType: string;
  width: number;
  height: number;
};

type PendingUpload = PendingPayload & { previewUrl: string };

function base64ToBlobUrl(dataBase64: string, mimeType: string): string {
  const bytes = Uint8Array.from(atob(dataBase64), (c) => c.charCodeAt(0));
  return URL.createObjectURL(new Blob([bytes], { type: mimeType }));
}

function savePendingToStorage(p: PendingPayload | null) {
  try {
    if (!p) sessionStorage.removeItem(PENDING_STORAGE_KEY);
    else sessionStorage.setItem(PENDING_STORAGE_KEY, JSON.stringify(p));
  } catch {
    // Storage full or disabled; in-memory state still works.
  }
}

function loadPendingFromStorage(): PendingUpload | null {
  try {
    const raw = sessionStorage.getItem(PENDING_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PendingPayload>;
    if (!parsed.dataBase64 || !parsed.mimeType || !parsed.width || !parsed.height) return null;
    return {
      dataBase64: parsed.dataBase64,
      mimeType: parsed.mimeType,
      width: parsed.width,
      height: parsed.height,
      previewUrl: base64ToBlobUrl(parsed.dataBase64, parsed.mimeType),
    };
  } catch {
    return null;
  }
}

async function compressImage(file: File): Promise<PendingUpload> {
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
      previewUrl: URL.createObjectURL(blob),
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

function fmtDate(iso: string): string {
  const d = new Date(iso);
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

function nextReviewLabel(word: Word): string {
  if (word.due) return "待复习";
  const diff = new Date(word.nextReviewAt).getTime() - Date.now();
  const days = Math.ceil(diff / (24 * 60 * 60 * 1000));
  if (days <= 0) return "今天复习";
  if (days === 1) return "明天复习";
  return `${days} 天后复习`;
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
 * Client-only shadowing recorder: record yourself repeating the Korean phrase,
 * then A/B compare your own voice against the TTS audio. Zero server cost.
 */
function ShadowingBar({
  compareText,
  speed,
}: {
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

  const cleanupRecording = () => {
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
    stopSpeech();
    if (audioRef.current) {
      audioRef.current.pause();
      setPlayingMine(false);
    }
    setRecError("");
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const chunks: BlobPart[] = [];
      const recorder = new MediaRecorder(stream);
      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) chunks.push(e.data);
      };
      recorder.onstop = () => {
        stream.getTracks().forEach((t) => t.stop());
        mediaRef.current = null;
        if (chunks.length > 0) {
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
      setRecError("无法打开麦克风，检查权限后再试");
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
                speak(compareText, speed, `shadow:${compareText}`);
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
  ko,
  zh,
  speed,
}: {
  ko: string;
  zh: string;
  speed: number;
}) {
  const speech = useSpeechStatus();
  if (!ko) return null;
  const tokens = ko.split(/\s+/).filter(Boolean);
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
    <div>
      <div className="flex flex-wrap items-center gap-x-1 gap-y-1" lang="ko">
        {tokens.map((tok, i) => {
          const highlighted = activeRange != null && i >= activeRange[0] && i <= activeRange[1];
          return (
            <button
              key={`${i}-${tok}`}
              type="button"
              aria-label={`从 ${tok} 念到下一个标点`}
              onClick={() => {
                const { endIndex, text } = sliceToPunctuation(tokens, i);
                speak(text, speed, `slice:${ko}:${i}:${endIndex}`);
              }}
              className={`min-h-0 rounded-md px-1 py-0.5 text-lg leading-snug transition-colors active:bg-[var(--fill-strong)] ${
                highlighted
                  ? "bg-[var(--accent)]/15 font-medium text-[var(--accent)]"
                  : "text-[var(--text)]"
              }`}
            >
              {tok}
            </button>
          );
        })}
        <Press
          ariaLabel={isFullPlaying ? "停止朗读例句" : "朗读整句例句"}
          onClick={() => speak(ko, speed, fullKey)}
          className="glass-tinted ml-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[var(--accent)] text-white"
        >
          {isFullPlaying ? <Square size={12} fill="currentColor" /> : <Volume2 size={16} />}
        </Press>
      </div>
      {zh && <p className="mt-1.5 text-sm text-[var(--dim)]">{zh}</p>}
    </div>
  );
}

/** High-frequency Korean collocations, each tappable for TTS. */
function CollocationsBlock({
  raw,
  speed,
}: {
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
              onClick={() => speak(c.ko, speed, key)}
              className={`flex min-h-0 items-center justify-between gap-3 rounded-[12px] px-2.5 py-2 text-left transition-colors ${
                playing ? "bg-[var(--accent)]/15" : "bg-[var(--surface)]/80 active:bg-[var(--fill-strong)]"
              }`}
            >
              <span className="min-w-0 flex-1">
                <span lang="ko" className={`block text-[15px] font-medium ${playing ? "text-[var(--accent)]" : "text-[var(--text)]"}`}>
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
    <span className="inline-flex gap-1" aria-label={`掌握程度 ${Math.min(stage, 5)}/5`}>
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
      onPressStart={() => prefetchSpeech(word.korean)}
      onClick={() => speak(word.korean, speed, key)}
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

/** Focused object thumbnail: crops tightly onto the object's (x%, y%, w, h) anchor. */
function AnchorThumb({
  word,
  sizeClass,
  roundedClass = "rounded-[12px]",
}: {
  word: Word;
  sizeClass: string;
  roundedClass?: string;
}) {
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

/**
 * CapWords-inspired tactile sticker card: single-object cropped photo inside a
 * white paper rim, quick-play speaker badge, and 3D tap-to-flip backside with
 * etymology, collocation, and example sentence.
 */
function StickerCard({
  word,
  index,
  speed,
  onDetail,
}: {
  word: Word;
  index: number;
  speed: number;
  onDetail: (w: Word) => void;
}) {
  const [flipped, setFlipped] = useState(false);
  const speech = useSpeechStatus();
  const playKey = `word:${word.id}:${word.korean}`;
  const isPlaying = speech.kind === "playing" && speech.activeKey === playKey;
  const firstCollocation = useMemo(() => parseCollocations(word.collocations)[0] ?? null, [word.collocations]);
  const tilt = index % 2 === 0 ? "-rotate-[0.7deg]" : "rotate-[0.7deg]";
  const x = word.x ?? 50;
  const y = word.y ?? 50;
  const zoom = stickerZoom(word);

  const flipCard = () => {
    const next = !flipped;
    setFlipped(next);
    if (next) {
      prefetchSpeech(word.korean);
      if (word.exampleKo) prefetchSpeech(word.exampleKo);
      speak(word.korean, speed, playKey);
    }
  };

  return (
    <div className={`flip-scene transition-transform duration-300 ${flipped ? "rotate-0" : `${tilt} hover:rotate-0`}`}>
      <div className="flip-inner" data-flipped={flipped ? "true" : "false"}>
        {/* Front: single-object sticker cutout + Korean headword */}
        <div
          role="button"
          tabIndex={0}
          aria-label={`翻转贴纸 ${word.korean}，${word.chinese}`}
          onClick={flipCard}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              flipCard();
            }
          }}
          className="flip-face sticker-card cursor-pointer rounded-[24px] bg-[var(--surface)] p-2 pb-3 text-left"
        >
          <div className="relative aspect-square w-full overflow-hidden rounded-[18px] bg-[var(--fill)]">
            {word.photoUrl ? (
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
            ) : (
              <div className="flex h-full w-full items-center justify-center bg-[var(--fill)]">
                <span lang="ko" className="text-4xl font-bold text-[var(--accent)]">
                  {word.korean.slice(0, 2)}
                </span>
              </div>
            )}
            {word.due && (
              <span
                aria-label="待复习"
                className="absolute left-2 top-2 rounded-full bg-[var(--accent)] px-2 py-0.5 text-[10px] font-semibold text-white shadow-sm"
              >
                待复习
              </span>
            )}
            <button
              type="button"
              aria-label={isPlaying ? `停止朗读 ${word.korean}` : `朗读 ${word.korean}`}
              onPointerDown={() => prefetchSpeech(word.korean)}
              onClick={(e) => {
                e.stopPropagation();
                speak(word.korean, speed, playKey);
              }}
              className={`photo-pill absolute bottom-2 right-2 flex h-8 min-h-8 w-8 items-center justify-center rounded-full ${
                isPlaying ? "!bg-[var(--accent)] text-white" : "text-[var(--accent)]"
              }`}
            >
              {isPlaying ? <Square size={11} fill="currentColor" /> : <Volume2 size={15} />}
            </button>
          </div>
          <div className="mt-2.5 px-1">
            <div className="flex items-baseline gap-1">
              <span lang="ko" className="truncate text-[17px] font-bold leading-snug text-[var(--text)]">
                {word.korean}
              </span>
              {word.pronunciation && (
                <span lang="ko" className="shrink-0 text-[11px] font-medium text-[var(--accent)]">
                  [{word.pronunciation}]
                </span>
              )}
            </div>
            <p className="mt-0.5 truncate text-xs text-[var(--dim)]">{word.chinese}</p>
            {word.etymology ? (
              <p className="mt-1 truncate text-[11px] text-[var(--dim)] opacity-80">{word.etymology}</p>
            ) : (
              <div className="mt-1.5 flex items-center justify-between">
                <StageDots stage={word.stage} />
                <span className="text-[10px] text-[var(--dim)]">点翻转</span>
              </div>
            )}
          </div>
        </div>

        {/* Back: etymology, collocation, example sentence + open detail/shadowing */}
        <div
          role="button"
          tabIndex={0}
          aria-label={`翻回贴纸 ${word.korean}`}
          onClick={flipCard}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              flipCard();
            }
          }}
          className="flip-face flip-back sticker-card flex cursor-pointer flex-col justify-between rounded-[24px] bg-[var(--surface)] p-3.5 text-left"
        >
          <div className="min-h-0 flex-1 overflow-hidden">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <p lang="ko" className="truncate text-base font-bold text-[var(--text)]">{word.korean}</p>
                <p className="truncate text-xs text-[var(--dim)]">{word.chinese}</p>
              </div>
              <button
                type="button"
                aria-label={`朗读 ${word.korean}`}
                onClick={(e) => {
                  e.stopPropagation();
                  speak(word.korean, speed, playKey);
                }}
                className="flex h-7 min-h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[var(--fill)] text-[var(--accent)]"
              >
                <Volume2 size={14} />
              </button>
            </div>

            {word.etymology && (
              <p className="mt-2 truncate rounded-full bg-[var(--fill)] px-2.5 py-0.5 text-[11px] text-[var(--dim)]">
                {word.etymology}
              </p>
            )}

            {firstCollocation && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  speak(firstCollocation.ko, speed, `col:${firstCollocation.ko}`);
                }}
                className="mt-2 block w-full min-h-0 truncate rounded-[10px] bg-[var(--fill)] px-2 py-1 text-left text-xs text-[var(--text)]"
              >
                <span lang="ko" className="font-medium text-[var(--accent)]">{firstCollocation.ko}</span>
                {firstCollocation.zh && <span className="ml-1 text-[var(--dim)]">{firstCollocation.zh}</span>}
              </button>
            )}

            {word.exampleKo && (
              <div className="mt-2">
                <p lang="ko" className="line-clamp-3 text-xs leading-relaxed text-[var(--text)]">
                  {word.exampleKo}
                </p>
                {word.exampleZh && (
                  <p className="mt-0.5 line-clamp-2 text-[11px] text-[var(--dim)]">{word.exampleZh}</p>
                )}
              </div>
            )}
          </div>

          <div className="mt-2 flex items-center gap-1.5 pt-1">
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onDetail(word);
              }}
              className="flex h-8 min-h-8 flex-1 items-center justify-center rounded-full bg-[var(--accent)] text-xs font-semibold text-white"
            >
              详情 · 跟读
            </button>
          </div>
        </div>
      </div>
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
  photoContextId,
  speed,
  setSpeed,
  onClose,
}: {
  word: Word;
  photoContextId: number | null;
  speed: number;
  setSpeed: (s: number) => void;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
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
  const invalidate = () => queryClient.invalidateQueries();

  useEffect(() => {
    prefetchSpeech(word.korean);
    if (word.exampleKo) prefetchSpeech(word.exampleKo);
  }, [word.korean, word.exampleKo]);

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
    mutationFn: () => {
      if (photoContextId == null) throw new Error("缺少照片信息");
      return api.removeAnchor({ photoId: photoContextId, wordId: word.id });
    },
    onSuccess: () => {
      invalidate();
      onClose();
    },
    onError: () => setFormError("移出标签失败，请重试"),
  });

  return (
    <div className="fixed inset-0 z-40 flex items-end justify-center" role="dialog" aria-modal="true" aria-label={`单词 ${word.korean}`}>
      <button type="button" aria-label="关闭词卡" className="absolute inset-0 bg-black/40" onClick={onClose} />
      <div className="relative max-h-[90dvh] w-full max-w-lg overflow-y-auto rounded-t-[28px] bg-[var(--surface)] px-5 pb-safe pt-2.5 shadow-[0_-12px_40px_rgba(0,0,0,0.18)]">
        <div aria-hidden="true" className="mx-auto mb-4 h-[5px] w-9 rounded-full bg-[var(--fill-strong)]" />
        <div className="mb-2 flex items-start justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2 pt-1.5 text-[13px] text-[var(--dim)]">
            <StageDots stage={word.stage} />
            <span>{nextReviewLabel(word)}</span>
            {word.reviewCount > 0 && <span>· 已复习 {word.reviewCount} 次</span>}
            {word.photoCount > 1 && <span>· 在 {word.photoCount} 张照片里</span>}
          </div>
          <Press
            ariaLabel="关闭"
            onClick={onClose}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[var(--fill)] text-[var(--dim)]"
          >
            <X size={16} strokeWidth={2.5} />
          </Press>
        </div>

        {!editing ? (
          <div className="pb-5">
            <div className="flex items-center gap-3">
              <div className="min-w-0">
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  <h2 lang="ko" className="text-4xl font-bold tracking-tight text-[var(--text)]">{word.korean}</h2>
                  {word.pronunciation && (
                    <span lang="ko" className="text-base font-medium text-[var(--accent)]">[{word.pronunciation}]</span>
                  )}
                </div>
              </div>
              <SpeakerButton word={word} speed={speed} filled />
              <div className="ml-auto">
                <SpeedToggle speed={speed} setSpeed={setSpeed} />
              </div>
            </div>

            <div className="mt-2.5 flex flex-wrap items-center gap-2">
              <p className="text-xl font-medium text-[var(--text)]">{word.chinese}</p>
              {word.etymology && (
                <span className="rounded-full bg-[var(--fill)] px-2.5 py-0.5 text-xs font-medium text-[var(--dim)]">
                  {word.etymology}
                </span>
              )}
            </div>
            {word.romanization && (
              <p className="mt-1 text-xs text-[var(--dim)]">罗马音：{word.romanization}</p>
            )}

            <CollocationsBlock raw={word.collocations} speed={speed} />

            {word.exampleKo && (
              <div className="mt-4 rounded-[20px] bg-[var(--fill)] p-4">
                <p className="mb-2 text-xs text-[var(--dim)]">例句 · 点任意词念到下个标点</p>
                <ExampleSentence ko={word.exampleKo} zh={word.exampleZh} speed={speed} />
                <ShadowingBar compareText={word.exampleKo} speed={speed} />
              </div>
            )}

            {formError && <p role="alert" className="mt-3 text-sm text-[var(--danger)]">{formError}</p>}

            <div className="mt-5 flex gap-2.5">
              <Press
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
                className="flex h-12 flex-1 items-center justify-center gap-1.5 rounded-full bg-[var(--fill)] font-medium text-[var(--text)]"
              >
                <Pencil size={15} /> 纠正
              </Press>
              {photoContextId != null && (
                <Press
                  onClick={() => unpin.mutate()}
                  disabled={unpin.isPending}
                  className="flex h-12 flex-1 items-center justify-center rounded-full bg-[var(--fill)] text-sm font-medium text-[var(--dim)]"
                >
                  仅移出本图
                </Press>
              )}
              {confirmDelete ? (
                <Press
                  onClick={() => remove.mutate()}
                  disabled={remove.isPending}
                  className="flex h-12 flex-1 items-center justify-center gap-1.5 rounded-full bg-[var(--danger)] font-medium text-white"
                >
                  <Trash2 size={15} /> 确认删除
                </Press>
              ) : (
                <Press
                  onClick={() => setConfirmDelete(true)}
                  className="flex h-12 flex-1 items-center justify-center gap-1.5 rounded-full bg-[var(--fill)] font-medium text-[var(--danger)]"
                >
                  <Trash2 size={15} /> 删词
                </Press>
              )}
            </div>
          </div>
        ) : (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!form.korean.trim() || !form.chinese.trim()) {
                setFormError("韩语和中文意思不能为空");
                return;
              }
              setFormError("");
              update.mutate();
            }}
            className="pb-5"
          >
            <div className="rounded-[20px] bg-[var(--fill)] [&>*+*]:border-t [&>*+*]:border-[var(--border)]">
              <FormRow label="韩语">
                <input {...FIELDS.updateWord.korean} aria-label="韩语" className={formInputCls} value={form.korean} onChange={(e) => setForm({ ...form, korean: e.target.value })} />
              </FormRow>
              <FormRow label="音变读音">
                <input {...FIELDS.updateWord.pronunciation} aria-label="音变读音" placeholder="无音变可留空，如 책쌍" className={formInputCls} value={form.pronunciation} onChange={(e) => setForm({ ...form, pronunciation: e.target.value })} />
              </FormRow>
              <FormRow label="中文意思">
                <input {...FIELDS.updateWord.chinese} aria-label="中文意思" className={formInputCls} value={form.chinese} onChange={(e) => setForm({ ...form, chinese: e.target.value })} />
              </FormRow>
              <FormRow label="词源拆解">
                <input {...FIELDS.updateWord.etymology} aria-label="词源拆解" placeholder="如 冷(냉) 藏(장) 庫(고)" className={formInputCls} value={form.etymology} onChange={(e) => setForm({ ...form, etymology: e.target.value })} />
              </FormRow>
              <FormRow label="罗马音">
                <input {...FIELDS.updateWord.romanization} aria-label="罗马音" className={formInputCls} value={form.romanization} onChange={(e) => setForm({ ...form, romanization: e.target.value })} />
              </FormRow>
              <FormRow label="常用搭配">
                <textarea
                  {...FIELDS.updateWord.collocations}
                  aria-label="常用搭配（每行 韩语|中文）"
                  rows={2}
                  placeholder="每行一条：韩语搭配|中文"
                  className={`${formInputCls} resize-none py-1 text-sm leading-snug`}
                  value={form.collocations}
                  onChange={(e) => setForm({ ...form, collocations: e.target.value })}
                />
              </FormRow>
              <FormRow label="韩语例句">
                <input {...FIELDS.updateWord.exampleKo} aria-label="韩语例句" className={formInputCls} value={form.exampleKo} onChange={(e) => setForm({ ...form, exampleKo: e.target.value })} />
              </FormRow>
              <FormRow label="例句翻译">
                <input {...FIELDS.updateWord.exampleZh} aria-label="例句翻译" className={formInputCls} value={form.exampleZh} onChange={(e) => setForm({ ...form, exampleZh: e.target.value })} />
              </FormRow>
            </div>
            {formError && <p role="alert" className="mt-3 text-sm text-[var(--danger)]">{formError}</p>}
            <div className="mt-5 flex gap-3">
              <Press onClick={() => setEditing(false)} className="flex h-12 flex-1 items-center justify-center rounded-full bg-[var(--fill)] font-medium text-[var(--text)]">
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
              className="absolute -translate-x-1/2 -translate-y-1/2"
              style={{ left: `${lx}%`, top: `${ly}%` }}
            >
              <button
                type="button"
                lang="ko"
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
                className="photo-pill flex h-8 min-h-8 items-center gap-1.5 whitespace-nowrap rounded-full px-3 text-sm font-semibold text-[#1d1d1f] active:scale-95"
              >
                <span className={`h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent)] ${highlightId === w.id ? "pulse-dot" : ""}`} />
                {w.korean}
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

  const wordTexts = words.map((w) => w.korean).join("\n");
  useEffect(() => {
    for (const t of wordTexts.split("\n")) if (t) prefetchSpeech(t);
  }, [wordTexts]);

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
            alt="学习照片，韩语标签钉在物品上"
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
                  <span lang="ko" className="block truncate text-lg font-semibold text-[var(--text)]">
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
            <Trash2 size={16} /> {confirmDelete ? "确认删除照片（只在这张里的词也会删）" : "删除这张照片"}
          </Press>
        </>
      )}
    </div>
  );
}

// ---------- review ----------

function ReviewView({ speed, setSpeed }: { speed: number; setSpeed: (s: number) => void }) {
  const queryClient = useQueryClient();
  const queue = useQuery({ queryKey: ["reviewQueue"], queryFn: () => api.reviewQueue({}) });
  const [session, setSession] = useState<Word[] | null>(null);
  const [index, setIndex] = useState(0);
  const [revealed, setRevealed] = useState(false);
  const [showHint, setShowHint] = useState(false);
  const [requeuedCounts, setRequeuedCounts] = useState<Record<number, number>>({});
  const [requeueNotice, setRequeueNotice] = useState("");
  const [doneCount, setDoneCount] = useState(0);
  const [error, setError] = useState("");

  const grade = useMutation({
    mutationFn: async (g: "forgot" | "fuzzy" | "known" | "easy") => {
      const current = session?.[index];
      if (!current) throw new Error("没有正在复习的词");
      const res = await api.gradeWord({ wordId: current.id, grade: g });
      return { res, grade: g, word: current };
    },
    onSuccess: ({ res, grade: g, word }) => {
      setError("");
      setDoneCount((c) => c + 1);
      setRevealed(false);
      setShowHint(false);
      if (g === "forgot") {
        const seen = requeuedCounts[word.id] ?? 0;
        if (seen < 2) {
          const refreshed = res.nextIntervals
            ? { ...word, nextIntervals: res.nextIntervals }
            : word;
          setRequeuedCounts((prev) => ({ ...prev, [word.id]: seen + 1 }));
          setSession((prev) => (prev ? [...prev, refreshed] : prev));
          setRequeueNotice(`「${word.korean}」已排到本轮末尾再记一次`);
        } else {
          setRequeueNotice("");
        }
      } else {
        setRequeueNotice("");
      }
      setIndex((i) => i + 1);
      queryClient.invalidateQueries({ queryKey: ["home"] });
    },
    onError: () => setError("保存失败，再点一次"),
  });

  const due = queue.data?.words ?? [];
  const current = session?.[index];
  const nextKorean = session?.[index + 1]?.korean;

  useEffect(() => {
    if (current) {
      prefetchSpeech(current.korean);
      if (current.exampleKo) prefetchSpeech(current.exampleKo);
    }
    if (nextKorean) prefetchSpeech(nextKorean);
  }, [current, nextKorean]);

  if (session && !current) {
    return (
      <div className="py-16 text-center">
        <span className="glass-tinted mx-auto mb-5 flex h-16 w-16 items-center justify-center rounded-full bg-[var(--accent)] text-white">
          <Check size={30} strokeWidth={2.5} />
        </span>
        <h2 className="text-2xl font-bold tracking-tight text-[var(--text)]">复习完成</h2>
        <p className="mt-2 text-[var(--dim)]">这轮完成了 {doneCount} 次回忆。忘了的词已经重练过，10 分钟后还能巩固。</p>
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
                ? `下一批 ${fmtDate(queue.data.nextDueAt)} 到期。去拍张新照片攒词吧。`
                : "先去拍张照片，词会自动排进复习。"}
            </p>
          </div>
        )}
        {queue.data && due.length > 0 && (
          <>
            <p className="mt-1.5 text-[15px] leading-relaxed text-[var(--dim)]">
              {due.length} 个词到期。直接看实物圆点脱口而出韩语，想不起来再点中文提示——跳过中译韩，记得更牢。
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

      {current.photoUrl ? (
        <LabeledPhoto
          url={current.photoUrl}
          width={current.photoWidth}
          height={current.photoHeight}
          alt="复习照片，看标记处物品想韩语"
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
                  ? `标记处是「${current.chinese}」，韩语怎么说？`
                  : "标记处的物品，韩语怎么说？"
                : "这个词的韩语怎么说？"}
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
              speak(current.korean, speed, `word:${current.id}:${current.korean}`);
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
              <span lang="ko" className="text-4xl font-bold tracking-tight text-[var(--text)]">{current.korean}</span>
              <SpeakerButton word={current} speed={speed} filled />
            </div>
            {current.pronunciation && (
              <p lang="ko" className="mt-1 text-sm font-medium text-[var(--accent)]">[{current.pronunciation}]</p>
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

            <CollocationsBlock raw={current.collocations} speed={speed} />

            {current.exampleKo && (
              <div className="mt-4 rounded-[16px] bg-[var(--fill)] p-3.5 text-left">
                <ExampleSentence ko={current.exampleKo} zh={current.exampleZh} speed={speed} />
                <ShadowingBar compareText={current.exampleKo} speed={speed} />
              </div>
            )}
          </div>
          {error && <p role="alert" className="mt-3 text-center text-sm text-[var(--danger)]">{error}</p>}
          <div className="mt-4 grid grid-cols-4 gap-2">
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
          <p className="mt-2.5 text-center text-xs text-[var(--dim)]">Anki FSRS-5 动态排期 · 目标记住率 90%</p>
        </>
      )}
    </div>
  );
}

// ---------- library ----------

function LibraryView({
  speed,
  onWord,
}: {
  speed: number;
  onWord: (w: Word) => void;
}) {
  const queryClient = useQueryClient();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<LibraryFilter>("all");
  const [showAdd, setShowAdd] = useState(false);
  const [newKorean, setNewKorean] = useState("");
  const [newChinese, setNewChinese] = useState("");
  const [addError, setAddError] = useState("");

  // Fetch once and filter client-side: IME composition for Korean stays
  // instantaneous with zero redundant RPC round-trips.
  const words = useQuery({
    queryKey: ["words", ""],
    queryFn: () => api.listWords({ query: "" }),
  });

  const add = useMutation({
    mutationFn: () => api.addWord({ korean: newKorean.trim(), chinese: newChinese.trim() }),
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
        w.romanization.toLowerCase().includes(q) ||
        w.etymology.toLowerCase().includes(q)
      );
    });
  }, [all, filter, query]);

  const exportTsv = () => {
    if (all.length === 0) return;
    const tsv = buildAnkiTsv(all);
    const url = URL.createObjectURL(new Blob([tsv], { type: "text/tab-separated-values;charset=utf-8" }));
    const a = document.createElement("a");
    const today = new Date().toISOString().slice(0, 10).replace(/-/g, "");
    a.href = url;
    a.download = `拍照学韩语-词库-${today}.tsv`;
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
              setAddError("先填韩语词");
              return;
            }
            setAddError("");
            add.mutate();
          }}
        >
          <FormGroup>
            <FormRow label="韩语词">
              <input {...FIELDS.addWord.korean} aria-label="韩语词" placeholder="如 냉장고" className={formInputCls} value={newKorean} onChange={(e) => setNewKorean(e.target.value)} />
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
        <SearchField value={query} onChange={setQuery} />
      </div>

      {all.length > 0 && (
        <div className="mt-3">
          <Segmented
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
            <div key={w.id} className="flex items-center gap-3 py-2 pl-3 pr-2.5">
              <button
                type="button"
                onClick={() => onWord(w)}
                aria-label={`查看 ${w.korean}`}
                className="flex min-w-0 flex-1 items-center gap-3 py-0.5 text-left"
              >
                <AnchorThumb word={w} sizeClass="h-12 w-12" />
                <span className="min-w-0 flex-1">
                  <span lang="ko" className="block truncate text-lg font-semibold text-[var(--text)]">
                    {w.korean}
                    <span className="ml-2 text-sm font-normal text-[var(--dim)]">{w.chinese}</span>
                  </span>
                  <span className="mt-0.5 flex items-center gap-2 text-sm text-[var(--dim)]">
                    <StageDots stage={w.stage} />
                    <span className={w.due ? "font-semibold text-[var(--accent)]" : ""}>{nextReviewLabel(w)}</span>
                    {w.etymology && <span className="truncate">· {w.etymology}</span>}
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
    const saved = Number(localStorage.getItem("tts-speed"));
    return saved === 0.7 ? 0.7 : 1;
  });
  const setSpeed = (s: number) => {
    setSpeedState(s);
    localStorage.setItem("tts-speed", String(s));
    applySpeechRate(s);
  };
  const speechStatus = useSpeechStatus();
  const [pending, setPending] = useState<PendingUpload | null>(() => loadPendingFromStorage());
  const [uploadError, setUploadError] = useState(() => {
    try {
      return sessionStorage.getItem(PENDING_STORAGE_KEY)
        ? "上次照片还没识别完成，可以直接点重试"
        : "";
    } catch {
      return "";
    }
  });
  const [analyzeStep, setAnalyzeStep] = useState(0);
  const [analyzeNotice, setAnalyzeNotice] = useState("");
  const cameraRef = useRef<HTMLInputElement>(null);
  const albumRef = useRef<HTMLInputElement>(null);

  const home = useQuery({ queryKey: ["home"], queryFn: () => api.getHome({}) });
  // Keep the open word sheet in sync with fresh data after edits.
  const allWords = useQuery({
    queryKey: ["words", ""],
    queryFn: () => api.listWords({ query: "" }),
    enabled: selectedWordId != null,
  });
  const selectedWord =
    selectedWordId != null
      ? (allWords.data?.words.find((w) => w.id === selectedWordId) ?? null)
      : null;

  // Revoke object URLs whenever pending photo is replaced or cleared.
  useEffect(() => {
    const url = pending?.previewUrl;
    return () => {
      if (url) URL.revokeObjectURL(url);
    };
  }, [pending?.previewUrl]);

  const analyze = useMutation({
    mutationFn: (p: PendingUpload) =>
      api.analyzePhoto({
        dataBase64: p.dataBase64,
        mimeType: p.mimeType,
        width: p.width,
        height: p.height,
      }),
    onSuccess: (res) => {
      if (!res.ok || res.photoId == null) {
        setUploadError(res.error ?? "识别失败，请重试");
        return;
      }
      setUploadError("");
      savePendingToStorage(null);
      setPending(null);
      setAnalyzeNotice(
        res.knownWordCount > 0
          ? `识别 ${res.wordCount} 个词：新词 ${res.newWordCount} 个，${res.knownWordCount} 个已在词库、没有重复添加，标签照样钉在这张照片上。`
          : "",
      );
      queryClient.invalidateQueries();
      setTab("photos");
      setPhotoId(res.photoId);
    },
    onError: () => setUploadError("识别失败，照片已暂存，点重试即可"),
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
    if (!file) return;
    setUploadError("");
    try {
      const compressed = await compressImage(file);
      savePendingToStorage({
        dataBase64: compressed.dataBase64,
        mimeType: compressed.mimeType,
        width: compressed.width,
        height: compressed.height,
      });
      setPending(compressed);
      analyze.mutate(compressed);
    } catch {
      setUploadError("这张照片读不出来，换一张试试");
    }
  }

  const photos: PhotoMeta[] = home.data?.photos ?? [];
  const recentWords: Word[] = home.data?.recentWords ?? [];
  const duePreview: Word[] = home.data?.duePreview ?? [];
  const totalWords = home.data?.totalWords ?? 0;
  const dueCount = home.data?.dueCount ?? 0;

  // Selected word may come from photo detail before library query loads;
  // fall back to a snapshot passed through onWord.
  const [wordSnapshot, setWordSnapshot] = useState<Word | null>(null);
  const openWord = (w: Word, fromPhotoId: number | null = null) => {
    setWordSnapshot(w);
    setSelectedWordId(w.id);
    setSelectedPhotoContextId(fromPhotoId);
  };
  const sheetWord = selectedWord ?? wordSnapshot;

  useEffect(() => {
    if (selectedWordId == null) {
      setWordSnapshot(null);
      setSelectedPhotoContextId(null);
    }
  }, [selectedWordId]);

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
                setPhotoId(null);
                setAnalyzeNotice("");
              }}
              onWord={(w, fromPhotoId) => openWord(w, fromPhotoId)}
            />
          </>
        ) : tab === "review" ? (
          <ReviewView speed={speed} setSpeed={setSpeed} />
        ) : tab === "library" ? (
          <LibraryView speed={speed} onWord={(w) => openWord(w, null)} />
        ) : (
          <div>
            <div className="flex items-end justify-between gap-3">
              <div className="min-w-0">
                <h1 className="text-[34px] font-bold leading-tight tracking-tight text-[var(--text)]">拍照学韩语</h1>
                <p className="mt-1 text-sm text-[var(--dim)]">
                  {home.data
                    ? `已收集 ${totalWords} 张贴纸${home.data.masteredCount > 0 ? ` · 已掌握 ${home.data.masteredCount} 个` : ""}`
                    : "拍身边的实物，变成韩语单词贴纸"}
                </p>
              </div>
              <SpeedToggle speed={speed} setSpeed={setSpeed} />
            </div>

            <input ref={cameraRef} type="file" accept="image/*" capture="environment" aria-label="拍照" className="hidden" onChange={handleFile} />
            <input ref={albumRef} type="file" accept="image/*" aria-label="从相册选照片" className="hidden" onChange={handleFile} />

            {pending ? (
              <div className="relative mt-4 overflow-hidden rounded-[24px] bg-black">
                <img src={pending.previewUrl} alt="正在识别的照片" className="block max-h-[55dvh] w-full object-contain opacity-70" />
                <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 text-white">
                  {analyze.isPending ? (
                    <>
                      <Loader2 size={36} className="animate-spin" />
                      <p className="text-base font-medium">{ANALYZE_STAGES[analyzeStep] ?? ANALYZE_STAGES[0]}</p>
                      <p className="text-sm opacity-80">大约需要 20 秒</p>
                    </>
                  ) : (
                    <>
                      <p role="alert" className="max-w-xs px-4 text-center text-base font-medium">{uploadError}</p>
                      <div className="flex gap-2">
                        <Press
                          onClick={() => {
                            setUploadError("");
                            analyze.mutate(pending);
                          }}
                          className="flex h-10 items-center gap-2 rounded-full bg-white px-5 font-semibold text-black"
                        >
                          <RotateCcw size={16} /> 重试识别
                        </Press>
                        <Press
                          onClick={() => {
                            savePendingToStorage(null);
                            setPending(null);
                            setUploadError("");
                          }}
                          className="flex h-10 items-center rounded-full border border-white/60 px-5 text-white"
                        >
                          放弃
                        </Press>
                      </div>
                    </>
                  )}
                </div>
              </div>
            ) : (
              <>
                {uploadError && <p role="alert" className="mt-3 text-sm text-[var(--danger)]">{uploadError}</p>}
                <div className="mt-4 flex gap-2.5">
                  <Press
                    onClick={() => cameraRef.current?.click()}
                    ariaLabel="拍照制作贴纸"
                    className="glass-tinted flex h-12 flex-1 items-center justify-center gap-2 rounded-full bg-[var(--accent)] text-base font-semibold text-white"
                  >
                    <Camera size={19} /> 拍照制作贴纸
                  </Press>
                  <Press
                    onClick={() => albumRef.current?.click()}
                    ariaLabel="从相册选照片"
                    className="glass-plain flex h-12 items-center justify-center gap-1.5 rounded-full bg-[var(--surface)] px-5 font-medium text-[var(--text)]"
                  >
                    <ImagePlus size={18} className="text-[var(--accent)]" /> 相册
                  </Press>
                </div>
              </>
            )}

            {dueCount > 0 && !pending && (
              <div className="sticker-card mt-4 flex items-center gap-3 rounded-[22px] bg-[var(--surface)] p-3.5">
                {duePreview.length > 0 && (
                  <div className="flex shrink-0 -space-x-2.5 pl-0.5">
                    {duePreview.slice(0, 3).map((w) => (
                      <span key={w.id} className="rounded-full ring-2 ring-[var(--surface)]">
                        <AnchorThumb word={w} sizeClass="h-10 w-10" roundedClass="rounded-full" />
                      </span>
                    ))}
                  </div>
                )}
                <div className="min-w-0 flex-1">
                  <p className="text-[15px] font-semibold text-[var(--text)]">今日待复习 {dueCount} 个</p>
                  <p className="truncate text-xs text-[var(--dim)]">看实物贴纸直接想韩语</p>
                </div>
                <Press
                  onClick={() => setTab("review")}
                  className="glass-tinted flex h-9 shrink-0 items-center rounded-full bg-[var(--accent)] px-4 text-sm font-semibold text-white"
                >
                  开始
                </Press>
              </div>
            )}

            {home.isPending && <p className="py-12 text-center text-[var(--dim)]">加载中…</p>}
            {home.isError && <p className="py-12 text-center text-[var(--dim)]">加载失败，请重新打开</p>}

            {home.data && totalWords === 0 && photos.length === 0 && !pending && (
              <div className="py-14 text-center">
                <p className="text-lg font-medium text-[var(--text)]">还没有韩语贴纸</p>
                <p className="mx-auto mt-2 max-w-xs leading-relaxed text-[var(--dim)]">
                  拍一张眼前的书桌、零食或招牌，AI 会把每个物品裁成独立的韩语贴纸卡，点卡片就能翻面听发音、看汉字词拆解。
                </p>
              </div>
            )}

            {(recentWords.length > 0 || photos.length > 0) && (
              <div className="mt-6">
                <div className="mb-3.5 flex items-center justify-between gap-3">
                  <h2 className="text-xl font-bold tracking-tight text-[var(--text)]">
                    {homeView === "stickers" ? "我的贴纸" : "原图相册"}
                  </h2>
                  <Segmented
                    variant="small"
                    ariaLabel="首页展示切换"
                    value={homeView}
                    onChange={setHomeView}
                    options={[
                      { value: "stickers", label: "贴纸墙" },
                      { value: "album", label: `原图 ${photos.length}` },
                    ]}
                  />
                </div>

                {homeView === "stickers" ? (
                  recentWords.length > 0 ? (
                    <>
                      <div className="grid grid-cols-2 gap-3.5">
                        {recentWords.map((w, i) => (
                          <StickerCard
                            key={w.id}
                            word={w}
                            index={i}
                            speed={speed}
                            onDetail={(word) => openWord(word, null)}
                          />
                        ))}
                      </div>
                      {totalWords > recentWords.length && (
                        <Press
                          onClick={() => setTab("library")}
                          className="glass-plain mt-5 flex h-11 w-full items-center justify-center rounded-full bg-[var(--surface)] text-sm font-medium text-[var(--accent)]"
                        >
                          查看全部 {totalWords} 个词 →
                        </Press>
                      )}
                    </>
                  ) : (
                    <p className="py-10 text-center text-sm text-[var(--dim)]">还没有收集到贴纸，拍一张试试</p>
                  )
                ) : photos.length > 0 ? (
                  <div className="grid grid-cols-2 gap-3">
                    {photos.map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => {
                          setAnalyzeNotice("");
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

      {sheetWord && selectedWordId != null && (
        <WordSheet
          key={sheetWord.id}
          word={sheetWord}
          photoContextId={selectedPhotoContextId}
          speed={speed}
          setSpeed={setSpeed}
          onClose={() => setSelectedWordId(null)}
        />
      )}
    </div>
  );
}
