import { createSignal, For, onCleanup, onMount, Show, type JSX } from "solid-js";
import {
  AiSettingsPanel,
  Alert,
  AlertDescription,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  cn,
  IconAlert,
  Input,
  Label,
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
  const [runtime, setRuntime] = createSignal<AiRuntimeResponse | null>(null);
  const [runtimeError, setRuntimeError] = createSignal<string | null>(null);
  const [lmEnabled, setLmEnabled] = createSignal(false);
  const [lmBaseUrl, setLmBaseUrl] = createSignal("http://127.0.0.1:1234/v1");
  const [lmModel, setLmModel] = createSignal("local-model");
  const [savingLm, setSavingLm] = createSignal(false);
  const [lmError, setLmError] = createSignal<string | null>(null);
  const [panelVersion, setPanelVersion] = createSignal(0);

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

  onMount(() => {
    void loadRuntime();
  });

  onCleanup(() => {
    runtimeAbort?.abort();
  });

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
      setPanelVersion((version) => version + 1);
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

      {/* @pelen/kit/ui AiSettingsPanel: Active Model, Model Override, Fallback Ladder, Model Manager, Providers */}
      <For each={[panelVersion()]}>
        {() => (
          <AiSettingsPanel
            apiBase={props.apiBase ?? "/api"}
            class="min-w-0 [&>*]:min-w-0"
            onSaveOverride={(override) => {
              toast({
                title: "Model override saved",
                description: `${override.provider} / ${override.model}`,
                variant: "success",
              });
            }}
            onResetOverride={() => {
              toast({
                title: "Model override reset to defaults",
                variant: "success",
              });
            }}
            onRefresh={async () => {
              await loadRuntime();
              await props.onRefresh?.();
            }}
          />
        )}
      </For>
    </div>
  );
}
