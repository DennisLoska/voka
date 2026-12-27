import {
  createEffect,
  createSignal,
  For,
  onMount,
  Show,
  type Component,
  type JSX,
} from "solid-js";
import {
  Badge,
  Button,
  cn,
  EmptyState,
  IconMonitor,
  IconSliders,
  PelenApiProvider,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  ThemeSwitcher,
  Toaster,
  type IconProps,
} from "@pelen/kit/ui";
import { VokaLogo } from "./components/VokaBrand.tsx";
import { fetchStats } from "./lib/api.ts";
import { IconBarChart, IconBookOpen, IconLayers } from "./lib/domain-style.tsx";
import { currentPath, navigate, useHistorySync } from "./lib/router.ts";
import { GlossaryView } from "./views/GlossaryView.tsx";
import { GraphView } from "./views/GraphView.tsx";
import { ReviewView } from "./views/ReviewView.tsx";
import { SettingsView } from "./views/SettingsView.tsx";
import { StatsView } from "./views/StatsView.tsx";

interface NavDestination {
  path: string;
  label: string;
  icon: Component<IconProps>;
}

const NAV_ITEMS: readonly NavDestination[] = [
  { path: "/", label: "Review", icon: IconLayers },
  { path: "/glossary", label: "Glossary", icon: IconBookOpen },
  { path: "/stats", label: "Stats", icon: IconBarChart },
  { path: "/settings", label: "Settings", icon: IconSliders },
];

const KNOWN_PATHS = new Set([...NAV_ITEMS.map((item) => item.path), "/graph"]);

function titleForPath(path: string): string {
  switch (path) {
    case "/":
      return "Review - Voka";
    case "/glossary":
      return "Glossary - Voka";
    case "/graph":
      return "Concept Graph - Voka";
    case "/stats":
      return "Stats - Voka";
    case "/settings":
      return "Settings - Voka";
    default:
      return "Not Found - Voka";
  }
}

