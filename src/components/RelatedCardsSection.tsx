import { createEffect, createSignal, For, onCleanup, Show, type JSX } from "solid-js";
import { Badge, Button, cn, IconArrowRight, IconClock, Skeleton } from "@pelen/kit/ui";
import { fetchRelatedCards, type RelatedCardDTO } from "../lib/api.ts";
import { getDomainAccentColor, IconNetwork, shortenDomainName } from "../lib/domain-style.tsx";

export interface RelatedCardsSectionProps {
  cardId: number;
  variant?: "drawer" | "compact";
  limit?: number;
  enabled?: boolean;
  onSelectCard?: (cardId: number) => void;
  onOpenInGraph?: (cardId: number) => void;
  onOpenRecallHistory?: (cardId: number) => void;
}

export function RelatedCardsSection(props: RelatedCardsSectionProps): JSX.Element {
  const [items, setItems] = createSignal<RelatedCardDTO[]>([]);
  const [loading, setLoading] = createSignal(false);

  // Non-reactive cache tracking prevents re-triggering the effect on empty results.
  let abortCtrl: AbortController | null = null;
  let lastCardId: number | null = null;
  let lastLoadedKey: string | null = null;

  createEffect(() => {
    const id = props.cardId;
    const isEnabled = props.enabled ?? true;
    const limit = props.limit ?? (props.variant === "compact" ? 3 : 5);
    const key = `${id}:${limit}`;

    if (lastCardId !== id) {
      lastCardId = id;
      lastLoadedKey = null;
      setItems([]);
    }

    if (!isEnabled) {
      abortCtrl?.abort();
      abortCtrl = null;
      setLoading(false);
      return;
    }

    if (lastLoadedKey === key) {
      return;
    }

    abortCtrl?.abort();
    const controller = new AbortController();
    abortCtrl = controller;
    setLoading(true);

    void fetchRelatedCards(id, { limit }, controller.signal)
      .then((res) => {
        if (controller.signal.aborted) return;
        lastLoadedKey = key;
        setItems(res.related);
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        lastLoadedKey = key;
        setItems([]);
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setLoading(false);
        }
      });
  });

  onCleanup(() => {
    abortCtrl?.abort();
  });

  const formatPct = (sim: number) => `${Math.round(sim * 100)}%`;

  const stopCardKeyboardBubble = (event: KeyboardEvent) => {
    if (event.key === "Enter" || event.code === "Space") {
      event.stopPropagation();
    }
  };

  return (
    <Show
      when={props.variant === "compact"}
      fallback={
        <div
          data-testid="related-cards-drawer"
          class="rounded-xl border border-border bg-muted/20 p-3.5"
        >
          <div class="mb-2.5 flex flex-wrap items-center justify-between gap-2">
            <div class="flex items-center gap-1.5">
              <IconNetwork size={13} class="text-primary" />
              <h3 class="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                Related Concepts
              </h3>
            </div>
            <Show when={props.onOpenInGraph}>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => props.onOpenInGraph?.(props.cardId)}
                class="min-h-[44px] gap-1 px-2.5 text-xs text-primary md:min-h-[32px] md:px-2"
              >
                <span>View in Graph</span>
                <IconArrowRight size={12} />
              </Button>
            </Show>
          </div>

          <Show when={loading()}>
            <div class="flex flex-col gap-2">
              <Skeleton class="h-11 w-full rounded-lg" />
              <Skeleton class="h-11 w-full rounded-lg" />
            </div>
          </Show>

          <Show when={!loading() && items().length === 0}>
            <p class="text-xs text-muted-foreground">
              No strong semantic neighbors found yet.
            </p>
          </Show>

          <Show when={!loading() && items().length > 0}>
            <div class="flex flex-col gap-1.5">
              <For each={items()}>
                {(rel) => (
                  <button
                    type="button"
                    onClick={() => {
                      if (props.onSelectCard) {
                        props.onSelectCard(rel.id);
                      } else {
                        props.onOpenInGraph?.(rel.id);
                      }
                    }}
                    class="group flex min-h-[44px] w-full items-center justify-between gap-2 rounded-lg border border-border/75 bg-card px-3 py-2 text-left transition-colors hover:border-primary/45 hover:bg-accent/40 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
                  >
                    <div class="min-w-0 flex-1">
                      <div class="flex items-center gap-1.5">
                        <span
                          class="size-2 shrink-0 rounded-full"
                          style={{ "background-color": getDomainAccentColor(rel.domainColor) }}
                          aria-hidden="true"
                        />
                        <span class="truncate text-sm font-medium text-foreground group-hover:text-primary">
                          {rel.term}
                        </span>
                      </div>
                      <p class="mt-0.5 truncate text-[11px] text-muted-foreground">
                        {shortenDomainName(rel.domainName)}
                      </p>
                    </div>
                    <div class="flex shrink-0 items-center gap-1.5 tabular-nums">
                      <Show when={rel.crossDomain}>
                        <Badge variant="info" class="px-1.5 py-0 text-[10px]">
                          Bridge
                        </Badge>
                      </Show>
                      <Badge variant="secondary" class="px-1.5 py-0 text-[10px]">
                        {formatPct(rel.similarity)}
                      </Badge>
                    </div>
                  </button>
                )}
              </For>
            </div>
          </Show>
        </div>
      }
    >
      <Show
        when={
          (props.enabled ?? true) &&
          ((!loading() && items().length > 0) || Boolean(props.onOpenRecallHistory))
        }
      >
        <div
          data-no-flip="true"
          data-testid="review-related-strip"
          class="border-t border-border/60 pt-2.5"
        >
          <div class="mb-1.5 flex items-center justify-between gap-2">
            <Show
              when={!loading() && items().length > 0}
              fallback={
                <span class="inline-flex items-center gap-1 text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                  <IconClock size={11} class="text-primary" />
                  <span>Active Recall</span>
                </span>
              }
            >
              <span class="inline-flex items-center gap-1 text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                <IconNetwork size={11} class="text-primary" />
                <span>Related Concepts</span>
              </span>
            </Show>
            <div class="flex shrink-0 items-center gap-1">
              <Show when={props.onOpenRecallHistory}>
                <button
                  type="button"
                  data-no-flip="true"
                  data-testid="review-recall-history-btn"
                  onKeyDown={stopCardKeyboardBubble}
                  onClick={(e) => {
                    e.stopPropagation();
                    props.onOpenRecallHistory?.(props.cardId);
                  }}
                  class="inline-flex min-h-[44px] items-center gap-1 rounded-md px-2 text-xs font-medium text-primary hover:bg-primary/10 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring md:min-h-[28px] md:px-1.5 md:text-[11px]"
                >
                  <IconClock size={11} />
                  <span>History</span>
                </button>
              </Show>
              <Show when={props.onOpenInGraph && !loading() && items().length > 0}>
                <button
                  type="button"
                  data-no-flip="true"
                  onKeyDown={stopCardKeyboardBubble}
                  onClick={(e) => {
                    e.stopPropagation();
                    props.onOpenInGraph?.(props.cardId);
                  }}
                  class="inline-flex min-h-[44px] items-center gap-1 rounded-md px-2 text-xs font-medium text-primary hover:bg-primary/10 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring md:min-h-[28px] md:px-1.5 md:text-[11px]"
                >
                  <span>Graph</span>
                  <IconArrowRight size={11} />
                </button>
              </Show>
            </div>
          </div>
          <Show when={!loading() && items().length > 0}>
            <div class="flex flex-wrap items-center gap-1.5">
              <For each={items()}>
                {(rel) => (
                  <button
                    type="button"
                    data-no-flip="true"
                    onKeyDown={stopCardKeyboardBubble}
                    onClick={(e) => {
                      e.stopPropagation();
                      props.onOpenInGraph?.(rel.id);
                    }}
                    class={cn(
                      "inline-flex min-h-[44px] max-w-full items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring md:min-h-[28px] md:px-2.5 md:text-[11px]",
                      rel.crossDomain
                        ? "border-primary/40 bg-primary/8 text-foreground hover:bg-primary/15"
                        : "border-border bg-muted/40 text-foreground hover:bg-accent",
                    )}
                  >
                    <span
                      class="size-1.5 shrink-0 rounded-full"
                      style={{ "background-color": getDomainAccentColor(rel.domainColor) }}
                      aria-hidden="true"
                    />
                    <span class="truncate">{rel.term}</span>
                    <span class="shrink-0 text-[10px] text-muted-foreground tabular-nums">
                      {formatPct(rel.similarity)}
                    </span>
                  </button>
                )}
              </For>
            </div>
          </Show>
        </div>
      </Show>
    </Show>
  );
}
