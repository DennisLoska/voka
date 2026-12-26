import { describe, expect, test } from "bun:test";
import {
  DEFAULT_REQUEST_RETENTION,
  forgettingCurve,
  formatIntervalDays,
  getCardRetrievability,
  initDifficulty,
  initStability,
  nextDifficulty,
  nextForgetStability,
  nextIntervalDays,
  nextRecallStability,
  previewIntervals,
  scheduleCard,
  type FsrsCard,
  type Rating,
} from "../server/fsrs.ts";

function makeNewCard(now: Date): FsrsCard {
  return {
    state: "new",
    due_at: now.toISOString(),
    stability: 0,
    difficulty: 0,
    elapsed_days: 0,
    scheduled_days: 0,
    reps: 0,
    lapses: 0,
    last_review_at: null,
  };
}

describe("FSRS core math", () => {
  test("initial stability increases and initial difficulty decreases with higher rating", () => {
    const stabilities = ([1, 2, 3, 4] as const).map((r) => initStability(r));
    const difficulties = ([1, 2, 3, 4] as const).map((r) => initDifficulty(r));

    for (let i = 0; i < 3; i += 1) {
      expect(stabilities[i]).toBeLessThan(stabilities[i + 1]);
      expect(difficulties[i]).toBeGreaterThan(difficulties[i + 1]);
    }
    for (const d of difficulties) {
      expect(d).toBeGreaterThanOrEqual(1);
      expect(d).toBeLessThanOrEqual(10);
    }
  });

  test("forgetting curve satisfies R(0, S) = 1 and R(S, S) = 0.9", () => {
    expect(forgettingCurve(0, 10)).toBeCloseTo(1, 6);
    expect(forgettingCurve(10, 10)).toBeCloseTo(DEFAULT_REQUEST_RETENTION, 6);
    expect(forgettingCurve(20, 10)).toBeLessThan(DEFAULT_REQUEST_RETENTION);
    expect(forgettingCurve(5, 0)).toBe(0);
  });

  test("nextIntervalDays matches stability at 90% target retention and clamps bounds", () => {
    expect(nextIntervalDays(10, 0.9)).toBe(10);
    expect(nextIntervalDays(0.1, 0.9)).toBe(1);
    expect(nextIntervalDays(100_000, 0.9, 36500)).toBe(36500);
  });

  test("difficulty updates clamp to [1, 10] and move in expected direction", () => {
    const start = 5.5;
    expect(nextDifficulty(start, 1)).toBeGreaterThan(start);
    expect(nextDifficulty(start, 2)).toBeGreaterThan(start);
    expect(nextDifficulty(start, 4)).toBeLessThan(start);
    expect(nextDifficulty(10, 1)).toBeLessThanOrEqual(10);
    expect(nextDifficulty(1, 4)).toBeGreaterThanOrEqual(1);
  });

  test("recall stability grows and forget stability drops", () => {
    const s = 10;
    const d = 5;
    const r = forgettingCurve(10, s);

    const sHard = nextRecallStability(d, s, r, 2);
    const sGood = nextRecallStability(d, s, r, 3);
    const sEasy = nextRecallStability(d, s, r, 4);
    const sForget = nextForgetStability(d, s, r);

    expect(sHard).toBeGreaterThan(s);
    expect(sGood).toBeGreaterThan(sHard);
    expect(sEasy).toBeGreaterThan(sGood);
    expect(sForget).toBeLessThan(s);
    expect(sForget).toBeGreaterThan(0);
  });

  test("formatIntervalDays formats minutes, hours, days, months, and years", () => {
    expect(formatIntervalDays(0.0001)).toBe("<1m");
    expect(formatIntervalDays(1 / 1440)).toBe("1m");
    expect(formatIntervalDays(10 / 1440)).toBe("10m");
    expect(formatIntervalDays(3 / 24)).toBe("3h");
    expect(formatIntervalDays(1)).toBe("1d");
    expect(formatIntervalDays(7)).toBe("7d");
    expect(formatIntervalDays(45)).toBe("1.5mo");
    expect(formatIntervalDays(365)).toBe("1y");
  });
});

