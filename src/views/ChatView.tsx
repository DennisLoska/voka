import {
  createEffect,
  createSignal,
  onCleanup,
  onMount,
  Show,
  type JSX,
} from "solid-js";
import type { ChatSessionSummary } from "@pelen/kit/chat";
import {
  Badge,
  Button,
  ChatPanel,
  ChatSessionList,
  cn,
  IconMessage,
  IconPanelLeftOpen,
  IconPlus,
  IconSparkles,
  IconX,
  Sheet,
  SheetContent,
  SheetTitle,
  toast,
  type PelenChat,
} from "@pelen/kit/ui";
import {
  CARD_STARTER_PROMPTS,
  GENERAL_CHAT_STARTER_PROMPTS,
  type TutorCardContext,
} from "../components/CardTutorDrawer.tsx";
import {
  deleteChatSession,
  getChatSession,
  listChatSessions,
  renameChatSession,
} from "../lib/chat-sessions.ts";
import { getDomainAccentColor, shortenDomainName } from "../lib/domain-style.tsx";

export interface ChatViewProps {
  chat: PelenChat;
  generalChat: PelenChat;
  draft: string;
  onDraftChange: (value: string) => void;
  attachedCard: TutorCardContext | null;
  onClearAttachedCard: () => void;
  onClearGeneralDraft?: () => void;
  deletingSessionIds?: Set<string>;
  onNewChat: () => void;
  focusComposerToken?: number;
  onConsumeFocusToken?: () => void;
}

