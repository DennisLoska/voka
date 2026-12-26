import {
  createEffect,
  createSignal,
  For,
  Match,
  onCleanup,
  onMount,
  Show,
  Switch,
  type JSX,
} from "solid-js";
import type { AiSettingsSnapshot } from "@pelen/kit/chat";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  cn,
  createAiSettings,
  FallbackLadderEditor,
  formatCooldownTime,
  IconAlert,
  IconRefresh,
  Input,
  Label,
  ModelManager,
  ProviderStatusList,
  Skeleton,
  Switch as ToggleSwitch,
  toast,
} from "@pelen/kit/ui";
import {
  fetchAiRuntime,
  updateLmStudioRuntime,
  type AiProviderRuntimeSummary,
  type AiRuntimeResponse,
} from "../lib/api.ts";

function ladderSummary(snapshot: AiSettingsSnapshot): string {
  const routes = snapshot.ladderRoutes;
  if (
    routes !== undefined &&
    routes.length > 0 &&
    new Set(routes.map((route) => route.provider)).size < routes.length
  ) {
    return routes.map((route) => `${route.provider}/${route.model}`).join(" -> ");
  }
  return snapshot.ladder.join(" -> ");
}

function sourceLabel(provider: AiProviderRuntimeSummary): string {
  switch (provider.source) {
    case "env":
      return provider.id === "lmstudio" ? "Env URL" : "Env Key";
    case "auth_file":
      return "Auth File";
    case "saved":
      return "SQLite Config";
    default:
      return provider.envVar;
  }
}

export interface AiSettingsSectionProps {
  apiBase?: string;
  onRefresh?: () => void | Promise<void>;
  class?: string;
}

