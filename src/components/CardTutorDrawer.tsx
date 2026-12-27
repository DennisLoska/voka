import { createEffect, createSignal, onCleanup, Show, type JSX } from "solid-js";
import { scriptedReply, scriptedTransport, sseTransport } from "@pelen/kit/chat";
import {
  Badge,
  ChatPanel,
  ChatSidebar,
  createPelenChat,
  IconSparkles,
} from "@pelen/kit/ui";
import type { DiagramType } from "../lib/api.ts";
import { getDomainAccentColor, shortenDomainName } from "../lib/domain-style.tsx";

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
}

const STARTER_PROMPTS = [
  "Explain with an analogy",
  "Contrast with related concepts",
  "Give me a quick scenario",
] as const;

export function CardTutorDrawer(props: CardTutorDrawerProps): JSX.Element {
  const [draft, setDraft] = createSignal("");

  const chat = createPelenChat({
    get transport() {
      const card = props.card;
      if (!card) {
        return scriptedTransport({
          script: scriptedReply("Select a flashcard first to start a tutor session."),
        });
      }
      return sseTransport({
        url: `/api/tutor/chat?cardId=${encodeURIComponent(String(card.id))}`,
      });
    },
  });

  let boundCardId: number | null = null;
  let suppressEscapeClose = false;

  // Reset conversation and composer draft whenever the active card changes so context never bleeds across cards.
  createEffect(() => {
    const nextId = props.card?.id ?? null;
    if (nextId !== boundCardId) {
      boundCardId = nextId;
      setDraft("");
      chat.reset();
    }
  });

  // Ensure Escape only dismisses the topmost modal/menu overlay when one is open above the non-modal ChatSidebar.
  createEffect(() => {
    if (!props.open || !props.card || typeof document === "undefined") {
      suppressEscapeClose = false;
      return;
    }
    const onKeyDownCapture = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      const hasTopmostOverlay = Boolean(
        document.querySelector('[role="dialog"], [role="menu"], [role="listbox"]'),
      );
      if (hasTopmostOverlay) {
        suppressEscapeClose = true;
        queueMicrotask(() => {
          suppressEscapeClose = false;
        });
      }
    };
    document.addEventListener("keydown", onKeyDownCapture, true);
    onCleanup(() => {
      suppressEscapeClose = false;
      document.removeEventListener("keydown", onKeyDownCapture, true);
    });
  });

  const handleClose = () => {
    if (suppressEscapeClose) {
      suppressEscapeClose = false;
      return;
    }
    props.onOpenChange(false);
  };

  const handleNewChat = () => {
    setDraft("");
    chat.reset();
  };

  return (
    <ChatSidebar
      open={props.open && Boolean(props.card)}
      mode="overlay"
      onClose={handleClose}
      title="Ask AI Tutor"
      storageKey="voka-tutor-width"
      defaultWidth={420}
      minWidth={340}
      maxWidth={760}
      onNewChat={handleNewChat}
      class="voka-tutor-sidebar"
    >
      <Show when={props.card}>
        {(card) => (
          <ChatPanel
            variant="drawer"
            chat={chat}
            class="voka-tutor-panel min-w-0"
            onSend={(text, attachments) => {
              setDraft("");
              return chat.send(text, attachments);
            }}
            notice={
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
            }
            emptyState={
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
            }
            suggestions={[...STARTER_PROMPTS]}
            composer={{
              value: draft(),
              onInput: setDraft,
              placeholder: `Ask about ${card().term}...`,
              disabled: !props.card,
              class: "voka-tutor-composer",
            }}
          />
        )}
      </Show>
    </ChatSidebar>
  );
}
