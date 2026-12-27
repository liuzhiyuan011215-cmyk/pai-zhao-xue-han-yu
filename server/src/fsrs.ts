// Zero-dependency implementation of Anki's open-source FSRS-5 scheduler
// (https://github.com/open-spaced-repetition/fsrs4anki).
// Default 19 weights trained on Anki review logs, target retention R = 0.90.

export type Grade = "forgot" | "fuzzy" | "known" | "easy";

export type FsrsCard = {
  stability: number;
  difficulty: number;
  lapses: number;
  stage: number;
  reviewCount: number;
  lastReviewedAt: Date | null;
};

export type FsrsResult = {
  stability: number;
  difficulty: number;
  lapses: number;
  stage: number;
  intervalDays: number;
  nextReviewAt: number;
  label: string;
};

const W = [
  0.40255, 1.18385, 3.173, 15.69105,
  7.1949, 0.5345, 1.4604, 0.0046,
  1.54575, 0.1192, 1.01925, 1.9395,
  0.11, 0.29605, 2.2698, 0.2315,
  2.9898, 0.51655, 0.6621,
] as const;

const DECAY = -0.5;
const FACTOR = 19 / 81;
const REQUEST_RETENTION = 0.9;
const MAX_INTERVAL_DAYS = 365;
const DAY_MS = 24 * 60 * 60 * 1000;
const RELEARN_MS = 10 * 60 * 1000;

// Smooth fallback stability for legacy rows created before FSRS migration.
const LEGACY_STAGE_STABILITY = [0, 1.5, 4, 9, 18, 35];

const RATING: Record<Grade, 1 | 2 | 3 | 4> = {
  forgot: 1,
  fuzzy: 2,
  known: 3,
  easy: 4,
};

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

function initDifficulty(g: 1 | 2 | 3 | 4): number {
  return clamp(W[4] - Math.exp(W[5] * (g - 1)) + 1, 1, 10);
}

function nextDifficulty(d: number, g: 1 | 2 | 3 | 4): number {
  const delta = -W[6] * (g - 3);
  const damped = d + (delta * (10 - d)) / 9;
  // Mean reversion toward D0(4) as specified by FSRS-5.
  return clamp(W[7] * initDifficulty(4) + (1 - W[7]) * damped, 1, 10);
}

function retrievability(elapsedDays: number, stability: number): number {
  if (stability <= 0) return 0;
  return Math.pow(1 + (FACTOR * Math.max(0, elapsedDays)) / stability, DECAY);
}

function sameDayStability(s: number, g: 1 | 2 | 3 | 4): number {
  return Math.max(0.01, s * Math.exp(W[17] * (g - 3 + W[18])));
}

function nextRecallStability(d: number, s: number, r: number, g: 2 | 3 | 4): number {
  const hardPenalty = g === 2 ? W[15] : 1;
  const easyBonus = g === 4 ? W[16] : 1;
  const gain =
    Math.exp(W[8]) *
    (11 - d) *
    Math.pow(s, -W[9]) *
    (Math.exp(W[10] * (1 - r)) - 1) *
    hardPenalty *
    easyBonus;
  return Math.max(0.01, s * (gain + 1));
}

function nextForgetStability(d: number, s: number, r: number): number {
  const sf =
    W[11] *
    Math.pow(d, -W[12]) *
    (Math.pow(s + 1, W[13]) - 1) *
    Math.exp(W[14] * (1 - r));
  return clamp(sf, 0.01, s);
}

function stabilityToIntervalDays(s: number): number {
  const raw = (s / FACTOR) * (Math.pow(REQUEST_RETENTION, 1 / DECAY) - 1);
  return clamp(Math.round(raw), 1, MAX_INTERVAL_DAYS);
}

export function stabilityToStage(s: number): number {
  if (s >= 30) return 5;
  if (s >= 14) return 4;
  if (s >= 7) return 3;
  if (s >= 3) return 2;
  if (s >= 1) return 1;
  return 0;
}

