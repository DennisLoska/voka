import { createEffect, onCleanup, Show, type JSX } from "solid-js";
import {
  Badge,
  ChatPanel,
  ChatSidebar,
  cn,
  IconMessage,
  IconSparkles,
  type ComposerVoice,
  type PelenChat,
  type ShellLink,
} from "@pelen/kit/ui";
import type { DiagramType } from "../lib/api.ts";
import { getDomainAccentColor, shortenDomainName } from "../lib/domain-style.tsx";
import { AppLink } from "../lib/router.ts";

export interface TutorCardContext {
  id: number;
  term: string;
  domainName: string;
  domainSlug: string;
  domainColor?: string;
  shortDefinition: string;
  paraphraseTrigger: string;
  example: string;
  diagramType: DiagramType;
  diagramContent: string;
  tags: string[];
}

export interface CardTutorDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  card: TutorCardContext | null;
  chat: PelenChat;
  draft: string;
  onDraftChange: (value: string) => void;
  voice?: ComposerVoice;
  onNewChat: () => void;
  onExpandToFullPage?: () => void;
}

export const CARD_STARTER_PROMPTS = [
  "Explain with an analogy",
  "Contrast with related concepts",
  "Give me a quick scenario",
] as const;

export const GENERAL_CHAT_STARTER_PROMPTS = [
  "Help me compare two concepts",
  "Quiz me with a quick scenario",
  "Explain a hard idea with an analogy",
] as const;

export function CardTutorDrawer(props: CardTutorDrawerProps): JSX.Element {
  let suppressEscapeClose = false;
  let suppressResetTimer: ReturnType<typeof setTimeout> | null = null;

  const clearSuppressTimer = () => {
    if (suppressResetTimer !== null) {
      clearTimeout(suppressResetTimer);
      suppressResetTimer = null;
    }
  };

  // Ensure Escape only dismisses the topmost modal/menu overlay when one is open above the non-modal ChatSidebar.
  createEffect(() => {
    if (!props.open || typeof document === "undefined") {
      suppressEscapeClose = false;
      clearSuppressTimer();
      return;
    }
    const onKeyDownCapture = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      const hasTopmostOverlay = Boolean(
        document.querySelector(
          '[role="dialog"]:not([data-closed]), [role="menu"]:not([data-closed]), [role="listbox"]:not([data-closed])',
        ),
      );
      if (hasTopmostOverlay) {
        suppressEscapeClose = true;
        clearSuppressTimer();
        // Hold suppression through the entire synchronous keydown dispatch (capture -> target -> bubble).
        suppressResetTimer = setTimeout(() => {
          suppressResetTimer = null;
          suppressEscapeClose = false;
        }, 0);
      }
    };
    document.addEventListener("keydown", onKeyDownCapture, true);
    onCleanup(() => {
      suppressEscapeClose = false;
      clearSuppressTimer();
      document.removeEventListener("keydown", onKeyDownCapture, true);
    });
  });

  const handleClose = () => {
    if (suppressEscapeClose) {
      return;
    }
    props.onOpenChange(false);
  };

  const ExpandLink: ShellLink = (linkProps) => (
    <AppLink
      {...linkProps}
      class={cn(linkProps.class, "max-md:size-11")}
      onClick={(event) => {
        const isPlainPrimaryClick =
          !event.defaultPrevented &&
          event.button === 0 &&
          !event.metaKey &&
          !event.ctrlKey &&
          !event.shiftKey &&
          !event.altKey;
        if (isPlainPrimaryClick && props.onExpandToFullPage) {
          props.onExpandToFullPage();
        }
        linkProps.onClick?.(event);
      }}
    />
  );

  const sidebarTitle = () => (props.card ? "Ask AI Tutor" : "Voka AI Chat");

  // Stable getter-backed composer object so 60fps voice level updates do not re-trigger
  // unrelated ChatComposer effects (such as textarea autosize reflows).
  const composerProps = {
    get value() {
      return props.draft;
    },
    get onInput() {
      return props.onDraftChange;
    },
    get voice() {
      return props.voice;
    },
    get placeholder() {
      return props.card ? `Ask about ${props.card.term}...` : "Ask Voka AI anything...";
    },
    class: "voka-tutor-composer",
  };

  return (
    <ChatSidebar
      open={props.open}
      mode="overlay"
      onClose={handleClose}
      title={sidebarTitle()}
      expandHref="/chat"
      link={ExpandLink}
      storageKey="voka-tutor-width"
      defaultWidth={420}
      minWidth={340}
      maxWidth={760}
      onNewChat={props.onNewChat}
      class="voka-tutor-sidebar"
    >
      <ChatPanel
        variant="drawer"
        chat={props.chat}
        class="voka-tutor-panel min-w-0"
        onSend={(text, attachments) => {
          props.onDraftChange("");
          return props.chat.send(text, attachments);
        }}
        notice={
          <Show when={props.card}>
            {(card) => (
              <div
                data-testid="ai-tutor-card-context"
                class="shrink-0 border-b border-border/80 bg-muted/35 px-3.5 py-2.5"
              >
                <div class="flex min-w-0 flex-wrap items-center gap-1.5">
                  <Badge variant="secondary" class="max-w-full gap-1.5 text-[11px]">
                    <span
                      class="size-2 shrink-0 rounded-full"
                      style={{
                        "background-color": getDomainAccentColor(card().domainColor ?? ""),
                      }}
                      aria-hidden="true"
                    />
                    <span class="truncate">{shortenDomainName(card().domainName)}</span>
                  </Badge>
                  <span class="min-w-0 truncate text-sm font-semibold text-foreground">
                    {card().term}
                  </span>
                </div>
                <p class="mt-1 line-clamp-2 text-xs leading-relaxed text-muted-foreground">
                  {card().shortDefinition}
                </p>
              </div>
            )}
          </Show>
        }
        emptyState={
          <Show
            when={props.card}
            fallback={
              <div class="flex flex-col items-center gap-2 text-center">
                <span class="grid size-9 place-items-center rounded-xl bg-primary/15 text-primary">
                  <IconMessage size={18} />
                </span>
                <p class="max-w-xs text-xs leading-relaxed text-muted-foreground">
                  Ask Voka AI to explain a concept, compare adjacent terms, or test your recall.
                </p>
              </div>
            }
          >
            {(card) => (
              <div class="flex flex-col items-center gap-2 text-center">
                <span class="grid size-9 place-items-center rounded-xl bg-primary/15 text-primary">
                  <IconSparkles size={18} />
                </span>
                <p class="max-w-xs text-xs leading-relaxed text-muted-foreground">
                  Ask a follow-up about{" "}
                  <span class="font-medium text-foreground">{card().term}</span> or tap a quick
                  starter below.
                </p>
              </div>
            )}
          </Show>
        }
        suggestions={
          props.card ? [...CARD_STARTER_PROMPTS] : [...GENERAL_CHAT_STARTER_PROMPTS]
        }
        composer={composerProps}
      />
    </ChatSidebar>
  );
}
