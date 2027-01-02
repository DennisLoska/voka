import { createSignal, For, onCleanup, onMount, Show, type JSX } from "solid-js";
import type { AiCapability } from "@pelen/kit/chat";
import {
  ActiveRoute,
  AiSettingsAlert,
  AiSettingsProvider,
  Alert,
  AlertDescription,
  Badge,
  BrowserSpeechSettings,
  CapabilityLabel,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  ChatPreferences,
  cn,
  createAiSettings,
  FallbackLadderEditor,
  IconAlert,
  Input,
  Label,
  LocalVoiceModels,
  ModelManager,
  ModelPicker,
  ProviderStatusList,
  Switch as ToggleSwitch,
  toast,
  VadSettings,
  VoiceModeSelect,
  type VoiceController,
} from "@pelen/kit/ui";
import {
  fetchAiRuntime,
  updateLmStudioRuntime,
  type AiRuntimeResponse,
} from "../lib/api.ts";

const CAPABILITIES: readonly { id: AiCapability; description: string }[] = [
  { id: "chat", description: "Answers chat, the card tutor and Active Recall grading." },
  {
    id: "embedding",
    description:
      "Finds related cards and builds the Concept Graph. Changing the model re-indexes every card.",
  },
  { id: "transcription", description: "Used when the voice mode is Provider API." },
];

export interface AiSettingsSectionProps {
  apiBase?: string;
  voiceController: VoiceController;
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

      // Every block reads this one controller, so a single refresh updates them all.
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

      // The endpoint may have changed, so drop the models discovered on the previous one.
      if (updated.lmstudio.enabled) {
        for (const { id } of CAPABILITIES) {
          void aiSettings.capability(id).refreshModels("lmstudio");
        }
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
      {/* Local LM Studio endpoint (Voka's own runtime setting) */}
      <Card class="min-w-0">
        <CardHeader>
          <div class="flex flex-wrap items-center justify-between gap-2">
            <CardTitle class="text-base">Local AI Endpoint</CardTitle>
            <Show when={runtime()}>
              {(rt) => (
                <Badge variant={rt().mode === "live" ? "default" : "secondary"}>
                  {rt().mode === "live" ? "Live Mode" : "Offline Mode"}
                </Badge>
              )}
            </Show>
          </div>
          <CardDescription>
            API keys are read strictly on the server from environment variables or auth files.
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

      <AiSettingsProvider settings={aiSettings}>
        <AiSettingsAlert />

        <For each={CAPABILITIES}>
          {(capability) => (
            <Card class="min-w-0">
              <CardHeader>
                <CapabilityLabel capability={capability.id} as="h3" />
                <CardDescription>{capability.description}</CardDescription>
              </CardHeader>
              <CardContent class="grid min-w-0 gap-4">
                <ActiveRoute capability={capability.id} />
                <Show when={aiSettings.capability(capability.id).state()?.ladder?.invalid}>
                  <p class="text-xs text-muted-foreground">
                    A provider of your saved ladder is not available. Enable the provider, pick
                    another model, or reset the ladder.
                  </p>
                </Show>
                <ModelPicker capability={capability.id} />
                <FallbackLadderEditor capability={capability.id} />
              </CardContent>
            </Card>
          )}
        </For>

        <Card class="min-w-0">
          <CardHeader>
            <CardTitle class="text-base">Providers</CardTitle>
          </CardHeader>
          <CardContent class="grid min-w-0 gap-4">
            <ProviderStatusList />
            <ModelManager />
          </CardContent>
        </Card>
      </AiSettingsProvider>

      <Card class="min-w-0">
        <CardHeader>
          <CardTitle class="text-base">Voice &amp; Speech-to-Text</CardTitle>
          <CardDescription>Choose where speech becomes text on this device.</CardDescription>
        </CardHeader>
        <CardContent class="grid min-w-0 gap-4">
          <ChatPreferences fields={["floatingButton", "speechToText"]} />
          <VoiceModeSelect controller={props.voiceController} />
          <Show when={props.voiceController.requestedMode() === "browser"}>
            <BrowserSpeechSettings controller={props.voiceController} />
          </Show>
          <Show when={props.voiceController.requestedMode() === "local"}>
            <LocalVoiceModels controller={props.voiceController} />
          </Show>
        </CardContent>
      </Card>

      <Card class="min-w-0">
        <CardHeader>
          <CardTitle class="text-base">Voice Activity Detection</CardTitle>
          <CardDescription>Hands-free dictation that starts when you speak.</CardDescription>
        </CardHeader>
        <CardContent class="min-w-0">
          <VadSettings />
        </CardContent>
      </Card>
    </div>
  );
}