export function formatIntervalLabel(days: number, isRelearn: boolean): string {
  if (isRelearn) return "10分钟";
  if (days < 30) return `${days}天`;
  if (days < 365) {
    const months = Math.round((days / 30) * 10) / 10;
    return `${months}个月`;
  }
  return "1年";
}

function seedState(card: FsrsCard): { isNew: boolean; s: number; d: number } {
  if (card.stability > 0 && card.difficulty > 0) {
    return { isNew: false, s: card.stability, d: card.difficulty };
  }
  if (card.reviewCount > 0 && card.stage > 0) {
    const legacyS = LEGACY_STAGE_STABILITY[clamp(card.stage, 0, 5)] ?? 1.5;
    return { isNew: false, s: legacyS, d: 5 };
  }
  return { isNew: true, s: 0, d: 0 };
}

function rawSchedule(card: FsrsCard, grade: Grade, now: number): { s: number; d: number; days: number } {
  const g = RATING[grade];
  const { isNew, s, d } = seedState(card);

  if (isNew) {
    const nextS = W[g - 1] ?? W[2];
    const nextD = initDifficulty(g);
    const days = g === 1 ? 0 : stabilityToIntervalDays(nextS);
    return { s: nextS, d: nextD, days };
  }

  const elapsedDays = card.lastReviewedAt
    ? Math.max(0, (now - card.lastReviewedAt.getTime()) / DAY_MS)
    : s;
  const nextD = nextDifficulty(d, g);

  let nextS: number;
  if (elapsedDays < 1) {
    nextS = sameDayStability(s, g);
  } else {
    const r = retrievability(elapsedDays, s);
    nextS = g === 1 ? nextForgetStability(d, s, r) : nextRecallStability(d, s, r, g);
  }

  const days = g === 1 ? 0 : stabilityToIntervalDays(nextS);
  return { s: nextS, d: nextD, days };
}

/**
 * Schedules all four FSRS ratings together and enforces monotonic intervals
 * (fuzzy <= known < easy when needed) so the four review buttons never show
 * confusing duplicate or inverted days, matching Anki's UX.
 */
export function scheduleAllGrades(card: FsrsCard, now: number): Record<Grade, FsrsResult> {
  const { isNew } = seedState(card);
  const forgotRaw = rawSchedule(card, "forgot", now);
  const fuzzyRaw = rawSchedule(card, "fuzzy", now);
  const knownRaw = rawSchedule(card, "known", now);
  const easyRaw = rawSchedule(card, "easy", now);

  const fuzzyDays = Math.max(1, fuzzyRaw.days);
  const knownDays = clamp(Math.max(knownRaw.days, fuzzyDays + (knownRaw.s > fuzzyRaw.s && knownRaw.days === fuzzyDays ? 1 : 0)), 1, MAX_INTERVAL_DAYS);
  const easyDays = clamp(Math.max(easyRaw.days, knownDays + 1), 1, MAX_INTERVAL_DAYS);

  const pack = (
    raw: { s: number; d: number },
    days: number,
    isRelearn: boolean,
    lapsesDelta: number,
  ): FsrsResult => ({
    stability: Math.round(raw.s * 1000) / 1000,
    difficulty: Math.round(raw.d * 1000) / 1000,
    lapses: card.lapses + lapsesDelta,
    stage: isRelearn ? 0 : stabilityToStage(raw.s),
    intervalDays: days,
    nextReviewAt: isRelearn ? now + RELEARN_MS : now + days * DAY_MS,
    label: formatIntervalLabel(days, isRelearn),
  });

  return {
    forgot: pack(forgotRaw, 0, true, isNew ? 0 : 1),
    fuzzy: pack(fuzzyRaw, fuzzyDays, false, 0),
    known: pack(knownRaw, knownDays, false, 0),
    easy: pack(easyRaw, easyDays, false, 0),
  };
}

export function scheduleWord(card: FsrsCard, grade: Grade, now: number): FsrsResult {
  return scheduleAllGrades(card, now)[grade];
}
