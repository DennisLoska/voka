import { createEffect, createSignal, For, onCleanup, Show, type JSX } from "solid-js";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  EmptyState,
  IconAlert,
  IconCheck,
  IconClock,
  IconRefresh,
  Sheet,
  SheetContent,
  SheetTitle,
  Skeleton,
} from "@pelen/kit/ui";
import {
  fetchCardRecallHistory,
  type RecallAttemptDTO,
  type RecallDirection,
  type RecallHistorySummaryDTO,
  type RecallVerdict,
} from "../lib/api.ts";

export interface RecallHistorySidebarProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  cardId: number | null;
  cardTerm: string;
  onLoadedCount?: (cardId: number, total: number) => void;
}

const PAGE_SIZE = 20;

function verdictBadgeVariant(verdict: RecallVerdict): "success" | "warning" | "destructive" {
  switch (verdict) {
    case "correct":
      return "success";
    case "partial":
      return "warning";
    case "incorrect":
      return "destructive";
  }
}

function verdictLabel(verdict: RecallVerdict): string {
  switch (verdict) {
    case "correct":
      return "Correct";
    case "partial":
      return "Partial";
    case "incorrect":
      return "Incorrect";
  }
}

function directionLabel(direction: RecallDirection): string {
  return direction === "paraphrase-first" ? "Trigger -> Term" : "Term -> Def";
}

function formatAttemptTimestamp(iso: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  const diffMs = Date.now() - parsed.getTime();
  if (diffMs >= 0 && diffMs < 60_000) return "Just now";
  const mins = Math.floor(diffMs / 60_000);
  if (diffMs >= 0 && mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (diffMs >= 0 && hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (diffMs >= 0 && days < 7) return `${days}d ago`;
  return parsed.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: parsed.getFullYear() !== new Date().getFullYear() ? "numeric" : undefined,
  });
}

