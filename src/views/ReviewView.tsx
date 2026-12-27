import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onCleanup,
  onMount,
  Show,
  type JSX,
} from "solid-js";
import { Dynamic } from "solid-js/web";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  cn,
  IconAlert,
  IconCheck,
  IconRefresh,
  IconSparkles,
  Kbd,
  ProgressBar,
  Skeleton,
  toast,
} from "@pelen/kit/ui";
import {
  ActiveRecallFeedback,
  ActiveRecallPrompt,
  type ActiveRecallGradeState,
} from "../components/ActiveRecall.tsx";
import { CardTutorDrawer } from "../components/CardTutorDrawer.tsx";
import { DiagramView } from "../components/DiagramView.tsx";
import { RelatedCardsSection } from "../components/RelatedCardsSection.tsx";
import {
  fetchCards,
  fetchDomains,
  fetchDueCards,
  fetchStats,
  gradeActiveRecall,
  submitReviewAnswer,
  type CardWithPreviewsDTO,
  type DomainDTO,
  type Rating,
} from "../lib/api.ts";
import {
  getDomainAccentColor,
  getDomainIcon,
  IconFlame,
  IconFlip,
  shortenDomainName,
  stateBadgeVariant,
  stateLabel,
} from "../lib/domain-style.tsx";
import { flipDirection, toggleFlipDirection } from "../lib/preferences.ts";

export interface ReviewViewProps {
  selectedDomain: string;
  onSelectDomain: (domainSlug: string) => void;
  onDueCountChange: (dueNow: number) => void;
  onOpenGlossary: () => void;
  onOpenGraphForCard?: (cardId: number) => void;
}

interface RatingButtonSpec {
  rating: Rating;
  label: string;
  shortcut: string;
  toneClass: string;
}

const RATING_SPECS: readonly RatingButtonSpec[] = [
  {
    rating: 1,
    label: "Again",
    shortcut: "1",
    toneClass:
      "border-destructive/40 bg-destructive/10 text-destructive hover:bg-destructive/20 active:bg-destructive/25",
  },
  {
    rating: 2,
    label: "Hard",
    shortcut: "2",
    toneClass:
      "border-warning/45 bg-warning/10 text-warning hover:bg-warning/20 active:bg-warning/25",
  },
  {
    rating: 3,
    label: "Good",
    shortcut: "3",
    toneClass:
      "border-success/45 bg-success/10 text-success hover:bg-success/20 active:bg-success/25",
  },
  {
    rating: 4,
    label: "Easy",
    shortcut: "4",
    toneClass:
      "border-info/45 bg-info/10 text-info hover:bg-info/20 active:bg-info/25",
  },
];

function isOverlayOrTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (target.isContentEditable) return true;
  if (
    target.closest(
      '[role="dialog"], [role="menu"], [role="listbox"], [role="menuitem"], [role="option"], [role="combobox"], [role="radiogroup"]',
    )
  ) {
    return true;
  }
  return false;
}

function shuffleArray<T>(items: readonly T[]): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = copy[i];
    copy[i] = copy[j];
    copy[j] = tmp;
  }
  return copy;
}

const AUTO_EASY_DELAY_MS = 1800;

