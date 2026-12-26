import { createSignal, onCleanup, onMount, Show, type JSX } from "solid-js";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  IconDatabase,
  IconRefresh,
  PageHeader,
  Select,
  Skeleton,
  ThemeSwitcher,
  type SelectOption,
} from "@pelen/kit/ui";
import { AiSettingsSection } from "../components/AiSettingsSection.tsx";
import { fetchStats, type StatsResponse } from "../lib/api.ts";
import { flipDirection, setFlipDirection, type FlipDirection } from "../lib/preferences.ts";

const FLIP_DIRECTION_OPTIONS: SelectOption[] = [
  {
    value: "term-first",
    label: "Term -> Definition",
    description: "See the vocabulary term first and recall its meaning and use.",
  },
  {
    value: "paraphrase-first",
    label: "Paraphrase Trigger -> Term",
    description: "See the plain-language cue first and actively recall the exact term.",
  },
];

export function SettingsView(): JSX.Element {
  const [stats, setStats] = createSignal<StatsResponse | null>(null);
  const [loadingStats, setLoadingStats] = createSignal(true);
  let abortCtrl: AbortController | null = null;

  const loadSummary = async () => {
    abortCtrl?.abort();
    const controller = new AbortController();
    abortCtrl = controller;
    setLoadingStats(true);
    try {
      const data = await fetchStats(controller.signal);
      if (!controller.signal.aborted) {
        setStats(data);
      }
    } catch {
      // Optional summary card.
    } finally {
      if (!controller.signal.aborted) {
        setLoadingStats(false);
      }
    }
  };

  onMount(() => {
    void loadSummary();
  });

  onCleanup(() => {
    abortCtrl?.abort();
  });

  return (
    <div class="min-h-0 flex-1 overflow-y-auto overflow-x-hidden">
      <div class="mx-auto flex w-full max-w-5xl flex-col gap-5 px-3 py-4 sm:px-6 sm:py-6">
        <PageHeader
          title="Settings"
          description="Customize flashcard direction, appearance theme, deck status, and AI routing."
        />

        {/* Study Preferences */}
        <Card>
          <CardHeader>
            <CardTitle class="text-base">Study Preferences</CardTitle>
            <CardDescription>
              Choose the default card orientation for Review sessions.
            </CardDescription>
          </CardHeader>
          <CardContent class="max-w-md">
            <Select
              label="Default Card Flip Direction"
              value={flipDirection()}
              onChange={(val) => setFlipDirection(val as FlipDirection)}
              options={FLIP_DIRECTION_OPTIONS}
            />
          </CardContent>
        </Card>

        {/* Deck & Database Summary */}
        <Card>
          <CardHeader>
            <div class="flex flex-wrap items-center justify-between gap-2">
              <div class="flex items-center gap-2">
                <IconDatabase size={16} class="text-primary" />
                <CardTitle class="text-base">Deck &amp; Database Summary</CardTitle>
              </div>
              <Button
                variant="outline"
                size="sm"
                loading={loadingStats()}
                onClick={() => void loadSummary()}
              >
                <Show when={!loadingStats()}>
                  <IconRefresh size={14} />
                </Show>
                Refresh
              </Button>
            </div>
            <CardDescription>
              Live counts stored in SQLite with FSRS-5 scheduling.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Show
              when={stats()}
              fallback={
                <div class="grid grid-cols-2 gap-3 sm:grid-cols-4">
                  <Skeleton class="h-12 w-full" />
                  <Skeleton class="h-12 w-full" />
                  <Skeleton class="h-12 w-full" />
                  <Skeleton class="h-12 w-full" />
                </div>
              }
            >
              {(s) => (
                <div class="grid grid-cols-2 gap-3 tabular-nums sm:grid-cols-4">
                  <div class="rounded-lg border border-border/75 bg-muted/30 p-3">
                    <div class="text-xs text-muted-foreground">Total Cards</div>
                    <div class="mt-0.5 text-lg font-bold text-foreground">{s().totalCards}</div>
                  </div>
                  <div class="rounded-lg border border-border/75 bg-muted/30 p-3">
                    <div class="text-xs text-muted-foreground">Domains</div>
                    <div class="mt-0.5 text-lg font-bold text-foreground">
                      {s().domainMastery.length}
                    </div>
                  </div>
                  <div class="rounded-lg border border-border/75 bg-muted/30 p-3">
                    <div class="text-xs text-muted-foreground">Due Now</div>
                    <div class="mt-0.5 text-lg font-bold text-foreground">{s().dueNow}</div>
                  </div>
                  <div class="rounded-lg border border-border/75 bg-muted/30 p-3">
                    <div class="text-xs text-muted-foreground">Mastered</div>
                    <div class="mt-0.5 flex items-center gap-1.5 text-lg font-bold text-foreground">
                      <span>{s().stateBreakdown.mastered}</span>
                      <Badge variant="secondary" class="text-[10px]">
                        {s().totalCards > 0
                          ? `${Math.round((s().stateBreakdown.mastered / s().totalCards) * 100)}%`
                          : "0%"}
                      </Badge>
                    </div>
                  </div>
                </div>
              )}
            </Show>
          </CardContent>
        </Card>

        {/* Theme Picker */}
        <Card>
          <CardHeader>
            <CardTitle class="text-base">Appearance Theme</CardTitle>
            <CardDescription>
              Switch between light, dark, Omarchy, and editorial palettes.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <ThemeSwitcher mode="inline" />
          </CardContent>
        </Card>

        {/* AI Settings */}
        <AiSettingsSection apiBase="/api" />
      </div>
    </div>
  );
}
