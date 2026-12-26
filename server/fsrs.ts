/**
 * Pure TypeScript implementation of FSRS-5 (Free Spaced Repetition Scheduler).
 *
 * Ratings:
 * - 1 = Again
 * - 2 = Hard
 * - 3 = Good
 * - 4 = Easy
 */

export type Rating = 1 | 2 | 3 | 4;
export type CardState = "new" | "learning" | "review" | "relearning";

export const RATINGS = [1, 2, 3, 4] as const;
export const CARD_STATES = ["new", "learning", "review", "relearning"] as const;

export const RATING_NAMES: Record<Rating, string> = {
  1: "Again",
  2: "Hard",
  3: "Good",
  4: "Easy",
};

/** Default FSRS-5 parameter vector w[0..18]. */
export const DEFAULT_FSRS_WEIGHTS = [
  0.40255, // w0: initial stability (Again)
  1.18385, // w1: initial stability (Hard)
  3.173, // w2: initial stability (Good)
  15.69105, // w3: initial stability (Easy)
  7.1949, // w4: initial difficulty base
  0.5345, // w5: initial difficulty slope
  1.4604, // w6: difficulty delta weight
  0.0046, // w7: difficulty mean reversion weight
  1.54575, // w8: recall stability growth exponent
  0.1192, // w9: recall stability decay exponent
  1.01925, // w10: recall stability retrievability factor
  1.9395, // w11: forget stability base
  0.11, // w12: forget stability difficulty exponent
  0.29605, // w13: forget stability stability exponent
  2.2698, // w14: forget stability retrievability factor
  0.2315, // w15: hard penalty
  2.9898, // w16: easy bonus
  0.51655, // w17: short-term stability growth weight
  0.6621, // w18: short-term stability offset
] as const;

export const FSRS_FACTOR = 19 / 81;
export const FSRS_DECAY = -0.5;
export const DEFAULT_REQUEST_RETENTION = 0.9;
export const DEFAULT_MAXIMUM_INTERVAL_DAYS = 36500;
export const MASTERED_STABILITY_DAYS = 21;

const MS_PER_MINUTE = 60_000;
const MS_PER_DAY = 86_400_000;
const MIN_STABILITY = 0.01;
const MIN_DIFFICULTY = 1;
const MAX_DIFFICULTY = 10;

export interface FsrsParams {
  weights: readonly number[];
  requestRetention: number;
  maximumInterval: number;
}

export const DEFAULT_FSRS_PARAMS: FsrsParams = {
  weights: DEFAULT_FSRS_WEIGHTS,
  requestRetention: DEFAULT_REQUEST_RETENTION,
  maximumInterval: DEFAULT_MAXIMUM_INTERVAL_DAYS,
};

export interface FsrsCard {
  state: CardState;
  due_at: string;
  stability: number;
  difficulty: number;
  elapsed_days: number;
  scheduled_days: number;
  reps: number;
  lapses: number;
  last_review_at: string | null;
}

export interface ScheduleResult {
  card: FsrsCard;
  retrievability: number;
  intervalLabel: string;
}

export interface IntervalPreview {
  rating: Rating;
  label: string;
  scheduledDays: number;
  dueAt: string;
  nextState: CardState;
}

export type IntervalPreviews = Record<Rating, IntervalPreview>;

export function isValidRating(value: unknown): value is Rating {
  return value === 1 || value === 2 || value === 3 || value === 4;
}

export function isValidCardState(value: unknown): value is CardState {
  return value === "new" || value === "learning" || value === "review" || value === "relearning";
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function sanitizeDifficulty(difficulty: number, fallback: number): number {
  const value = Number.isFinite(difficulty) && difficulty > 0 ? difficulty : fallback;
  return clamp(value, MIN_DIFFICULTY, MAX_DIFFICULTY);
}

function sanitizeStability(stability: number, fallback: number): number {
  const value = Number.isFinite(stability) && stability > 0 ? stability : fallback;
  return Math.max(value, MIN_STABILITY);
}

function sanitizeRetrievability(retrievability: number): number {
  if (!Number.isFinite(retrievability)) return 0;
  return clamp(retrievability, 0, 1);
}

function roundMetric(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 10000) / 10000;
}

