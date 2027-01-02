import {
  createEffect,
  createMemo,
  createSignal,
  Match,
  onCleanup,
  onMount,
  Show,
  Switch,
  untrack,
  type JSX,
} from "solid-js";
import { sseTransport, transcribeChatAudio } from "@pelen/kit/chat";
import {
  AppShell,
  Badge,
  Button,
  ChatLauncher,
  ChatSettingsProvider,
  cn,
  createLocalWebGpuEngine,
  createPelenChat,
  createVoiceController,
  createWorkerOnnxRuntime,
  EmptyState,
  FloatingVadButton,
  IconButton,
  IconMessage,
  IconMonitor,
  IconSliders,
  PelenApiProvider,
  ThemeSwitcher,
  Toaster,
  toast,
  type ComposerVoice,
  type VoiceMode,
  type VoiceRecorderState,
} from "@pelen/kit/ui";
import { CardTutorDrawer, type TutorCardContext } from "./components/CardTutorDrawer.tsx";
import { VokaLogo } from "./components/VokaBrand.tsx";
import { fetchStats } from "./lib/api.ts";
import { createVokaChatSettings } from "./lib/chat-settings.ts";
import { IconBarChart, IconBookOpen, IconFlip, IconLayers } from "./lib/domain-style.tsx";
import {
  createLocalVoiceOrtLoader,
  getInitialLocalVoiceModelId,
  reconcileAutoLocalVoiceModelId,
} from "./lib/local-voice.ts";
import { buildAppNavItems, resolveShellNavPath, titleForPath } from "./lib/navigation.ts";
import { flipDirection, toggleFlipDirection } from "./lib/preferences.ts";
import { AppLink, currentPath, navigate, useHistorySync } from "./lib/router.ts";
import {
  applyVoiceTranscriptToDraft,
  type BrowserDictationAnchor,
} from "./lib/voice-draft.ts";
import { ChatView } from "./views/ChatView.tsx";
import { GlossaryView } from "./views/GlossaryView.tsx";
import { GraphView } from "./views/GraphView.tsx";
import { ReviewView } from "./views/ReviewView.tsx";
import { SettingsView } from "./views/SettingsView.tsx";
import { StatsView } from "./views/StatsView.tsx";