export function ReviewView(props: ReviewViewProps): JSX.Element {
  const [domains, setDomains] = createSignal<DomainDTO[]>([]);
  const [queue, setQueue] = createSignal<CardWithPreviewsDTO[]>([]);
  const [totalDueInScope, setTotalDueInScope] = createSignal(0);
  const [sessionTotal, setSessionTotal] = createSignal(0);
  const [reviewedCount, setReviewedCount] = createSignal(0);
  const [streakDays, setStreakDays] = createSignal(0);
  const [reviewedToday, setReviewedToday] = createSignal(0);

  const [loading, setLoading] = createSignal(true);
  const [error, setError] = createSignal<string | null>(null);
  const [flipped, setFlipped] = createSignal(false);
  const [submitting, setSubmitting] = createSignal(false);
  const [exitDirection, setExitDirection] = createSignal<"none" | "good" | "again">("none");
  const [cardCycle, setCardCycle] = createSignal(0);

  const [cramMode, setCramMode] = createSignal(false);
  const [cramLoading, setCramLoading] = createSignal(false);
  const [tutorOpen, setTutorOpen] = createSignal(false);

  // Active recall AI grading & celebratory Auto-Easy state
  const [recallInput, setRecallInput] = createSignal("");
  const [grading, setGrading] = createSignal(false);
  const [gradeError, setGradeError] = createSignal<string | null>(null);
  const [gradeResult, setGradeResult] = createSignal<ActiveRecallGradeState | null>(null);
  const [autoEasyPending, setAutoEasyPending] = createSignal(false);
  const [autoEasyCancelled, setAutoEasyCancelled] = createSignal(false);

  let stageEl: HTMLDivElement | undefined;
  let backFlipBtnEl: HTMLButtonElement | undefined;
  let cancelAutoEasyBtnEl: HTMLButtonElement | undefined;
  let loadAbort: AbortController | null = null;
  let gradeAbort: AbortController | null = null;
  let advanceTimer: ReturnType<typeof setTimeout> | null = null;
  let autoEasyTimer: ReturnType<typeof setTimeout> | null = null;
  let sessionEpoch = 0;
  let gradeRequestId = 0;
  let disposed = false;

  const clearPendingAdvance = () => {
    if (advanceTimer !== null) {
      clearTimeout(advanceTimer);
      advanceTimer = null;
    }
  };

  const clearAutoEasyTimer = () => {
    if (autoEasyTimer !== null) {
      clearTimeout(autoEasyTimer);
      autoEasyTimer = null;
    }
    setAutoEasyPending(false);
  };

  const cancelAutoEasy = () => {
    if (autoEasyTimer !== null || autoEasyPending()) {
      clearAutoEasyTimer();
      setAutoEasyCancelled(true);
    }
  };

  const abortInFlightGrading = () => {
    if (gradeAbort || grading()) {
      gradeRequestId += 1;
      gradeAbort?.abort();
      gradeAbort = null;
      setGrading(false);
    }
  };

  const resetRecallState = () => {
    gradeRequestId += 1;
    gradeAbort?.abort();
    gradeAbort = null;
    clearAutoEasyTimer();
    setRecallInput("");
    setGrading(false);
    setGradeError(null);
    setGradeResult(null);
    setAutoEasyCancelled(false);
  };

  const resetStageScroll = () => {
    if (stageEl) {
      stageEl.scrollTop = 0;
    }
  };

  const activeCard = createMemo<CardWithPreviewsDTO | null>(() => queue()[0] ?? null);

  const totalDueAllDomains = createMemo(() =>
    domains().reduce((sum, d) => sum + d.dueCards, 0),
  );

  const activeDomainMeta = createMemo(() =>
    domains().find((d) => d.slug === props.selectedDomain) ?? null,
  );

  const loadQueue = async (domainSlug: string, resetSession = true) => {
    sessionEpoch += 1;
    const epoch = sessionEpoch;
    loadAbort?.abort();
    clearPendingAdvance();
    resetRecallState();

    const controller = new AbortController();
    loadAbort = controller;

    setLoading(true);
    setError(null);
    setCramMode(false);
    setCramLoading(false);
    setSubmitting(false);
    setFlipped(false);
    setExitDirection("none");
    if (resetSession) {
      setQueue([]);
    }
    resetStageScroll();

    try {
      const [domainList, duePayload, statsPayload] = await Promise.all([
        fetchDomains(controller.signal),
        fetchDueCards({ domain: domainSlug || undefined, limit: 30 }, controller.signal),
        fetchStats(controller.signal).catch(() => null),
      ]);
      if (disposed || controller.signal.aborted || epoch !== sessionEpoch) return;

      setDomains(domainList);
      setQueue(duePayload.cards);
      setTotalDueInScope(duePayload.totalDue);
      const globalDue = domainList.reduce((sum, d) => sum + d.dueCards, 0);
      props.onDueCountChange(globalDue);

      if (statsPayload) {
        setReviewedToday(statsPayload.reviewedToday);
        setStreakDays(statsPayload.currentStreakDays);
      }

      if (resetSession) {
        setReviewedCount(0);
        setSessionTotal(duePayload.totalDue);
      } else {
        setSessionTotal(Math.max(sessionTotal(), reviewedCount() + duePayload.totalDue));
      }
      setCardCycle((c) => c + 1);
    } catch (err) {
      if (disposed || controller.signal.aborted || epoch !== sessionEpoch) return;
      setQueue([]);
      setError(err instanceof Error ? err.message : "Failed to load due cards");
    } finally {
      if (!disposed && !controller.signal.aborted && epoch === sessionEpoch) {
        setLoading(false);
      }
    }
  };

  createEffect(() => {
    const domain = props.selectedDomain;
    setTutorOpen(false);
    void loadQueue(domain, true);
  });

  createEffect(() => {
    if (!activeCard()) {
      setTutorOpen(false);
    }
  });

  onCleanup(() => {
    disposed = true;
    loadAbort?.abort();
    clearPendingAdvance();
    resetRecallState();
  });

  const handleFlip = () => {
    if (loading() || error() || !activeCard() || submitting() || exitDirection() !== "none") {
      return;
    }
    if (grading()) {
      abortInFlightGrading();
    }
    if (autoEasyPending()) {
      cancelAutoEasy();
      return;
    }
    setFlipped((prev) => !prev);
  };

  const handleOpenTutor = () => {
    abortInFlightGrading();
    cancelAutoEasy();
    setTutorOpen(true);
  };

  const handleToggleFlipDirection = () => {
    resetRecallState();
    toggleFlipDirection();
  };

  const handleGradeExplanation = async () => {
    const card = activeCard();
    const explanation = recallInput().trim();
    if (
      !card ||
      !explanation ||
      loading() ||
      error() ||
      flipped() ||
      grading() ||
      submitting() ||
      tutorOpen() ||
      exitDirection() !== "none"
    ) {
      return;
    }

    const epoch = sessionEpoch;
    const targetCardId = card.id;
    gradeRequestId += 1;
    const reqId = gradeRequestId;

    gradeAbort?.abort();
    const controller = new AbortController();
    gradeAbort = controller;

    clearAutoEasyTimer();
    setAutoEasyCancelled(false);
    setGradeError(null);
    setGradeResult(null);
    setGrading(true);

    try {
      const graded = await gradeActiveRecall(
        {
          cardId: targetCardId,
          explanation,
          direction: flipDirection(),
        },
        controller.signal,
      );
      if (
        disposed ||
        controller.signal.aborted ||
        epoch !== sessionEpoch ||
        reqId !== gradeRequestId ||
        tutorOpen() ||
        activeCard()?.id !== targetCardId
      ) {
        return;
      }

      setGradeResult({
        ...graded,
        submittedExplanation: explanation,
      });
      setFlipped(true);
      resetStageScroll();

      if (graded.correct) {
        setAutoEasyPending(true);
        queueMicrotask(() => {
          if (!disposed && epoch === sessionEpoch && reqId === gradeRequestId) {
            cancelAutoEasyBtnEl?.focus({ preventScroll: true });
          }
        });
        autoEasyTimer = setTimeout(() => {
          autoEasyTimer = null;
          setAutoEasyPending(false);
          if (
            disposed ||
            epoch !== sessionEpoch ||
            reqId !== gradeRequestId ||
            activeCard()?.id !== targetCardId ||
            !flipped() ||
            submitting() ||
            tutorOpen() ||
            exitDirection() !== "none"
          ) {
            return;
          }
          void handleRate(4);
        }, AUTO_EASY_DELAY_MS);
      } else {
        queueMicrotask(() => {
          if (!disposed && epoch === sessionEpoch && reqId === gradeRequestId) {
            backFlipBtnEl?.focus({ preventScroll: true });
          }
        });
      }
    } catch (err) {
      if (
        disposed ||
        controller.signal.aborted ||
        epoch !== sessionEpoch ||
        reqId !== gradeRequestId
      ) {
        return;
      }
      setGradeError(
        err instanceof Error
          ? err.message
          : "Could not grade explanation. You can still flip and rate manually.",
      );
    } finally {
      if (!disposed && epoch === sessionEpoch && reqId === gradeRequestId) {
        gradeAbort = null;
        setGrading(false);
      }
    }
  };

  const advanceQueueAfterTransition = (
    direction: "good" | "again",
    epoch: number,
    onSwap: () => void,
  ) => {
    clearAutoEasyTimer();
    const prefersReduced =
      typeof window !== "undefined" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    if (prefersReduced) {
      if (disposed || epoch !== sessionEpoch) return;
      setFlipped(false);
      resetRecallState();
      onSwap();
      resetStageScroll();
      setCardCycle((c) => c + 1);
      return;
    }

    setExitDirection(direction);
    clearPendingAdvance();
    advanceTimer = setTimeout(() => {
      advanceTimer = null;
      if (disposed || epoch !== sessionEpoch) return;
      setExitDirection("none");
      setFlipped(false);
      resetRecallState();
      onSwap();
      resetStageScroll();
      setCardCycle((c) => c + 1);
    }, 155);
  };

  const handleRate = async (rating: Rating) => {
    clearAutoEasyTimer();
    const card = activeCard();
    if (
      loading() ||
      error() ||
      !card ||
      !flipped() ||
      submitting() ||
      grading() ||
      exitDirection() !== "none"
    ) {
      return;
    }

    const epoch = sessionEpoch;

    if (cramMode()) {
      const dir = rating === 1 ? "again" : "good";
      advanceQueueAfterTransition(dir, epoch, () => {
        setQueue((prev) => {
          const [head, ...rest] = prev;
          if (!head) return [];
          return rating === 1 ? [...rest, head] : rest;
        });
        if (rating !== 1) {
          setReviewedCount((n) => n + 1);
        }
      });
      return;
    }

    setSubmitting(true);
    try {
      const res = await submitReviewAnswer(card.id, rating);
      if (disposed) return;

      props.onDueCountChange(res.dailyStats.dueNow);
      if (epoch !== sessionEpoch) return;

      setReviewedCount((n) => n + 1);
      setReviewedToday(res.dailyStats.reviewedToday);
      setStreakDays(res.dailyStats.currentStreakDays);

      const remainingAfter = Math.max(0, totalDueInScope() - 1);
      setTotalDueInScope(remainingAfter);

      // Update domain due badge optimistically.
      setDomains((prev) =>
        prev.map((d) =>
          d.slug === card.domainSlug
            ? { ...d, dueCards: Math.max(0, d.dueCards - 1) }
            : d,
        ),
      );

      const dir = rating === 1 ? "again" : "good";
      const remainingQueueCount = queue().length - 1;

      advanceQueueAfterTransition(dir, epoch, () => {
        setQueue((prev) => prev.slice(1));
        if (remainingQueueCount === 0) {
          // Check server for any remaining or newly due cards in this scope.
          void loadQueue(props.selectedDomain, false);
        }
      });
    } catch (err) {
      if (disposed || epoch !== sessionEpoch) return;
      toast({
        title: "Could not save review",
        description: err instanceof Error ? err.message : "Please try again.",
        variant: "destructive",
      });
    } finally {
      if (!disposed && epoch === sessionEpoch) {
        setSubmitting(false);
      }
    }
  };

  const handleStartCram = async () => {
    sessionEpoch += 1;
    const epoch = sessionEpoch;
    loadAbort?.abort();
    clearPendingAdvance();
    resetRecallState();

    const controller = new AbortController();
    loadAbort = controller;

    setCramLoading(true);
    setError(null);
    try {
      const res = await fetchCards(
        {
          domain: props.selectedDomain || undefined,
          limit: 30,
        },
        controller.signal,
      );
      if (disposed || controller.signal.aborted || epoch !== sessionEpoch) return;

      if (res.cards.length === 0) {
        toast({
          title: "No cards available",
          description: "Add cards in Glossary or switch to another domain.",
          variant: "info",
        });
        return;
      }

      const cramCards: CardWithPreviewsDTO[] = shuffleArray(res.cards).map((c) => ({
        ...c,
        intervalPreviews: {
          1: { rating: 1, label: "Retry", scheduledDays: 0, dueAt: c.dueAt, nextState: c.state },
          2: { rating: 2, label: "Hard", scheduledDays: 0, dueAt: c.dueAt, nextState: c.state },
          3: { rating: 3, label: "Next", scheduledDays: 0, dueAt: c.dueAt, nextState: c.state },
          4: { rating: 4, label: "Easy", scheduledDays: 0, dueAt: c.dueAt, nextState: c.state },
        },
      }));

      setCramMode(true);
      setQueue(cramCards);
      setReviewedCount(0);
      setSessionTotal(cramCards.length);
      setFlipped(false);
      setExitDirection("none");
      resetStageScroll();
      setCardCycle((c) => c + 1);
    } catch (err) {
      if (disposed || controller.signal.aborted || epoch !== sessionEpoch) return;
      toast({
        title: "Could not start cram session",
        description: err instanceof Error ? err.message : "Please try again.",
        variant: "destructive",
      });
    } finally {
      if (!disposed && !controller.signal.aborted && epoch === sessionEpoch) {
        setCramLoading(false);
      }
    }
  };

  // Global keyboard shortcuts for fast desktop review: Space to flip, 1-4 to rate, Escape to cancel grading/Auto-Easy.
  onMount(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (tutorOpen() || isOverlayOrTypingTarget(event.target)) return;
      if (loading() || error() || !activeCard()) return;

      if (event.key === "Escape") {
        if (grading()) {
          event.preventDefault();
          abortInFlightGrading();
          return;
        }
        if (autoEasyPending()) {
          event.preventDefault();
          cancelAutoEasy();
          return;
        }
      }

      if (grading()) return;

      if (event.code === "Space") {
        // Avoid double-triggering if focus is already on an interactive control.
        if (
          event.target instanceof HTMLElement &&
          event.target.closest('button, a, [role="button"], [role="tab"]')
        ) {
          return;
        }
        event.preventDefault();
        handleFlip();
        return;
      }

      if (!flipped()) return;

      if (event.key === "1") {
        event.preventDefault();
        void handleRate(1);
      } else if (event.key === "2" && !cramMode()) {
        event.preventDefault();
        void handleRate(2);
      } else if (event.key === "3") {
        event.preventDefault();
        void handleRate(3);
      } else if (event.key === "4" && !cramMode()) {
        event.preventDefault();
        void handleRate(4);
      }
    };

    // Pause Auto-Easy immediately on pointerdown (including text selection drags) and restore
    // full card-surface tap-to-flip on click while preserving semantic controls and text selection.
    let cancelledAutoEasyOnPointerDown = false;

    const onStagePointerDown = (event: PointerEvent) => {
      cancelledAutoEasyOnPointerDown = false;
      if (!autoEasyPending() || !flipped()) return;
      if (!(event.target instanceof Element)) return;
      if (!stageEl?.contains(event.target)) return;
      if (!event.target.closest('[data-testid="review-flashcard"]')) return;
      if (event.target.closest("button, a, input, textarea, select")) return;
      cancelAutoEasy();
      cancelledAutoEasyOnPointerDown = true;
    };

    const onStageClick = (event: MouseEvent) => {
      if (cancelledAutoEasyOnPointerDown) {
        cancelledAutoEasyOnPointerDown = false;
        return;
      }
      if (!(event.target instanceof Element)) return;
      if (!stageEl?.contains(event.target)) return;
      const cardRoot = event.target.closest('[data-testid="review-flashcard"]');
      if (!cardRoot) return;
      if (event.target.closest("button, a, input, textarea, select")) return;

      const selection = typeof window !== "undefined" ? window.getSelection()?.toString() : "";
      if (selection && selection.trim().length > 0) return;

      if (autoEasyPending() && flipped()) {
        cancelAutoEasy();
        return;
      }
      if (event.target.closest("[data-no-flip]")) return;
      handleFlip();
    };

    window.addEventListener("keydown", onKeyDown);
    document.addEventListener("pointerdown", onStagePointerDown, true);
    document.addEventListener("click", onStageClick);
    onCleanup(() => {
      window.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("pointerdown", onStagePointerDown, true);
      document.removeEventListener("click", onStageClick);
    });
  });

  const progressMax = () => Math.max(1, sessionTotal());
  const progressValue = () => Math.min(reviewedCount(), progressMax());

  return (
    <div class="flex min-h-0 flex-1 flex-col overflow-hidden">
      {/* Top Domain Filter Strip + Session Progress Bar */}
      <div class="shrink-0 border-b border-border/70 bg-background/95">
        <div class="mx-auto flex w-full max-w-3xl flex-col gap-2 px-3 pt-2 pb-2 sm:gap-2.5 sm:px-6 sm:pt-3 sm:pb-2.5">
          {/* Horizontally scrollable domain pills */}
          <div
            class="no-scrollbar -mx-3 flex items-center gap-1.5 overflow-x-auto px-3 sm:mx-0 sm:px-0"
            role="group"
            aria-label="Filter review queue by domain"
          >
            <button
              type="button"
              onClick={() => props.onSelectDomain("")}
              aria-pressed={props.selectedDomain === ""}
              class={cn(
                "inline-flex min-h-[44px] shrink-0 items-center gap-1.5 rounded-full border px-3.5 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring md:min-h-[36px] md:px-3",
                props.selectedDomain === ""
                  ? "border-primary bg-primary text-primary-foreground"
                  : "border-border bg-card text-foreground hover:bg-accent",
              )}
            >
              <span>All</span>
              <span
                class={cn(
                  "rounded-full px-1.5 py-0.5 text-[11px] leading-none tabular-nums",
                  props.selectedDomain === ""
                    ? "bg-primary-foreground/20 text-primary-foreground"
                    : "bg-muted text-muted-foreground",
                )}
              >
                {totalDueAllDomains()}
              </span>
            </button>

            <For each={domains()}>
              {(domain) => {
                const isSelected = () => props.selectedDomain === domain.slug;
                return (
                  <button
                    type="button"
                    onClick={() => props.onSelectDomain(domain.slug)}
                    aria-pressed={isSelected()}
                    class={cn(
                      "inline-flex min-h-[44px] shrink-0 items-center gap-1.5 rounded-full border px-3.5 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring md:min-h-[36px] md:px-3",
                      isSelected()
                        ? "border-primary bg-primary text-primary-foreground"
                        : "border-border bg-card text-foreground hover:bg-accent",
                    )}
                  >
                    <span
                      class="size-2 shrink-0 rounded-full"
                      style={{
                        "background-color": isSelected()
                          ? "currentColor"
                          : getDomainAccentColor(domain.color),
                      }}
                      aria-hidden="true"
                    />
                    <span class="whitespace-nowrap">{shortenDomainName(domain.name)}</span>
                    <span
                      class={cn(
                        "rounded-full px-1.5 py-0.5 text-[11px] leading-none tabular-nums",
                        isSelected()
                          ? "bg-primary-foreground/20 text-primary-foreground"
                          : "bg-muted text-muted-foreground",
                      )}
                    >
                      {domain.dueCards}
                    </span>
                  </button>
                );
              }}
            </For>
          </div>

          {/* Progress bar + flip direction toggle + Ask AI trigger */}
          <div class="flex items-center justify-between gap-2">
            <div class="flex min-w-0 flex-1 items-center gap-2">
              <div class="min-w-0 flex-1">
                <ProgressBar
                  value={progressValue()}
                  max={progressMax()}
                  ariaLabel="Review session progress"
                  size="sm"
                  tone={cramMode() ? "info" : "primary"}
                />
              </div>
              <span class="shrink-0 text-xs font-medium text-muted-foreground tabular-nums">
                {reviewedCount()} / {sessionTotal()}
              </span>
              <Show when={cramMode()}>
                <Badge variant="info" class="shrink-0 text-[10px]">
                  Cram
                </Badge>
              </Show>
            </div>

            <div class="flex shrink-0 items-center gap-1.5">
              <Button
                variant="outline"
                size="sm"
                onClick={handleToggleFlipDirection}
                title="Toggle card prompt direction"
                class="shrink-0 gap-1.5 px-2.5 text-xs text-muted-foreground hover:text-foreground md:h-[34px]"
              >
                <IconFlip size={13} />
                <span class="hidden whitespace-nowrap sm:inline">
                  {flipDirection() === "term-first" ? "Term -> Def" : "Trigger -> Term"}
                </span>
                <span class="whitespace-nowrap sm:hidden">
                  {flipDirection() === "term-first" ? "Term" : "Trigger"}
                </span>
              </Button>

              <Show when={!loading() && !error() && activeCard()}>
                <Button
                  variant="outline"
                  size="sm"
                  data-testid="ask-ai-trigger"
                  onClick={handleOpenTutor}
                  class="shrink-0 gap-1.5 border-primary/40 bg-primary/10 px-2.5 text-xs font-semibold text-primary hover:bg-primary/20 hover:text-primary md:h-[34px]"
                >
                  <IconSparkles size={13} />
                  <span class="whitespace-nowrap">Ask AI</span>
                </Button>
              </Show>
            </div>
          </div>
        </div>
      </div>

      {/* Scrollable 3D Flashcard Stage */}
      <div
        ref={(el) => {
          stageEl = el;
        }}
        class="voka-stage-scroll min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-3 py-3 sm:px-6 sm:py-5"
      >
        <div class="mx-auto flex min-h-full w-full max-w-3xl flex-col justify-center">
          <Show when={error()}>
            {(errMsg) => (
              <Alert variant="destructive" class="mb-4">
                <IconAlert size={16} />
                <AlertTitle>Could not load review queue</AlertTitle>
                <AlertDescription class="flex flex-wrap items-center justify-between gap-2">
                  <span>{errMsg()}</span>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => void loadQueue(props.selectedDomain, true)}
                  >
                    <IconRefresh size={14} />
                    Retry
                  </Button>
                </AlertDescription>
              </Alert>
            )}
          </Show>

          <Show when={loading()}>
            <div class="rounded-2xl border border-border bg-card p-6 shadow-sm">
              <div class="flex items-center justify-between gap-2">
                <Skeleton class="h-6 w-32 rounded-full" />
                <Skeleton class="h-5 w-16 rounded-full" />
              </div>
              <div class="my-12 flex flex-col items-center gap-3">
                <Skeleton class="h-9 w-3/4 max-w-sm" />
                <Skeleton class="h-4 w-2/3 max-w-xs" />
              </div>
              <Skeleton class="mx-auto h-4 w-40" />
            </div>
          </Show>

          <Show when={!loading() && !error() && activeCard()}>
            {(card) => {
              const isRecallMode = () => flipDirection() === "paraphrase-first";
              const cardKey = () => `${card().id}-${cardCycle()}`;
              const wrapperAnimClass = () => {
                if (exitDirection() === "good") return "voka-card-exit-good";
                if (exitDirection() === "again") return "voka-card-exit-again";
                return "voka-card-enter";
              };

              return (
                <For each={[cardKey()]}>
                  {() => (
                    <div class={cn("voka-scene w-full min-w-0", wrapperAnimClass())}>
                      <div
                        data-testid="review-flashcard"
                        data-flipped={flipped() ? "true" : "false"}
                        class={cn(
                          "voka-card-inner select-text rounded-2xl",
                          flipped() && "is-flipped",
                        )}
                      >
                        {/* FRONT FACE */}
                        <section
                          aria-hidden={flipped()}
                          inert={flipped()}
                          class="voka-card-face voka-card-face-front flex min-h-[340px] cursor-pointer flex-col justify-between gap-4 rounded-2xl border border-border bg-card p-5 shadow-md sm:min-h-[400px] sm:p-8"
                        >
                          <div class="flex w-full flex-wrap items-center justify-between gap-2">
                            <span class="inline-flex max-w-full items-center gap-1.5 rounded-full border border-border/80 bg-muted/60 px-2.5 py-1 text-xs font-medium text-foreground">
                              <span
                                class="size-2 shrink-0 rounded-full"
                                style={{
                                  "background-color": getDomainAccentColor(card().domainColor),
                                }}
                                aria-hidden="true"
                              />
                              <Dynamic
                                component={getDomainIcon(card().domainIcon)}
                                size={13}
                                class="shrink-0 text-muted-foreground"
                              />
                              <span class="truncate">{shortenDomainName(card().domainName)}</span>
                            </span>

                            <div class="flex items-center gap-1.5">
                              <Show when={isRecallMode()}>
                                <Badge variant="outline" class="text-[11px]">
                                  Recall
                                </Badge>
                              </Show>
                              <Badge variant={stateBadgeVariant(card().state)} class="text-[11px]">
                                {stateLabel(card().state)}
                              </Badge>
                            </div>
                          </div>

                          <div class="my-auto flex w-full flex-col items-center py-4 text-center sm:py-8">
                            <Show
                              when={!isRecallMode()}
                              fallback={
                                <>
                                  <p class="mb-3 text-xs font-semibold tracking-wider text-primary uppercase">
                                    When you reach for this word...
                                  </p>
                                  <h1 class="max-w-xl text-xl leading-snug font-semibold tracking-tight text-foreground sm:text-2xl">
                                    {card().paraphraseTrigger || card().shortDefinition}
                                  </h1>
                                  <p class="mt-3 text-xs text-muted-foreground">
                                    Name the precise term before flipping.
                                  </p>
                                </>
                              }
                            >
                              <h1 class="max-w-xl text-2xl leading-tight font-bold tracking-tight text-foreground sm:text-4xl">
                                {card().term}
                              </h1>
                              <p class="mt-3 max-w-md text-sm text-muted-foreground">
                                When you reach for this word... recall its meaning and a real example.
                              </p>
                            </Show>

                            <button
                              type="button"
                              data-testid="flashcard-flip-surface"
                              aria-pressed={flipped()}
                              aria-label={
                                isRecallMode()
                                  ? `Reveal answer for: ${card().paraphraseTrigger || card().shortDefinition}`
                                  : `Reveal answer for ${card().term}`
                              }
                              onClick={handleFlip}
                              class="mt-4 inline-flex min-h-[44px] cursor-pointer items-center justify-center gap-2 rounded-lg px-3 py-1 text-xs text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring md:min-h-[36px]"
                            >
                              <span>Tap card to flip</span>
                              <Kbd class="hidden sm:inline-flex">Space</Kbd>
                            </button>
                          </div>

                          <ActiveRecallPrompt
                            direction={flipDirection()}
                            value={recallInput()}
                            onInput={(val) => {
                              setRecallInput(val);
                              if (gradeError()) setGradeError(null);
                            }}
                            onSubmit={() => void handleGradeExplanation()}
                            grading={grading()}
                            disabled={submitting() || exitDirection() !== "none"}
                            error={gradeError()}
                            onDismissError={() => setGradeError(null)}
                          />
                        </section>

                        {/* BACK FACE */}
                        <section
                          aria-hidden={!flipped()}
                          inert={!flipped()}
                          class={cn(
                            "voka-card-face voka-card-face-back flex min-h-[340px] cursor-pointer flex-col gap-4 rounded-2xl border bg-card p-5 shadow-md sm:min-h-[400px] sm:p-7",
                            gradeResult()?.correct
                              ? "voka-card-celebrate border-success/55"
                              : "border-primary/35",
                          )}
                        >
                          <div class="flex w-full flex-wrap items-start justify-between gap-2 border-b border-border/70 pb-3">
                            <div class="min-w-0 flex-1">
                              <div class="mb-1 flex flex-wrap items-center gap-1.5">
                                <span
                                  class="size-2 shrink-0 rounded-full"
                                  style={{
                                    "background-color": getDomainAccentColor(card().domainColor),
                                  }}
                                  aria-hidden="true"
                                />
                                <span class="text-xs font-medium text-muted-foreground">
                                  {shortenDomainName(card().domainName)}
                                </span>
                              </div>
                              <h2 class="text-xl leading-tight font-bold tracking-tight text-foreground sm:text-2xl">
                                {card().term}
                              </h2>
                            </div>
                            <button
                              ref={(el) => {
                                backFlipBtnEl = el;
                              }}
                              type="button"
                              data-testid="flashcard-flip-back"
                              aria-pressed={flipped()}
                              aria-label={
                                autoEasyPending()
                                  ? cramMode()
                                    ? `${card().term} answer shown. Activate to pause auto-advance and stay on card.`
                                    : `${card().term} answer shown. Activate to pause Auto-Easy and stay on card.`
                                  : `${card().term} answer shown. Activate to flip back to prompt.`
                              }
                              onClick={handleFlip}
                              class="inline-flex min-h-[44px] shrink-0 cursor-pointer items-center rounded-lg px-2.5 py-1 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring md:min-h-[36px]"
                            >
                              {autoEasyPending() ? "Tap card to stay" : "Tap to flip back"}
                            </button>
                          </div>

                          <Show when={gradeResult()}>
                            {(result) => (
                              <ActiveRecallFeedback
                                result={result()}
                                autoEasyPending={autoEasyPending()}
                                autoEasyCancelled={autoEasyCancelled()}
                                autoEasyDurationMs={AUTO_EASY_DELAY_MS}
                                cramMode={cramMode()}
                                onCancelAutoEasy={cancelAutoEasy}
                                cancelButtonRef={(el) => {
                                  cancelAutoEasyBtnEl = el;
                                }}
                              />
                            )}
                          </Show>

                          {/* Short Definition */}
                          <div class="space-y-1">
                            <p class="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                              Definition
                            </p>
                            <p class="text-sm leading-relaxed text-foreground sm:text-base">
                              {card().shortDefinition}
                            </p>
                          </div>

                          {/* Paraphrase Trigger cue */}
                          <Show when={!isRecallMode() && card().paraphraseTrigger}>
                            <div class="border-l-2 border-primary/60 pl-3">
                              <p class="text-[11px] font-semibold tracking-wider text-primary uppercase">
                                When you reach for this word
                              </p>
                              <p class="mt-0.5 text-sm leading-relaxed text-muted-foreground">
                                {card().paraphraseTrigger}
                              </p>
                            </div>
                          </Show>

                          {/* Concrete Example */}
                          <Show when={card().example}>
                            <div class="rounded-lg border border-border/70 bg-muted/40 p-3">
                              <p class="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                                Real-world example
                              </p>
                              <p class="mt-1 text-sm leading-relaxed text-foreground">
                                {card().example}
                              </p>
                            </div>
                          </Show>

                          {/* Diagram */}
                          <Show when={card().diagramType !== "none" && card().diagramContent.trim()}>
                            <DiagramView
                              type={card().diagramType}
                              content={card().diagramContent}
                              alt={card().term}
                            />
                          </Show>

                          {/* Source signal + tags */}
                          <div class="mt-auto flex flex-wrap items-center gap-1.5 pt-2">
                            <Show when={card().sourceSignal}>
                              <Badge variant="outline" class="max-w-full truncate text-[11px]">
                                {card().sourceSignal}
                              </Badge>
                            </Show>
                            <For each={card().tags.slice(0, 4)}>
                              {(tag) => (
                                <Badge variant="secondary" class="text-[11px]">
                                  #{tag}
                                </Badge>
                              )}
                            </For>
                          </div>

                          {/* Compact Related Concepts strip (lazily fetched after flip) */}
                          <RelatedCardsSection
                            cardId={card().id}
                            variant="compact"
                            limit={3}
                            enabled={flipped()}
                            onOpenInGraph={
                              props.onOpenGraphForCard
                                ? (id) => {
                                    cancelAutoEasy();
                                    props.onOpenGraphForCard?.(id);
                                  }
                                : undefined
                            }
                          />
                        </section>
                      </div>
                    </div>
                  )}
                </For>
              );
            }}
          </Show>

          {/* Encouraging Empty State Celebration */}
          <Show when={!loading() && !error() && !activeCard()}>
            <div class="mx-auto flex w-full max-w-lg flex-col items-center rounded-2xl border border-border bg-card px-6 py-10 text-center shadow-sm">
              <div class="mb-4 grid size-14 place-items-center rounded-2xl bg-success/15 text-success">
                <IconCheck size={28} />
              </div>
              <h2 class="text-xl font-bold tracking-tight text-foreground sm:text-2xl">
                {cramMode()
                  ? "Cram session complete"
                  : activeDomainMeta()
                    ? `${shortenDomainName(activeDomainMeta()!.name)} caught up`
                    : "All caught up for now"}
              </h2>
              <p class="mt-2 max-w-sm text-sm text-muted-foreground">
                {reviewedCount() > 0
                  ? `Nice focus! You completed ${reviewedCount()} card${reviewedCount() === 1 ? "" : "s"} in this session.`
                  : "Every due card in this queue is scheduled for later."}
              </p>

              <Show when={reviewedToday() > 0 || streakDays() > 0}>
                <div class="mt-4 flex flex-wrap items-center justify-center gap-2">
                  <Show when={reviewedToday() > 0}>
                    <Badge variant="secondary" class="gap-1 tabular-nums">
                      <IconSparkles size={12} />
                      {reviewedToday()} reviewed today
                    </Badge>
                  </Show>
                  <Show when={streakDays() > 0}>
                    <Badge variant="success" class="gap-1 tabular-nums">
                      <IconFlame size={12} />
                      {streakDays()} day streak
                    </Badge>
                  </Show>
                </div>
              </Show>

              <div class="mt-6 flex w-full flex-col gap-2 sm:w-auto sm:flex-row">
                <Button
                  loading={cramLoading()}
                  onClick={() => void handleStartCram()}
                  class="w-full sm:w-auto"
                >
                  Study More (Cram)
                </Button>

                <Show when={props.selectedDomain && totalDueAllDomains() > 0}>
                  <Button
                    variant="outline"
                    onClick={() => props.onSelectDomain("")}
                    class="w-full sm:w-auto"
                  >
                    Switch to All Domains ({totalDueAllDomains()})
                  </Button>
                </Show>

                <Show when={cramMode()}>
                  <Button
                    variant="outline"
                    onClick={() => void loadQueue(props.selectedDomain, true)}
                    class="w-full sm:w-auto"
                  >
                    Back to Due Queue
                  </Button>
                </Show>

                <Button
                  variant="ghost"
                  onClick={props.onOpenGlossary}
                  class="w-full sm:w-auto"
                >
                  Browse Glossary
                </Button>
              </div>
            </div>
          </Show>
        </div>
      </div>

      {/* Thumb-Reachable Bottom FSRS Rating Bar */}
      <Show when={!loading() && !error() && activeCard()}>
        {(card) => (
          <div class="shrink-0 border-t border-border/80 bg-card/95 px-3 py-2.5 backdrop-blur-md sm:border-t-0 sm:bg-transparent sm:px-6 sm:pt-1 sm:pb-5">
            <div class="mx-auto w-full max-w-3xl">
              <Show
                when={flipped()}
                fallback={
                  <Button
                    size="lg"
                    onClick={handleFlip}
                    class="min-h-[48px] w-full gap-2 text-base font-semibold shadow-sm"
                  >
                    <span>Show Answer</span>
                    <Kbd class="hidden border-primary-foreground/30 bg-primary-foreground/15 text-primary-foreground sm:inline-flex">
                      Space
                    </Kbd>
                  </Button>
                }
              >
                <Show
                  when={!cramMode()}
                  fallback={
                    <div class="grid grid-cols-2 gap-2.5">
                      <button
                        type="button"
                        disabled={submitting() || exitDirection() !== "none"}
                        onClick={() => void handleRate(1)}
                        class="flex min-h-[52px] flex-col items-center justify-center rounded-xl border border-warning/45 bg-warning/10 px-3 py-2 text-warning transition-colors hover:bg-warning/20 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:opacity-50"
                      >
                        <span class="text-sm font-semibold">Practice Again</span>
                        <span class="text-[11px] opacity-80">Re-queue (1)</span>
                      </button>
                      <button
                        type="button"
                        disabled={submitting() || exitDirection() !== "none"}
                        onClick={() => void handleRate(3)}
                        class="flex min-h-[52px] flex-col items-center justify-center rounded-xl border border-success/45 bg-success/10 px-3 py-2 text-success transition-colors hover:bg-success/20 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:opacity-50"
                      >
                        <span class="text-sm font-semibold">Got It</span>
                        <span class="text-[11px] opacity-80">Next card (3)</span>
                      </button>
                    </div>
                  }
                >
                  <div class="grid grid-cols-4 gap-1.5 sm:gap-2.5" role="group" aria-label="Rate your recall">
                    <For each={RATING_SPECS}>
                      {(spec) => {
                        const previewLabel = () => card().intervalPreviews[spec.rating]?.label ?? "";
                        return (
                          <button
                            type="button"
                            disabled={submitting() || exitDirection() !== "none"}
                            onClick={() => void handleRate(spec.rating)}
                            class={cn(
                              "flex min-h-[52px] flex-col items-center justify-center rounded-xl border px-1.5 py-2 transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:opacity-50",
                              spec.toneClass,
                              spec.rating === 4 &&
                                autoEasyPending() &&
                                "ring-2 ring-info/70 ring-offset-1 ring-offset-background",
                            )}
                          >
                            <span class="flex items-center gap-1 text-xs font-semibold sm:text-sm">
                              <span>{spec.label}</span>
                              <span class="hidden text-[10px] opacity-70 sm:inline">
                                ({spec.shortcut})
                              </span>
                            </span>
                            <span class="mt-0.5 text-[11px] font-medium opacity-90 tabular-nums sm:text-xs">
                              {previewLabel()}
                            </span>
                          </button>
                        );
                      }}
                    </For>
                  </div>
                </Show>
              </Show>
            </div>
          </div>
        )}
      </Show>
      {/* Card-Aware AI Tutor Drawer */}
      <CardTutorDrawer
        open={tutorOpen()}
        onOpenChange={setTutorOpen}
        card={activeCard()}
      />
    </div>
  );
}