function assertValidParams(params: FsrsParams): void {
  if (!Number.isFinite(params.requestRetention) || params.requestRetention <= 0 || params.requestRetention >= 1) {
    throw new Error(`Invalid requestRetention: ${String(params.requestRetention)}. Expected value in (0, 1).`);
  }
  if (!Number.isFinite(params.maximumInterval) || params.maximumInterval < 1) {
    throw new Error(`Invalid maximumInterval: ${String(params.maximumInterval)}. Expected value >= 1.`);
  }
  if (!Array.isArray(params.weights) || params.weights.length < 19) {
    throw new Error("Invalid FSRS weights: expected at least 19 numeric weights.");
  }
}

/** Power forgetting curve: R(t, S) = (1 + FACTOR * t / S) ^ DECAY. */
export function forgettingCurve(elapsedDays: number, stability: number): number {
  if (!Number.isFinite(elapsedDays) || !Number.isFinite(stability) || stability <= 0) {
    return 0;
  }
  const elapsed = Math.max(0, elapsedDays);
  return Math.pow(1 + FSRS_FACTOR * (elapsed / stability), FSRS_DECAY);
}

/** Computes current retrievability for a card at `now`. */
export function getCardRetrievability(card: FsrsCard, now: Date = new Date()): number {
  if (
    card.state === "new" ||
    !card.last_review_at ||
    !Number.isFinite(card.stability) ||
    card.stability <= 0 ||
    !Number.isFinite(now.getTime())
  ) {
    return 0;
  }
  const lastMs = new Date(card.last_review_at).getTime();
  if (!Number.isFinite(lastMs)) {
    return 0;
  }
  const elapsedDays = Math.max(0, (now.getTime() - lastMs) / MS_PER_DAY);
  return forgettingCurve(elapsedDays, card.stability);
}

/** Initial stability S_0(G) for first review of a new card. */
export function initStability(rating: Rating, weights: readonly number[] = DEFAULT_FSRS_WEIGHTS): number {
  return Math.max(weights[rating - 1], 0.1);
}

/** Initial difficulty D_0(G) for first review of a new card (FSRS-5). */
export function initDifficulty(rating: Rating, weights: readonly number[] = DEFAULT_FSRS_WEIGHTS): number {
  const raw = weights[4] - Math.exp(weights[5] * (rating - 1)) + 1;
  return clamp(raw, MIN_DIFFICULTY, MAX_DIFFICULTY);
}

/** Updated difficulty with linear damping and mean reversion toward D_0(4) (FSRS-5). */
export function nextDifficulty(
  difficulty: number,
  rating: Rating,
  weights: readonly number[] = DEFAULT_FSRS_WEIGHTS,
): number {
  const safeD = sanitizeDifficulty(difficulty, initDifficulty(rating, weights));
  const delta = -weights[6] * (rating - 3);
  const damped = safeD + (delta * (10 - safeD)) / 9;
  const target = initDifficulty(4, weights);
  const reverted = weights[7] * target + (1 - weights[7]) * damped;
  return clamp(reverted, MIN_DIFFICULTY, MAX_DIFFICULTY);
}

/** Short-term stability update for same-day / learning / relearning steps (FSRS-5). */
export function nextShortTermStability(
  stability: number,
  rating: Rating,
  weights: readonly number[] = DEFAULT_FSRS_WEIGHTS,
): number {
  const s = sanitizeStability(stability, initStability(rating, weights));
  const updated = s * Math.exp(weights[17] * (rating - 3 + weights[18]));
  return Math.max(updated, MIN_STABILITY);
}

/** Long-term stability after successful recall (Hard, Good, Easy). */
export function nextRecallStability(
  difficulty: number,
  stability: number,
  retrievability: number,
  rating: 2 | 3 | 4,
  weights: readonly number[] = DEFAULT_FSRS_WEIGHTS,
): number {
  const d = sanitizeDifficulty(difficulty, initDifficulty(rating, weights));
  const s = sanitizeStability(stability, initStability(rating, weights));
  const r = sanitizeRetrievability(retrievability);
  const hardPenalty = rating === 2 ? weights[15] : 1;
  const easyBonus = rating === 4 ? weights[16] : 1;
  const growth =
    Math.exp(weights[8]) *
    (11 - d) *
    Math.pow(s, -weights[9]) *
    (Math.exp(weights[10] * (1 - r)) - 1) *
    hardPenalty *
    easyBonus;
  return Math.max(s * (growth + 1), MIN_STABILITY);
}