function AppContent(): JSX.Element {
  useHistorySync();

  const [dueNow, setDueNow] = createSignal<number>(0);
  const [reviewDomain, setReviewDomain] = createSignal<string>("");
  const [graphFocusCardId, setGraphFocusCardId] = createSignal<number | null>(null);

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
  });

  createEffect(() => {
    if (typeof document !== "undefined") {
      document.title = titleForPath(currentPath());
    }
  });

  const isKnownRoute = () => KNOWN_PATHS.has(currentPath());
  // Keep Glossary highlighted in the primary/mobile nav bar when viewing /graph
  // so mobile bottom nav stays cleanly bounded without adding an extra tab.
  const activeTabValue = () => {
    if (currentPath() === "/graph") return "/glossary";
    return isKnownRoute() ? currentPath() : "";
  };

  const handleStudyDomain = (domainSlug: string) => {
    setReviewDomain(domainSlug);
    navigate("/");
  };

  const handleOpenGraph = (cardId?: number) => {
    setGraphFocusCardId(cardId ?? null);
    navigate("/graph");
  };

  return (
    <Tabs
      value={activeTabValue()}
      onChange={(nextPath) => {
        if (nextPath) navigate(nextPath);
      }}
      class="flex h-dvh w-full flex-col gap-0 overflow-hidden bg-background text-foreground"
    >
      {/* Sticky Top Header (Desktop + Compact Mobile) */}
      <header class="shrink-0 border-b border-border bg-card/90 backdrop-blur-md">
        <div class="mx-auto flex h-14 w-full max-w-5xl items-center justify-between gap-3 px-3 sm:px-6">
          <button
            type="button"
            onClick={() => navigate("/")}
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
          </button>

          {/* Desktop Navigation Tabs */}
          <div class="hidden md:flex md:items-center">
            <TabsList aria-label="Primary navigation">
              <For each={NAV_ITEMS}>
                {(item) => {
                  const Icon = item.icon;
                  return (
                    <TabsTrigger
                      value={item.path}
                      touchTarget="compact"
                      onClick={() => {
                        if (item.path === "/glossary" && currentPath() === "/graph") {
                          navigate("/glossary");
                        }
                      }}
                      class="gap-1.5 px-3"
                    >
                      <Icon size={15} />
                      <span>{item.label}</span>
                      <Show when={item.path === "/" && dueNow() > 0}>
                        <Badge
                          variant="default"
                          class="ml-0.5 h-5 min-w-5 justify-center px-1.5 py-0 text-[11px] tabular-nums"
                        >
                          {dueNow()}
                        </Badge>
                      </Show>
                    </TabsTrigger>
                  );
                }}
              </For>
            </TabsList>
          </div>

          {/* Right controls: ThemeSwitcher */}
          <div class="flex items-center gap-1.5">
            <ThemeSwitcher align="end" />
          </div>
        </div>
      </header>

      {/* Active View Container (views manage their own internal scroll region) */}
      <main class="flex min-h-0 flex-1 flex-col overflow-hidden">
        <Show
          when={isKnownRoute()}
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
          <TabsContent
            value="/"
            class="mt-0 flex min-h-0 flex-1 flex-col overflow-hidden focus-visible:outline-none"
          >
            <ReviewView
              selectedDomain={reviewDomain()}
              onSelectDomain={setReviewDomain}
              onDueCountChange={(count) => setDueNow(count)}
              onOpenGlossary={() => navigate("/glossary")}
              onOpenGraphForCard={(cardId) => handleOpenGraph(cardId)}
            />
          </TabsContent>
          <TabsContent
            value="/glossary"
            class="mt-0 flex min-h-0 flex-1 flex-col overflow-hidden focus-visible:outline-none"
          >
            <Show
              when={currentPath() === "/graph"}
              fallback={
                <GlossaryView
                  onCardsChanged={() => void refreshDueCount()}
                  onOpenGraph={handleOpenGraph}
                />
              }
            >
              <GraphView
                initialFocusCardId={graphFocusCardId()}
                onClearInitialFocus={() => setGraphFocusCardId(null)}
                onOpenGlossary={() => navigate("/glossary")}
                onStudyDomain={handleStudyDomain}
              />
            </Show>
          </TabsContent>
          <TabsContent
            value="/stats"
            class="mt-0 flex min-h-0 flex-1 flex-col overflow-hidden focus-visible:outline-none"
          >
            <StatsView
              onDueCountChange={(count) => setDueNow(count)}
              onStudyDomain={handleStudyDomain}
              onOpenGraph={() => handleOpenGraph()}
            />
          </TabsContent>
          <TabsContent
            value="/settings"
            class="mt-0 flex min-h-0 flex-1 flex-col overflow-hidden focus-visible:outline-none"
          >
            <SettingsView />
          </TabsContent>
        </Show>
      </main>

      {/* Mobile Sticky Bottom Tab Bar */}
      <nav
        aria-label="Mobile navigation"
        class="pb-safe shrink-0 border-t border-border bg-card/95 backdrop-blur-md md:hidden"
      >
        <div class="grid grid-cols-4 px-1 pt-1">
          <For each={NAV_ITEMS}>
            {(item) => {
              const Icon = item.icon;
              const isActive = () =>
                currentPath() === item.path ||
                (item.path === "/glossary" && currentPath() === "/graph");
              return (
                <button
                  type="button"
                  onClick={() => navigate(item.path)}
                  aria-current={isActive() ? "page" : undefined}
                  class={cn(
                    "relative flex min-h-[50px] flex-col items-center justify-center gap-1 rounded-lg px-1 pt-2 pb-1.5 text-[11px] font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring",
                    isActive()
                      ? "text-primary"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <span class="relative inline-flex items-center justify-center">
                    <Icon size={19} strokeWidth={isActive() ? 2.1 : 1.75} />
                    <Show when={item.path === "/" && dueNow() > 0}>
                      <span
                        class="absolute -top-1 -right-4 inline-flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-primary px-1 text-[9px] font-semibold leading-none text-primary-foreground tabular-nums"
                        aria-hidden="true"
                      >
                        {dueNow() > 99 ? "99+" : dueNow()}
                      </span>
                    </Show>
                  </span>
                  <span class="truncate">{item.label}</span>
                  <Show when={isActive()}>
                    <span
                      class="absolute top-0 left-1/2 h-0.5 w-8 -translate-x-1/2 rounded-full bg-primary"
                      aria-hidden="true"
                    />
                  </Show>
                </button>
              );
            }}
          </For>
        </div>
      </nav>

      <Toaster placement="top-right" />
    </Tabs>
  );
}

export function App(): JSX.Element {
  return (
    <PelenApiProvider apiBase="/api">
      <AppContent />
    </PelenApiProvider>
  );
}
