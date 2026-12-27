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
  minWidthPx: number;
  maxWidthPx: number | null;
  desktopAutoWidth: boolean;
  viewWidth: number;
  height: number;
  barWidth?: number;
  scale: number;
  axisFontPx: number;
  axisOffsetYPx: number;
  valueFontPx: number;
  valueOffsetYPx: number;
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
 * Computes responsive SVG sizing, typography compensation, and x-axis tick thinning
 * for `@pelen/kit/ui` vertical `<BarChart>` across 1d..365d windows so charts stay
 * crisp (~210px tall) and free of overlapping x-axis labels on desktop and mobile.
 */
export function computeActivityChartLayout(daysCount: number): ActivityChartLayout {
  const count = Math.max(1, Math.floor(daysCount));
  // Matches @pelen/kit/ui BarChart vertical layout viewWidth = Math.max(360, 40 + count * 84).
  const viewWidth = Math.max(360, 40 + count * 84);

  let minWidthPx: number;
  let maxWidthPx: number | null = null;
  let desktopAutoWidth = false;
  let refWidth: number;
  let barWidth: number | undefined;

  if (count === 1) {
    minWidthPx = 0;
    maxWidthPx = 360;
    desktopAutoWidth = true;
    refWidth = 340;
  } else if (count <= 7) {
    minWidthPx = Math.min(540, count * 84);
    maxWidthPx = Math.max(420, count * 100);
    desktopAutoWidth = true;
    refWidth = Math.min(680, Math.max(440, count * 84));
  } else if (count <= 14) {
    minWidthPx = Math.max(640, count * 64);
    desktopAutoWidth = true;
    refWidth = 900;
  } else if (count <= 31) {
    minWidthPx = 920;
    refWidth = 920;
    barWidth = 40;
  } else if (count <= 95) {
    minWidthPx = 1560;
    refWidth = 1560;
    barWidth = 48;
  } else {
    minWidthPx = Math.min(4400, Math.max(1680, count * 12));
    refWidth = minWidthPx;
    barWidth = 52;
  }

  const scale = Math.max(0.05, refWidth / viewWidth);
  const targetHeightPx = 210;
  const height = Math.max(180, Math.round(targetHeightPx / scale));

  const axisFontPx = Math.max(11, Math.round(11 / scale));
  // BarChart places x-axis labels at baselineY + 18 in SVG units.
  // Target ~16 CSS px below baseline so scaled labels never crowd the baseline.
  const axisOffsetYPx = Math.max(0, Math.round(16 / scale - 18));

  const valueFontPx = Math.max(10, Math.round(10 / scale));
  const valueOffsetYPx = Math.max(0, Math.round(6 / scale - 6));
  const hideValues = count > 14;

  // Compute minimum tick step so adjacent visible x-axis labels keep >= 84px clearance.
  const barPitchPx = refWidth / count;
  const minLabelSpacingPx = count <= 14 ? 46 : 84;
  const minStep = count <= 14 ? 1 : Math.max(2, Math.ceil(minLabelSpacingPx / barPitchPx));
  const tickIndices = computeVisibleTickIndices(count, minStep);

  return {
    minWidthPx,
    maxWidthPx,
    desktopAutoWidth,
    viewWidth,
    height,
    barWidth,
    scale,
    axisFontPx,
    axisOffsetYPx,
    valueFontPx,
    valueOffsetYPx,
    hideValues,
    tickIndices,
  };
}
