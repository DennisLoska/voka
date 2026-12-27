import { createEffect, For, onCleanup, onMount, Show, type JSX } from "solid-js";
import {
  Badge,
  cn,
  IconAlert,
  IconArrowUp,
  IconButton,
  IconCheck,
  IconSparkles,
  IconX,
} from "@pelen/kit/ui";
import type { GradeRecallResponse, RecallDirection } from "../lib/api.ts";

export interface ActiveRecallPromptProps {
  direction: RecallDirection;
  value: string;
  onInput: (value: string) => void;
  onSubmit: () => void;
  grading: boolean;
  disabled: boolean;
  error: string | null;
  onDismissError: () => void;
}

const MAX_RECALL_TEXTAREA_HEIGHT = 120;

export function ActiveRecallPrompt(props: ActiveRecallPromptProps): JSX.Element {
  let textareaEl: HTMLTextAreaElement | undefined;

  const canSubmit = () => !props.disabled && !props.grading && props.value.trim().length > 0;

  const autosize = () => {
    const el = textareaEl;
    if (!el) return;
    el.style.height = "auto";
    if (el.scrollHeight > 0) {
      el.style.height = `${Math.min(el.scrollHeight, MAX_RECALL_TEXTAREA_HEIGHT)}px`;
    } else {
      el.style.height = "";
    }
  };

  onMount(() => {
    autosize();
    if (typeof ResizeObserver === "undefined" || !textareaEl) return;
    const observer = new ResizeObserver(() => autosize());
    observer.observe(textareaEl);
    onCleanup(() => observer.disconnect());
  });

  createEffect(() => {
    const value = props.value;
    // Track direction so switching between Term -> Def and Trigger -> Term resizes
    // after Solid updates the textarea placeholder attribute (prevents mobile clipping).
    void props.direction;
    if (textareaEl && textareaEl.value !== value) {
      textareaEl.value = value;
    }
    queueMicrotask(() => autosize());
  });

  const handleKeyDown = (event: KeyboardEvent) => {
    // Never allow Space, Enter, or 1-4 inside the input to bubble up to card flip or FSRS hotkeys.
    event.stopPropagation();
    if (event.isComposing || event.keyCode === 229) {
      return;
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      if (canSubmit()) {
        props.onSubmit();
      }
    }
  };

  const handleSubmit = (event: SubmitEvent) => {
    event.preventDefault();
    event.stopPropagation();
    if (canSubmit()) {
      props.onSubmit();
    }
  };

  const accessibleLabel = () =>
    props.direction === "paraphrase-first"
      ? "Name the concept from this trigger"
      : "Explain in your own words";

  const placeholderText = () =>
    props.direction === "paraphrase-first"
      ? "Name the concept from this trigger..."
      : "Explain in your own words...";

  return (
    <div
      data-no-flip
      data-testid="active-recall-section"
      class="w-full min-w-0 cursor-default pt-1 text-left"
    >
      <form onSubmit={handleSubmit} class="flex flex-col gap-2">
        <div
          data-testid="active-recall-composer"
          class="flex min-w-0 items-end gap-1.5 rounded-2xl border border-input bg-background/85 p-1.5 shadow-sm transition-[border-color,box-shadow] focus-within:border-ring/60 focus-within:ring-2 focus-within:ring-ring"
        >
          <textarea
            ref={(el) => {
              textareaEl = el;
              if (el.value !== props.value) {
                el.value = props.value;
              }
            }}
            id="active-recall-input"
            data-testid="active-recall-input"
            rows={1}
            maxLength={2000}
            enterkeyhint="send"
            aria-label={accessibleLabel()}
            value={props.value}
            disabled={props.disabled || props.grading}
            onInput={(event) => {
              props.onInput(event.currentTarget.value);
              autosize();
            }}
            onKeyDown={handleKeyDown}
            placeholder={placeholderText()}
            class="min-h-[44px] max-h-[120px] min-w-0 flex-1 resize-none bg-transparent px-3 py-2.5 text-base leading-6 text-foreground outline-none placeholder:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-60 sm:text-sm sm:leading-6"
          />

          <IconButton
            type="submit"
            variant="default"
            size="lg"
            data-testid="active-recall-submit"
            loading={props.grading}
            disabled={!canSubmit()}
            label={props.grading ? "Checking explanation" : "Check explanation with AI"}
            title={props.grading ? "Checking explanation..." : "Check explanation with AI"}
            class="size-11 shrink-0 rounded-full shadow-xs"
          >
            <Show when={!props.grading}>
              <IconArrowUp size={18} />
            </Show>
          </IconButton>
        </div>

        <Show when={props.error}>
          {(errMsg) => (
            <div
              role="alert"
              data-testid="active-recall-error"
              class="flex items-center justify-between gap-2 rounded-lg border border-destructive/35 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            >
              <span class="flex min-w-0 items-start gap-1.5">
                <IconAlert size={14} class="mt-0.5 shrink-0" />
                <span class="break-words">{errMsg()}</span>
              </span>
              <button
                type="button"
                data-testid="active-recall-dismiss-error"
                aria-label="Dismiss grading error"
                onClick={(event) => {
                  event.stopPropagation();
                  props.onDismissError();
                }}
                class="-my-2 -mr-2 grid min-h-[44px] min-w-[44px] shrink-0 place-items-center rounded text-destructive/80 hover:bg-destructive/15 hover:text-destructive focus-visible:outline-2 focus-visible:outline-ring md:my-0 md:mr-0 md:min-h-[28px] md:min-w-[28px]"
              >
                <IconX size={14} />
              </button>
            </div>
          )}
        </Show>
      </form>
    </div>
  );
}

