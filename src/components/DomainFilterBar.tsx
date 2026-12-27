import { createMemo, createSignal, For, onCleanup, onMount, Show, type JSX } from "solid-js";
import { cn, IconChevronDown, IconChevronUp } from "@pelen/kit/ui";
import { partitionDomainsForDisplay, type DomainFilterItem } from "../lib/domain-filter.ts";
import { getDomainAccentColor, shortenDomainName } from "../lib/domain-style.tsx";

export interface DomainFilterBarProps<T extends DomainFilterItem = DomainFilterItem> {
  domains: readonly T[];
  selectedDomain: string;
  onSelectDomain: (domainSlug: string) => void;
  ariaLabel: string;
  allLabel?: string;
  allCount?: number;
  getCount?: (domain: T) => number;
  maxVisibleDesktop?: number;
  maxVisibleMobile?: number;
  class?: string;
}

const DEFAULT_DESKTOP_MAX = 6;
const DEFAULT_MOBILE_MAX = 3;

export function DomainFilterBar<T extends DomainFilterItem = DomainFilterItem>(
  props: DomainFilterBarProps<T>,
): JSX.Element {
  const [expanded, setExpanded] = createSignal(false);
  const [isDesktop, setIsDesktop] = createSignal(
    typeof window !== "undefined" ? window.matchMedia("(min-width: 768px)").matches : true,
  );

  onMount(() => {
    if (typeof window === "undefined") return;
    const media = window.matchMedia("(min-width: 768px)");
    setIsDesktop(media.matches);
    const onChange = (event: MediaQueryListEvent) => {
      setIsDesktop(event.matches);
    };
    media.addEventListener("change", onChange);
    onCleanup(() => media.removeEventListener("change", onChange));
  });

  const maxVisible = createMemo(() =>
    isDesktop()
      ? (props.maxVisibleDesktop ?? DEFAULT_DESKTOP_MAX)
      : (props.maxVisibleMobile ?? DEFAULT_MOBILE_MAX),
  );

  const partitioned = createMemo(() =>
    partitionDomainsForDisplay(props.domains, props.selectedDomain, maxVisible(), expanded()),
  );

  return (
    <div
      data-testid="domain-filter-bar"
      class={cn(
        "flex flex-wrap items-center gap-1.5",
        expanded() && "max-h-36 overflow-y-auto pr-0.5 md:max-h-40",
        props.class,
      )}
      role="group"
      aria-label={props.ariaLabel}
    >
      <button
        type="button"
        onClick={() => props.onSelectDomain("")}
        aria-pressed={props.selectedDomain === ""}
        class={cn(
          "inline-flex min-h-[44px] max-w-full shrink-0 items-center gap-1.5 rounded-full border px-3.5 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring md:min-h-[34px] md:px-3",
          props.selectedDomain === ""
            ? "border-primary bg-primary text-primary-foreground"
            : "border-border bg-card text-foreground hover:bg-accent",
        )}
      >
        <span class="truncate">{props.allLabel ?? "All"}</span>
        <Show when={props.allCount !== undefined}>
          <span
            class={cn(
              "rounded-full px-1.5 py-0.5 text-[11px] leading-none tabular-nums",
              props.selectedDomain === ""
                ? "bg-primary-foreground/20 text-primary-foreground"
                : "bg-muted text-muted-foreground",
            )}
          >
            {props.allCount}
          </span>
        </Show>
      </button>

      {/* Keep "Show less" immediately reachable in the top row when expanded */}
      <Show when={partitioned().hasOverflow && expanded()}>
        <button
          type="button"
          data-testid="domain-filter-toggle"
          aria-expanded={true}
          onClick={() => setExpanded(false)}
          class="inline-flex min-h-[44px] shrink-0 items-center gap-1 rounded-full border border-dashed border-border bg-muted/40 px-3 text-xs font-medium text-muted-foreground transition-colors hover:border-foreground/30 hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring md:min-h-[34px] md:px-2.5"
        >
          <span>Show less</span>
          <IconChevronUp size={13} />
        </button>
      </Show>

      <For each={partitioned().visible}>
        {(domain) => {
          const isSelected = () => props.selectedDomain === domain.slug;
          const count = () => props.getCount?.(domain);
          return (
            <button
              type="button"
              onClick={() => props.onSelectDomain(domain.slug)}
              aria-pressed={isSelected()}
              class={cn(
                "inline-flex min-h-[44px] max-w-full shrink-0 items-center gap-1.5 rounded-full border px-3.5 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring md:min-h-[34px] md:px-3",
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
              <span class="max-w-[13rem] truncate sm:max-w-[16rem]">
                {shortenDomainName(domain.name)}
              </span>
              <Show when={count() !== undefined}>
                <span
                  class={cn(
                    "shrink-0 rounded-full px-1.5 py-0.5 text-[11px] leading-none tabular-nums",
                    isSelected()
                      ? "bg-primary-foreground/20 text-primary-foreground"
                      : "bg-muted text-muted-foreground",
                  )}
                >
                  {count()}
                </span>
              </Show>
            </button>
          );
        }}
      </For>

      <Show when={partitioned().hasOverflow && !expanded()}>
        <button
          type="button"
          data-testid="domain-filter-toggle"
          aria-expanded={false}
          onClick={() => setExpanded(true)}
          class="inline-flex min-h-[44px] shrink-0 items-center gap-1 rounded-full border border-dashed border-border bg-muted/40 px-3 text-xs font-medium text-muted-foreground transition-colors hover:border-foreground/30 hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring md:min-h-[34px] md:px-2.5"
        >
          <span>+{partitioned().hiddenCount} more</span>
          <IconChevronDown size={13} />
        </button>
      </Show>
    </div>
  );
}
