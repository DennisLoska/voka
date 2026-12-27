import { describe, expect, test } from "bun:test";
import {
  computeActivityChartLayout,
  computeVisibleTickIndices,
  formatAxisDateLabel,
  formatDateRangeSummary,
  MAX_STATS_RANGE_DAYS,
  validateCustomDateRange,
} from "../src/lib/stats-chart.ts";

describe("stats-chart helpers", () => {
  test("validateCustomDateRange accepts valid ranges and rejects invalid inputs", () => {
    expect(validateCustomDateRange("2026-06-15", "2026-06-15")).toEqual({ valid: true, days: 1 });
    expect(validateCustomDateRange("2026-06-01", "2026-06-14")).toEqual({ valid: true, days: 14 });
    expect(validateCustomDateRange("2024-02-28", "2024-03-01")).toEqual({ valid: true, days: 3 });
    expect(validateCustomDateRange("2025-06-16", "2026-06-15")).toEqual({
      valid: true,
      days: MAX_STATS_RANGE_DAYS,
    });

    const missing = validateCustomDateRange("", "2026-06-15");
    expect(missing.valid).toBe(false);

    const badFormat = validateCustomDateRange("2026-6-1", "2026-06-15");
    expect(badFormat.valid).toBe(false);

    const impossibleDate = validateCustomDateRange("2026-02-29", "2026-03-05");
    expect(impossibleDate.valid).toBe(false);

    const reversed = validateCustomDateRange("2026-06-20", "2026-06-15");
    expect(reversed.valid).toBe(false);
    if (!reversed.valid) {
      expect(reversed.error).toMatch(/on or before/i);
    }

    const tooWide = validateCustomDateRange("2025-06-15", "2026-06-15");
    expect(tooWide.valid).toBe(false);
    if (!tooWide.valid) {
      expect(tooWide.error).toMatch(/365 days/);
    }
  });

  test("formatAxisDateLabel and formatDateRangeSummary format dates cleanly", () => {
    expect(formatAxisDateLabel("2026-06-15", 1)).toBe("Jun 15");
    expect(formatAxisDateLabel("2026-06-05", 7)).toBe("Jun 5");
    expect(formatAxisDateLabel("2026-06-05", 14)).toBe("6/5");
    expect(formatAxisDateLabel("2026-06-05", 30)).toBe("Jun 5");
    expect(formatAxisDateLabel("2026-06-05", 90)).toBe("Jun 5");

    expect(formatDateRangeSummary("2026-06-15", "2026-06-15")).toBe("Jun 15");
    expect(formatDateRangeSummary("2026-06-02", "2026-06-15")).toBe("2026-06-02 to 2026-06-15");
  });

  test("computeVisibleTickIndices always includes endpoints and avoids trailing crowding", () => {
    expect([...computeVisibleTickIndices(0, 1)]).toEqual([]);
    expect([...computeVisibleTickIndices(1, 5)]).toEqual([0]);
    expect([...computeVisibleTickIndices(7, 1)]).toEqual([0, 1, 2, 3, 4, 5, 6]);

    const ticks30 = [...computeVisibleTickIndices(30, 5)].sort((a, b) => a - b);
    expect(ticks30[0]).toBe(0);
    expect(ticks30[ticks30.length - 1]).toBe(29);
    for (let i = 1; i < ticks30.length; i += 1) {
      expect(ticks30[i]! - ticks30[i - 1]!).toBeGreaterThanOrEqual(4);
    }

    // For count=32 with step=5, index 30 would be 1 away from 31 and must be omitted
    const ticks32 = [...computeVisibleTickIndices(32, 5)].sort((a, b) => a - b);
    expect(ticks32).not.toContain(30);
    expect(ticks32[ticks32.length - 1]).toBe(31);
  });

  test("computeActivityChartLayout produces non-cramped layouts across 1d..365d", () => {
    for (const days of [1, 7, 14, 30, 90, 365]) {
      const layout = computeActivityChartLayout(days);
      expect(layout.height).toBeGreaterThanOrEqual(180);
      expect(layout.axisFontPx).toBeGreaterThanOrEqual(11);
      expect(layout.tickIndices.has(0)).toBe(true);
      expect(layout.tickIndices.has(days - 1)).toBe(true);
      if (days <= 14) {
        expect(layout.tickIndices.size).toBe(days);
        expect(layout.hideValues).toBe(false);
        expect(layout.barWidth).toBeUndefined();
      } else {
        expect(layout.tickIndices.size).toBeLessThan(days);
        expect(layout.tickIndices.size).toBeGreaterThanOrEqual(4);
        expect(layout.hideValues).toBe(true);
        // Custom barWidth widens long-range bars while keeping groupMinWidth === 84 (<= 56)
        expect(layout.barWidth).toBeGreaterThanOrEqual(40);
        expect(layout.barWidth).toBeLessThanOrEqual(56);
      }
    }
  });
});