/** Post-lapse stability after forgetting a review card (Again). */
export function nextForgetStability(
  difficulty: number,
  stability: number,
  retrievability: number,
  weights: readonly number[] = DEFAULT_FSRS_WEIGHTS,
): number {
  const d = sanitizeDifficulty(difficulty, initDifficulty(1, weights));
  const s = sanitizeStability(stability, initStability(1, weights));
  const r = sanitizeRetrievability(retrievability);
  const raw =
    weights[11] *
    Math.pow(d, -weights[12]) *
    (Math.pow(s + 1, weights[13]) - 1) *
    Math.exp(weights[14] * (1 - r));
  return Math.max(Math.min(raw, s), MIN_STABILITY);
}

/** Converts stability and target retention into an integer day interval (>= 1). */
export function nextIntervalDays(
  stability: number,
  requestRetention: number = DEFAULT_REQUEST_RETENTION,
  maximumInterval: number = DEFAULT_MAXIMUM_INTERVAL_DAYS,
): number {
  if (!Number.isFinite(requestRetention) || requestRetention <= 0 || requestRetention >= 1) {
    throw new Error(`Invalid requestRetention: ${String(requestRetention)}. Expected value in (0, 1).`);
  }
  if (!Number.isFinite(maximumInterval) || maximumInterval < 1) {
    throw new Error(`Invalid maximumInterval: ${String(maximumInterval)}. Expected value >= 1.`);
  }
  const safeS = Number.isFinite(stability) && stability > 0 ? stability : MIN_STABILITY;
  const maxDays = Math.floor(maximumInterval);
  const raw = (safeS / FSRS_FACTOR) * (Math.pow(requestRetention, 1 / FSRS_DECAY) - 1);
  return clamp(Math.round(raw), 1, maxDays);
}

/** Formats a scheduled interval in days into a compact human-readable label (e.g. 1m, 10m, 1d, 4d, 2mo, 1.5y). */
export function formatIntervalDays(days: number): string {
  if (!Number.isFinite(days) || days <= 0) {
    return "<1m";
  }
  const minutes = days * 1440;
  if (minutes < 1) {
    return "<1m";
  }
  if (minutes < 60) {
    return `${Math.round(minutes)}m`;
  }
  if (minutes < 1440) {
    return `${Math.round(minutes / 60)}h`;
  }
  const roundedDays = Math.max(1, Math.round(days));
  if (roundedDays < 30) {
    return `${roundedDays}d`;
  }
  if (roundedDays < 365) {
    const months = Math.round((roundedDays / 30) * 10) / 10;
    return `${months}mo`;
  }
  const years = Math.round((roundedDays / 365) * 10) / 10;
  return `${years}y`;
}

function addMinutesIso(now: Date, minutes: number): string {
  return new Date(now.getTime() + minutes * MS_PER_MINUTE).toISOString();
}

function addDaysIso(now: Date, days: number): string {
  return new Date(now.getTime() + days * MS_PER_DAY).toISOString();
}

function computeElapsedDays(card: FsrsCard, now: Date): number {
  if (card.state === "new" || !card.last_review_at) {
    return 0;
  }
  const lastMs = new Date(card.last_review_at).getTime();
  if (!Number.isFinite(lastMs)) {
    return 0;
  }
  return Math.max(0, (now.getTime() - lastMs) / MS_PER_DAY);
}

