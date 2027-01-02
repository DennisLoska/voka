export const MAX_STATS_RANGE_DAYS = 365;
export const DEFAULT_STATS_PERIOD = "14";
export const DEFAULT_RUNS_PAGE_SIZE = 10;

export type ActivityPeriodPreset = "1" | "7" | "14" | "30" | "90" | "custom";

export interface ActivityPeriodOption {
  value: ActivityPeriodPreset;
  label: string;
}

export const ACTIVITY_PERIOD_OPTIONS: readonly ActivityPeriodOption[] = [
  { value: "1", label: "Last 24 hours" },
  { value: "7", label: "Last 7 days" },
  { value: "14", label: "Last 14 days" },
  { value: "30", label: "Last 30 days" },
  { value: "90", label: "Last 90 days" },
  { value: "custom", label: "Custom range" },
];

export type CustomRangeValidationResult =
  | { valid: true; days: number }
  | { valid: false; error: string };

export interface ActivityChartLayout {
  /** Width in CSS pixels below which the chart scrolls horizontally. */
  minWidthPx: number;
  height: number;
  /** Long ranges draw only the tick labels, because `<BarChart>` reserves room for every label. */
  thinLabels: boolean;
  hideValues: boolean;
  tickIndices: Set<number>;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MS_PER_UTC_DAY = 86_400_000;
const MONTH_SHORT = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

export function parseUtcIsoDate(raw: string): Date | null {
  const trimmed = raw.trim();
  if (!ISO_DATE_RE.test(trimmed)) return null;
  const parts = trimmed.split("-");
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    Number.isNaN(date.getTime()) ||
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  return date;
}

export function validateCustomDateRange(from: string, to: string): CustomRangeValidationResult {
  if (!from.trim() || !to.trim()) {
    return { valid: false, error: "Select both start and end dates." };
  }
  const fromDate = parseUtcIsoDate(from);
  if (!fromDate) {
    return { valid: false, error: "Start date must be a valid YYYY-MM-DD date." };
  }
  const toDate = parseUtcIsoDate(to);
  if (!toDate) {
    return { valid: false, error: "End date must be a valid YYYY-MM-DD date." };
  }
  if (fromDate.getTime() > toDate.getTime()) {
    return { valid: false, error: "Start date must be on or before end date." };
  }
  const days = Math.round((toDate.getTime() - fromDate.getTime()) / MS_PER_UTC_DAY) + 1;
  if (days > MAX_STATS_RANGE_DAYS) {
    return {
      valid: false,
      error: `Custom range cannot exceed ${MAX_STATS_RANGE_DAYS} days (${days} selected).`,
    };
  }
  return { valid: true, days };
}

export function formatAxisDateLabel(dateStr: string, totalDays: number): string {
  const parts = dateStr.split("-");
  if (parts.length !== 3) return dateStr;
  const monthNum = Number(parts[1]);
  const dayNum = Number(parts[2]);
  if (!Number.isInteger(monthNum) || !Number.isInteger(dayNum) || monthNum < 1 || monthNum > 12) {
    return dateStr;
  }
  if (totalDays >= 8 && totalDays <= 14) {
    return `${monthNum}/${dayNum}`;
  }
  const monthName = MONTH_SHORT[monthNum - 1] ?? String(monthNum);
  return `${monthName} ${dayNum}`;
}

export function formatDateRangeSummary(from: string, to: string): string {
  if (from === to) {
    return formatAxisDateLabel(from, 1);
  }
  return `${from} to ${to}`;
}

export function computeVisibleTickIndices(count: number, minStep: number): Set<number> {
  const result = new Set<number>();
  if (count <= 0) return result;
  const step = Math.max(1, Math.floor(minStep));
  if (step <= 1 || count <= 2) {
    for (let i = 0; i < count; i += 1) {
      result.add(i);
    }
    return result;
  }

  result.add(0);
  const lastIdx = count - 1;
  result.add(lastIdx);
  const minTrailingGap = Math.ceil(step * 0.65);

  for (let idx = step; idx < lastIdx; idx += step) {
    if (lastIdx - idx >= minTrailingGap) {
      result.add(idx);
    }
  }
  return result;
}

/**
 * Computes sizing and x-axis tick thinning for `@pelen/kit/ui` vertical `<BarChart>` across
 * 1d..365d windows. The chart draws one SVG unit per CSS pixel.
 */
export function computeActivityChartLayout(daysCount: number): ActivityChartLayout {
  const count = Math.max(1, Math.floor(daysCount));
  const thinLabels = count > 14;
  // At least the kit's group width: the longest label (about 7px a character) or, unlabeled, a value.
  const pitchPx = thinLabels ? 26 : 50;
  const minStep = thinLabels ? Math.ceil(84 / pitchPx) : 1;

  return {
    // Wrapper padding (40px) plus the chart's own side padding (16px).
    minWidthPx: 56 + count * pitchPx,
    height: 210,
    thinLabels,
    hideValues: thinLabels,
    tickIndices: computeVisibleTickIndices(count, minStep),
  };
}
