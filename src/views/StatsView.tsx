import {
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
  MetricCard,
  PageHeader,
  ProgressBar,
  Skeleton,
  type BarChartItem,
} from "@pelen/kit/ui";
import { fetchStats, type HistoryDayDTO, type StatsResponse } from "../lib/api.ts";
import {
  formatShortDate,
  getDomainAccentColor,
  getDomainIcon,
  IconNetwork,
  shortenDomainName,
} from "../lib/domain-style.tsx";

export interface StatsViewProps {
  onDueCountChange?: (dueNow: number) => void;
  onStudyDomain?: (domainSlug: string) => void;
  onOpenGraph?: () => void;
}

function formatDayShort(dateStr: string): string {
  const parts = dateStr.split("-");
  if (parts.length !== 3) return dateStr;
  return `${Number(parts[1])}/${Number(parts[2])}`;
}

export function StatsView(props: StatsViewProps): JSX.Element {
  const [stats, setStats] = createSignal<StatsResponse | null>(null);
  const [loading, setLoading] = createSignal(true);
  const [error, setError] = createSignal<string | null>(null);
  const [selectedDay, setSelectedDay] = createSignal<HistoryDayDTO | null>(null);

  let abortCtrl: AbortController | null = null;

  const loadStats = async () => {
    abortCtrl?.abort();
    const controller = new AbortController();
    abortCtrl = controller;

    setLoading(true);
    setError(null);
    try {
      const data = await fetchStats(controller.signal);
      if (controller.signal.aborted) return;
      setStats(data);
      setSelectedDay(data.history14Days[data.history14Days.length - 1] ?? null);
      props.onDueCountChange?.(data.dueNow);
    } catch (err) {
      if (controller.signal.aborted) return;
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

  const total14DayReviews = createMemo(() =>
    (stats()?.history14Days ?? []).reduce((sum, d) => sum + d.reviews, 0),
  );

  const activityChartItems = createMemo<BarChartItem[]>(() =>
    (stats()?.history14Days ?? []).map((day) => ({
      id: day.date,
      label: formatDayShort(day.date),
      value: day.reviews,
      color: day.reviews > 0 ? "var(--chart-0)" : "var(--muted)",
    })),
  );

  const selectedDayIndex = createMemo(() => {
    const history = stats()?.history14Days ?? [];
    const current = selectedDay();
    if (!current) return -1;
    return history.findIndex((day) => day.date === current.date);
  });

  const stepSelectedDay = (delta: -1 | 1) => {
    const history = stats()?.history14Days ?? [];
    if (history.length === 0) return;
    const idx = selectedDayIndex();
    const base = idx === -1 ? history.length - 1 : idx;
    const next = Math.min(history.length - 1, Math.max(0, base + delta));
    setSelectedDay(history[next] ?? null);
  };

  const reviewOnlyCount = createMemo(() => {
    const s = stats()?.stateBreakdown;
    if (!s) return 0;
    return Math.max(0, s.review - s.mastered);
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
                <Button variant="outline" size="sm" onClick={() => void loadStats()}>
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

              {/* 14-Day Review Activity Bar Chart */}
              <Card>
                <CardHeader class="pb-2">
                  <div class="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <CardTitle class="text-base">14-Day Review Activity</CardTitle>
                      <CardDescription>
                        Daily review volume across all domains.
                      </CardDescription>
                    </div>
                    <Show when={selectedDay()}>
                      {(day) => (
                        <div class="flex flex-wrap items-center gap-1.5 text-xs tabular-nums">
                          <div class="inline-flex items-center gap-1">
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              touchTarget="compact"
                              aria-label="Previous day"
                              disabled={selectedDayIndex() <= 0}
                              onClick={() => stepSelectedDay(-1)}
                              class="size-7 p-0"
                            >
                              <IconChevronLeft size={14} />
                            </Button>
                            <Badge variant="outline">{day().date}</Badge>
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              touchTarget="compact"
                              aria-label="Next day"
                              disabled={
                                selectedDayIndex() < 0 ||
                                selectedDayIndex() >= data().history14Days.length - 1
                              }
                              onClick={() => stepSelectedDay(1)}
                              class="size-7 p-0"
                            >
                              <IconChevronRight size={14} />
                            </Button>
                          </div>
                          <Badge variant="secondary">
                            {day().reviews} {day().reviews === 1 ? "review" : "reviews"}
                          </Badge>
                          <Show when={day().reviews > 0}>
                            <span class="text-muted-foreground">
                              (Again {day().again}, Hard {day().hard}, Good {day().good}, Easy{" "}
                              {day().easy})
                            </span>
                          </Show>
                        </div>
                      )}
                    </Show>
                  </div>
                </CardHeader>
                <CardContent class="pt-2">
                  <div class="no-scrollbar -mx-2 overflow-x-auto px-2 sm:mx-0 sm:overflow-visible sm:px-0">
                    <div class="min-w-[840px] sm:min-w-0">
                      <BarChart
                        orientation="vertical"
                        data={activityChartItems()}
                        ariaLabel={`14-day review activity bar chart with ${total14DayReviews()} total reviews`}
                        formatValue={(value) => String(value)}
                        height={240}
                        onBarSelect={(item) => {
                          const match = data().history14Days.find((day) => day.date === item.id);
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

                            <div class="flex items-center gap-2 tabular-nums">
                              <span class="text-xs text-muted-foreground">
                                {domain.masteredCards}/{domain.totalCards} mastered ({domain.masteryPercent}%)
                              </span>
                              <Show when={props.onStudyDomain}>
                                <Button
                                  variant="outline"
                                  size="sm"
                                  onClick={() => props.onStudyDomain?.(domain.slug)}
                                  class="px-3 text-xs md:h-7 md:px-2"
                                >
                                  {domain.dueCards > 0 ? `Study (${domain.dueCards})` : "Open"}
                                </Button>
                              </Show>
                            </div>
                          </div>

                          <ProgressBar
                            value={domain.masteredCards}
                            max={Math.max(1, domain.totalCards)}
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

              {/* Recent Automated Curation Runs */}
              <Card>
                <CardHeader class="pb-3">
                  <CardTitle class="text-base">Recent Curation Runs</CardTitle>
                  <CardDescription>
                    History of seed imports and automated deck updates.
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  <Show
                    when={data().recentCurationRuns.length > 0}
                    fallback={
                      <p class="py-4 text-center text-sm text-muted-foreground">
                        No curation runs recorded yet.
                      </p>
                    }
                  >
                    <div class="flex flex-col divide-y divide-border/70">
                      <For each={data().recentCurationRuns}>
                        {(run) => (
                          <div class="flex flex-col gap-1.5 py-3 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between">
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