function computeReviewDayIntervals(
  baseStability: number,
  baseDifficulty: number,
  elapsedDays: number,
  retrievability: number,
  params: FsrsParams,
): {
  hardStability: number;
  goodStability: number;
  easyStability: number;
  hardDays: number;
  goodDays: number;
  easyDays: number;
} {
  const { weights, requestRetention, maximumInterval } = params;
  const maxDays = Math.floor(maximumInterval);
  const sameDay = elapsedDays < 1;

  // FSRS-5 uses pre-update difficulty D when computing next recall stability.
  const hardStability = sameDay
    ? nextShortTermStability(baseStability, 2, weights)
    : nextRecallStability(baseDifficulty, baseStability, retrievability, 2, weights);
  const goodStability = sameDay
    ? nextShortTermStability(baseStability, 3, weights)
    : nextRecallStability(baseDifficulty, baseStability, retrievability, 3, weights);
  const easyStability = sameDay
    ? nextShortTermStability(baseStability, 4, weights)
    : nextRecallStability(baseDifficulty, baseStability, retrievability, 4, weights);

  let hardDays = nextIntervalDays(hardStability, requestRetention, maxDays);
  let goodDays = nextIntervalDays(goodStability, requestRetention, maxDays);
  let easyDays = nextIntervalDays(easyStability, requestRetention, maxDays);

  // Preserve strict monotonicity across Hard < Good < Easy where maximumInterval allows.
  hardDays = Math.min(hardDays, goodDays);
  goodDays = Math.min(Math.max(goodDays, hardDays + 1), maxDays);
  easyDays = Math.min(Math.max(easyDays, goodDays + 1), maxDays);

  return {
    hardStability,
    goodStability,
    easyStability,
    hardDays,
    goodDays,
    easyDays,
  };
}

/**
 * Schedules a card for the given rating at `now` using FSRS-5.
 * Returns a fresh card state without mutating the input.
 */