describe("scheduleCard and previewIntervals", () => {
  const t0 = new Date("2026-06-01T12:00:00.000Z");

  test("new card transitions cleanly across all 4 ratings without mutating input", () => {
    const card = makeNewCard(t0);
    const snapshot = { ...card };

    const again = scheduleCard(card, 1, t0);
    const hard = scheduleCard(card, 2, t0);
    const good = scheduleCard(card, 3, t0);
    const easy = scheduleCard(card, 4, t0);

    expect(card).toEqual(snapshot);

    expect(again.card.state).toBe("learning");
    expect(again.intervalLabel).toBe("1m");
    expect(again.card.reps).toBe(1);
    expect(again.card.lapses).toBe(0);

    expect(hard.card.state).toBe("learning");
    expect(hard.intervalLabel).toBe("5m");

    expect(good.card.state).toBe("learning");
    expect(good.intervalLabel).toBe("10m");

    expect(easy.card.state).toBe("review");
    expect(easy.card.scheduled_days).toBeGreaterThanOrEqual(1);
    expect(easy.card.stability).toBeGreaterThan(good.card.stability);
  });

  test("learning card graduates to review on Good and Easy", () => {
    const newCard = makeNewCard(t0);
    const learning = scheduleCard(newCard, 3, t0).card;
    const t1 = new Date(t0.getTime() + 10 * 60_000);

    const again = scheduleCard(learning, 1, t1);
    const hard = scheduleCard(learning, 2, t1);
    const good = scheduleCard(learning, 3, t1);
    const easy = scheduleCard(learning, 4, t1);

    expect(again.card.state).toBe("learning");
    expect(again.intervalLabel).toBe("5m");
    expect(hard.card.state).toBe("learning");
    expect(hard.intervalLabel).toBe("10m");

    expect(good.card.state).toBe("review");
    expect(good.card.scheduled_days).toBeGreaterThanOrEqual(1);
    expect(easy.card.state).toBe("review");
    expect(easy.card.scheduled_days).toBeGreaterThan(good.card.scheduled_days);
  });

  test("review card preserves monotonic intervals and handles lapse into relearning", () => {
    const newCard = makeNewCard(t0);
    const learning = scheduleCard(newCard, 3, t0).card;
    const t1 = new Date(t0.getTime() + 10 * 60_000);
    const reviewCard = scheduleCard(learning, 3, t1).card;

    const t2 = new Date(t1.getTime() + reviewCard.scheduled_days * 86_400_000);
    const r = getCardRetrievability(reviewCard, t2);
    expect(r).toBeGreaterThan(0.8);
    expect(r).toBeLessThanOrEqual(1);

    const again = scheduleCard(reviewCard, 1, t2);
    const hard = scheduleCard(reviewCard, 2, t2);
    const good = scheduleCard(reviewCard, 3, t2);
    const easy = scheduleCard(reviewCard, 4, t2);

    expect(again.card.state).toBe("relearning");
    expect(again.card.lapses).toBe(1);
    expect(again.intervalLabel).toBe("10m");
    expect(again.card.stability).toBeLessThan(reviewCard.stability);

    expect(hard.card.state).toBe("review");
    expect(good.card.state).toBe("review");
    expect(easy.card.state).toBe("review");
    expect(hard.card.scheduled_days).toBeLessThan(good.card.scheduled_days);
    expect(good.card.scheduled_days).toBeLessThan(easy.card.scheduled_days);
    expect(good.card.stability).toBeGreaterThan(reviewCard.stability);

    // Relearning recovery returns to review without incrementing lapses again
    const t3 = new Date(t2.getTime() + 10 * 60_000);
    const recovered = scheduleCard(again.card, 3, t3);
    expect(recovered.card.state).toBe("review");
    expect(recovered.card.lapses).toBe(1);
    expect(recovered.card.scheduled_days).toBeGreaterThanOrEqual(1);
  });

  test("repeated Good reviews compound stability over time", () => {
    let current = scheduleCard(makeNewCard(t0), 4, t0).card;
    let clock = new Date(t0.getTime());

    for (let i = 0; i < 4; i += 1) {
      const prevStability = current.stability;
      clock = new Date(clock.getTime() + current.scheduled_days * 86_400_000);
      current = scheduleCard(current, 3, clock).card;
      expect(current.stability).toBeGreaterThan(prevStability);
      expect(current.state).toBe("review");
    }

    expect(current.stability).toBeGreaterThan(21);
  });

  test("previewIntervals returns all 4 ratings in non-decreasing interval order", () => {
    const newCard = makeNewCard(t0);
    const newPreviews = previewIntervals(newCard, t0);
    expect(Object.keys(newPreviews)).toEqual(["1", "2", "3", "4"]);
    expect(newPreviews[1].label).toBe("1m");
    expect(newPreviews[2].label).toBe("5m");
    expect(newPreviews[3].label).toBe("10m");
    expect(newPreviews[4].scheduledDays).toBeGreaterThanOrEqual(1);

    const reviewCard = scheduleCard(newCard, 4, t0).card;
    const tLater = new Date(t0.getTime() + reviewCard.scheduled_days * 86_400_000);
    const reviewPreviews = previewIntervals(reviewCard, tLater);
    expect(reviewPreviews[1].scheduledDays).toBeLessThan(reviewPreviews[2].scheduledDays);
    expect(reviewPreviews[2].scheduledDays).toBeLessThan(reviewPreviews[3].scheduledDays);
    expect(reviewPreviews[3].scheduledDays).toBeLessThan(reviewPreviews[4].scheduledDays);
  });

  test("rejects invalid rating, state, date, and params values", () => {
    const card = makeNewCard(t0);
    expect(() => scheduleCard(card, 5 as Rating, t0)).toThrow(/Invalid FSRS rating/);
    expect(() => scheduleCard(card, 0 as Rating, t0)).toThrow(/Invalid FSRS rating/);
    expect(() => scheduleCard({ ...card, state: "bogus" as FsrsCard["state"] }, 3, t0)).toThrow(/Invalid card state/);
    expect(() => scheduleCard(card, 3, new Date("not-a-date"))).toThrow(/Invalid review timestamp/);
    expect(() => nextIntervalDays(10, 0)).toThrow(/Invalid requestRetention/);
    expect(() => nextIntervalDays(10, 1)).toThrow(/Invalid requestRetention/);
    expect(() => nextIntervalDays(10, 0.9, 0)).toThrow(/Invalid maximumInterval/);
  });

  test("handles same-day review ratings and delayed learning/relearning reviews", () => {
    const reviewed = scheduleCard(makeNewCard(t0), 4, t0).card;
    const sameDayTime = new Date(t0.getTime() + 2 * 3_600_000);
    const sameDayGood = scheduleCard(reviewed, 3, sameDayTime);
    const sameDayAgain = scheduleCard(reviewed, 1, sameDayTime);

    expect(sameDayGood.card.state).toBe("review");
    expect(Number.isFinite(sameDayGood.card.stability)).toBe(true);
    expect(sameDayAgain.card.state).toBe("relearning");
    expect(sameDayAgain.card.stability).toBeLessThanOrEqual(reviewed.stability);

    // Delayed learning review (>= 1 day later) uses long-term recall/forget stability
    const learning = scheduleCard(makeNewCard(t0), 3, t0).card;
    const fiveDaysLater = new Date(t0.getTime() + 5 * 86_400_000);
    const delayedGood = scheduleCard(learning, 3, fiveDaysLater);
    const delayedAgain = scheduleCard(learning, 1, fiveDaysLater);
    const sameDayLearningGood = scheduleCard(learning, 3, new Date(t0.getTime() + 10 * 60_000));

    expect(delayedGood.card.state).toBe("review");
    expect(delayedGood.card.stability).toBeGreaterThan(sameDayLearningGood.card.stability);
    expect(delayedAgain.card.state).toBe("learning");
    expect(delayedAgain.card.stability).toBeLessThanOrEqual(learning.stability);
  });

  test("guards against NaN, Infinity, zero difficulty/stability, and invalid last_review_at", () => {
    expect(forgettingCurve(5, Number.NaN)).toBe(0);
    expect(forgettingCurve(Number.NaN, 5)).toBe(0);
    expect(nextForgetStability(0, 10, 0.5)).toBeLessThan(10);
    expect(Number.isFinite(nextForgetStability(Number.NaN, Number.NaN, Number.NaN))).toBe(true);
    expect(Number.isFinite(nextRecallStability(Number.NaN, Number.NaN, Number.NaN, 3))).toBe(true);
    expect(formatIntervalDays(Number.NaN)).toBe("<1m");

    const corrupted: FsrsCard = {
      state: "review",
      due_at: t0.toISOString(),
      stability: Number.NaN,
      difficulty: Number.POSITIVE_INFINITY,
      elapsed_days: 0,
      scheduled_days: 0,
      reps: 2,
      lapses: 0,
      last_review_at: "invalid-timestamp",
    };

    const recovered = scheduleCard(corrupted, 3, t0);
    expect(Number.isFinite(recovered.card.stability)).toBe(true);
    expect(Number.isFinite(recovered.card.difficulty)).toBe(true);
    expect(recovered.card.difficulty).toBeGreaterThanOrEqual(1);
    expect(recovered.card.difficulty).toBeLessThanOrEqual(10);
    expect(Number.isFinite(new Date(recovered.card.due_at).getTime())).toBe(true);
  });

  test("respects maximumInterval cap in scheduleCard", () => {
    const mature: FsrsCard = {
      state: "review",
      due_at: t0.toISOString(),
      stability: 500,
      difficulty: 2,
      elapsed_days: 0,
      scheduled_days: 500,
      reps: 10,
      lapses: 0,
      last_review_at: new Date(t0.getTime() - 500 * 86_400_000).toISOString(),
    };

    const capped = scheduleCard(mature, 4, t0, {
      weights: [
        0.40255, 1.18385, 3.173, 15.69105, 7.1949, 0.5345, 1.4604, 0.0046, 1.54575, 0.1192,
        1.01925, 1.9395, 0.11, 0.29605, 2.2698, 0.2315, 2.9898, 0.51655, 0.6621,
      ],
      requestRetention: 0.9,
      maximumInterval: 30,
    });

    expect(capped.card.scheduled_days).toBe(30);
  });
});