export interface ActiveRecallGradeState extends GradeRecallResponse {
  submittedExplanation: string;
}

export interface ActiveRecallFeedbackProps {
  result: ActiveRecallGradeState;
  autoEasyPending: boolean;
  autoEasyCancelled: boolean;
  autoEasyDurationMs: number;
  cramMode: boolean;
  onCancelAutoEasy: () => void;
  cancelButtonRef?: (el: HTMLButtonElement) => void;
}

const SPARKLE_PARTICLES = [
  { top: "10px", left: "14%", x: "-14px", y: "-14px", delay: "40ms", size: "size-2" },
  { top: "14px", left: "28%", x: "8px", y: "-16px", delay: "120ms", size: "size-1.5" },
  { top: "8px", left: "50%", x: "0px", y: "-18px", delay: "80ms", size: "size-2" },
  { top: "14px", left: "72%", x: "-8px", y: "-16px", delay: "140ms", size: "size-1.5" },
  { top: "10px", left: "86%", x: "14px", y: "-14px", delay: "60ms", size: "size-2" },
  { top: "24px", left: "92%", x: "12px", y: "-8px", delay: "180ms", size: "size-1.5" },
] as const;

export function ActiveRecallFeedback(props: ActiveRecallFeedbackProps): JSX.Element {
  const isCorrect = () => props.result.correct;
  const isPartial = () => props.result.verdict === "partial";

  const containerClass = () => {
    if (isCorrect()) {
      return "border-success/45 bg-success/10";
    }
    if (isPartial()) {
      return "border-warning/45 bg-warning/10";
    }
    return "border-destructive/40 bg-destructive/10";
  };

  const titleLabel = () => {
    if (isCorrect()) return "Nailed it";
    if (isPartial()) return "Almost there";
    return "Keep refining";
  };

  return (
    <div
      role="status"
      aria-live="polite"
      aria-atomic="false"
      data-no-flip
      data-testid="active-recall-feedback"
      data-verdict={props.result.verdict}
      class={cn(
        "relative min-w-0 overflow-hidden rounded-xl border p-3.5 text-left transition-colors",
        containerClass(),
      )}
    >
      {/* Tasteful bounded sparkle burst when correct (hidden automatically under prefers-reduced-motion) */}
      <Show when={isCorrect()}>
        <div class="pointer-events-none absolute inset-0 overflow-hidden" aria-hidden="true">
          <For each={SPARKLE_PARTICLES}>
            {(p) => (
              <span
                class={cn(
                  "voka-celebrate-sparkle absolute rounded-full bg-success/80",
                  p.size,
                )}
                style={{
                  top: p.top,
                  left: p.left,
                  "--sparkle-x": p.x,
                  "--sparkle-y": p.y,
                  "--sparkle-delay": p.delay,
                }}
              />
            )}
          </For>
        </div>
      </Show>

      <div class="relative flex flex-wrap items-center justify-between gap-2">
        <div class="flex min-w-0 items-center gap-1.5">
          <Badge
            variant={isCorrect() ? "success" : isPartial() ? "warning" : "destructive"}
            class="gap-1 text-[11px] font-semibold"
          >
            <Show when={isCorrect()} fallback={<IconAlert size={11} />}>
              <IconCheck size={11} />
            </Show>
            <span>{titleLabel()}</span>
          </Badge>

          <Show when={props.result.mode === "offline"}>
            <span class="text-[11px] font-medium text-muted-foreground">Offline check</span>
          </Show>
        </div>

        <Show when={!isCorrect()}>
          <span class="text-[11px] font-medium text-muted-foreground">Rate manually below</span>
        </Show>
      </div>

      <p class="relative mt-2 text-sm leading-relaxed text-foreground break-words">
        {props.result.feedback}
      </p>

      <Show
        when={
          props.result.matchedPoints.length > 0 || props.result.missingPoints.length > 0
        }
      >
        <div class="relative mt-2 flex flex-wrap items-center gap-1.5">
          <For each={props.result.matchedPoints}>
            {(point) => (
              <span class="inline-flex max-w-full items-center gap-1 rounded-md border border-success/35 bg-background/70 px-2 py-0.5 text-[11px] font-medium text-success">
                <IconCheck size={10} class="shrink-0" />
                <span class="truncate">{point}</span>
              </span>
            )}
          </For>
          <For each={props.result.missingPoints}>
            {(point) => (
              <span class="inline-flex max-w-full items-center gap-1 rounded-md border border-warning/35 bg-background/70 px-2 py-0.5 text-[11px] font-medium text-warning">
                <span class="truncate">Check: {point}</span>
              </span>
            )}
          </For>
        </div>
      </Show>

      <p class="relative mt-2 line-clamp-2 text-xs text-muted-foreground">
        <span class="font-medium text-foreground/80">Your answer: </span>
        {props.result.submittedExplanation}
      </p>

      {/* Auto-Easy countdown bar (only when correct and timer is active) */}
      <Show when={isCorrect() && props.autoEasyPending}>
        <div
          data-testid="auto-easy-banner"
          class="relative mt-3 flex flex-col gap-2 rounded-lg border border-info/35 bg-background/80 p-2.5"
        >
          <div class="flex flex-wrap items-center justify-between gap-2">
            <span class="inline-flex items-center gap-1.5 text-xs font-semibold text-info">
              <IconSparkles size={13} class="shrink-0" />
              <span>
                {props.cramMode
                  ? "Advancing to next card..."
                  : "Auto-rating Easy (4)..."}
              </span>
            </span>

            <button
              ref={(el) => props.cancelButtonRef?.(el)}
              type="button"
              data-testid="cancel-auto-easy"
              onClick={(event) => {
                event.stopPropagation();
                props.onCancelAutoEasy();
              }}
              class="inline-flex min-h-[44px] items-center justify-center rounded-lg border border-border bg-card px-3 text-xs font-semibold text-foreground transition-colors hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring md:min-h-[34px]"
            >
              Stay &amp; inspect
            </button>
          </div>

          <div
            class="h-1.5 w-full overflow-hidden rounded-full bg-info/20"
            aria-hidden="true"
          >
            <div
              class="voka-auto-easy-bar h-full w-full rounded-full bg-info"
              style={{ "--auto-easy-duration": `${props.autoEasyDurationMs}ms` }}
            />
          </div>
        </div>
      </Show>

      <Show when={isCorrect() && !props.autoEasyPending && props.autoEasyCancelled}>
        <p
          data-testid="auto-easy-paused"
          class="relative mt-2.5 text-xs font-medium text-muted-foreground"
        >
          {props.cramMode
            ? "Auto-advance paused. Inspect the card and choose Practice Again or Got It below."
            : "Auto-Easy paused. Inspect the card and choose any rating below when ready."}
        </p>
      </Show>
    </div>
  );
}