function AppContent(): JSX.Element {
  useHistorySync();

  const [dueNow, setDueNow] = createSignal<number>(0);
  const [reviewDomain, setReviewDomain] = createSignal<string>("");
  const [graphFocusCardId, setGraphFocusCardId] = createSignal<number | null>(null);

  const [chatOpen, setChatOpen] = createSignal(false);
  const [generalDraft, setGeneralDraft] = createSignal("");
  const [tutorDraft, setTutorDraft] = createSignal("");
  const [reviewActiveCard, setReviewActiveCard] = createSignal<TutorCardContext | null>(null);
  const [reviewBottomBarHeight, setReviewBottomBarHeight] = createSignal<number>(0);
  const [glossaryInspectedCard, setGlossaryInspectedCard] = createSignal<TutorCardContext | null>(
    null,
  );
  const [pinnedGlossaryCard, setPinnedGlossaryCard] = createSignal<TutorCardContext | null>(null);
  const [expandedCard, setExpandedCard] = createSignal<TutorCardContext | null>(null);
  const [focusComposerToken, setFocusComposerToken] = createSignal(0);
  const deletingSessionIds = new Set<string>();
  const [isMobileViewport, setIsMobileViewport] = createSignal(
    typeof window !== "undefined" ? window.matchMedia("(max-width: 767px)").matches : false,
  );
  const [isDesktopLgViewport, setIsDesktopLgViewport] = createSignal(
    typeof window !== "undefined" ? window.matchMedia("(min-width: 1024px)").matches : false,
  );

  const isFullChatRoute = () => currentPath() === "/chat";
  const shellCurrentPath = () => resolveShellNavPath(currentPath());

  const hasDue = createMemo(() => dueNow() > 0);
  const dueBadgeMode = createMemo<"none" | "mobile" | "desktop">(() => {
    if (!hasDue()) return "none";
    return isMobileViewport() ? "mobile" : "desktop";
  });
  const reviewDueBadge = createMemo(() => {
    const mode = dueBadgeMode();
    if (mode === "none") return undefined;
    if (mode === "mobile") {
      return (
        <Badge
          variant="default"
          aria-hidden="true"
          class="h-4 min-w-4 justify-center px-1 py-0 text-[10px] leading-none tabular-nums"
        >
          {dueNow() > 99 ? "99+" : dueNow()}
        </Badge>
      );
    }
    return (
      <Badge
        variant="default"
        class="h-5 min-w-5 justify-center px-1.5 py-0 text-[11px] leading-none tabular-nums"
      >
        {dueNow()}
        <span class="sr-only"> due</span>
      </Badge>
    );
  });

  const navItems = buildAppNavItems({
    icons: {
      "/": IconLayers,
      "/glossary": IconBookOpen,
      "/chat": IconMessage,
      "/stats": IconBarChart,
      "/settings": IconSliders,
    },
    renderDueBadge: () => reviewDueBadge(),
  });

  // Active card context for the current route (null = general Voka chat).
  const activeChatCard = createMemo<TutorCardContext | null>(() => {
    const path = currentPath();
    if (path === "/chat") return expandedCard();
    if (path === "/") return reviewActiveCard();
    if (path === "/glossary" || path === "/graph") return pinnedGlossaryCard();
    return null;
  });

  // Dedicated general-chat controller shared between ChatSidebar (when no card is active)
  // and /chat so visiting Review or Glossary never wipes general chat history or unsent drafts.
  const generalChat = createPelenChat({
    transport: sseTransport({ url: "/api/chat" }),
  });

  // Dedicated card-tutor controller shared between ChatSidebar (when a card is active)
  // and /chat (when expanded from a card) so mid-stream expansion stays uninterrupted.
  const tutorChat = createPelenChat({
    get transport() {
      const card = activeChatCard();
      if (card) {
        return sseTransport({
          url: `/api/tutor/chat?cardId=${encodeURIComponent(String(card.id))}`,
        });
      }
      return sseTransport({ url: "/api/chat" });
    },
  });

  // Reset the card tutor only when its active card ID changes (never touching generalChat).
  let boundTutorCardId: number | null = null;
  createEffect(() => {
    const nextCardId = activeChatCard()?.id ?? null;
    if (nextCardId !== boundTutorCardId) {
      boundTutorCardId = nextCardId;
      setTutorDraft("");
      tutorChat.reset();
    }
  });

  const activeChat = () => (activeChatCard() ? tutorChat : generalChat);
  const activeDraft = () => (activeChatCard() ? tutorDraft() : generalDraft());
  const setActiveDraft = (value: string) => {
    if (activeChatCard()) {
      setTutorDraft(value);
    } else {
      setGeneralDraft(value);
    }
  };

  type VoiceDraftTarget = { kind: "general" } | { kind: "tutor"; cardId: number };
  let activeVoiceTarget: VoiceDraftTarget | null = null;
  let browserDictationAnchor: BrowserDictationAnchor | null = null;

  const resolveCurrentVoiceTarget = (): VoiceDraftTarget => {
    const card = untrack(activeChatCard);
    return card ? { kind: "tutor", cardId: card.id } : { kind: "general" };
  };

  const applyTranscriptToTarget = (
    text: string,
    mode: VoiceMode,
    target: VoiceDraftTarget,
  ) => {
    if (target.kind === "tutor") {
      if (untrack(activeChatCard)?.id !== target.cardId) return;
      const result = applyVoiceTranscriptToDraft({
        currentDraft: untrack(tutorDraft),
        transcript: text,
        mode,
        browserAnchor: browserDictationAnchor,
      });
      browserDictationAnchor = result.nextBrowserAnchor;
      if (result.nextDraft !== untrack(tutorDraft)) {
        setTutorDraft(result.nextDraft);
      }
      return;
    }
    const result = applyVoiceTranscriptToDraft({
      currentDraft: untrack(generalDraft),
      transcript: text,
      mode,
      browserAnchor: browserDictationAnchor,
    });
    browserDictationAnchor = result.nextBrowserAnchor;
    if (result.nextDraft !== untrack(generalDraft)) {
      setGeneralDraft(result.nextDraft);
    }
  };

  /** Hands-free speech outside a composer lands in the drawer draft, which must not stay unseen. */
  const revealDictationDraft = () => {
    if (currentPath() === "/chat" || untrack(chatOpen)) return;
    // Opening the drawer takes focus, and a dialog would cover it.
    const typing = document.activeElement?.matches("input, textarea, [contenteditable='true']");
    if (typing || document.querySelector("[role='dialog'], [role='alertdialog']")) {
      toast({ title: "Dictation added to the chat draft" });
      return;
    }
    setChatOpen(true);
  };

  const handleTranscript = (text: string, mode: VoiceMode) => {
    const target = activeVoiceTarget ?? resolveCurrentVoiceTarget();
    if (mode !== "browser") {
      activeVoiceTarget = null;
      browserDictationAnchor = null;
    }
    applyTranscriptToTarget(text, mode, target);
  };

  const initialLocalVoiceModelId = getInitialLocalVoiceModelId();
  let lastAutoLocalVoiceModelId = initialLocalVoiceModelId;
  const localVoiceEngine = createLocalWebGpuEngine({
    model: initialLocalVoiceModelId,
    loadOrt: createLocalVoiceOrtLoader({
      createWorkerRuntime: createWorkerOnnxRuntime,
    }),
  });

  onCleanup(() => {
    void localVoiceEngine.dispose();
  });

  const voice = createVoiceController({
    storageKey: "voka-voice-mode",
    transcribeAudio: async (blob, context) => {
      // Use raw audio upload mode so Bun's multipart FormData parser cannot rewrite
      // audio/webm or audio/mp4 MIME types to video/* by filename extension.
      const result = await transcribeChatAudio(blob, {
        apiBase: "/api",
        language: context.language,
        signal: context.signal,
        mode: "raw",
      });
      return {
        text: result.text,
        ...(result.language !== undefined ? { language: result.language } : {}),
      };
    },
    localEngine: localVoiceEngine,
    // The browser sends only the new words of hands-free speech, so append them like a
    // single recording instead of treating them as the whole dictation so far.
    onVadTranscript: (text) => {
      revealDictationDraft();
      handleTranscript(text, "provider");
    },
    onTranscript: (text, mode) => handleTranscript(text, mode),
    onError: (message) => {
      activeVoiceTarget = null;
      browserDictationAnchor = null;
      toast({
        title: "Voice input failed",
        description: message,
        variant: "destructive",
      });
    },
  });

  // Probe WebGPU vs WASM runtime when local mode is active, and reconcile the
  // auto-selected model between FP16 (WebGPU) and INT8 (WASM) without overriding
  // an explicit user choice.
  let localRuntimeProbeTriggered = false;
  createEffect(() => {
    if (voice.mode() === "local" && !voice.localRuntime() && !localRuntimeProbeTriggered) {
      localRuntimeProbeTriggered = true;
      void voice.refreshLocalRuntime();
    }
  });

  createEffect(() => {
    const runtime = voice.localRuntime();
    if (!runtime) return;
    const currentModelId = untrack(voice.localModelId);
    const nextModelId = reconcileAutoLocalVoiceModelId({
      currentModelId,
      lastAutoModelId: lastAutoLocalVoiceModelId,
      runtime,
    });
    if (nextModelId !== currentModelId) {
      lastAutoLocalVoiceModelId = nextModelId;
      voice.setLocalModelId(nextModelId);
    }
  });

  // Reset per-session dictation target and browser anchor whenever voice returns to idle.
  let prevVoiceState: VoiceRecorderState = "idle";
  createEffect(() => {
    const currentState = voice.state();
    if (prevVoiceState !== "idle" && currentState === "idle") {
      activeVoiceTarget = null;
      browserDictationAnchor = null;
    }
    prevVoiceState = currentState;
  });

  const cancelVoiceIfActive = () => {
    activeVoiceTarget = null;
    browserDictationAnchor = null;
    // Always call voice.cancel() inside untrack() so pending async getUserMedia/start()
    // calls abort immediately without subscribing enclosing effects to voice.state().
    untrack(() => {
      voice.cancel();
    });
  };

  const chatComposerVoice = createMemo<ComposerVoice>(() => {
    const base = voice.composerVoice();
    return {
      ...base,
      onToggle: () => {
        if (untrack(voice.state) === "idle") {
          activeVoiceTarget = resolveCurrentVoiceTarget();
          browserDictationAnchor = null;
        }
        base.onToggle();
      },
      onCancel: () => {
        activeVoiceTarget = null;
        browserDictationAnchor = null;
        base.onCancel?.();
      },
    };
  });

  // Cancel any active recording/transcription if the active chat target switches cards or modes.
  let boundVoiceCardId: number | null = null;
  createEffect(() => {
    const nextCardId = activeChatCard()?.id ?? null;
    if (nextCardId !== boundVoiceCardId) {
      boundVoiceCardId = nextCardId;
      cancelVoiceIfActive();
    }
  });

  const refreshDueCount = async () => {
    try {
      const stats = await fetchStats();
      setDueNow(stats.dueNow);
    } catch {
      // Non-blocking header badge fetch.
    }
  };

  onMount(() => {
    void refreshDueCount();
    if (typeof window !== "undefined") {
      const mobileMedia = window.matchMedia("(max-width: 767px)");
      const desktopLgMedia = window.matchMedia("(min-width: 1024px)");
      setIsMobileViewport(mobileMedia.matches);
      setIsDesktopLgViewport(desktopLgMedia.matches);
      const onMobileChange = (event: MediaQueryListEvent) => setIsMobileViewport(event.matches);
      const onDesktopLgChange = (event: MediaQueryListEvent) =>
        setIsDesktopLgViewport(event.matches);
      mobileMedia.addEventListener("change", onMobileChange);
      desktopLgMedia.addEventListener("change", onDesktopLgChange);
      onCleanup(() => {
        mobileMedia.removeEventListener("change", onMobileChange);
        desktopLgMedia.removeEventListener("change", onDesktopLgChange);
      });
    }
  });

  createEffect(() => {
    const path = currentPath();
    if (typeof document !== "undefined") {
      document.title = titleForPath(path);
    }
    if (path === "/chat") {
      setChatOpen(false);
    } else {
      if (!untrack(chatOpen)) {
        cancelVoiceIfActive();
      }
      setExpandedCard(null);
      setFocusComposerToken(0);
    }
    if (path !== "/") {
      setReviewActiveCard(null);
      setReviewBottomBarHeight(0);
    }
    if (path !== "/glossary" && path !== "/graph") {
      setGlossaryInspectedCard(null);
      setPinnedGlossaryCard(null);
    }
  });

  const hasReviewBottomBar = () => currentPath() === "/" && Boolean(reviewActiveCard());
  const reviewLauncherBottomOffset = () => {
    if (!hasReviewBottomBar() || isDesktopLgViewport()) return undefined;
    const measured = reviewBottomBarHeight();
    return measured > 0 ? `${measured + 4}px` : "5rem";
  };
  const backgroundInert = () => chatOpen() && isMobileViewport();

  const handleStudyDomain = (domainSlug: string) => {
    setReviewDomain(domainSlug);
    navigate("/");
  };

  const handleOpenGraph = (cardId?: number) => {
    setGraphFocusCardId(cardId ?? null);
    navigate("/graph");
  };

  const handleOpenGlossaryTutor = (card: TutorCardContext) => {
    setPinnedGlossaryCard(card);
    setChatOpen(true);
  };

  const handleCardUpdated = (updated: TutorCardContext) => {
    if (pinnedGlossaryCard()?.id === updated.id) {
      setPinnedGlossaryCard(updated);
    }
    if (expandedCard()?.id === updated.id) {
      setExpandedCard(updated);
    }
    if (glossaryInspectedCard()?.id === updated.id) {
      setGlossaryInspectedCard(updated);
    }
    if (reviewActiveCard()?.id === updated.id) {
      setReviewActiveCard(updated);
    }
  };

  const handleCardDeleted = (deletedId: number) => {
    if (pinnedGlossaryCard()?.id === deletedId) {
      setPinnedGlossaryCard(null);
    }
    if (expandedCard()?.id === deletedId) {
      setExpandedCard(null);
    }
    if (glossaryInspectedCard()?.id === deletedId) {
      setGlossaryInspectedCard(null);
    }
    if (reviewActiveCard()?.id === deletedId) {
      setReviewActiveCard(null);
    }
  };

  const handleDrawerOpenChange = (open: boolean) => {
    setChatOpen(open);
    if (!open) {
      cancelVoiceIfActive();
      setPinnedGlossaryCard(null);
    }
  };

  // Preserve pinnedGlossaryCard until AppLink transitions currentPath() to "/chat"
  // so activeChatCard() stays continuous across the route change without resetting tutorChat.
  const handleExpandToFullPage = () => {
    setExpandedCard(activeChatCard());
    setChatOpen(false);
    setFocusComposerToken((n) => n + 1);
  };

  const handleNewDrawerChat = () => {
    cancelVoiceIfActive();
    if (activeChatCard()) {
      setTutorDraft("");
      tutorChat.reset();
    } else {
      setGeneralDraft("");
      generalChat.reset();
    }
  };

  const handleNewFullPageChat = () => {
    cancelVoiceIfActive();
    setExpandedCard(null);
    setGeneralDraft("");
    generalChat.reset();
  };

  return (
    <>
      <div inert={backgroundInert()}>
        <AppShell
          layout="header"
          mobileNav="bottom-bar"
          navVariant="pills"
          fillViewport
          brand={
            <AppLink
              href="/"
              class="inline-flex min-h-[44px] items-center gap-2.5 rounded-lg pr-2 text-left transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            >
              <VokaLogo size={28} />
              <span class="text-base font-semibold tracking-tight text-foreground">Voka</span>
              <Show when={dueNow() > 0}>
                <Badge
                  variant="secondary"
                  class="px-1.5 py-0 text-[11px] font-medium tabular-nums md:hidden"
                  aria-label={`${dueNow()} cards due`}
                >
                  {dueNow()} due
                </Badge>
              </Show>
            </AppLink>
          }
          nav={navItems}
          currentPath={shellCurrentPath()}
          link={AppLink}
          headerActions={
            <>
              <Show when={currentPath() === "/"}>
                <IconButton
                  variant="ghost"
                  size="md"
                  data-testid="review-flip-direction-toggle"
                  onClick={toggleFlipDirection}
                  aria-pressed={flipDirection() === "paraphrase-first"}
                  label={
                    flipDirection() === "term-first"
                      ? "Prompt direction: Term to Definition. Switch to Trigger to Term"
                      : "Prompt direction: Trigger to Term. Switch to Term to Definition"
                  }
                  title={
                    flipDirection() === "term-first"
                      ? "Term -> Def (switch to Trigger -> Term)"
                      : "Trigger -> Term (switch to Term -> Def)"
                  }
                  class={cn(
                    "shrink-0 rounded-full",
                    flipDirection() === "paraphrase-first"
                      ? "text-primary hover:text-primary"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <IconFlip size={16} />
                </IconButton>
              </Show>
              <ThemeSwitcher align="end" />
            </>
          }
        >
          <Switch
            fallback={
              <div class="min-h-0 flex-1 overflow-y-auto px-4 py-12">
                <div class="mx-auto flex max-w-md items-center justify-center">
                  <EmptyState
                    icon={<IconMonitor size={24} />}
                    title="Page not found"
                    description="The requested route does not exist."
                    action={<Button onClick={() => navigate("/")}>Back to Review</Button>}
                  />
                </div>
              </div>
            }
          >
            <Match when={currentPath() === "/"}>
              <ReviewView
                selectedDomain={reviewDomain()}
                onSelectDomain={setReviewDomain}
                onDueCountChange={(count) => setDueNow(count)}
                onOpenGlossary={() => navigate("/glossary")}
                onOpenGraphForCard={(cardId) => handleOpenGraph(cardId)}
                tutorOpen={chatOpen()}
                onActiveCardChange={setReviewActiveCard}
                onBottomBarHeightChange={setReviewBottomBarHeight}
              />
            </Match>
            <Match when={currentPath() === "/glossary"}>
              <GlossaryView
                onCardsChanged={() => void refreshDueCount()}
                onOpenGraph={handleOpenGraph}
                onActiveCardChange={setGlossaryInspectedCard}
                onOpenTutorForCard={handleOpenGlossaryTutor}
                onCardUpdated={handleCardUpdated}
                onCardDeleted={handleCardDeleted}
              />
            </Match>
            <Match when={currentPath() === "/graph"}>
              <GraphView
                initialFocusCardId={graphFocusCardId()}
                onClearInitialFocus={() => setGraphFocusCardId(null)}
                onOpenGlossary={() => navigate("/glossary")}
                onStudyDomain={handleStudyDomain}
                onOpenTutorForCard={handleOpenGlossaryTutor}
                tutorOpen={chatOpen()}
              />
            </Match>
            <Match when={currentPath() === "/chat"}>
              <ChatView
                chat={expandedCard() ? tutorChat : generalChat}
                generalChat={generalChat}
                draft={expandedCard() ? tutorDraft() : generalDraft()}
                onDraftChange={(val) => {
                  if (expandedCard()) {
                    setTutorDraft(val);
                  } else {
                    setGeneralDraft(val);
                  }
                }}
                voice={chatComposerVoice()}
                onCancelVoice={cancelVoiceIfActive}
                attachedCard={expandedCard()}
                onClearAttachedCard={() => {
                  cancelVoiceIfActive();
                  setExpandedCard(null);
                }}
                onClearGeneralDraft={() => setGeneralDraft("")}
                deletingSessionIds={deletingSessionIds}
                onNewChat={handleNewFullPageChat}
                focusComposerToken={focusComposerToken()}
                onConsumeFocusToken={() => setFocusComposerToken(0)}
              />
            </Match>
            <Match when={currentPath() === "/stats"}>
              <StatsView
                onDueCountChange={(count) => setDueNow(count)}
                onStudyDomain={handleStudyDomain}
                onOpenGraph={() => handleOpenGraph()}
              />
            </Match>
            <Match when={currentPath() === "/settings"}>
              <SettingsView voiceController={voice} />
            </Match>
          </Switch>
        </AppShell>
      </div>

      {/* Global Floating Chat Launcher (hidden on /chat and while a Glossary detail Sheet renders its own card launcher) */}
      <ChatLauncher
        open={chatOpen()}
        hidden={isFullChatRoute() || Boolean(glossaryInspectedCard())}
        onOpen={() => setChatOpen(true)}
        label={activeChatCard() ? `Ask AI Tutor: ${activeChatCard()!.term}` : "Ask AI Tutor"}
        storageKey="voka-chat-launcher-pos"
        bottomOffset={reviewLauncherBottomOffset()}
      />

      {/* Global Floating Voice Activity Detection (VAD) toggle and Alt+V shortcut */}
      <FloatingVadButton
        controller={voice}
        // On mobile it would sit on chat message actions, or stay focusable under the tutor drawer.
        // A Glossary card sheet has its own launcher. Hidden, the button keeps its shortcut.
        hidden={
          (isMobileViewport() && (isFullChatRoute() || chatOpen())) ||
          Boolean(glossaryInspectedCard())
        }
        bottomOffset={reviewLauncherBottomOffset()}
      />

      {/* Global Card-Aware AI Tutor / General Chat Sidebar */}
      <CardTutorDrawer
        open={chatOpen()}
        onOpenChange={handleDrawerOpenChange}
        card={activeChatCard()}
        chat={activeChat()}
        draft={activeDraft()}
        onDraftChange={setActiveDraft}
        voice={chatComposerVoice()}
        onNewChat={handleNewDrawerChat}
        onExpandToFullPage={handleExpandToFullPage}
      />

      <Toaster placement="top-right" />
    </>
  );
}

export function App(): JSX.Element {
  return (
    <PelenApiProvider apiBase="/api">
      <ChatSettingsProvider settings={createVokaChatSettings()}>
        <AppContent />
      </ChatSettingsProvider>
    </PelenApiProvider>
  );
}
