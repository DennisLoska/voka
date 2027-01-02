import {
  createEffect,
  createMemo,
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
  type ComposerVoice,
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
import {
  CHAT_SIDEBAR_DEFAULT_WIDTH,
  clampChatSidebarWidth,
  readStoredChatSidebarWidth,
  resolveChatSidebarBounds,
  stepChatSidebarWidth,
  writeStoredChatSidebarWidth,
} from "../lib/chat-sidebar-width.ts";
import { getDomainAccentColor, shortenDomainName } from "../lib/domain-style.tsx";

export interface ChatViewProps {
  chat: PelenChat;
  generalChat: PelenChat;
  draft: string;
  onDraftChange: (value: string) => void;
  voice?: ComposerVoice;
  onCancelVoice?: () => void;
  attachedCard: TutorCardContext | null;
  onClearAttachedCard: () => void;
  onClearGeneralDraft?: () => void;
  deletingSessionIds?: Set<string>;
  onNewChat: () => void;
  focusComposerToken?: number;
  onConsumeFocusToken?: () => void;
}

export function ChatView(props: ChatViewProps): JSX.Element {
  const initialViewportWidth = typeof window !== "undefined" ? window.innerWidth : undefined;
  const [viewportWidth, setViewportWidth] = createSignal<number | undefined>(initialViewportWidth);
  const [sidebarWidth, setSidebarWidth] = createSignal<number>(readStoredChatSidebarWidth());
  const [isResizing, setIsResizing] = createSignal(false);

  const [sessions, setSessions] = createSignal<ChatSessionSummary[]>([]);
  const [loadingSessions, setLoadingSessions] = createSignal(true);
  const [switchingSession, setSwitchingSession] = createSignal(false);
  const [sessionsCollapsed, setSessionsCollapsed] = createSignal(false);
  const [mobileSessionsOpen, setMobileSessionsOpen] = createSignal(false);

  const sidebarBounds = createMemo(() => resolveChatSidebarBounds(viewportWidth()));
  const effectiveSidebarWidth = createMemo(() =>
    clampChatSidebarWidth(sidebarWidth(), viewportWidth()),
  );

  let rootEl: HTMLDivElement | undefined;
  let sessionsAbort: AbortController | null = null;
  let loadSessionAbort: AbortController | null = null;
  let loadingTargetId: string | null = null;
  let stopResizeDrag: (() => void) | null = null;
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
    if (typeof window !== "undefined") {
      const onResize = () => {
        setViewportWidth(window.innerWidth);
        if (window.innerWidth < 768) {
          stopResizeDrag?.();
        }
      };
      window.addEventListener("resize", onResize);
      onCleanup(() => window.removeEventListener("resize", onResize));
    }
  });

  onCleanup(() => {
    stopResizeDrag?.();
    sessionsAbort?.abort();
    cancelPendingSessionLoad();
  });

  const handleCollapsedChange = (collapsed: boolean) => {
    if (collapsed) {
      stopResizeDrag?.();
    }
    setSessionsCollapsed(collapsed);
  };

  const handleResizePointerDown = (e: PointerEvent & { currentTarget: HTMLDivElement }) => {
    if (e.button !== 0 || stopResizeDrag !== null || typeof window === "undefined") {
      return;
    }
    e.preventDefault();
    const handle = e.currentTarget;
    handle.focus({ preventScroll: true });
    const activePointerId = e.pointerId;
    const startX = e.clientX;
    const preDragPreferredWidth = sidebarWidth();
    const startWidth = effectiveSidebarWidth();
    let latestWidth = startWidth;

    setIsResizing(true);
    document.documentElement.dataset.vokaSidebarResizing = "true";
    try {
      handle.setPointerCapture?.(activePointerId);
    } catch {
      // Synthetic pointer events may not support capture.
    }

    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== activePointerId) return;
      if (ev.pointerType === "mouse" && (ev.buttons & 1) === 0) {
        endDrag(true);
        return;
      }
      if (!Number.isFinite(ev.clientX)) return;
      const delta = ev.clientX - startX;
      const nextWidth = clampChatSidebarWidth(startWidth + delta, viewportWidth());
      if (nextWidth === latestWidth) return;
      latestWidth = nextWidth;
      setSidebarWidth(nextWidth);
    };

    const endDrag = (persist: boolean) => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("blur", onBlur);
      handle.removeEventListener("lostpointercapture", onLostCapture);
      delete document.documentElement.dataset.vokaSidebarResizing;
      setIsResizing(false);
      try {
        if (handle.hasPointerCapture?.(activePointerId)) {
          handle.releasePointerCapture(activePointerId);
        }
      } catch {
        // Ignore release failures on detached elements.
      }
      stopResizeDrag = null;
      if (persist && latestWidth !== startWidth) {
        const saved = writeStoredChatSidebarWidth(latestWidth, undefined, viewportWidth());
        setSidebarWidth(saved);
      } else {
        setSidebarWidth(preDragPreferredWidth);
      }
    };

    const onUp = (ev: PointerEvent) => {
      if (ev.pointerId !== activePointerId) return;
      endDrag(true);
    };

    const onCancel = (ev: PointerEvent) => {
      if (ev.pointerId !== activePointerId) return;
      endDrag(false);
    };

    const onBlur = () => {
      endDrag(false);
    };

    const onLostCapture = (ev: PointerEvent) => {
      if (ev.pointerId !== activePointerId) return;
      endDrag(false);
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("blur", onBlur);
    handle.addEventListener("lostpointercapture", onLostCapture);
    stopResizeDrag = () => endDrag(false);
  };

  const handleResizeReset = () => {
    stopResizeDrag?.();
    const reset = writeStoredChatSidebarWidth(
      CHAT_SIDEBAR_DEFAULT_WIDTH,
      undefined,
      viewportWidth(),
    );
    setSidebarWidth(reset);
  };

  const handleResizeKeyDown = (e: KeyboardEvent) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const current = effectiveSidebarWidth();
    const next = stepChatSidebarWidth(current, e.key, e.shiftKey, viewportWidth());
    if (next === null) return;
    e.preventDefault();
    if (stopResizeDrag !== null || next === current) return;
    const saved = writeStoredChatSidebarWidth(next, undefined, viewportWidth());
    setSidebarWidth(saved);
  };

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
    props.onCancelVoice?.();
    props.onNewChat();
    setMobileSessionsOpen(false);
  };

  const handleSelectSession = async (id: string) => {
    if (deletingIds().has(id)) return;

    // Selecting the already-active general session should not reload or wipe drafts/in-flight streams,
    // even when switching back from an expanded card tutor.
    if (props.generalChat.sessionId() === id) {
      cancelPendingSessionLoad();
      props.onCancelVoice?.();
      props.onClearAttachedCard();
      setMobileSessionsOpen(false);
      return;
    }

    cancelPendingSessionLoad();
    props.onCancelVoice?.();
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
        if (!props.attachedCard) {
          props.onCancelVoice?.();
        }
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
        if (!props.attachedCard) {
          props.onCancelVoice?.();
        }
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
    get disabled() {
      return switchingSession();
    },
    get placeholder() {
      return switchingSession()
        ? "Loading conversation..."
        : props.attachedCard
          ? `Ask about ${props.attachedCard.term}...`
          : "Ask Voka AI anything...";
    },
    class: "voka-chat-composer",
  };

  return (
    <div
      ref={(el) => {
        rootEl = el;
      }}
      data-testid="chat-page-view"
      class="flex min-h-0 flex-1 overflow-hidden bg-background"
    >
      {/* Desktop Collapsible & Resizable Session Rail */}
      <aside
        id="voka-chat-history-sidebar"
        aria-label="Recent chats"
        style={sessionsCollapsed() ? undefined : { width: `${effectiveSidebarWidth()}px` }}
        class={cn(
          // The bottom padding keeps the floating VAD button off the session list.
          "relative hidden min-h-0 shrink-0 border-r border-border bg-card/40 pb-20 md:flex",
          sessionsCollapsed() && "w-12",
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
          onCollapsedChange={handleCollapsedChange}
          loading={loadingSessions()}
          class={cn(
            "voka-chat-sessions",
            sessionsCollapsed() ? "w-full border-r-0" : "h-full min-w-0 flex-1",
          )}
        />

        <Show when={!sessionsCollapsed()}>
          <div
            role="separator"
            data-testid="chat-sidebar-resize-handle"
            data-resizing={isResizing() ? "true" : "false"}
            aria-label="Resize chat history sidebar"
            aria-orientation="vertical"
            aria-controls="voka-chat-history-sidebar"
            aria-valuemin={sidebarBounds().min}
            aria-valuemax={sidebarBounds().max}
            aria-valuenow={effectiveSidebarWidth()}
            tabIndex={0}
            title="Drag to resize, double-click to reset"
            onPointerDown={handleResizePointerDown}
            onKeyDown={handleResizeKeyDown}
            onDblClick={handleResizeReset}
            class="group absolute inset-y-0 right-0 z-20 hidden w-3 translate-x-1/2 cursor-col-resize touch-none select-none items-center justify-center focus-visible:outline-none md:flex"
          >
            <span
              aria-hidden="true"
              class={cn(
                "pointer-events-none h-full w-0.5 transition-colors",
                isResizing()
                  ? "bg-primary"
                  : "bg-transparent group-hover:bg-primary/50 group-focus-visible:bg-primary",
              )}
            />
            <span
              aria-hidden="true"
              class={cn(
                "pointer-events-none absolute h-8 w-1 rounded-full transition-all",
                isResizing()
                  ? "bg-primary opacity-100"
                  : "bg-border opacity-0 group-hover:bg-primary/75 group-hover:opacity-100 group-focus-visible:bg-primary group-focus-visible:opacity-100",
              )}
            />
          </div>
        </Show>
      </aside>

      {/* Main Centered Full-Page Chat Column (headerless, dividerless) */}
      <div class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {/* Compact floating-style mobile triggers (no inner header title or horizontal divider) */}
        <div
          data-testid="chat-mobile-actions"
          class="flex shrink-0 items-center justify-between gap-2 px-3 pt-2 pb-1 md:hidden"
        >
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-label="Open recent chats"
            onClick={() => setMobileSessionsOpen(true)}
            class="min-h-[44px] min-w-[44px] gap-1.5 rounded-full border-border/80 bg-card/90 px-3 shadow-xs backdrop-blur-sm"
          >
            <IconPanelLeftOpen size={16} />
            <span class="text-xs font-medium">Chats</span>
            <Show when={sessions().length > 0}>
              <Badge variant="secondary" class="px-1.5 py-0 text-[10px] tabular-nums">
                {sessions().length}
              </Badge>
            </Show>
          </Button>

          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-label="New chat"
            onClick={handleNewChat}
            class="min-h-[44px] min-w-[44px] rounded-full border-border/80 bg-card/90 px-3 shadow-xs backdrop-blur-sm"
          >
            <IconPlus size={16} />
            <span class="sr-only">New chat</span>
          </Button>
        </div>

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
          notice={
            <Show when={props.attachedCard}>
              {(card) => (
                <div
                  data-testid="ai-tutor-card-context"
                  class="mx-3 mt-2.5 shrink-0 rounded-xl border border-border/80 bg-muted/40 px-3.5 py-2.5 sm:mx-4"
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
                      class="min-h-[44px] min-w-[44px] shrink-0 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground md:h-7 md:min-h-0 md:min-w-0"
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
          composer={composerProps}
        />
      </div>

      {/* Mobile Recent Sessions Drawer (dedicated h-14 header clears the 44px mobile Sheet close button) */}
      <Sheet open={mobileSessionsOpen()} onOpenChange={setMobileSessionsOpen}>
        <SheetContent side="left" class="flex w-[min(86vw,20rem)] flex-col gap-0 overflow-hidden p-0">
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
