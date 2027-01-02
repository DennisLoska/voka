import {
  batch,
  createEffect,
  createMemo,
  createSignal,
  For,
  onCleanup,
  onMount,
  Show,
  type JSX,
} from "solid-js";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  BarChart,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  IconAlert,
  IconChevronLeft,
  IconChevronRight,
  IconRefresh,
  Input,
  Label,
  MetricCard,
  PageHeader,
  ProgressBar,
  ScrollArea,
  Select,
  Skeleton,
  type BarChartItem,
  type SelectOption,
} from "@pelen/kit/ui";
import {
  fetchStats,
  type FetchStatsParams,
  type HistoryDayDTO,
  type StatsResponse,
} from "../lib/api.ts";
import {
  formatShortDate,
  getDomainAccentColor,
  getDomainIcon,
  IconNetwork,
  shortenDomainName,
} from "../lib/domain-style.tsx";
import {
  ACTIVITY_PERIOD_OPTIONS,
  computeActivityChartLayout,
  DEFAULT_RUNS_PAGE_SIZE,
  DEFAULT_STATS_PERIOD,
  formatAxisDateLabel,
  formatDateRangeSummary,
  validateCustomDateRange,
  type ActivityPeriodPreset,
} from "../lib/stats-chart.ts";

export interface StatsViewProps {
  onDueCountChange?: (dueNow: number) => void;
  onStudyDomain?: (domainSlug: string) => void;
  onOpenGraph?: () => void;
}

type CommittedRangeQuery =
  | { mode: "days"; days: number }
  | { mode: "custom"; from: string; to: string };

const SVG_NS = "http://www.w3.org/2000/svg";
// Vertical `<BarChart>` padding in CSS pixels.
const BAR_CHART_LEFT_PAD = 8;
const BAR_CHART_RIGHT_PAD = 8;
const BAR_CHART_TOP_PAD = 24;
const BAR_CHART_BOTTOM_PAD = 32;

const PERIOD_SELECT_OPTIONS: SelectOption[] = ACTIVITY_PERIOD_OPTIONS.map((opt) => ({
  value: opt.value,
  label: opt.label,
}));

function pickDefaultSelectedDay(
  history: HistoryDayDTO[],
  previousDate: string | null,
): HistoryDayDTO | null {
  if (history.length === 0) return null;
  if (previousDate) {
    const existing = history.find((day) => day.date === previousDate);
    if (existing) return existing;
  }
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const day = history[i];
    if (day && day.reviews > 0) return day;
  }
  return history[history.length - 1] ?? null;
}

function getCommittedRangeLabel(query: CommittedRangeQuery, days: number): string {
  if (query.mode === "days") {
    const presetMatch = ACTIVITY_PERIOD_OPTIONS.find((opt) => opt.value === String(query.days));
    if (presetMatch) return presetMatch.label;
  }
  return `${days} ${days === 1 ? "day" : "days"}`;
}

