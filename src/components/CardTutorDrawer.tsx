import { createEffect, createSignal, For, onCleanup, Show, type JSX } from "solid-js";
import {
  initialChatState,
  messageText,
  reduceChat,
  sseTransport,
  streamChat,
  type ChatState,
  type UiMessage,
} from "@pelen/kit/chat";
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  cn,
  IconAlert,
  IconRefresh,
  IconSend,
  IconSparkles,
  IconX,
  Markdown,
  Sheet,
  SheetContent,
  SheetTitle,
  Spinner,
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

function nextClientMessageId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `msg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function CardTutorDrawer(props: CardTutorDrawerProps): JSX.Element {
  const [chatState, setChatState] = createSignal<ChatState>(initialChatState());
  const [draft, setDraft] = createSignal("");

  let messagesEl: HTMLDivElement | undefined;
  let inputEl: HTMLTextAreaElement | undefined;
  let activeAbort: AbortController | null = null;
  let boundCardId: number | null = null;
  let turnEpoch = 0;

  const scrollToBottom = () => {
    if (messagesEl) {
      messagesEl.scrollTop = messagesEl.scrollHeight;
    }
  };

  const abortInFlight = () => {
    if (activeAbort) {
      activeAbort.abort();
      activeAbort = null;
    }
  };

  // Reset conversation whenever the active card changes so context never bleeds across cards.
  createEffect(() => {
    const nextId = props.card?.id ?? null;
    if (nextId !== boundCardId) {
      turnEpoch += 1;
      abortInFlight();
      boundCardId = nextId;
      setChatState(initialChatState());
      setDraft("");
    }
  });

  onCleanup(() => {
    turnEpoch += 1;
    abortInFlight();
  });

  const isStreaming = () => chatState().status === "streaming";

  const handleReset = () => {
    turnEpoch += 1;
    abortInFlight();
    setChatState(initialChatState());
    setDraft("");
  };

  const sendPrompt = async (rawText: string, refocusComposer = false) => {
    const card = props.card;
    const text = rawText.trim();
    if (!card || !text || isStreaming()) return;

    const cardIdForTurn = card.id;
    turnEpoch += 1;
    const epochForTurn = turnEpoch;
    abortInFlight();

    const controller = new AbortController();
    activeAbort = controller;

    const clientMessageId = nextClientMessageId();
    const previousSessionId = chatState().sessionId;

    setChatState((prev) =>
      reduceChat(prev, {
        type: "user_message",
        id: clientMessageId,
        content: text,
      }),
    );
    setDraft("");
    if (refocusComposer) {
      inputEl?.focus({ preventScroll: true });
    }
    queueMicrotask(scrollToBottom);

    const transport = sseTransport({
      url: `/api/tutor/chat?cardId=${encodeURIComponent(String(cardIdForTurn))}`,
    });

    try {
      for await (const event of streamChat(
        {
          ...(previousSessionId ? { sessionId: previousSessionId } : {}),
          message: { content: text },
          clientMessageId,
        },
        { transport, signal: controller.signal },
      )) {
        if (turnEpoch !== epochForTurn || boundCardId !== cardIdForTurn) break;
        setChatState((prev) => reduceChat(prev, event));
        queueMicrotask(scrollToBottom);
      }
    } finally {
      if (activeAbort === controller) {
        activeAbort = null;
      }
    }
  };

  const handleSubmit = (event: SubmitEvent) => {
    event.preventDefault();
    void sendPrompt(draft(), true);
  };

  const handleComposerKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      void sendPrompt(draft(), true);
    }
  };

  const renderMessageBubble = (msg: UiMessage) => {
    const text = () => messageText(msg);

    if (msg.role === "user") {
      return (
        <div class="flex justify-end">
          <div class="max-w-[85%] rounded-2xl rounded-br-sm bg-primary px-3.5 py-2.5 text-sm leading-relaxed text-primary-foreground break-words">
            {text()}
          </div>
        </div>
      );
    }

    return (
      <div class="flex flex-col items-start gap-1.5">
        <div class="w-full min-w-0 max-w-full overflow-x-hidden rounded-2xl rounded-bl-sm border border-border bg-card px-3.5 py-2.5 text-sm text-foreground shadow-xs">
          <Show
            when={text().trim().length > 0}
            fallback={
              <Show when={msg.status === "streaming"}>
                <div class="flex items-center gap-2 py-0.5 text-xs text-muted-foreground">
                  <Spinner size={14} label="" />
                  <span>Thinking...</span>
                </div>
              </Show>
            }
          >
            <div class="min-w-0 break-words">
              <Markdown text={text()} size="sm" stripThinking />
            </div>
          </Show>

          <Show when={msg.status === "error" && msg.error}>
            {(err) => (
              <Alert variant="destructive" class="mt-2">
                <IconAlert size={14} />
                <AlertDescription class="text-xs">{err().message}</AlertDescription>
              </Alert>
            )}
          </Show>

          <Show when={msg.status === "aborted"}>
            <p class="mt-1.5 text-[11px] text-muted-foreground">Response stopped.</p>
          </Show>
        </div>

        <Show when={msg.status === "done" ? msg.route : undefined}>
          {(route) => (
            <span class="px-1 font-mono text-[10px] text-muted-foreground">
              {route().provider} / {route().model}
            </span>
          )}
        </Show>
      </div>
    );
  };

  return (
    <Sheet open={props.open} onOpenChange={props.onOpenChange}>
      <SheetContent
        side="right"
        data-testid="ai-tutor-drawer"
        class="flex h-full w-full max-w-[100vw] flex-col overflow-hidden p-0 sm:w-[min(94vw,28rem)]"
      >
        <Show when={props.card}>
          {(card) => (
            <div class="flex min-h-0 flex-1 flex-col overflow-hidden">
              {/* Header + Active Card Context Badge */}
              <div class="shrink-0 border-b border-border bg-card/80 px-4 pt-4 pr-12 pb-3">
                <div class="flex items-center justify-between gap-2">
                  <div class="flex min-w-0 items-center gap-2">
                    <span class="grid size-7 shrink-0 place-items-center rounded-lg bg-primary/15 text-primary">
                      <IconSparkles size={15} />
                    </span>
                    <SheetTitle class="truncate text-base font-semibold tracking-tight">
                      Ask AI Tutor
                    </SheetTitle>
                  </div>

                  <Show when={chatState().messages.length > 0}>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      touchTarget="compact"
                      onClick={handleReset}
                      class="shrink-0 gap-1 text-xs text-muted-foreground"
                    >
                      <IconRefresh size={13} />
                      <span>New chat</span>
                    </Button>
                  </Show>
                </div>

                {/* Compact Card Context Header */}
                <div
                  data-testid="ai-tutor-card-context"
                  class="mt-2.5 flex min-w-0 flex-col gap-1 rounded-xl border border-border/80 bg-muted/40 px-3 py-2"
                >
                  <div class="flex flex-wrap items-center gap-1.5">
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
                  <p class="line-clamp-2 text-xs leading-relaxed text-muted-foreground">
                    {card().shortDefinition}
                  </p>
                </div>
              </div>

              {/* Scrollable Messages & Starter Prompts */}
              <div
                ref={(el) => {
                  messagesEl = el;
                }}
                role="log"
                aria-live="polite"
                aria-relevant="additions text"
                data-testid="ai-tutor-messages"
                class="min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-4 py-4"
              >
                <Show
                  when={chatState().messages.length > 0}
                  fallback={
                    <div class="flex flex-col gap-3">
                      <p class="text-xs leading-relaxed text-muted-foreground">
                        Ask a follow-up about{" "}
                        <span class="font-medium text-foreground">{card().term}</span> or tap a
                        quick starter:
                      </p>

                      <div class="flex flex-col gap-2">
                        <For each={STARTER_PROMPTS}>
                          {(promptText) => (
                            <button
                              type="button"
                              disabled={isStreaming()}
                              onClick={() => void sendPrompt(promptText)}
                              class="flex min-h-[44px] w-full items-center justify-between gap-2 rounded-xl border border-border bg-card px-3.5 py-2.5 text-left text-sm font-medium text-foreground transition-colors hover:border-primary/45 hover:bg-accent/50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:opacity-50"
                            >
                              <span class="min-w-0 flex-1">{promptText}</span>
                              <IconSparkles size={14} class="shrink-0 text-primary" />
                            </button>
                          )}
                        </For>
                      </div>
                    </div>
                  }
                >
                  <div class="flex flex-col gap-3">
                    <For each={chatState().messages}>
                      {(msg) => renderMessageBubble(msg)}
                    </For>
                  </div>
                </Show>
              </div>

              {/* Mobile-Friendly Composer (16px font on mobile prevents iOS Safari zoom) */}
              <form
                onSubmit={handleSubmit}
                class="pb-safe shrink-0 border-t border-border bg-card/95 px-3 pt-2.5 sm:px-4 sm:py-3"
              >
                <div class="flex items-end gap-2">
                  <textarea
                    ref={(el) => {
                      inputEl = el;
                    }}
                    data-testid="ai-tutor-input"
                    aria-label={`Ask AI about ${card().term}`}
                    placeholder={`Ask about ${card().term}...`}
                    rows={1}
                    value={draft()}
                    onInput={(e) => setDraft(e.currentTarget.value)}
                    onKeyDown={handleComposerKeyDown}
                    class={cn(
                      "min-h-[44px] max-h-28 w-full min-w-0 flex-1 resize-none rounded-xl border border-input bg-background px-3 py-2.5 text-base leading-snug text-foreground placeholder:text-muted-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring sm:text-sm",
                    )}
                  />

                  <Button
                    type={isStreaming() ? "button" : "submit"}
                    data-testid="ai-tutor-send"
                    variant={isStreaming() ? "outline" : "default"}
                    size="sm"
                    disabled={!isStreaming() && draft().trim().length === 0}
                    onClick={isStreaming() ? abortInFlight : undefined}
                    aria-label={isStreaming() ? "Stop response" : "Send message"}
                    class="min-h-[44px] min-w-[44px] shrink-0 px-3"
                  >
                    <Show when={!isStreaming()} fallback={<IconX size={16} />}>
                      <IconSend size={16} />
                    </Show>
                  </Button>
                </div>
              </form>
            </div>
          )}
        </Show>
      </SheetContent>
    </Sheet>
  );
}
