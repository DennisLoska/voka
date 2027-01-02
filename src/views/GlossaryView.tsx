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
  Card,
  CardContent,
  ChatLauncher,
  EmptyState,
  IconAlert,
  IconArrowRight,
  IconButton,
  IconClock,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconTrash,
  IconX,
  Input,
  Select,
  Sheet,
  SheetContent,
  SheetTitle,
  Skeleton,
  toast,
  type SelectOption,
} from "@pelen/kit/ui";
import { CardFormDialog } from "../components/CardFormDialog.tsx";
import type { TutorCardContext } from "../components/CardTutorDrawer.tsx";
import { DiagramView } from "../components/DiagramView.tsx";
import { DomainFilterBar } from "../components/DomainFilterBar.tsx";
import { RecallHistorySidebar } from "../components/RecallHistorySidebar.tsx";
import { RelatedCardsSection } from "../components/RelatedCardsSection.tsx";
import {
  deleteCard,
  fetchCardById,
  fetchCardRecallHistory,
  fetchCards,
  fetchDomains,
  type CardDTO,
  type CardState,
  type DomainDTO,
} from "../lib/api.ts";
import {
  formatRelativeDue,
  formatShortDate,
  getDomainAccentColor,
  getDomainIcon,
  IconBookOpen,
  IconNetwork,
  IconPencil,
  shortenDomainName,
  stateBadgeVariant,
  stateLabel,
} from "../lib/domain-style.tsx";

export interface GlossaryViewProps {
  onCardsChanged?: () => void;
  onOpenGraph?: (cardId?: number) => void;
  onActiveCardChange?: (card: TutorCardContext | null) => void;
  onOpenTutorForCard?: (card: TutorCardContext) => void;
  onCardUpdated?: (card: TutorCardContext) => void;
  onCardDeleted?: (cardId: number) => void;
}

const STATE_FILTER_OPTIONS: SelectOption[] = [
  { value: "", label: "All states" },
  { value: "new", label: "New" },
  { value: "learning", label: "Learning" },
  { value: "review", label: "Review" },
  { value: "relearning", label: "Relearning" },
];