export function StatsView(props: StatsViewProps): JSX.Element {
  const [stats, setStats] = createSignal<StatsResponse | null>(null);
  const [loading, setLoading] = createSignal(true);
  const [error, setError] = createSignal<string | null>(null);
  const [selectedDay, setSelectedDay] = createSignal<HistoryDayDTO | null>(null);

  // Separate UI draft state (Select + Custom inputs) from the committed/fetched API query
  // so unapplied or invalid custom drafts never hijack Refresh or Curation Runs pagination.
  const [periodPreset, setPeriodPreset] =
    createSignal<ActivityPeriodPreset>(DEFAULT_STATS_PERIOD);
  const [customFromDraft, setCustomFromDraft] = createSignal("");
  const [customToDraft, setCustomToDraft] = createSignal("");
  const [activeRangeQuery, setActiveRangeQuery] = createSignal<CommittedRangeQuery>({
    mode: "days",
    days: Number(DEFAULT_STATS_PERIOD),
  });

  const [runsPage, setRunsPage] = createSignal(1);

  let abortCtrl: AbortController | null = null;
  let chartScrollerRef: HTMLDivElement | undefined;
  const [chartInnerEl, setChartInnerEl] = createSignal<HTMLDivElement | null>(null);
  let runsScrollRef: HTMLDivElement | undefined;
  let restoreBarFocus = false;
  let lastFailedRequest: { range?: CommittedRangeQuery; page?: number } | null = null;

  const presetForQuery = (query: CommittedRangeQuery): ActivityPeriodPreset =>
    query.mode === "custom" ? "custom" : (String(query.days) as ActivityPeriodPreset);

  const customValidation = createMemo(() =>
    validateCustomDateRange(customFromDraft(), customToDraft()),
  );

  const buildQueryParams = (range: CommittedRangeQuery, page: number): FetchStatsParams => {
    const params: FetchStatsParams = {
      runsPage: page,
      runsPageSize: DEFAULT_RUNS_PAGE_SIZE,
    };
    if (range.mode === "custom") {
      params.from = range.from;
      params.to = range.to;
    } else {
      params.days = range.days;
    }
    return params;
  };

  const loadStats = async (override?: { range?: CommittedRangeQuery; page?: number }) => {
    abortCtrl?.abort();
    const controller = new AbortController();
    abortCtrl = controller;

    const targetRange = override?.range ?? activeRangeQuery();
    const targetPage = override?.page ?? runsPage();

    setLoading(true);
    setError(null);
    try {
      const params = buildQueryParams(targetRange, targetPage);
      const data = await fetchStats(params, controller.signal);
      if (controller.signal.aborted) return;

      // If current curation runs page exceeds available pages after data changes, clamp gracefully.
      if (
        data.curationRunsPagination.totalPages > 0 &&
        data.curationRunsPagination.page > data.curationRunsPagination.totalPages
      ) {
        const clampedPage = data.curationRunsPagination.totalPages;
        batch(() => {
          setActiveRangeQuery(targetRange);
          setRunsPage(clampedPage);
        });
        void loadStats({
          ...(override?.range ? { range: override.range } : {}),
          page: clampedPage,
        });
        return;
      }

      lastFailedRequest = null;
      const history = data.activityHistory;
      batch(() => {
        setActiveRangeQuery(targetRange);
        if (override?.range) {
          setPeriodPreset(presetForQuery(targetRange));
        }
        setRunsPage(
          data.curationRunsPagination.totalPages === 0 ? 1 : data.curationRunsPagination.page,
        );
        setStats(data);
        setSelectedDay((prev) => pickDefaultSelectedDay(history, prev?.date ?? null));
      });
      props.onDueCountChange?.(data.dueNow);
    } catch (err) {
      if (controller.signal.aborted) return;
      lastFailedRequest = override
        ? {
            ...(override.range ? { range: override.range } : {}),
            ...(override.page !== undefined ? { page: override.page } : {}),
          }
        : {};
      if (periodPreset() !== "custom") {
        setPeriodPreset(presetForQuery(activeRangeQuery()));
      }
      setError(err instanceof Error ? err.message : "Failed to load statistics");
    } finally {
      if (!controller.signal.aborted) {
        setLoading(false);
      }
    }
  };

  onMount(() => {
    void loadStats();
  });

  onCleanup(() => {
    abortCtrl?.abort();
  });

  const handlePeriodChange = (nextValue: string) => {
    const nextPreset = nextValue as ActivityPeriodPreset;
    setPeriodPreset(nextPreset);
    if (nextPreset === "custom") {
      // Cancel any superseded preset fetch so it cannot overwrite the chart after entering Custom.
      abortCtrl?.abort();
      abortCtrl = null;
      setLoading(false);

      // Seed custom drafts from the currently displayed range (never from stale/invalid drafts).
      const currentRange = stats()?.activityRange;
      if (currentRange) {
        setCustomFromDraft(currentRange.from);
        setCustomToDraft(currentRange.to);
      }
      return;
    }

    const nextRange: CommittedRangeQuery = { mode: "days", days: Number(nextPreset) };
    void loadStats({ range: nextRange });
  };

  const handleApplyCustomRange = (event: SubmitEvent) => {
    event.preventDefault();
    const check = customValidation();
    if (!check.valid) return;
    const from = customFromDraft().trim();
    const to = customToDraft().trim();
    const nextRange: CommittedRangeQuery = { mode: "custom", from, to };
    void loadStats({ range: nextRange });
  };

  const handleRunsPageChange = (nextPage: number) => {
    const pagination = stats()?.curationRunsPagination;
    if (!pagination) return;
    const clamped = Math.max(1, Math.min(Math.max(1, pagination.totalPages), nextPage));
    if (clamped === pagination.page) return;
    // Commit runsPage only after fetchStats succeeds so a failed request can be retried cleanly.
    void loadStats({ page: clamped });
  };

  const total14DayReviews = createMemo(() =>
    (stats()?.history14Days ?? []).reduce((sum, d) => sum + d.reviews, 0),
  );

  const activityHistory = createMemo(() => stats()?.activityHistory ?? []);

  const totalRangeReviews = createMemo(() =>
    activityHistory().reduce((sum, d) => sum + d.reviews, 0),
  );

  const isRolling24hActive = createMemo(() => {
    const q = activeRangeQuery();
    return q.mode === "days" && q.days === 1;
  });

  const chartLayout = createMemo(() => computeActivityChartLayout(activityHistory().length));

  const activityChartItems = createMemo<BarChartItem[]>(() => {
    const history = activityHistory();
    const activeDate = selectedDay()?.date ?? null;
    const totalDays = history.length;
    const rolling24h = isRolling24hActive();
    const { thinLabels } = chartLayout();
    return history.map((day) => ({
      id: day.date,
      // Thinned ranges get their tick labels from the decoration effect below.
      label: thinLabels
        ? ""
        : rolling24h && totalDays === 1
          ? "Last 24h"
          : formatAxisDateLabel(day.date, totalDays),
      value: day.reviews,
      color:
        day.date === activeDate
          ? day.reviews > 0
            ? "var(--primary)"
            : "var(--muted-foreground)"
          : day.reviews > 0
            ? "var(--chart-0)"
            : "var(--muted)",
    }));
  });

  const selectDayByIndex = (index: number, focusBar: boolean) => {
    const history = activityHistory();
    if (history.length === 0) return;
    const clamped = Math.max(0, Math.min(history.length - 1, index));
    const match = history[clamped];
    if (!match || match.date === selectedDay()?.date) return;
    restoreBarFocus = focusBar;
    setSelectedDay(match);
  };

  const handleChartKeyDown = (event: KeyboardEvent) => {
    const history = activityHistory();
    if (history.length === 0) return;
    const currentDate = selectedDay()?.date ?? history[history.length - 1]?.date;
    const currentIdx = Math.max(
      0,
      history.findIndex((day) => day.date === currentDate),
    );

    if (event.key === "ArrowLeft") {
      event.preventDefault();
      selectDayByIndex(currentIdx - 1, true);
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      selectDayByIndex(currentIdx + 1, true);
    } else if (event.key === "Home") {
      event.preventDefault();
      selectDayByIndex(0, true);
    } else if (event.key === "End") {
      event.preventDefault();
      selectDayByIndex(history.length - 1, true);
    }
  };

  // A redraw replaces the focused bar, so remember that the chart had focus.
  let chartHasFocus = false;

  createEffect(() => {
    const el = chartInnerEl();
    if (!el) return;
    const onFocusIn = () => {
      chartHasFocus = true;
    };
    const onFocusOut = (event: FocusEvent) => {
      const bar = event.target as Element;
      // A removed bar also blurs; only a bar that is still there means the user moved away.
      queueMicrotask(() => {
        if (bar.isConnected) chartHasFocus = el.contains(document.activeElement);
      });
    };
    el.addEventListener("focusin", onFocusIn);
    el.addEventListener("focusout", onFocusOut);
    onCleanup(() => {
      el.removeEventListener("focusin", onFocusIn);
      el.removeEventListener("focusout", onFocusOut);
    });
    el.addEventListener("keydown", handleChartKeyDown);
    onCleanup(() => el.removeEventListener("keydown", handleChartKeyDown));
  });

  // Re-apply axis tick thinning, edge alignment, accessible lowercase SVG tabindex (roving focus),
  // visible zero-bar minimum height, and full-column click hit areas whenever BarChart re-renders.
  createEffect(() => {
    const items = activityChartItems();
    const layout = chartLayout();
    const activeDate = selectedDay()?.date ?? items[items.length - 1]?.id ?? null;
    const container = chartInnerEl();
    if (!container || items.length === 0) return;

    let shouldFocus = restoreBarFocus;
    restoreBarFocus = false;

    let cancelled = false;
    onCleanup(() => {
      cancelled = true;
    });

    const decorate = () => {
      if (cancelled) return;
      const svg = container.querySelector<SVGSVGElement>("svg");
      if (!svg) return;
      const groups = Array.from(svg.querySelectorAll<SVGGElement>(":scope > g")).slice(
        0,
        items.length,
      );

      const count = items.length;
      const viewWidth = svg.viewBox.baseVal.width;
      const plotWidth = viewWidth - BAR_CHART_LEFT_PAD - BAR_CHART_RIGHT_PAD;
      const groupWidth = plotWidth / Math.max(1, count);
      const baselineY = layout.height - BAR_CHART_BOTTOM_PAD;
      const plotHeight = Math.max(1, baselineY - BAR_CHART_TOP_PAD);
      const minVisibleBarSvgHeight = 3;

      let activeRect: SVGRectElement | null = null;

      groups.forEach((group, idx) => {
        const item = items[idx];
        if (!item) return;
        const isSelected = item.id === activeDate;

        // 1. Axis tick visibility + outer edge alignment to prevent clipping on long ranges
        const axisText = group.querySelector<SVGTextElement>(":scope > text");
        const dayLabel = formatAxisDateLabel(item.id, count);
        if (axisText) {
          if (layout.thinLabels) {
            axisText.textContent = layout.tickIndices.has(idx) ? dayLabel : "";
          }
          if (layout.tickIndices.has(idx)) {
            axisText.removeAttribute("data-axis-hidden");
            if (count > 14) {
              if (idx === 0) {
                axisText.setAttribute("text-anchor", "start");
              } else if (idx === count - 1) {
                axisText.setAttribute("text-anchor", "end");
              } else {
                axisText.setAttribute("text-anchor", "middle");
              }
            } else {
              axisText.setAttribute("text-anchor", "middle");
            }
          } else {
            axisText.setAttribute("data-axis-hidden", "true");
          }
        }

        // 2. Keyboard accessibility (lowercase tabindex + roving focus) & zero-bar visibility
        const barRect = group.querySelector<SVGRectElement>('rect[role="button"]');
        if (barRect) {
          barRect.removeAttribute("tabIndex");
          barRect.setAttribute("tabindex", isSelected ? "0" : "-1");
          barRect.setAttribute("aria-pressed", isSelected ? "true" : "false");
          barRect.setAttribute("data-bar-date", item.id);
          if (layout.thinLabels) {
            const name = `${dayLabel}: ${item.value ?? 0}`;
            barRect.setAttribute("aria-label", name);
            const title = barRect.querySelector("title");
            if (title) title.textContent = name;
          }

          const rawHeight = Number(barRect.getAttribute("height") ?? "0");
          if (Number.isFinite(rawHeight) && rawHeight < minVisibleBarSvgHeight) {
            barRect.setAttribute("height", String(minVisibleBarSvgHeight));
            barRect.setAttribute("y", String(baselineY - minVisibleBarSvgHeight));
          }

          if (isSelected) {
            activeRect = barRect;
          }
        }

        // 3. Full-column transparent hit area so short or 0-review bars stay easy to click/tap
        let hitRect = group.querySelector<SVGRectElement>('rect[data-voka-bar-hit="true"]');
        if (!hitRect) {
          hitRect = document.createElementNS(SVG_NS, "rect");
          hitRect.setAttribute("data-voka-bar-hit", "true");
          hitRect.setAttribute("fill", "transparent");
          hitRect.setAttribute("class", "cursor-pointer");
          hitRect.setAttribute("aria-hidden", "true");
          hitRect.addEventListener("click", () => {
            selectDayByIndex(idx, false);
          });
          group.insertBefore(hitRect, group.firstChild);
        }
        hitRect.setAttribute("x", String(BAR_CHART_LEFT_PAD + idx * groupWidth));
        hitRect.setAttribute("y", String(BAR_CHART_TOP_PAD));
        hitRect.setAttribute("width", String(groupWidth));
        hitRect.setAttribute("height", String(plotHeight));
      });

      const lostFocus = chartHasFocus && document.activeElement === document.body;
      if ((shouldFocus || lostFocus) && activeRect) {
        (activeRect as SVGRectElement).focus();
        (activeRect as SVGRectElement).scrollIntoView({
          block: "nearest",
          inline: "nearest",
        });
      }
    };

    // `<BarChart>` redraws its groups whenever its data or measured width changes, possibly after
    // this effect ran. Decorate again on each redraw, ignoring the mutations made here.
    const observer = new MutationObserver(() => redecorate());
    const redecorate = () => {
      decorate();
      observer.takeRecords();
    };
    observer.observe(container, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["viewBox"],
    });
    queueMicrotask(redecorate);
    // Only the redraws of this change may move focus back to the bar, not a later resize.
    requestAnimationFrame(() => {
      shouldFocus = false;
    });
    onCleanup(() => observer.disconnect());
  });

  // Auto-scroll horizontally-scrollable chart to the latest day ONLY when the date range changes
  // (primitive key prevents jumping when paginating curation runs or refreshing).
  const activityRangeKey = createMemo(() => {
    const range = stats()?.activityRange;
    return range ? `${range.from}:${range.to}:${isRolling24hActive() ? "24h" : "cal"}` : "";
  });

  createEffect(() => {
    const key = activityRangeKey();
    const scroller = chartScrollerRef;
    if (!key || !scroller) return;
    let cancelled = false;
    onCleanup(() => {
      cancelled = true;
    });
    queueMicrotask(() => {
      if (cancelled) return;
      if (scroller.scrollWidth > scroller.clientWidth) {
        scroller.scrollLeft = scroller.scrollWidth;
      } else {
        scroller.scrollLeft = 0;
      }
    });
  });

  // Reset the bounded Curation Runs ScrollArea to top whenever the displayed page changes.
  const curationRunsPageKey = createMemo(() => stats()?.curationRunsPagination.page ?? 1);
  createEffect(() => {
    const page = curationRunsPageKey();
    if (page > 0 && runsScrollRef) {
      runsScrollRef.scrollTop = 0;
    }
  });

  const reviewOnlyCount = createMemo(() => {
    const s = stats()?.stateBreakdown;
    if (!s) return 0;
    return Math.max(0, s.review - s.mastered);
  });

  const runsRangeSummary = createMemo(() => {
    const data = stats();
    if (!data) return null;
    const { page, pageSize, total, totalPages } = data.curationRunsPagination;
    if (total === 0) return null;
    const count = data.recentCurationRuns.length;
    const start = Math.min(total, (page - 1) * pageSize + 1);
    const end = count > 0 ? Math.min(total, start + count - 1) : start;
    return { start, end, total, page, totalPages };
  });

  const activeRangeDescription = createMemo(() => {
    const range = stats()?.activityRange;
    if (!range) return "Daily review volume across all domains.";
    const committed = activeRangeQuery();
    const label = getCommittedRangeLabel(committed, range.days);
    const total = totalRangeReviews();
    const dateSpan =
      committed.mode === "days" && committed.days === 1
        ? "rolling 24h"
        : formatDateRangeSummary(range.from, range.to);
    return `${label} (${dateSpan}) - ${total} ${total === 1 ? "review" : "reviews"}`;
  });

  return (
    <div class="min-h-0 flex-1 overflow-y-auto overflow-x-hidden">
      <div class="mx-auto flex w-full max-w-5xl flex-col gap-5 px-3 pt-4 pb-[calc(var(--pelen-launcher-inset,0px)+1.5rem)] sm:px-6 sm:pt-6">
        <PageHeader
          title="Stats"
          description="Retention progress, daily momentum, and curation history."
          actions={
            <div class="flex flex-wrap items-center gap-2">
              <Show when={props.onOpenGraph}>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => props.onOpenGraph?.()}
                  class="gap-1.5"
                >
                  <IconNetwork size={14} />
                  <span>Concept Graph</span>
                </Button>
              </Show>
              <Button
                variant="outline"
                size="sm"
                loading={loading()}
                onClick={() => void loadStats()}
                class="gap-1.5"
              >
                <Show when={!loading()}>
                  <IconRefresh size={14} />
                </Show>
                <span>Refresh</span>
              </Button>
            </div>
          }
        />

        <Show when={error()}>
          {(msg) => (
            <Alert variant="destructive">
              <IconAlert size={16} />
              <AlertTitle>Could not load stats</AlertTitle>
              <AlertDescription class="flex flex-wrap items-center justify-between gap-2">
                <span>{msg()}</span>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => void loadStats(lastFailedRequest ?? undefined)}
                >
                  Try again
                </Button>
              </AlertDescription>
            </Alert>
          )}
        </Show>

        <Show when={loading() && !stats()}>
          <div class="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <For each={[1, 2, 3, 4]}>
              {() => (
                <Card>
                  <CardContent class="space-y-2 p-4">
                    <Skeleton class="h-4 w-24" />
                    <Skeleton class="h-8 w-16" />
                    <Skeleton class="h-3 w-28" />
                  </CardContent>
                </Card>
              )}
            </For>
          </div>
          <Card>
            <CardContent class="space-y-3 p-5">
              <Skeleton class="h-5 w-44" />
              <Skeleton class="h-36 w-full" />
            </CardContent>
          </Card>
        </Show>

        <Show when={stats()}>
          {(data) => (
            <>
              {/* Top KPI Cards */}
              <div class="grid grid-cols-2 gap-3 lg:grid-cols-4">
                <MetricCard
                  label="Daily Streak"
                  value={`${data().currentStreakDays}d`}
                  delta={data().currentStreakDays > 0 ? "Active" : undefined}
                  deltaTone="positive"
                  subtitle={
                    data().currentStreakDays > 0
                      ? "Consecutive study days"
                      : "Review a card to start"
                  }
                />
                <MetricCard
                  label="Reviewed Today"
                  value={data().reviewedToday}
                  subtitle={`${total14DayReviews()} in last 14 days`}
                  trend={data().history14Days.map((d) => d.reviews)}
                />
                <MetricCard
                  label="Due Now"
                  value={data().dueNow}
                  delta={data().dueNow === 0 ? "All clear" : undefined}
                  deltaTone="positive"
                  subtitle={`${data().dueToday} due today`}
                />
                <MetricCard
                  label="Mastered"
                  value={data().stateBreakdown.mastered}
                  subtitle={`of ${data().totalCards} total cards`}
                />
              </div>

              {/* Deck State Distribution */}
              <Card>
                <CardHeader class="pb-3">
                  <CardTitle class="text-base">Deck Maturity</CardTitle>
                  <CardDescription>
                    Cards across FSRS stages (Mastered = Review with stability &gt;= 21 days).
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  <ProgressBar
                    label="Card states"
                    showValue
                    segments={[
                      {
                        label: "Mastered",
                        value: data().stateBreakdown.mastered,
                        tone: "success",
                      },
                      {
                        label: "Review",
                        value: reviewOnlyCount(),
                        tone: "primary",
                      },
                      {
                        label: "Learning",
                        value: data().stateBreakdown.learning,
                        tone: "warning",
                      },
                      {
                        label: "Relearning",
                        value: data().stateBreakdown.relearning,
                        tone: "destructive",
                      },
                      {
                        label: "New",
                        value: data().stateBreakdown.new,
                        tone: "muted",
                      },
                    ]}
                  />
                </CardContent>
              </Card>

              {/* Review Activity Bar Chart with Period Dropdown + Custom Range */}
              <Card data-testid="stats-activity-card">
                <CardHeader class="gap-3 pb-2">
                  <div class="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                    <div class="min-w-0">
                      <CardTitle class="text-base">Review Activity</CardTitle>
                      <CardDescription class="tabular-nums">
                        {activeRangeDescription()}
                      </CardDescription>
                    </div>
                    <div class="w-full shrink-0 sm:w-44">
                      <Select
                        aria-label="Review activity period"
                        data-testid="stats-period-select"
                        size="sm"
                        value={periodPreset()}
                        onChange={handlePeriodChange}
                        options={PERIOD_SELECT_OPTIONS}
                        class="w-full"
                      />
                    </div>
                  </div>

                  <Show when={periodPreset() === "custom"}>
                    <form
                      noValidate
                      data-testid="stats-custom-range"
                      onSubmit={handleApplyCustomRange}
                      class="flex flex-col gap-2.5 rounded-xl border border-border/80 bg-muted/25 p-3"
                    >
                      <div class="grid grid-cols-1 gap-2.5 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] sm:items-end">
                        <div class="flex min-w-0 flex-col gap-1">
                          <Label for="stats-range-from" class="text-xs text-muted-foreground">
                            From
                          </Label>
                          <Input
                            id="stats-range-from"
                            data-testid="stats-custom-from"
                            type="date"
                            value={customFromDraft()}
                            invalid={!customValidation().valid}
                            aria-describedby={
                              !customValidation().valid ? "stats-custom-range-error" : undefined
                            }
                            onInput={(e) => setCustomFromDraft(e.currentTarget.value)}
                            class="min-h-11 text-base [color-scheme:inherit] sm:min-h-9 sm:text-sm"
                          />
                        </div>
                        <div class="flex min-w-0 flex-col gap-1">
                          <Label for="stats-range-to" class="text-xs text-muted-foreground">
                            To
                          </Label>
                          <Input
                            id="stats-range-to"
                            data-testid="stats-custom-to"
                            type="date"
                            value={customToDraft()}
                            invalid={!customValidation().valid}
                            aria-describedby={
                              !customValidation().valid ? "stats-custom-range-error" : undefined
                            }
                            onInput={(e) => setCustomToDraft(e.currentTarget.value)}
                            class="min-h-11 text-base [color-scheme:inherit] sm:min-h-9 sm:text-sm"
                          />
                        </div>
                        <Button
                          type="submit"
                          variant="default"
                          size="sm"
                          data-testid="stats-custom-apply"
                          disabled={!customValidation().valid || loading()}
                          class="w-full sm:w-auto sm:px-4"
                        >
                          Apply range
                        </Button>
                      </div>

                      <Show
                        when={!customValidation().valid}
                        fallback={
                          <p class="text-xs text-muted-foreground tabular-nums">
                            {(() => {
                              const check = customValidation();
                              return check.valid
                                ? `${check.days} ${check.days === 1 ? "day" : "days"} selected (max 365 days)`
                                : "";
                            })()}
                          </p>
                        }
                      >
                        <p
                          id="stats-custom-range-error"
                          role="alert"
                          data-testid="stats-custom-range-error"
                          class="text-xs font-medium text-destructive"
                        >
                          {(() => {
                            const check = customValidation();
                            return check.valid ? "" : check.error;
                          })()}
                        </p>
                      </Show>
                    </form>
                  </Show>

                  <Show when={selectedDay()}>
                    {(day) => (
                      <div
                        data-testid="stats-selected-day-breakdown"
                        class="flex flex-wrap items-center gap-1.5 text-xs tabular-nums"
                      >
                        <Badge variant="outline">
                          {isRolling24hActive() ? "Last 24 hours" : day().date}
                        </Badge>
                        <Badge variant="secondary">
                          {day().reviews} {day().reviews === 1 ? "review" : "reviews"}
                        </Badge>
                        <Show
                          when={day().reviews > 0}
                          fallback={
                            <span class="text-muted-foreground">
                              Click any bar or use arrow keys to inspect a day
                            </span>
                          }
                        >
                          <span class="text-muted-foreground">
                            Again {day().again} / Hard {day().hard} / Good {day().good} / Easy{" "}
                            {day().easy}
                          </span>
                        </Show>
                      </div>
                    )}
                  </Show>
                </CardHeader>
                <CardContent class="pt-1 pb-5">
                  <div
                    ref={chartScrollerRef}
                    data-testid="stats-chart-scroller"
                    class="no-scrollbar -mx-2 overflow-x-auto px-2 sm:mx-0 sm:px-0"
                  >
                    <div
                      ref={setChartInnerEl}
                      class="voka-activity-chart px-5 pb-7"
                      data-hide-values={chartLayout().hideValues ? "true" : "false"}
                      style={{ "min-width": `${chartLayout().minWidthPx}px` }}
                    >
                      <BarChart
                        orientation="vertical"
                        data={activityChartItems()}
                        ariaLabel={
                          isRolling24hActive()
                            ? `Review activity bar chart for the last 24 hours (1 day, ${totalRangeReviews()} total reviews)`
                            : `Review activity bar chart for ${data().activityRange.from} to ${data().activityRange.to} (${data().activityRange.days} ${data().activityRange.days === 1 ? "day" : "days"}, ${totalRangeReviews()} total reviews)`
                        }
                        formatValue={(value) => String(value)}
                        height={chartLayout().height}
                        onBarSelect={(item) => {
                          const match = activityHistory().find((day) => day.date === item.id);
                          if (match) setSelectedDay(match);
                        }}
                        class="border-0 bg-transparent p-0 shadow-none"
                      />
                    </div>
                  </div>
                </CardContent>
              </Card>

              {/* Domain Mastery Breakdown */}
              <Card>
                <CardHeader class="pb-3">
                  <CardTitle class="text-base">Mastery by Domain</CardTitle>
                  <CardDescription>
                    Tap a domain to jump straight into its review queue.
                  </CardDescription>
                </CardHeader>
                <CardContent class="flex flex-col gap-3.5">
                  <For each={data().domainMastery}>
                    {(domain) => {
                      const DomainIcon = getDomainIcon(domain.icon);
                      return (
                        <div class="flex flex-col gap-2 rounded-xl border border-border/75 bg-muted/20 p-3">
                          <div class="flex flex-wrap items-center justify-between gap-2">
                            <div class="flex min-w-0 items-center gap-2">
                              <span
                                class="size-2.5 shrink-0 rounded-full"
                                style={{ "background-color": getDomainAccentColor(domain.color) }}
                                aria-hidden="true"
                              />
                              <DomainIcon size={15} class="shrink-0 text-muted-foreground" />
                              <span class="truncate text-sm font-semibold text-foreground">
                                {shortenDomainName(domain.name)}
                              </span>
                            </div>

                            <Show when={props.onStudyDomain}>
                              <Button
                                variant="outline"
                                size="sm"
                                onClick={() => props.onStudyDomain?.(domain.slug)}
                                class="shrink-0 px-3 text-xs tabular-nums md:h-7 md:px-2"
                              >
                                {domain.dueCards > 0 ? `Study (${domain.dueCards})` : "Open"}
                              </Button>
                            </Show>
                          </div>

                          <ProgressBar
                            value={domain.masteredCards}
                            max={Math.max(1, domain.totalCards)}
                            valuePosition="center"
                            formatValue={() =>
                              `${domain.masteredCards}/${domain.totalCards} mastered (${domain.masteryPercent}%)`
                            }
                            ariaLabel={`${domain.name} mastery`}
                            size="sm"
                            tone={domain.masteryPercent >= 80 ? "success" : "primary"}
                          />
                        </div>
                      );
                    }}
                  </For>
                </CardContent>
              </Card>

              {/* Recent Automated Curation Runs (Bounded Scrollable + Paginated) */}
              <Card data-testid="stats-curation-runs-card">
                <CardHeader class="pb-3">
                  <div class="flex flex-wrap items-start justify-between gap-2">
                    <div>
                      <CardTitle class="text-base">Recent Curation Runs</CardTitle>
                      <CardDescription>
                        History of seed imports and automated deck updates.
                      </CardDescription>
                    </div>
                    <Show when={data().curationRunsPagination.total > 0}>
                      <Badge variant="secondary" class="tabular-nums">
                        {data().curationRunsPagination.total}{" "}
                        {data().curationRunsPagination.total === 1 ? "run" : "runs"}
                      </Badge>
                    </Show>
                  </div>
                </CardHeader>
                <CardContent class="flex flex-col gap-3">
                  <Show
                    when={data().recentCurationRuns.length > 0}
                    fallback={
                      <p class="py-4 text-center text-sm text-muted-foreground">
                        No curation runs recorded yet.
                      </p>
                    }
                  >
                    <ScrollArea
                      ref={runsScrollRef}
                      data-testid="curation-runs-scroll-area"
                      class="max-h-[420px] pr-1"
                      role="region"
                      aria-label="Recent curation runs list"
                    >
                      <div class="flex flex-col divide-y divide-border/70">
                        <For each={data().recentCurationRuns}>
                          {(run) => (
                            <div
                              data-testid="curation-run-row"
                              class="flex flex-col gap-1.5 py-3 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between"
                            >
                              <div class="min-w-0 flex-1">
                                <div class="flex flex-wrap items-center gap-2">
                                  <Badge variant="outline" class="font-mono text-[11px]">
                                    {run.source}
                                  </Badge>
                                  <span class="text-xs text-muted-foreground tabular-nums">
                                    {formatShortDate(run.ranAt)}
                                  </span>
                                </div>
                                <Show when={run.summary}>
                                  <p class="mt-1 text-sm text-foreground">{run.summary}</p>
                                </Show>
                              </div>
                              <div class="flex shrink-0 items-center gap-1.5 tabular-nums">
                                <Badge variant="success" class="text-[11px]">
                                  +{run.cardsAdded} added
                                </Badge>
                                <Badge variant="secondary" class="text-[11px]">
                                  {run.cardsUpdated} updated
                                </Badge>
                              </div>
                            </div>
                          )}
                        </For>
                      </div>
                    </ScrollArea>

                    <Show when={runsRangeSummary()}>
                      {(summary) => (
                        <nav
                          aria-label="Curation runs pagination"
                          data-testid="curation-runs-pagination"
                          class="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-3"
                        >
                          <p
                            data-testid="curation-runs-range"
                            class="text-xs text-muted-foreground tabular-nums"
                          >
                            Showing {summary().start}-{summary().end} of {summary().total}
                            <Show when={summary().totalPages > 1}>
                              {" "}
                              (Page {summary().page} of {summary().totalPages})
                            </Show>
                          </p>
                          <div class="flex items-center gap-2">
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              data-testid="curation-runs-prev"
                              disabled={loading() || summary().page <= 1}
                              onClick={() => handleRunsPageChange(summary().page - 1)}
                              class="gap-1"
                            >
                              <IconChevronLeft size={14} />
                              <span>Previous</span>
                            </Button>
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              data-testid="curation-runs-next"
                              disabled={
                                loading() ||
                                summary().totalPages <= 1 ||
                                summary().page >= summary().totalPages
                              }
                              onClick={() => handleRunsPageChange(summary().page + 1)}
                              class="gap-1"
                            >
                              <span>Next</span>
                              <IconChevronRight size={14} />
                            </Button>
                          </div>
                        </nav>
                      )}
                    </Show>
                  </Show>
                </CardContent>
              </Card>
            </>
          )}
        </Show>
      </div>
    </div>
  );
}