export function RecallHistorySidebar(props: RecallHistorySidebarProps): JSX.Element {
  const [attempts, setAttempts] = createSignal<RecallAttemptDTO[]>([]);
  const [summary, setSummary] = createSignal<RecallHistorySummaryDTO | null>(null);
  const [total, setTotal] = createSignal(0);
  const [resolvedTerm, setResolvedTerm] = createSignal("");
  const [loading, setLoading] = createSignal(false);
  const [loadingMore, setLoadingMore] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [loadMoreError, setLoadMoreError] = createSignal<string | null>(null);

  let fetchAbort: AbortController | null = null;
  let loadMoreAbort: AbortController | null = null;
  let fetchEpoch = 0;

  const loadInitial = async (cardId: number) => {
    fetchEpoch += 1;
    const epoch = fetchEpoch;
    fetchAbort?.abort();
    loadMoreAbort?.abort();
    setLoadingMore(false);

    const controller = new AbortController();
    fetchAbort = controller;
    setLoading(true);
    setError(null);
    setLoadMoreError(null);

    try {
      const res = await fetchCardRecallHistory(
        cardId,
        { limit: PAGE_SIZE, offset: 0 },
        controller.signal,
      );
      if (controller.signal.aborted || epoch !== fetchEpoch) return;
      setAttempts(res.attempts);
      setSummary(res.summary);
      setTotal(res.total);
      setResolvedTerm(res.cardTerm);
      props.onLoadedCount?.(cardId, res.total);
    } catch (err) {
      if (controller.signal.aborted || epoch !== fetchEpoch) return;
      setError(err instanceof Error ? err.message : "Failed to load recall history");
    } finally {
      if (!controller.signal.aborted && epoch === fetchEpoch) {
        setLoading(false);
      }
    }
  };

  const loadMore = async () => {
    const cardId = props.cardId;
    if (!cardId || loadingMore() || attempts().length >= total()) return;

    const epoch = fetchEpoch;
    loadMoreAbort?.abort();
    const controller = new AbortController();
    loadMoreAbort = controller;
    setLoadingMore(true);
    setLoadMoreError(null);

    try {
      const res = await fetchCardRecallHistory(
        cardId,
        { limit: PAGE_SIZE, offset: attempts().length },
        controller.signal,
      );
      if (controller.signal.aborted || epoch !== fetchEpoch) return;
      setAttempts((prev) => {
        const seen = new Set(prev.map((item) => item.id));
        const next = res.attempts.filter((item) => !seen.has(item.id));
        return [...prev, ...next];
      });
      setSummary(res.summary);
      setTotal(res.total);
      props.onLoadedCount?.(cardId, res.total);
    } catch (err) {
      if (controller.signal.aborted || epoch !== fetchEpoch) return;
      setLoadMoreError(err instanceof Error ? err.message : "Failed to load more attempts");
    } finally {
      if (!controller.signal.aborted && epoch === fetchEpoch) {
        setLoadingMore(false);
      }
    }
  };

  createEffect(() => {
    const isOpen = props.open;
    const cardId = props.cardId;
    if (!isOpen || cardId === null) {
      fetchAbort?.abort();
      loadMoreAbort?.abort();
      setLoading(false);
      setLoadingMore(false);
      setLoadMoreError(null);
      return;
    }
    setAttempts([]);
    setSummary(null);
    setTotal(0);
    setResolvedTerm("");
    setLoadMoreError(null);
    void loadInitial(cardId);
  });

  onCleanup(() => {
    fetchAbort?.abort();
    loadMoreAbort?.abort();
  });

  const displayTerm = () => props.cardTerm || resolvedTerm() || "Card";

  return (
    <Sheet open={props.open && props.cardId !== null} onOpenChange={props.onOpenChange}>
      <SheetContent
        side="right"
        data-testid="recall-history-sidebar"
        class="flex w-[min(94vw,30rem)] flex-col gap-0 overflow-hidden p-0"
      >
        <div class="shrink-0 border-b border-border px-5 pt-5 pr-12 pb-4">
          <div class="mb-1.5 flex flex-wrap items-center gap-2">
            <span class="inline-flex items-center gap-1.5 text-[11px] font-semibold tracking-wider text-primary uppercase">
              <IconClock size={12} />
              <span>Active Recall History</span>
            </span>
            <Show when={!loading() && !error()}>
              <Badge variant="secondary" class="text-[11px] tabular-nums">
                {total()} {total() === 1 ? "attempt" : "attempts"}
              </Badge>
            </Show>
          </div>
          <SheetTitle class="truncate text-lg font-bold tracking-tight">
            {displayTerm()}
          </SheetTitle>
        </div>

        <div class="min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-5 py-4">
          <div class="flex min-w-0 flex-col gap-4">
            <Show when={error()}>
              {(msg) => (
                <Alert variant="destructive">
                  <IconAlert size={16} />
                  <AlertTitle>Could not load recall history</AlertTitle>
                  <AlertDescription class="flex flex-wrap items-center justify-between gap-2">
                    <span class="break-words">{msg()}</span>
                    <Show when={props.cardId !== null}>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => props.cardId !== null && void loadInitial(props.cardId)}
                        class="min-h-[44px] md:min-h-[32px]"
                      >
                        <IconRefresh size={14} />
                        Retry
                      </Button>
                    </Show>
                  </AlertDescription>
                </Alert>
              )}
            </Show>

            <Show when={loading()}>
              <div class="flex flex-col gap-3">
                <Skeleton class="h-24 w-full rounded-xl" />
                <Skeleton class="h-32 w-full rounded-xl" />
                <Skeleton class="h-32 w-full rounded-xl" />
              </div>
            </Show>

            <Show when={!loading() && !error() && total() === 0}>
              <div data-testid="recall-history-empty" class="py-8">
                <EmptyState
                  icon={<IconClock size={22} />}
                  title="No recall attempts yet"
                  description="Type your explanation in Active Recall during Review to track your answers, strengths, and recurring gaps here."
                />
              </div>
            </Show>

            <Show when={!loading() && !error() && summary() && total() > 0}>
              {(() => {
                const stats = () => summary()!;
                return (
                  <>
                    {/* Strengths & Weaknesses Summary Strip */}
                    <section
                      aria-label="Recall strengths and weaknesses summary"
                      data-testid="recall-history-summary"
                      class="rounded-xl border border-border bg-muted/25 p-3.5"
                    >
                      <div class="flex flex-wrap items-center justify-between gap-2">
                        <div class="flex items-baseline gap-2 tabular-nums">
                          <span class="text-xl font-bold tracking-tight text-foreground">
                            {stats().accuracyRate}%
                          </span>
                          <span class="text-xs font-medium text-muted-foreground">
                            accuracy across {stats().totalAttempts}{" "}
                            {stats().totalAttempts === 1 ? "attempt" : "attempts"}
                          </span>
                        </div>
                        <div class="flex flex-wrap items-center gap-1.5 text-[11px] tabular-nums">
                          <Badge variant="success" class="px-1.5 py-0 text-[10px]">
                            {stats().correctCount} correct
                          </Badge>
                          <Show when={stats().partialCount > 0}>
                            <Badge variant="warning" class="px-1.5 py-0 text-[10px]">
                              {stats().partialCount} partial
                            </Badge>
                          </Show>
                          <Show when={stats().incorrectCount > 0}>
                            <Badge variant="destructive" class="px-1.5 py-0 text-[10px]">
                              {stats().incorrectCount} missed
                            </Badge>
                          </Show>
                        </div>
                      </div>

                      <Show when={stats().recentMatchedPoints.length > 0}>
                        <div class="mt-3 space-y-1.5">
                          <p class="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                            Strengths
                          </p>
                          <div class="flex flex-wrap gap-1.5">
                            <For each={stats().recentMatchedPoints}>
                              {(point) => (
                                <span class="inline-flex max-w-full items-center gap-1 rounded-md border border-success/35 bg-success/10 px-2 py-0.5 text-[11px] font-medium text-success break-words">
                                  <IconCheck size={10} class="shrink-0" />
                                  <span class="break-words">{point}</span>
                                </span>
                              )}
                            </For>
                          </div>
                        </div>
                      </Show>

                      <Show when={stats().recurringMissingPoints.length > 0}>
                        <div class="mt-3 space-y-1.5">
                          <p class="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                            Recurring gaps
                          </p>
                          <div class="flex flex-wrap gap-1.5">
                            <For each={stats().recurringMissingPoints}>
                              {(point) => (
                                <span class="inline-flex max-w-full items-center gap-1 rounded-md border border-warning/35 bg-warning/10 px-2 py-0.5 text-[11px] font-medium text-warning break-words">
                                  <span class="break-words">{point}</span>
                                </span>
                              )}
                            </For>
                          </div>
                        </div>
                      </Show>
                    </section>

                    {/* Chronological Newest-First Attempts */}
                    <div data-testid="recall-history-list" class="flex min-w-0 flex-col gap-3">
                      <For each={attempts()}>
                        {(attempt) => (
                          <article
                            data-testid="recall-history-item"
                            data-verdict={attempt.verdict}
                            class="flex min-w-0 flex-col gap-2.5 rounded-xl border border-border bg-card p-3.5"
                          >
                            <div class="flex flex-wrap items-center justify-between gap-2">
                              <div class="flex flex-wrap items-center gap-1.5">
                                <Badge
                                  variant={verdictBadgeVariant(attempt.verdict)}
                                  class="gap-1 text-[11px]"
                                >
                                  <Show
                                    when={attempt.verdict === "correct"}
                                    fallback={<IconAlert size={10} />}
                                  >
                                    <IconCheck size={10} />
                                  </Show>
                                  <span>{verdictLabel(attempt.verdict)}</span>
                                </Badge>
                                <Badge variant="outline" class="text-[10px] font-medium">
                                  {directionLabel(attempt.direction)}
                                </Badge>
                              </div>
                              <time
                                dateTime={attempt.createdAt}
                                title={attempt.createdAt}
                                class="text-[11px] text-muted-foreground tabular-nums"
                              >
                                {formatAttemptTimestamp(attempt.createdAt)}
                              </time>
                            </div>

                            <div class="min-w-0 space-y-1">
                              <p class="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                                Your answer
                              </p>
                              <p
                                data-testid="recall-history-user-input"
                                class="rounded-lg border border-border/65 bg-muted/35 px-3 py-2 text-sm leading-relaxed text-foreground break-words whitespace-pre-wrap"
                              >
                                {attempt.userInput}
                              </p>
                            </div>

                            <div class="min-w-0 space-y-1">
                              <div class="flex items-center justify-between gap-2">
                                <p class="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                                  AI feedback
                                </p>
                                <Show when={attempt.mode === "offline"}>
                                  <span class="text-[10px] font-medium text-muted-foreground">
                                    Offline check
                                  </span>
                                </Show>
                              </div>
                              <p
                                data-testid="recall-history-feedback"
                                class="text-sm leading-relaxed text-foreground break-words"
                              >
                                {attempt.feedback}
                              </p>
                            </div>

                            <Show
                              when={
                                attempt.matchedPoints.length > 0 ||
                                attempt.missingPoints.length > 0
                              }
                            >
                              <div class="flex flex-wrap items-center gap-1.5 pt-0.5">
                                <For each={attempt.matchedPoints}>
                                  {(point) => (
                                    <span class="inline-flex max-w-full items-center gap-1 rounded-md border border-success/35 bg-success/10 px-2 py-0.5 text-[11px] font-medium text-success">
                                      <IconCheck size={10} class="shrink-0" />
                                      <span class="break-words">{point}</span>
                                    </span>
                                  )}
                                </For>
                                <For each={attempt.missingPoints}>
                                  {(point) => (
                                    <span class="inline-flex max-w-full items-center gap-1 rounded-md border border-warning/35 bg-warning/10 px-2 py-0.5 text-[11px] font-medium text-warning">
                                      <span class="break-words">Check: {point}</span>
                                    </span>
                                  )}
                                </For>
                              </div>
                            </Show>
                          </article>
                        )}
                      </For>
                    </div>

                    <Show when={loadMoreError()}>
                      {(msg) => (
                        <Alert variant="destructive" data-testid="recall-history-load-more-error">
                          <IconAlert size={16} />
                          <AlertTitle>Could not load more attempts</AlertTitle>
                          <AlertDescription class="flex flex-wrap items-center justify-between gap-2">
                            <span class="break-words">{msg()}</span>
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() => void loadMore()}
                              class="min-h-[44px] md:min-h-[32px]"
                            >
                              <IconRefresh size={14} />
                              Retry
                            </Button>
                          </AlertDescription>
                        </Alert>
                      )}
                    </Show>

                    <Show when={attempts().length < total()}>
                      <div class="pt-1 pb-2">
                        <Button
                          type="button"
                          variant="outline"
                          data-testid="recall-history-load-more"
                          loading={loadingMore()}
                          onClick={() => void loadMore()}
                          class="min-h-[44px] w-full"
                        >
                          Load more ({total() - attempts().length} remaining)
                        </Button>
                      </div>
                    </Show>
                  </>
                );
              })()}
            </Show>
          </div>
        </div>
      </SheetContent>
    </Sheet>
  );
}