export function ChatView(props: ChatViewProps): JSX.Element {
  const [sessions, setSessions] = createSignal<ChatSessionSummary[]>([]);
  const [loadingSessions, setLoadingSessions] = createSignal(true);
  const [switchingSession, setSwitchingSession] = createSignal(false);
  const [sessionsCollapsed, setSessionsCollapsed] = createSignal(false);
  const [mobileSessionsOpen, setMobileSessionsOpen] = createSignal(false);

  let rootEl: HTMLDivElement | undefined;
  let sessionsAbort: AbortController | null = null;
  let loadSessionAbort: AbortController | null = null;
  let loadingTargetId: string | null = null;
  const localDeletingIds = new Set<string>();
  const deletingIds = () => props.deletingSessionIds ?? localDeletingIds;
  let wasStreaming = false;
  let lastSessionId: string | undefined;

  const cancelPendingSessionLoad = () => {
    loadSessionAbort?.abort();
    loadSessionAbort = null;
    loadingTargetId = null;
    setSwitchingSession(false);
  };

  const refreshSessions = async () => {
    sessionsAbort?.abort();
    const controller = new AbortController();
    sessionsAbort = controller;

    try {
      const list = await listChatSessions("/api", controller.signal);
      if (!controller.signal.aborted) {
        setSessions(list);
      }
    } catch {
      // Non-blocking session list fetch.
    } finally {
      if (!controller.signal.aborted) {
        setLoadingSessions(false);
      }
    }
  };

  onMount(() => {
    void refreshSessions();
  });

  onCleanup(() => {
    sessionsAbort?.abort();
    cancelPendingSessionLoad();
  });

  // Focus composer explicitly when arriving via expandHref="/chat", then consume the token.
  createEffect(() => {
    const token = props.focusComposerToken ?? 0;
    if (token > 0) {
      props.onConsumeFocusToken?.();
      queueMicrotask(() => {
        const composer = rootEl?.querySelector<HTMLTextAreaElement>(
          ".voka-chat-composer textarea",
        );
        composer?.focus();
      });
    }
  });

  // Refresh session summaries when the general chat starts or finishes streaming.
  createEffect(() => {
    const sid = props.generalChat.sessionId();
    const status = props.generalChat.status();
    if (sid && sid !== lastSessionId) {
      lastSessionId = sid;
      void refreshSessions();
    }
    if (status === "streaming") {
      wasStreaming = true;
      return;
    }
    if (wasStreaming) {
      wasStreaming = false;
      void refreshSessions();
    }
  });

  const handleNewChat = () => {
    cancelPendingSessionLoad();
    props.onNewChat();
    setMobileSessionsOpen(false);
  };

  const handleSelectSession = async (id: string) => {
    if (deletingIds().has(id)) return;

    // Selecting the already-active general session should not reload or wipe drafts/in-flight streams,
    // even when switching back from an expanded card tutor.
    if (props.generalChat.sessionId() === id) {
      cancelPendingSessionLoad();
      props.onClearAttachedCard();
      setMobileSessionsOpen(false);
      return;
    }

    cancelPendingSessionLoad();
    const controller = new AbortController();
    loadSessionAbort = controller;
    loadingTargetId = id;
    setSwitchingSession(true);

    try {
      const loaded = await getChatSession(id, "/api", controller.signal);
      if (controller.signal.aborted || deletingIds().has(id)) return;
      props.onClearAttachedCard();
      props.onClearGeneralDraft?.();
      props.generalChat.loadSession(loaded.id, loaded.messages);
      lastSessionId = loaded.id;
      setMobileSessionsOpen(false);
    } catch (err) {
      if (controller.signal.aborted) return;
      toast({
        title: "Could not open chat",
        description: err instanceof Error ? err.message : "Please try again.",
        variant: "destructive",
      });
    } finally {
      if (loadSessionAbort === controller) {
        loadSessionAbort = null;
        loadingTargetId = null;
        setSwitchingSession(false);
      }
    }
  };

  const handleRenameSession = async (id: string, title: string) => {
    await renameChatSession(id, title, "/api");
    sessionsAbort?.abort();
    setSessions((prev) =>
      prev.map((session) => (session.id === id ? { ...session, title } : session)),
    );
    void refreshSessions();
  };

  const handleDeleteSession = async (id: string) => {
    const activeDeleting = deletingIds();
    activeDeleting.add(id);
    if (loadingTargetId === id) {
      cancelPendingSessionLoad();
    }
    try {
      await deleteChatSession(id, "/api");
      sessionsAbort?.abort();
      if (loadingTargetId === id) {
        cancelPendingSessionLoad();
      }
      if (props.generalChat.sessionId() === id) {
        props.onClearGeneralDraft?.();
        props.generalChat.reset();
        lastSessionId = undefined;
      }
      setSessions((prev) => prev.filter((session) => session.id !== id));
      void refreshSessions();
    } catch (err) {
      toast({
        title: "Could not delete chat",
        description: err instanceof Error ? err.message : "Please try again.",
        variant: "destructive",
      });
    } finally {
      activeDeleting.delete(id);
    }
  };

  const handleBulkDeleteSessions = async (ids: string[]) => {
    const activeDeleting = deletingIds();
    for (const id of ids) {
      activeDeleting.add(id);
    }
    if (loadingTargetId && ids.includes(loadingTargetId)) {
      cancelPendingSessionLoad();
    }
    try {
      const results = await Promise.allSettled(
        ids.map(async (id) => {
          await deleteChatSession(id, "/api");
          return id;
        }),
      );
      const deletedIds = new Set<string>();
      let failed = 0;
      for (const result of results) {
        if (result.status === "fulfilled") {
          deletedIds.add(result.value);
        } else {
          failed += 1;
        }
      }
      if (deletedIds.size > 0) {
        sessionsAbort?.abort();
      }
      if (loadingTargetId && deletedIds.has(loadingTargetId)) {
        cancelPendingSessionLoad();
      }
      const currentSid = props.generalChat.sessionId();
      if (currentSid && deletedIds.has(currentSid)) {
        props.onClearGeneralDraft?.();
        props.generalChat.reset();
        lastSessionId = undefined;
      }
      if (deletedIds.size > 0) {
        setSessions((prev) => prev.filter((session) => !deletedIds.has(session.id)));
      }
      if (failed > 0) {
        toast({
          title: "Some chats could not be deleted",
          description: `${failed} of ${ids.length} deletions failed.`,
          variant: "destructive",
        });
      }
      void refreshSessions();
    } finally {
      for (const id of ids) {
        activeDeleting.delete(id);
      }
    }
  };

  // Reactive facade that delegates to the active chat controller and blocks send/retry while switching sessions.
  const panelChat: PelenChat = {
    messages: () => props.chat.messages(),
    status: () => props.chat.status(),
    statusLabel: () => props.chat.statusLabel(),
    activityLabel: () => props.chat.activityLabel?.(),
    sessionId: () => props.chat.sessionId(),
    sessionUsage: () => props.chat.sessionUsage?.(),
    send: (text, attachments) => {
      if (switchingSession()) return Promise.resolve();
      return props.chat.send(text, attachments);
    },
    stop: () => props.chat.stop(),
    retry: (messageId) => {
      if (switchingSession()) return Promise.resolve();
      return props.chat.retry(messageId);
    },
    reset: () => props.chat.reset(),
    loadSession: (id, messages) => props.chat.loadSession(id, messages),
  };

  const activeSessionId = () => (props.attachedCard ? undefined : props.generalChat.sessionId());

  return (
    <div
      ref={(el) => {
        rootEl = el;
      }}
      data-testid="chat-page-view"
      class="flex min-h-0 flex-1 overflow-hidden bg-background"
    >
      {/* Desktop Collapsible Session Rail */}
      <aside
        aria-label="Recent chats"
        class={cn(
          "hidden min-h-0 shrink-0 border-r border-border bg-card/40 md:flex",
          sessionsCollapsed() ? "w-12" : "w-64",
        )}
      >
        <ChatSessionList
          sessions={sessions()}
          activeId={activeSessionId()}
          onSelect={(id) => void handleSelectSession(id)}
          onNew={handleNewChat}
          onRename={(id, title) => handleRenameSession(id, title)}
          onDelete={(id) => void handleDeleteSession(id)}
          onBulkDelete={(ids) => void handleBulkDeleteSessions(ids)}
          confirmDelete
          collapsible
          collapsed={sessionsCollapsed()}
          onCollapsedChange={setSessionsCollapsed}
          loading={loadingSessions()}
          class={cn("voka-chat-sessions", sessionsCollapsed() ? "border-r-0" : "h-full")}
        />
      </aside>

      {/* Main Centered Full-Page Chat Column */}
      <div class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <ChatPanel
          variant="page"
          chat={panelChat}
          class="voka-chat-panel min-w-0 flex-1"
          onSend={(text, attachments) => {
            if (switchingSession()) return;
            cancelPendingSessionLoad();
            props.onDraftChange("");
            return props.chat.send(text, attachments);
          }}
          header={
            <div class="flex shrink-0 items-center justify-between gap-2 border-b border-border/80 px-3 py-2 sm:px-4">
              <div class="flex min-w-0 items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  aria-label="Open recent chats"
                  onClick={() => setMobileSessionsOpen(true)}
                  class="gap-1.5 px-2.5 md:hidden"
                >
                  <IconPanelLeftOpen size={15} />
                  <span>Chats</span>
                  <Show when={sessions().length > 0}>
                    <Badge variant="secondary" class="px-1.5 py-0 text-[10px] tabular-nums">
                      {sessions().length}
                    </Badge>
                  </Show>
                </Button>

                <div class="flex min-w-0 items-center gap-2">
                  <span class="hidden size-7 shrink-0 place-items-center rounded-lg bg-primary/15 text-primary sm:grid">
                    <Show when={props.attachedCard} fallback={<IconMessage size={15} />}>
                      <IconSparkles size={15} />
                    </Show>
                  </span>
                  <div class="min-w-0">
                    <h1 class="truncate text-sm font-semibold tracking-tight text-foreground sm:text-base">
                      {props.attachedCard ? "Card Tutor" : "Voka Chat"}
                    </h1>
                  </div>
                </div>
              </div>

              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={handleNewChat}
                class="shrink-0 gap-1.5 px-2.5 md:h-8"
              >
                <IconPlus size={14} />
                <span>New chat</span>
              </Button>
            </div>
          }
          notice={
            <Show when={props.attachedCard}>
              {(card) => (
                <div
                  data-testid="ai-tutor-card-context"
                  class="shrink-0 border-b border-border/80 bg-muted/35 px-3.5 py-2.5 sm:px-4"
                >
                  <div class="flex items-start justify-between gap-2">
                    <div class="min-w-0 flex-1">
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

                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      aria-label="Switch to general Voka chat"
                      onClick={() => {
                        cancelPendingSessionLoad();
                        props.onClearAttachedCard();
                      }}
                      class="shrink-0 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground md:h-7"
                    >
                      <IconX size={13} />
                      <span class="hidden sm:inline">General chat</span>
                    </Button>
                  </div>
                </div>
              )}
            </Show>
          }
          emptyState={
            <Show
              when={props.attachedCard}
              fallback={
                <div class="flex flex-col items-center gap-2.5 text-center">
                  <span class="grid size-11 place-items-center rounded-2xl bg-primary/15 text-primary">
                    <IconMessage size={20} />
                  </span>
                  <div class="space-y-1">
                    <h2 class="text-base font-semibold tracking-tight text-foreground">
                      Ask Voka AI
                    </h2>
                    <p class="max-w-sm text-xs leading-relaxed text-muted-foreground sm:text-sm">
                      Explore concepts, contrast adjacent terms, or drill active recall in a
                      dedicated full-screen workspace.
                    </p>
                  </div>
                </div>
              }
            >
              {(card) => (
                <div class="flex flex-col items-center gap-2.5 text-center">
                  <span class="grid size-11 place-items-center rounded-2xl bg-primary/15 text-primary">
                    <IconSparkles size={20} />
                  </span>
                  <div class="space-y-1">
                    <h2 class="text-base font-semibold tracking-tight text-foreground">
                      Studying {card().term}
                    </h2>
                    <p class="max-w-sm text-xs leading-relaxed text-muted-foreground sm:text-sm">
                      Ask a follow-up anchored to this flashcard or choose a starter prompt below.
                    </p>
                  </div>
                </div>
              )}
            </Show>
          }
          suggestions={
            props.attachedCard ? [...CARD_STARTER_PROMPTS] : [...GENERAL_CHAT_STARTER_PROMPTS]
          }
          composer={{
            value: props.draft,
            onInput: props.onDraftChange,
            disabled: switchingSession(),
            placeholder: switchingSession()
              ? "Loading conversation..."
              : props.attachedCard
                ? `Ask about ${props.attachedCard.term}...`
                : "Ask Voka AI anything...",
            class: "voka-chat-composer",
          }}
        />
      </div>

      {/* Mobile Recent Sessions Drawer (dedicated h-14 header clears the 44px mobile Sheet close button) */}
      <Sheet open={mobileSessionsOpen()} onOpenChange={setMobileSessionsOpen}>
        <SheetContent side="left" class="flex w-[min(86vw,20rem)] flex-col overflow-hidden p-0">
          <div class="flex h-14 shrink-0 items-center border-b border-border px-4 pr-14">
            <SheetTitle class="text-sm font-semibold">Recent chats</SheetTitle>
          </div>
          <ChatSessionList
            sessions={sessions()}
            activeId={activeSessionId()}
            onSelect={(id) => void handleSelectSession(id)}
            onNew={handleNewChat}
            onRename={(id, title) => handleRenameSession(id, title)}
            onDelete={(id) => void handleDeleteSession(id)}
            onBulkDelete={(ids) => void handleBulkDeleteSessions(ids)}
            confirmDelete
            loading={loadingSessions()}
            class="voka-chat-sessions min-h-0 flex-1"
          />
        </SheetContent>
      </Sheet>
    </div>
  );
}