export function scheduleCard(
  card: FsrsCard,
  rating: Rating,
  now: Date = new Date(),
  params: FsrsParams = DEFAULT_FSRS_PARAMS,
): ScheduleResult {
  if (!isValidRating(rating)) {
    throw new Error(`Invalid FSRS rating: ${String(rating)}. Expected 1, 2, 3, or 4.`);
  }
  if (!isValidCardState(card.state)) {
    throw new Error(`Invalid card state: ${String(card.state)}.`);
  }
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
    throw new Error("Invalid review timestamp: expected a valid Date.");
  }
  assertValidParams(params);

  const { weights, requestRetention, maximumInterval } = params;
  const maxDays = Math.floor(maximumInterval);
  const nowIso = now.toISOString();
  const elapsedDays = computeElapsedDays(card, now);

  if (card.state === "new") {
    const stability = initStability(rating, weights);
    const difficulty = initDifficulty(rating, weights);

    let nextState: CardState;
    let scheduledDays: number;
    let dueAt: string;

    if (rating === 1) {
      nextState = "learning";
      scheduledDays = 1 / 1440;
      dueAt = addMinutesIso(now, 1);
    } else if (rating === 2) {
      nextState = "learning";
      scheduledDays = 5 / 1440;
      dueAt = addMinutesIso(now, 5);
    } else if (rating === 3) {
      nextState = "learning";
      scheduledDays = 10 / 1440;
      dueAt = addMinutesIso(now, 10);
    } else {
      nextState = "review";
      scheduledDays = nextIntervalDays(stability, requestRetention, maxDays);
      dueAt = addDaysIso(now, scheduledDays);
    }

    const updated: FsrsCard = {
      state: nextState,
      due_at: dueAt,
      stability: roundMetric(stability),
      difficulty: roundMetric(difficulty),
      elapsed_days: 0,
      scheduled_days: roundMetric(scheduledDays),
      reps: card.reps + 1,
      lapses: card.lapses,
      last_review_at: nowIso,
    };

    return {
      card: updated,
      retrievability: 0,
      intervalLabel: formatIntervalDays(scheduledDays),
    };
  }

  if (card.state === "learning" || card.state === "relearning") {
    const baseStability = sanitizeStability(card.stability, initStability(rating, weights));
    const baseDifficulty = sanitizeDifficulty(card.difficulty, initDifficulty(rating, weights));
    const retrievability = forgettingCurve(elapsedDays, baseStability);
    const sameDay = elapsedDays < 1;

    // FSRS-5 applies short-term stability only on same-day steps; delayed reviews use long-term updates.
    const stability = sameDay
      ? nextShortTermStability(baseStability, rating, weights)
      : rating === 1
        ? nextForgetStability(baseDifficulty, baseStability, retrievability, weights)
        : nextRecallStability(baseDifficulty, baseStability, retrievability, rating, weights);
    const difficulty = nextDifficulty(baseDifficulty, rating, weights);

    const goodStability = sameDay
      ? nextShortTermStability(baseStability, 3, weights)
      : nextRecallStability(baseDifficulty, baseStability, retrievability, 3, weights);
    const goodDays = nextIntervalDays(goodStability, requestRetention, maxDays);

    let nextState: CardState;
    let scheduledDays: number;
    let dueAt: string;

    if (rating === 1) {
      nextState = card.state;
      scheduledDays = 5 / 1440;
      dueAt = addMinutesIso(now, 5);
    } else if (rating === 2) {
      nextState = card.state;
      scheduledDays = 10 / 1440;
      dueAt = addMinutesIso(now, 10);
    } else if (rating === 3) {
      nextState = "review";
      scheduledDays = goodDays;
      dueAt = addDaysIso(now, scheduledDays);
    } else {
      nextState = "review";
      const rawEasyDays = nextIntervalDays(stability, requestRetention, maxDays);
      scheduledDays = Math.min(Math.max(rawEasyDays, goodDays + 1), maxDays);
      dueAt = addDaysIso(now, scheduledDays);
    }

    const updated: FsrsCard = {
      state: nextState,
      due_at: dueAt,
      stability: roundMetric(stability),
      difficulty: roundMetric(difficulty),
      elapsed_days: roundMetric(elapsedDays),
      scheduled_days: roundMetric(scheduledDays),
      reps: card.reps + 1,
      lapses: card.lapses,
      last_review_at: nowIso,
    };

    return {
      card: updated,
      retrievability: roundMetric(retrievability),
      intervalLabel: formatIntervalDays(scheduledDays),
    };
  }

  // Review state
  const baseStability = sanitizeStability(card.stability, initStability(3, weights));
  const baseDifficulty = sanitizeDifficulty(card.difficulty, initDifficulty(3, weights));
  const retrievability = forgettingCurve(elapsedDays, baseStability);
  const difficulty = nextDifficulty(baseDifficulty, rating, weights);

  if (rating === 1) {
    // FSRS-5 uses pre-update difficulty D when computing post-lapse stability.
    const stability =
      elapsedDays < 1
        ? Math.min(baseStability, nextShortTermStability(baseStability, 1, weights))
        : nextForgetStability(baseDifficulty, baseStability, retrievability, weights);
    const scheduledDays = 10 / 1440;
    const dueAt = addMinutesIso(now, 10);

    const updated: FsrsCard = {
      state: "relearning",
      due_at: dueAt,
      stability: roundMetric(stability),
      difficulty: roundMetric(difficulty),
      elapsed_days: roundMetric(elapsedDays),
      scheduled_days: roundMetric(scheduledDays),
      reps: card.reps + 1,
      lapses: card.lapses + 1,
      last_review_at: nowIso,
    };

    return {
      card: updated,
      retrievability: roundMetric(retrievability),
      intervalLabel: formatIntervalDays(scheduledDays),
    };
  }

  const intervals = computeReviewDayIntervals(
    baseStability,
    baseDifficulty,
    elapsedDays,
    retrievability,
    params,
  );

  const stability =
    rating === 2 ? intervals.hardStability : rating === 3 ? intervals.goodStability : intervals.easyStability;
  const scheduledDays =
    rating === 2 ? intervals.hardDays : rating === 3 ? intervals.goodDays : intervals.easyDays;
  const dueAt = addDaysIso(now, scheduledDays);

  const updated: FsrsCard = {
    state: "review",
    due_at: dueAt,
    stability: roundMetric(stability),
    difficulty: roundMetric(difficulty),
    elapsed_days: roundMetric(elapsedDays),
    scheduled_days: roundMetric(scheduledDays),
    reps: card.reps + 1,
    lapses: card.lapses,
    last_review_at: nowIso,
  };

  return {
    card: updated,
    retrievability: roundMetric(retrievability),
    intervalLabel: formatIntervalDays(scheduledDays),
  };
}

/** Computes live interval previews for all 4 FSRS ratings (Again, Hard, Good, Easy). */
export function previewIntervals(
  card: FsrsCard,
  now: Date = new Date(),
  params: FsrsParams = DEFAULT_FSRS_PARAMS,
): IntervalPreviews {
  const entries = {} as IntervalPreviews;
  for (const rating of RATINGS) {
    const result = scheduleCard(card, rating, now, params);
    entries[rating] = {
      rating,
      label: result.intervalLabel,
      scheduledDays: result.card.scheduled_days,
      dueAt: result.card.due_at,
      nextState: result.card.state,
    };
  }
  return entries;
}