export function GlossaryView(props: GlossaryViewProps): JSX.Element {
  const [domains, setDomains] = createSignal<DomainDTO[]>([]);
  const [cards, setCards] = createSignal<CardDTO[]>([]);
  const [total, setTotal] = createSignal(0);

  const [query, setQuery] = createSignal("");
  const [debouncedQuery, setDebouncedQuery] = createSignal("");
  const [selectedDomain, setSelectedDomain] = createSignal("");
  const [selectedState, setSelectedState] = createSignal<CardState | "">("");

  const [loading, setLoading] = createSignal(true);
  const [loadingMore, setLoadingMore] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  const [selectedCard, setSelectedCard] = createSignal<CardDTO | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = createSignal<number | null>(null);
  const [deleting, setDeleting] = createSignal(false);
  const [recallHistoryOpen, setRecallHistoryOpen] = createSignal(false);
  const [recallAttemptCount, setRecallAttemptCount] = createSignal<number | null>(null);

  const [formOpen, setFormOpen] = createSignal(false);
  const [editingCard, setEditingCard] = createSignal<CardDTO | null>(null);

  let cardsAbort: AbortController | null = null;
  let loadMoreAbort: AbortController | null = null;
  let jumpAbort: AbortController | null = null;
  let recallCountAbort: AbortController | null = null;
  let listEpoch = 0;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;

  const loadDomains = async () => {
    try {
      const list = await fetchDomains();
      setDomains(list);
    } catch {
      // Non-blocking domain pill fetch.
    }
  };

  const loadCards = async (params: { q: string; domain: string; state: CardState | "" }) => {
    listEpoch += 1;
    const epoch = listEpoch;
    cardsAbort?.abort();
    loadMoreAbort?.abort();
    setLoadingMore(false);
    const controller = new AbortController();
    cardsAbort = controller;

    setLoading(true);
    setError(null);
    try {
      const res = await fetchCards(
        {
          q: params.q || undefined,
          domain: params.domain || undefined,
          state: params.state || undefined,
          limit: 200,
        },
        controller.signal,
      );
      if (controller.signal.aborted || epoch !== listEpoch) return;
      setCards(res.cards);
      setTotal(res.total);
    } catch (err) {
      if (controller.signal.aborted || epoch !== listEpoch) return;
      setError(err instanceof Error ? err.message : "Failed to load cards");
    } finally {
      if (!controller.signal.aborted && epoch === listEpoch) {
        setLoading(false);
      }
    }
  };

  const loadMoreCards = async () => {
    if (loadingMore() || cards().length >= total()) return;
    const epoch = listEpoch;
    loadMoreAbort?.abort();
    const controller = new AbortController();
    loadMoreAbort = controller;

    setLoadingMore(true);
    try {
      const res = await fetchCards(
        {
          q: debouncedQuery() || undefined,
          domain: selectedDomain() || undefined,
          state: selectedState() || undefined,
          limit: 200,
          offset: cards().length,
        },
        controller.signal,
      );
      if (controller.signal.aborted || epoch !== listEpoch) return;
      setCards((prev) => {
        const seen = new Set(prev.map((c) => c.id));
        const next = res.cards.filter((c) => !seen.has(c.id));
        return [...prev, ...next];
      });
      setTotal(res.total);
    } catch (err) {
      if (controller.signal.aborted || epoch !== listEpoch) return;
      toast({
        title: "Could not load more cards",
        description: err instanceof Error ? err.message : "Please try again.",
        variant: "destructive",
      });
    } finally {
      if (!controller.signal.aborted && epoch === listEpoch) {
        setLoadingMore(false);
      }
    }
  };

  onMount(() => {
    void loadDomains();
  });

  // Debounce search input by 200ms.
  createEffect(() => {
    const raw = query();
    if (debounceTimer !== null) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      setDebouncedQuery(raw);
      debounceTimer = null;
    }, 200);
  });

  createEffect(() => {
    const q = debouncedQuery();
    const domain = selectedDomain();
    const state = selectedState();
    void loadCards({ q, domain, state });
  });

  createEffect(() => {
    const card = selectedCard();
    props.onActiveCardChange?.(card);
    recallCountAbort?.abort();
    recallCountAbort = null;
    if (!card) {
      setRecallHistoryOpen(false);
      setRecallAttemptCount(null);
      return;
    }
    setRecallAttemptCount(null);
    const controller = new AbortController();
    recallCountAbort = controller;
    const targetId = card.id;
    void fetchCardRecallHistory(targetId, { limit: 1 }, controller.signal)
      .then((res) => {
        if (controller.signal.aborted || selectedCard()?.id !== targetId) return;
        setRecallAttemptCount(res.total);
      })
      .catch(() => {
        if (controller.signal.aborted || selectedCard()?.id !== targetId) return;
        setRecallAttemptCount(null);
      });
  });

  onCleanup(() => {
    cardsAbort?.abort();
    loadMoreAbort?.abort();
    jumpAbort?.abort();
    recallCountAbort?.abort();
    if (debounceTimer !== null) clearTimeout(debounceTimer);
    props.onActiveCardChange?.(null);
  });

  const refreshAll = () => {
    void loadDomains();
    void loadCards({
      q: debouncedQuery(),
      domain: selectedDomain(),
      state: selectedState(),
    });
    props.onCardsChanged?.();
  };

  const handleOpenAdd = () => {
    setEditingCard(null);
    setFormOpen(true);
  };

  const handleOpenEdit = (card: CardDTO) => {
    setEditingCard(card);
    setFormOpen(true);
  };

  const handleOpenTutor = (card: CardDTO) => {
    setRecallHistoryOpen(false);
    setSelectedCard(null);
    setConfirmDeleteId(null);
    props.onOpenTutorForCard?.(card);
  };

  const handleJumpToRelatedCard = async (cardId: number) => {
    jumpAbort?.abort();
    jumpAbort = null;
    setConfirmDeleteId(null);
    const localMatch = cards().find((c) => c.id === cardId);
    if (localMatch) {
      setSelectedCard(localMatch);
      return;
    }
    const controller = new AbortController();
    jumpAbort = controller;
    try {
      const fetched = await fetchCardById(cardId, controller.signal);
      if (controller.signal.aborted || !selectedCard()) return;
      setSelectedCard(fetched);
    } catch (err) {
      if (controller.signal.aborted) return;
      toast({
        title: "Could not open related card",
        description: err instanceof Error ? err.message : "Please try again.",
        variant: "destructive",
      });
    } finally {
      if (jumpAbort === controller) {
        jumpAbort = null;
      }
    }
  };

  const handleSavedCard = (saved: CardDTO) => {
    if (selectedCard()?.id === saved.id) {
      setSelectedCard(saved);
    }
    props.onCardUpdated?.(saved);
    refreshAll();
  };

  const handleDelete = async (card: CardDTO) => {
    setDeleting(true);
    try {
      await deleteCard(card.id);
      props.onCardDeleted?.(card.id);
      toast({
        title: "Card deleted",
        description: card.term,
        variant: "success",
      });
      setConfirmDeleteId(null);
      setSelectedCard(null);
      refreshAll();
    } catch (err) {
      toast({
        title: "Could not delete card",
        description: err instanceof Error ? err.message : "Please try again.",
        variant: "destructive",
      });
    } finally {
      setDeleting(false);
    }
  };

  const hasActiveFilters = createMemo(
    () => Boolean(query().trim() || selectedDomain() || selectedState()),
  );

  const clearFilters = () => {
    setQuery("");
    setDebouncedQuery("");
    setSelectedDomain("");
    setSelectedState("");
  };

  return (
    <div class="min-h-0 flex-1 overflow-y-auto overflow-x-hidden">
      <div
        data-testid="glossary-page-container"
        class="mx-auto flex w-full max-w-5xl flex-col gap-4 px-3 pt-4 pb-[calc(var(--pelen-launcher-inset,0px)+1.5rem)] sm:px-6 sm:pt-6"
      >
        {/* Header Row */}
        <div
          data-testid="glossary-header-row"
          class="flex flex-wrap items-center justify-between gap-3"
        >
          <h1 class="sr-only">Glossary</h1>

          <Show when={props.onOpenGraph}>
            <div
              role="group"
              aria-label="Glossary and Concept Graph switch"
              class="inline-flex items-center rounded-lg border border-border bg-muted/50 p-0.5"
            >
              <button
                type="button"
                aria-current="page"
                class="inline-flex min-h-[44px] items-center gap-1.5 rounded-md bg-card px-3 text-xs font-semibold text-foreground shadow-sm focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring md:min-h-[34px]"
              >
                <IconBookOpen size={14} class="text-primary" />
                <span>Glossary</span>
              </button>
              <button
                type="button"
                data-testid="open-concept-graph-btn"
                onClick={() => props.onOpenGraph?.()}
                class="inline-flex min-h-[44px] items-center gap-1.5 rounded-md px-3 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring md:min-h-[34px]"
              >
                <IconNetwork size={14} />
                <span>Concept Graph</span>
              </button>
            </div>
          </Show>

          <Button
            size="sm"
            data-testid="glossary-add-card-btn"
            onClick={handleOpenAdd}
            class="ml-auto gap-1.5"
          >
            <IconPlus size={15} />
            <span>Add Card</span>
          </Button>
        </div>

        {/* Search + State Filter + Card Count Row */}
        <div
          data-testid="glossary-filter-toolbar"
          class="flex flex-col gap-2.5 sm:flex-row sm:items-center"
        >
          <div class="relative w-full min-w-0 sm:w-72 md:w-80">
            <IconSearch
              size={16}
              class="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              type="search"
              data-testid="glossary-search-input"
              aria-label="Search terms, definitions, examples, or tags"
              placeholder="Search terms, definitions, tags..."
              value={query()}
              onInput={(e) => setQuery(e.currentTarget.value)}
              class={
                query().length > 0
                  ? "pr-11 pl-9 text-base sm:text-sm md:pr-9"
                  : "pr-3 pl-9 text-base sm:text-sm"
              }
            />
            <Show when={query().length > 0}>
              <IconButton
                label="Clear search"
                variant="ghost"
                size="sm"
                onClick={() => {
                  setQuery("");
                  setDebouncedQuery("");
                }}
                class="absolute top-1/2 right-0 -translate-y-1/2 text-muted-foreground hover:text-foreground md:right-1.5 md:size-7"
              >
                <IconX size={14} />
              </IconButton>
            </Show>
          </div>

          <div class="flex items-center justify-between gap-2.5 sm:flex-1 sm:justify-start">
            <div data-testid="glossary-state-filter" class="min-w-0 flex-1 sm:w-44 sm:flex-none">
              <Select
                ariaLabel="Filter by FSRS state"
                value={selectedState()}
                onChange={(val) => setSelectedState(val as CardState | "")}
                options={STATE_FILTER_OPTIONS}
              />
            </div>

            <Badge
              variant="secondary"
              data-testid="glossary-card-count"
              class="shrink-0 tabular-nums sm:ml-auto"
            >
              {total()} {total() === 1 ? "card" : "cards"}
            </Badge>
          </div>
        </div>

        {/* Domain Filter Pills (responsive wrapping, no horizontal clipping) */}
        <DomainFilterBar
          domains={domains()}
          selectedDomain={selectedDomain()}
          onSelectDomain={setSelectedDomain}
          ariaLabel="Filter glossary by domain"
          allLabel="All Domains"
          getCount={(domain) => domain.totalCards}
        />

        {/* Error */}
        <Show when={error()}>
          {(msg) => (
            <Alert variant="destructive">
              <IconAlert size={16} />
              <AlertTitle>Could not load glossary</AlertTitle>
              <AlertDescription class="flex flex-wrap items-center justify-between gap-2">
                <span>{msg()}</span>
                <Button variant="outline" size="sm" onClick={refreshAll}>
                  <IconRefresh size={14} />
                  Retry
                </Button>
              </AlertDescription>
            </Alert>
          )}
        </Show>

        {/* Loading Skeleton */}
        <Show when={loading()}>
          <div class="grid grid-cols-1 gap-3 md:grid-cols-2">
            <For each={[1, 2, 3, 4, 5, 6]}>
              {() => (
                <Card>
                  <CardContent class="flex flex-col gap-2.5 p-4">
                    <div class="flex items-center justify-between gap-2">
                      <Skeleton class="h-5 w-40" />
                      <Skeleton class="h-5 w-16 rounded-full" />
                    </div>
                    <Skeleton class="h-4 w-full" />
                    <Skeleton class="h-4 w-4/5" />
                  </CardContent>
                </Card>
              )}
            </For>
          </div>
        </Show>

        {/* Empty State */}
        <Show when={!loading() && !error() && cards().length === 0}>
          <div class="py-8">
            <EmptyState
              icon={<IconBookOpen size={24} />}
              title={hasActiveFilters() ? "No matching cards" : "Your glossary is empty"}
              description={
                hasActiveFilters()
                  ? "Try broadening your search query or clearing active filters."
                  : "Add your first concept card to start building your deck."
              }
              action={
                hasActiveFilters() ? (
                  <Button variant="outline" onClick={clearFilters}>
                    Clear Filters
                  </Button>
                ) : (
                  <Button onClick={handleOpenAdd}>
                    <IconPlus size={15} />
                    Add Card
                  </Button>
                )
              }
            />
          </div>
        </Show>

        {/* Card Grid */}
        <Show when={!loading() && !error() && cards().length > 0}>
          <div class="grid grid-cols-1 gap-3 md:grid-cols-2">
            <For each={cards()}>
              {(card) => {
                const DomainIcon = getDomainIcon(card.domainIcon);
                return (
                  <article class="group flex min-w-0 flex-col rounded-xl border border-border bg-card transition-colors hover:border-primary/45 hover:bg-card/80">
                    <button
                      type="button"
                      onClick={() => {
                        setConfirmDeleteId(null);
                        setSelectedCard(card);
                      }}
                      class="flex min-w-0 flex-1 flex-col gap-2.5 rounded-t-xl p-4 pb-3 text-left focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring"
                    >
                      <div class="flex w-full items-start justify-between gap-2">
                        <div class="min-w-0 flex-1">
                          <div class="mb-1 flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
                            <span
                              class="size-2 shrink-0 rounded-full"
                              style={{ "background-color": getDomainAccentColor(card.domainColor) }}
                              aria-hidden="true"
                            />
                            <DomainIcon size={12} class="shrink-0" />
                            <span class="truncate">{shortenDomainName(card.domainName)}</span>
                          </div>
                          <h2 class="truncate text-base font-semibold tracking-tight text-foreground group-hover:text-primary">
                            {card.term}
                          </h2>
                        </div>

                        <div class="flex shrink-0 items-center gap-1.5">
                          <Show when={card.diagramType !== "none"}>
                            <Badge variant="outline" class="px-1.5 py-0 text-[10px] uppercase">
                              {card.diagramType}
                            </Badge>
                          </Show>
                          <Badge variant={stateBadgeVariant(card.state)} class="text-[11px]">
                            {stateLabel(card.state)}
                          </Badge>
                        </div>
                      </div>

                      <p class="line-clamp-2 text-sm leading-relaxed text-muted-foreground">
                        {card.shortDefinition}
                      </p>
                    </button>

                    <div class="mt-auto flex flex-wrap items-center justify-between gap-2 border-t border-border/50 px-4 py-2 text-[11px] text-muted-foreground tabular-nums">
                      <div class="flex min-w-0 flex-wrap items-center gap-1.5">
                        <For each={card.tags.slice(0, 3)}>
                          {(tag) => (
                            <span class="rounded bg-muted px-1.5 py-0.5 text-[10px]">
                              #{tag}
                            </span>
                          )}
                        </For>
                      </div>
                      <span class="shrink-0">
                        {formatRelativeDue(card.dueAt, card.state)} · {card.reps} reps
                      </span>
                    </div>
                  </article>
                );
              }}
            </For>
          </div>
          <Show when={cards().length < total()}>
            <div class="flex justify-center pt-2">
              <Button
                variant="outline"
                loading={loadingMore()}
                onClick={() => void loadMoreCards()}
              >
                Load more ({total() - cards().length} remaining)
              </Button>
            </div>
          </Show>
        </Show>
      </div>

      {/* Card Detail Drawer (Sheet) */}
      <Sheet
        open={Boolean(selectedCard())}
        onOpenChange={(open) => {
          if (!open) {
            jumpAbort?.abort();
            jumpAbort = null;
            setRecallHistoryOpen(false);
            setSelectedCard(null);
            setConfirmDeleteId(null);
          }
        }}
      >
        <SheetContent
          side="right"
          onEscapeKeyDown={(event) => {
            if (recallHistoryOpen()) event.preventDefault();
          }}
          onPointerDownOutside={(event) => {
            if (recallHistoryOpen()) event.preventDefault();
          }}
          onInteractOutside={(event) => {
            if (recallHistoryOpen()) event.preventDefault();
          }}
          class="gap-0 flex w-[min(94vw,30rem)] flex-col overflow-hidden p-0"
        >
          <Show when={selectedCard()}>
            {(card) => (
              <>
                <div class="shrink-0 border-b border-border px-5 pt-5 pr-12 pb-4">
                  <div class="mb-1.5 flex flex-wrap items-center gap-2">
                    <span class="inline-flex items-center gap-1.5 rounded-full border border-border bg-muted/60 px-2.5 py-0.5 text-xs font-medium text-foreground">
                      <span
                        class="size-2 shrink-0 rounded-full"
                        style={{ "background-color": getDomainAccentColor(card().domainColor) }}
                        aria-hidden="true"
                      />
                      <Dynamic component={getDomainIcon(card().domainIcon)} size={12} />
                      <span>{shortenDomainName(card().domainName)}</span>
                    </span>
                    <Badge variant={stateBadgeVariant(card().state)}>
                      {stateLabel(card().state)}
                    </Badge>
                  </div>
                  <SheetTitle class="text-xl font-bold tracking-tight">
                    {card().term}
                  </SheetTitle>
                </div>

                  <div class="min-h-0 flex-1 overflow-y-auto px-5 pt-4 pb-20">
                    <div class="flex flex-col gap-4">
                      <div>
                        <h3 class="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                          Definition
                        </h3>
                        <p class="mt-1 text-sm leading-relaxed text-foreground">
                          {card().shortDefinition}
                        </p>
                      </div>

                      <Show when={card().paraphraseTrigger}>
                        <div class="border-l-2 border-primary/60 pl-3">
                          <h3 class="text-[11px] font-semibold tracking-wider text-primary uppercase">
                            When you reach for this word
                          </h3>
                          <p class="mt-0.5 text-sm leading-relaxed text-muted-foreground">
                            {card().paraphraseTrigger}
                          </p>
                        </div>
                      </Show>

                      <Show when={card().example}>
                        <div class="rounded-lg border border-border/75 bg-muted/35 p-3">
                          <h3 class="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                            Real-world example
                          </h3>
                          <p class="mt-1 text-sm leading-relaxed text-foreground">
                            {card().example}
                          </p>
                        </div>
                      </Show>

                      <Show when={card().diagramType !== "none" && card().diagramContent.trim()}>
                        <div class="space-y-1.5">
                          <h3 class="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                            Diagram
                          </h3>
                          <DiagramView
                            type={card().diagramType}
                            content={card().diagramContent}
                            alt={card().term}
                          />
                        </div>
                      </Show>

                      <Show when={card().sourceSignal || card().tags.length > 0}>
                        <div class="flex flex-wrap items-center gap-1.5">
                          <Show when={card().sourceSignal}>
                            <Badge variant="outline" class="text-[11px]">
                              {card().sourceSignal}
                            </Badge>
                          </Show>
                          <For each={card().tags}>
                            {(tag) => (
                              <Badge variant="secondary" class="text-[11px]">
                                #{tag}
                              </Badge>
                            )}
                          </For>
                        </div>
                      </Show>

                      {/* Related Concepts (Semantic Neighbors & Cross-Domain Bridges) */}
                      <RelatedCardsSection
                        cardId={card().id}
                        variant="drawer"
                        onSelectCard={(relId) => void handleJumpToRelatedCard(relId)}
                        onOpenInGraph={
                          props.onOpenGraph
                            ? (id) => {
                                setSelectedCard(null);
                                props.onOpenGraph?.(id);
                              }
                            : undefined
                        }
                      />

                      {/* Active Recall History trigger (opens right-side RecallHistorySidebar) */}
                      <Button
                        type="button"
                        variant="outline"
                        data-testid="glossary-recall-history-btn"
                        onClick={() => setRecallHistoryOpen(true)}
                        class="flex min-h-[44px] w-full items-center justify-between gap-2 rounded-xl px-3.5 text-left"
                      >
                        <span class="inline-flex min-w-0 items-center gap-2 text-xs font-semibold text-foreground">
                          <IconClock size={14} class="shrink-0 text-primary" />
                          <span class="truncate">
                            Recall History
                            <Show when={recallAttemptCount() !== null}>
                              {" "}
                              <span class="font-medium text-muted-foreground tabular-nums">
                                ({recallAttemptCount()})
                              </span>
                            </Show>
                          </span>
                        </span>
                        <span class="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-primary">
                          <span>Inspect</span>
                          <IconArrowRight size={12} />
                        </span>
                      </Button>

                      {/* FSRS Stats Grid */}
                      <div class="rounded-xl border border-border bg-muted/25 p-3.5">
                        <h3 class="mb-2.5 text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                          FSRS Memory Stats
                        </h3>
                        <dl class="grid grid-cols-2 gap-3 text-sm tabular-nums">
                          <div>
                            <dt class="text-[11px] text-muted-foreground">Stability</dt>
                            <dd class="font-semibold text-foreground">
                              {card().stability > 0 ? `${card().stability.toFixed(1)}d` : "0d"}
                            </dd>
                          </div>
                          <div>
                            <dt class="text-[11px] text-muted-foreground">Difficulty</dt>
                            <dd class="font-semibold text-foreground">
                              {card().difficulty > 0 ? `${card().difficulty.toFixed(1)} / 10` : "-"}
                            </dd>
                          </div>
                          <div>
                            <dt class="text-[11px] text-muted-foreground">Due</dt>
                            <dd class="font-semibold text-foreground">
                              {formatRelativeDue(card().dueAt, card().state)}
                            </dd>
                          </div>
                          <div>
                            <dt class="text-[11px] text-muted-foreground">Reps / Lapses</dt>
                            <dd class="font-semibold text-foreground">
                              {card().reps} / {card().lapses}
                            </dd>
                          </div>
                          <div class="col-span-2">
                            <dt class="text-[11px] text-muted-foreground">Last reviewed</dt>
                            <dd class="font-medium text-foreground">
                              {formatShortDate(card().lastReviewAt)}
                            </dd>
                          </div>
                        </dl>
                      </div>
                    </div>
                  </div>

                  {/* Card-aware floating ChatLauncher inside detail Sheet (hidden during delete confirm) */}
                  <ChatLauncher
                    open={false}
                    hidden={confirmDeleteId() === card().id}
                    onOpen={() => handleOpenTutor(card())}
                    label={`Ask AI Tutor: ${card().term}`}
                    draggable={false}
                    class="absolute right-4 bottom-[4.75rem] z-10"
                  />

                  {/* Drawer Footer Actions */}
                  <div class="shrink-0 border-t border-border bg-card px-5 py-3">
                    <Show
                      when={confirmDeleteId() === card().id}
                      fallback={
                        <div class="flex flex-wrap items-center justify-between gap-2">
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => handleOpenEdit(card())}
                            class="gap-1.5"
                          >
                            <IconPencil size={14} />
                            <span>Edit Card</span>
                          </Button>

                          <Button
                            variant="destructive"
                            size="sm"
                            onClick={() => setConfirmDeleteId(card().id)}
                            class="gap-1.5"
                          >
                            <IconTrash size={14} />
                            <span>Delete</span>
                          </Button>
                        </div>
                      }
                    >
                      <div class="flex flex-wrap items-center justify-between gap-2">
                        <span class="text-xs font-medium text-destructive">
                          Delete this card permanently?
                        </span>
                        <div class="flex items-center gap-2">
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => setConfirmDeleteId(null)}
                            disabled={deleting()}
                          >
                            Cancel
                          </Button>
                          <Button
                            variant="destructive"
                            size="sm"
                            loading={deleting()}
                            onClick={() => void handleDelete(card())}
                          >
                            Confirm Delete
                          </Button>
                        </div>
                      </div>
                    </Show>
                </div>
              </>
            )}
          </Show>
        </SheetContent>
      </Sheet>

      {/* Recall History right-side sidebar (stacked cleanly above Card Detail Sheet) */}
      <RecallHistorySidebar
        open={recallHistoryOpen()}
        onOpenChange={setRecallHistoryOpen}
        cardId={selectedCard()?.id ?? null}
        cardTerm={selectedCard()?.term ?? ""}
        onLoadedCount={(cardId, count) => {
          if (selectedCard()?.id === cardId) {
            setRecallAttemptCount(count);
          }
        }}
      />

      {/* Add / Edit Card Dialog */}
      <CardFormDialog
        open={formOpen()}
        onOpenChange={setFormOpen}
        domains={domains()}
        initialCard={editingCard()}
        defaultDomainSlug={selectedDomain()}
        onSaved={handleSavedCard}
      />
    </div>
  );
}
