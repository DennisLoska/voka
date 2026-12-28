import {
  createMemo,
  createSignal,
  For,
  Match,
  onCleanup,
  onMount,
  Show,
  Switch,
  type JSX,
} from "solid-js";
import {
  aiSettingsModelsEndpoint,
  chatEndpoints,
  type AiModelOverride,
  type AiModelsClient,
  type AiProviderModels,
  type AiSettingsSnapshot,
} from "@pelen/kit/chat";
import {
  AiSettingsPanel,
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
  IconAlert,
  Input,
  Label,
  Skeleton,
  Switch as ToggleSwitch,
  toast,
  type VoiceController,
} from "@pelen/kit/ui";
import {
  fetchAiRuntime,
  updateLmStudioRuntime,
  type AiProviderRuntimeSummary,
  type AiRuntimeResponse,
} from "../lib/api.ts";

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

function createHttpModelsClient(apiBase: string): AiModelsClient {
  const endpoint = aiSettingsModelsEndpoint(chatEndpoints(apiBase).aiSettings);
  const readJson = async <T,>(
    url: string,
    method: "GET" | "POST" | "PUT",
    errorMessage: string,
    signal?: AbortSignal,
    body?: unknown,
  ): Promise<T> => {
    const response = await fetch(url, {
      method,
      signal,
      headers:
        body === undefined
          ? { accept: "application/json" }
          : { accept: "application/json", "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) {
      throw Object.assign(new Error(errorMessage), { status: response.status });
    }
    return (await response.json().catch(() => {
      throw new Error(errorMessage);
    })) as T;
  };

  return {
    list: (provider, signal) =>
      readJson<AiProviderModels>(
        `${endpoint}?provider=${encodeURIComponent(provider)}`,
        "GET",
        "Could not load provider models.",
        signal,
      ),
    refresh: (provider, signal) =>
      readJson<AiProviderModels>(
        endpoint,
        "POST",
        "Could not refresh provider models.",
        signal,
        { provider },
      ),
    setEnabled: (input, signal) =>
      readJson<AiSettingsSnapshot>(
        endpoint,
        "PUT",
        "Could not update the model.",
        signal,
        input,
      ),
  };
}

export interface AiSettingsSectionProps {
  apiBase?: string;
  voiceController?: VoiceController;
  onRefresh?: () => void | Promise<void>;
  class?: string;
}

export function AiSettingsSection(props: AiSettingsSectionProps): JSX.Element {
  const apiBase = () => props.apiBase ?? "/api";
  const aiSettings = createAiSettings({
    get apiBase() {
      return apiBase();
    },
  });

  const [runtime, setRuntime] = createSignal<AiRuntimeResponse | null>(null);
  const [runtimeError, setRuntimeError] = createSignal<string | null>(null);
  const [lmEnabled, setLmEnabled] = createSignal(false);
  const [lmBaseUrl, setLmBaseUrl] = createSignal("http://127.0.0.1:1234/v1");
  const [lmModel, setLmModel] = createSignal("local-model");
  const [savingLm, setSavingLm] = createSignal(false);
  const [lmError, setLmError] = createSignal<string | null>(null);
  const [modelsGeneration, setModelsGeneration] = createSignal(0);

  const modelsClient = createMemo<AiModelsClient>(() => {
    modelsGeneration();
    return createHttpModelsClient(apiBase());
  });

  let runtimeAbort: AbortController | null = null;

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

  // Workaround for @pelen/kit@0.8.0 FallbackLadderEditor drag-to-reorder:
  // Kobalte Select renders [role="listbox"] inside a Solid <Portal>, so delegated
  // pointerdown events bubble via _$host into the step <li>. Marking the listbox
  // with data-no-drag during capture prevents handleRowPointerDown from calling
  // setPointerCapture and stealing pointerup/click from [role="option"].
  const handlePortalListboxPointerDown = (event: PointerEvent) => {
    if (!(event.target instanceof Element)) return;
    const listbox = event.target.closest('[role="listbox"]');
    if (listbox && !listbox.hasAttribute("data-no-drag")) {
      listbox.setAttribute("data-no-drag", "");
    }
  };

  onMount(() => {
    window.addEventListener("pointerdown", handlePortalListboxPointerDown, true);
    void loadRuntime();
    void aiSettings.refresh();
  });

  onCleanup(() => {
    if (typeof window !== "undefined") {
      window.removeEventListener("pointerdown", handlePortalListboxPointerDown, true);
    }
    runtimeAbort?.abort();
  });

  const handleRefreshAll = async (): Promise<void> => {
    await Promise.all([aiSettings.refresh(), loadRuntime()]);
    await props.onRefresh?.();
  };

  const handlePanelRefresh = async (): Promise<void> => {
    await handleRefreshAll();
    if (aiSettings.error()) {
      throw new Error("Could not load AI settings.");
    }
  };

  const handleSaveOverride = async (override: AiModelOverride): Promise<void> => {
    await aiSettings.save(override);
    if (aiSettings.error()) {
      // Controlled AiSettingsPanel renders its inline destructive Alert on throw.
      throw new Error("Could not save model override.");
    }
    const committed = aiSettings.snapshot();
    if (
      committed?.source === "override" &&
      committed.override?.provider === override.provider &&
      committed.override?.model === override.model
    ) {
      toast({
        title: "Model override saved",
        description: `${override.provider} / ${override.model}`,
        variant: "success",
      });
    }
  };

  const handleResetOverride = async (): Promise<void> => {
    await aiSettings.reset();
    if (aiSettings.error()) {
      // Controlled AiSettingsPanel renders its inline destructive Alert on throw.
      throw new Error("Could not reset model override.");
    }
    const committed = aiSettings.snapshot();
    if (committed?.source === "defaults" && committed.override === null) {
      toast({
        title: "Model override reset to defaults",
        variant: "success",
      });
    }
  };

  const handleVoiceSettingsSaved = (next: AiSettingsSnapshot): void => {
    aiSettings.applySnapshot(next);
    const voiceSettings = next.voiceSettings;
    if (voiceSettings?.source === "override" && voiceSettings.override) {
      toast({
        title: "Voice model override saved",
        description: `${voiceSettings.override.provider} / ${voiceSettings.override.model}`,
        variant: "success",
      });
    } else if (voiceSettings?.source === "defaults") {
      toast({
        title: "Voice model reset to defaults",
        variant: "success",
      });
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

      // Refresh the shared AI settings snapshot before resetting model discovery so
      // controlledModels never queries a stale pre-save provider (e.g. offline -> HTTP 400).
      await aiSettings.refresh();
      if (aiSettings.error()) {
        const message =
          "LM Studio settings were saved, but AI settings failed to refresh. Try again.";
        setLmError(message);
        toast({
          title: "LM Studio saved, but AI settings failed to refresh",
          variant: "destructive",
        });
        return;
      }

      setModelsGeneration((generation) => generation + 1);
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
      {/* Active AI Model (upper controlled panel sharing one createAiSettings controller) */}
      <Switch>
        <Match when={aiSettings.snapshot()}>
          {(snap) => (
            <AiSettingsPanel
              snapshot={snap()}
              sections={{
                activeModel: true,
                modelOverride: false,
                fallbackLadder: false,
                modelManager: false,
                providers: false,
                voice: false,
              }}
              class="min-w-0 gap-5 [&>*]:min-w-0"
            />
          )}
        </Match>
        <Match when={aiSettings.loading()}>
          <Card class="min-w-0">
            <CardHeader>
              <Skeleton class="h-5 w-40" />
              <Skeleton class="h-4 w-64 max-w-full" />
            </CardHeader>
            <CardContent class="flex flex-col gap-3">
              <Skeleton class="h-5 w-48 max-w-full" />
              <Skeleton class="h-4 w-72 max-w-full" />
            </CardContent>
          </Card>
        </Match>
        <Match when={aiSettings.error()}>
          <Alert variant="destructive">
            <IconAlert size={16} />
            <AlertTitle>Could not load AI settings.</AlertTitle>
            <AlertDescription class="flex flex-wrap items-center justify-between gap-3">
              <span>Check your connection and try again.</span>
              <Button variant="outline" size="sm" onClick={() => void handleRefreshAll()}>
                Try again
              </Button>
            </AlertDescription>
          </Alert>
        </Match>
      </Switch>

      {/* All 5 Supported Providers + Local LM Studio Endpoint Config */}
      <Card class="min-w-0">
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
            Anthropic, OpenCode Go, OpenAI, Google Gemini, and LM Studio routing. API keys are read
            strictly on the server from environment variables or auth files.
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

      {/* Model override, Fallback ladder, Models (lower controlled panel; Providers card hidden) */}
      <Switch>
        <Match when={aiSettings.snapshot()}>
          {(snap) => (
            <AiSettingsPanel
              snapshot={snap()}
              ladderClient={aiSettings.ladder}
              modelsClient={modelsClient()}
              voiceClient={aiSettings.voice}
              voiceController={props.voiceController}
              onSaveOverride={handleSaveOverride}
              onResetOverride={handleResetOverride}
              onLadderSaved={(next) => aiSettings.applySnapshot(next)}
              onModelsSaved={(next) => aiSettings.applySnapshot(next)}
              onVoiceSettingsSaved={handleVoiceSettingsSaved}
              onRefresh={handlePanelRefresh}
              sections={{
                activeModel: false,
                modelOverride: true,
                fallbackLadder: true,
                modelManager: true,
                providers: false,
                voice: true,
              }}
              class="min-w-0 gap-5 [&>*]:min-w-0"
            />
          )}
        </Match>
        <Match when={aiSettings.loading()}>
          <Card class="min-w-0">
            <CardHeader>
              <Skeleton class="h-5 w-36" />
              <Skeleton class="h-4 w-60 max-w-full" />
            </CardHeader>
            <CardContent class="flex flex-col gap-2.5">
              <Skeleton class="h-10 w-full" />
              <Skeleton class="h-10 w-full" />
            </CardContent>
          </Card>
        </Match>
      </Switch>
    </div>
  );
}