export function AiSettingsSection(props: AiSettingsSectionProps): JSX.Element {
  const ctrl = createAiSettings({
    apiBase: props.apiBase ?? "/api",
  });

  const [runtime, setRuntime] = createSignal<AiRuntimeResponse | null>(null);
  const [runtimeError, setRuntimeError] = createSignal<string | null>(null);
  const [lmEnabled, setLmEnabled] = createSignal(false);
  const [lmBaseUrl, setLmBaseUrl] = createSignal("http://127.0.0.1:1234/v1");
  const [lmModel, setLmModel] = createSignal("local-model");
  const [savingLm, setSavingLm] = createSignal(false);
  const [lmError, setLmError] = createSignal<string | null>(null);

  let runtimeAbort: AbortController | null = null;

  // Ensure live provider model discovery runs once settings snapshot is available.
  createEffect(() => {
    const snap = ctrl.snapshot();
    if (snap && ctrl.models) {
      ctrl.models.ensure(snap.providers.map((provider) => provider.id));
    }
  });

  const loadRuntime = async () => {
    runtimeAbort?.abort();
    const controller = new AbortController();
    runtimeAbort = controller;
    setRuntimeError(null);
    try {
      const data = await fetchAiRuntime(controller.signal);
      if (controller.signal.aborted) return;
      setRuntime(data);
      setLmEnabled(data.lmstudio.enabled);
      setLmBaseUrl(data.lmstudio.baseUrl);
      setLmModel(data.lmstudio.defaultModel);
      setLmError(null);
    } catch (err) {
      if (controller.signal.aborted) return;
      setRuntimeError(
        err instanceof Error ? err.message : "Could not load provider status.",
      );
    }
  };

  onMount(() => {
    void ctrl.refresh();
    void loadRuntime();
  });

  onCleanup(() => {
    runtimeAbort?.abort();
  });

  const handleRefresh = async (): Promise<void> => {
    await Promise.all([ctrl.refresh(), loadRuntime()]);
    if (!ctrl.error()) {
      await props.onRefresh?.();
    }
  };

  const handleSaveLmStudio = async (event: SubmitEvent): Promise<void> => {
    event.preventDefault();
    if (savingLm()) return;
    runtimeAbort?.abort();
    setSavingLm(true);
    setLmError(null);
    try {
      const updated = await updateLmStudioRuntime({
        enabled: lmEnabled(),
        baseUrl: lmBaseUrl().trim(),
        defaultModel: lmModel().trim(),
      });
      setRuntime(updated);
      setRuntimeError(null);
      setLmEnabled(updated.lmstudio.enabled);
      setLmBaseUrl(updated.lmstudio.baseUrl);
      setLmModel(updated.lmstudio.defaultModel);
      await ctrl.refresh();
      if (updated.lmstudio.enabled) {
        void ctrl.models?.refresh("lmstudio");
      }
      toast({
        title: updated.lmstudio.enabled
          ? "LM Studio provider saved"
          : "LM Studio provider disabled",
        variant: "success",
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : "Could not save LM Studio settings.";
      setLmError(message);
      toast({
        title: "Could not save LM Studio settings",
        description: message,
        variant: "destructive",
      });
    } finally {
      setSavingLm(false);
    }
  };

  return (
    <div class={cn("grid min-w-0 gap-5", props.class)}>
      {/* All 4 Supported Providers + Local LM Studio Endpoint Config */}
      <Card>
        <CardHeader>
          <div class="flex flex-wrap items-center justify-between gap-2">
            <CardTitle class="text-base">AI Providers &amp; Local Endpoint</CardTitle>
            <Show when={runtime()}>
              {(rt) => (
                <Badge variant={rt().mode === "live" ? "default" : "secondary"}>
                  {rt().mode === "live" ? "Live Mode" : "Offline Mode"}
                </Badge>
              )}
            </Show>
          </div>
          <CardDescription>
            Anthropic, OpenCode Go, OpenAI, and LM Studio routing. API keys are read strictly on
            the server from environment variables or auth files.
          </CardDescription>
        </CardHeader>
        <CardContent class="flex flex-col gap-5">
          <Show when={runtimeError()}>
            {(errMsg) => (
              <Alert variant="destructive">
                <IconAlert size={15} />
                <AlertDescription class="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span>{errMsg()}</span>
                  <Button variant="outline" size="sm" onClick={() => void loadRuntime()}>
                    Try again
                  </Button>
                </AlertDescription>
              </Alert>
            )}
          </Show>

          <Show
            when={runtime()}
            fallback={
              <Show when={!runtimeError()}>
                <div class="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  <Skeleton class="h-16 w-full" />
                  <Skeleton class="h-16 w-full" />
                  <Skeleton class="h-16 w-full" />
                  <Skeleton class="h-16 w-full" />
                </div>
              </Show>
            }
          >
            {(rt) => (
              <div class="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <For each={rt().providers}>
                  {(provider) => (
                    <div class="flex min-w-0 flex-col gap-1.5 rounded-xl border border-border/80 bg-muted/25 p-3">
                      <div class="flex items-center justify-between gap-2">
                        <span class="truncate text-sm font-semibold text-foreground">
                          {provider.label}
                        </span>
                        <Badge
                          variant={provider.configured ? "success" : "outline"}
                          class="shrink-0 text-[10px]"
                        >
                          {provider.configured ? "Configured" : "Not set"}
                        </Badge>
                      </div>
                      <div class="flex flex-wrap items-center justify-between gap-1.5 text-xs text-muted-foreground">
                        <span class="truncate font-mono">{provider.defaultModel}</span>
                        <span class="shrink-0 font-mono text-[11px]">{sourceLabel(provider)}</span>
                      </div>
                    </div>
                  )}
                </For>
              </div>
            )}
          </Show>

          {/* Persisted LM Studio Configuration Form */}
          <form
            onSubmit={(e) => void handleSaveLmStudio(e)}
            class="flex flex-col gap-3.5 rounded-xl border border-border/80 bg-card p-3.5 sm:p-4"
          >
            <div class="flex flex-wrap items-center justify-between gap-3">
              <div class="min-w-0 flex-1">
                <p class="text-sm font-semibold text-foreground">LM Studio Endpoint</p>
                <p class="text-xs text-muted-foreground">
                  Saved in SQLite so your local OpenAI-compatible server persists across restarts.
                </p>
              </div>
              <ToggleSwitch
                checked={lmEnabled()}
                onChange={setLmEnabled}
                aria-label="Enable LM Studio endpoint"
                label={lmEnabled() ? "Enabled" : "Disabled"}
              />
            </div>

            <Show when={lmError()}>
              {(msg) => (
                <Alert variant="destructive">
                  <IconAlert size={15} />
                  <AlertDescription class="text-xs">{msg()}</AlertDescription>
                </Alert>
              )}
            </Show>

            <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div class="flex flex-col gap-1.5">
                <Label for="lmstudio-base-url" class="text-xs">
                  Base URL
                </Label>
                <Input
                  id="lmstudio-base-url"
                  type="url"
                  value={lmBaseUrl()}
                  onInput={(e) => setLmBaseUrl(e.currentTarget.value)}
                  placeholder="http://127.0.0.1:1234/v1"
                  class="text-base sm:text-sm"
                />
              </div>

              <div class="flex flex-col gap-1.5">
                <Label for="lmstudio-default-model" class="text-xs">
                  Default Model
                </Label>
                <Input
                  id="lmstudio-default-model"
                  type="text"
                  value={lmModel()}
                  onInput={(e) => setLmModel(e.currentTarget.value)}
                  placeholder="local-model"
                  class="text-base sm:text-sm"
                />
              </div>
            </div>

            <div class="flex justify-end">
              <Button type="submit" size="sm" loading={savingLm()}>
                Save LM Studio Settings
              </Button>
            </div>
          </form>
        </CardContent>
      </Card>

      <Switch>
        <Match when={ctrl.snapshot()}>
          {(snap) => {
            const effectiveStatus = (): AiSettingsSnapshot["effectiveStatus"] =>
              snap().effectiveStatus ??
              (snap().effective
                ? snap().providers.find((provider) => provider.id === snap().effective?.provider)
                : undefined);

            const isEffectiveUnavailable = (): boolean => {
              if (snap().effective === null) {
                return true;
              }
              const provider = effectiveStatus();
              return provider !== undefined && provider.state !== "ready";
            };

            const routingBadge = (): { label: string; variant: "default" | "secondary" } => {
              if (snap().source === "override") {
                return { label: "Model Override", variant: "default" };
              }
              if (snap().ladderSettings?.saved) {
                return { label: "Custom Ladder", variant: "default" };
              }
              return { label: "Deployment Defaults", variant: "secondary" };
            };

            return (
              <>
                <Show when={ctrl.error()}>
                  <Alert variant="destructive">
                    <IconAlert size={16} />
                    <AlertTitle>Could not load AI settings.</AlertTitle>
                    <AlertDescription class="flex flex-wrap items-center justify-between gap-3">
                      <span>Check your connection and try again.</span>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => void handleRefresh()}
                      >
                        Try again
                      </Button>
                    </AlertDescription>
                  </Alert>
                </Show>

                <Card>
                  <CardHeader>
                    <div class="flex flex-wrap items-center justify-between gap-2">
                      <CardTitle class="text-base">Active AI Model</CardTitle>
                      <Badge variant={routingBadge().variant}>
                        {routingBadge().label}
                      </Badge>
                    </div>
                    <CardDescription>
                      Effective provider and model currently serving AI tutor requests.
                    </CardDescription>
                  </CardHeader>
                  <CardContent class="flex flex-col gap-3">
                    <div class="flex flex-wrap items-center justify-between gap-2">
                      <div class="break-all font-mono text-sm text-foreground">
                        {snap().effective !== null
                          ? `${snap().effective!.provider} / ${snap().effective!.model}`
                          : "No active model"}
                      </div>

                      <Show when={snap().override !== null}>
                        <Button
                          variant="outline"
                          size="sm"
                          loading={ctrl.saving()}
                          onClick={() => void ctrl.reset()}
                        >
                          Reset override
                        </Button>
                      </Show>
                    </div>

                    <Show when={snap().ladder.length > 0 || (snap().ladderRoutes?.length ?? 0) > 0}>
                      <div class="text-xs break-words text-muted-foreground">
                        <span class="font-medium text-foreground">Fallback ladder: </span>
                        <span>{ladderSummary(snap())}</span>
                      </div>
                    </Show>

                    <Show when={isEffectiveUnavailable()}>
                      <Alert variant="destructive" class="border-warning/50 text-warning">
                        <IconAlert size={16} />
                        <AlertTitle>Active model unavailable</AlertTitle>
                        <AlertDescription>
                          <Show
                            when={snap().effective !== null || effectiveStatus() !== undefined}
                            fallback="No active model is configured and the effective route is currently unavailable."
                          >
                            The active model is currently unavailable
                            <Show when={effectiveStatus()?.cooldownUntil}>
                              {(until) => (
                                <>
                                  {" until "}
                                  <time datetime={until()}>{formatCooldownTime(until())}</time>
                                </>
                              )}
                            </Show>
                            .
                          </Show>
                        </AlertDescription>
                      </Alert>
                    </Show>
                  </CardContent>
                </Card>

                <Show when={snap().ladderSettings}>
                  {(state) => (
                    <FallbackLadderEditor
                      state={state()}
                      routes={snap().ladderRoutes}
                      providers={snap().providers}
                      activeOverride={snap().override}
                      client={ctrl.ladder}
                      models={ctrl.models}
                      disabled={snap().modelSettings?.disabled}
                      onSaved={(next) => {
                        ctrl.applySnapshot(next);
                        toast({
                          title: next.ladderSettings?.saved
                            ? "Fallback ladder saved"
                            : "Fallback ladder reset to defaults",
                          variant: "success",
                        });
                      }}
                      onReload={ctrl.refresh}
                    />
                  )}
                </Show>

                <Show when={snap().modelSettings && ctrl.models}>
                  <ModelManager
                    providers={snap().providers}
                    catalog={snap().catalog}
                    modelSettings={snap().modelSettings!}
                    models={ctrl.models!}
                  />
                </Show>

                <Card>
                  <CardHeader>
                    <div class="flex flex-wrap items-center justify-between gap-2">
                      <CardTitle class="text-base">Provider Availability</CardTitle>
                      <Button
                        variant="outline"
                        size="sm"
                        aria-label="Refresh providers"
                        loading={ctrl.loading()}
                        onClick={() => void handleRefresh()}
                      >
                        <Show when={!ctrl.loading()}>
                          <IconRefresh size={14} />
                        </Show>
                        Refresh
                      </Button>
                    </div>
                    <CardDescription>
                      Live router readiness and cooldown status in fallback ladder order.
                    </CardDescription>
                  </CardHeader>
                  <CardContent>
                    <ProviderStatusList
                      providers={snap().providers}
                      ladder={snap().ladder}
                    />
                  </CardContent>
                </Card>
              </>
            );
          }}
        </Match>

        <Match when={ctrl.loading()}>
          <Card>
            <CardHeader>
              <Skeleton data-slot="skeleton" class="h-5 w-40" />
              <Skeleton data-slot="skeleton" class="h-4 w-64" />
            </CardHeader>
            <CardContent class="flex flex-col gap-3">
              <Skeleton data-slot="skeleton" class="h-5 w-48" />
              <Skeleton data-slot="skeleton" class="h-4 w-72" />
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <Skeleton data-slot="skeleton" class="h-5 w-36" />
            </CardHeader>
            <CardContent class="flex flex-col gap-2">
              <Skeleton data-slot="skeleton" class="h-14 w-full" />
              <Skeleton data-slot="skeleton" class="h-14 w-full" />
            </CardContent>
          </Card>
        </Match>

        <Match when={ctrl.error()}>
          <Alert variant="destructive">
            <IconAlert size={16} />
            <AlertTitle>Could not load AI settings.</AlertTitle>
            <AlertDescription class="flex flex-wrap items-center justify-between gap-3">
              <span>Check your connection and try again.</span>
              <Button variant="outline" size="sm" onClick={() => void handleRefresh()}>
                Try again
              </Button>
            </AlertDescription>
          </Alert>
        </Match>
      </Switch>
    </div>
  );
}
