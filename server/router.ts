import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  KNOWN_EMBEDDING_MODELS,
  anthropic,
  custom,
  gemini,
  lmstudio,
  memoryCooldownStore,
  openai,
  opencodeGo,
  pelen,
  type CooldownStore,
  type EmbeddingConfig,
  type ProviderConfig,
  type Route,
  type Router,
  type StreamEvent,
  type TextEmbedder,
  type Transport,
  type TransportRequest,
} from "@pelen/kit/ai";
import { openCodeAuthFile } from "@pelen/kit/ai/fs";
import {
  DEFAULT_LMSTUDIO_BASE_URL,
  DEFAULT_LMSTUDIO_MODEL,
  isRemoteLmStudioAllowed,
  validateLmStudioBaseUrl,
  validateLmStudioModel,
  type EffectiveLmStudioConfig,
} from "./ai-store.ts";
import {
  evaluateOfflineActiveRecall,
  extractLearnerExplanation,
  extractRecallGradeContextFromSystemPrompt,
} from "./grader.ts";
import {
  buildOfflineCardTutorReply,
  extractCardContextFromSystemPrompt,
} from "./tutor.ts";

export const DEFAULT_LMSTUDIO_EMBEDDING_MODEL = "text-embedding-qwen3-embedding-8b";
/** Default Deadline of one embedding call made while a graph request waits (30 s server idle timeout). */
const EMBEDDING_TIMEOUT_MS = 20_000;

/** `"live"` when at least one provider is configured, else `"offline"` (Offline Mode). */
export type AppMode = "live" | "offline";
/** Server environment (e.g. `process.env`); only read on the server. */
export type AppEnv = Record<string, string | undefined>;

export type ProviderConfigSource = "env" | "auth_file" | "saved" | "none";

export interface ProviderSummary {
  id: "anthropic" | "opencode-go" | "openai" | "gemini" | "lmstudio";
  label: string;
  configured: boolean;
  source: ProviderConfigSource;
  defaultModel: string;
  envVar: string;
  baseUrl?: string;
}

export interface CreateRouterOptions {
  lmstudio?: EffectiveLmStudioConfig;
  /** Shared cooldown store preserved across router rebuilds. */
  cooldowns?: CooldownStore;
  /**
   * Override whether OpenCode's auth.json file may be inspected.
   * Defaults to `true` when `OPENCODE_AUTH_FILE` is set or `env === process.env`.
   */
  allowOpenCodeAuthFile?: boolean;
  /** Fetch override for every LM Studio request (primarily for tests). */
  lmstudioFetch?: typeof fetch;
}

export interface CreateRouterResult {
  router: Router & TextEmbedder;
  /** Default embedding ladder; empty when no configured provider can embed text. */
  embeddingRoutes: readonly Route[];
  mode: AppMode;
  providers: ProviderSummary[];
  lmstudio: EffectiveLmStudioConfig;
  registeredProviderIds: readonly string[];
  openCodeAuthConfigured: boolean;
}

const OFFLINE_REPLY = "No API key set - add one to .env (see .env.example) to talk to a real model.";

function lastUserSummary(req: TransportRequest): string {
  const last = [...req.request.messages].reverse().find((m) => m.role === "user");
  const content = last?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const textParts: string[] = [];
  let attachments = 0;
  for (const part of content) {
    if (part.type === "text") {
      const trimmed = part.text.trim();
      if (trimmed) textParts.push(trimmed);
    } else {
      attachments += 1;
    }
  }
  const text = textParts.join(" ");
  if (attachments === 0) return text;
  const label = `${attachments} ${attachments === 1 ? "attachment" : "attachments"}`;
  return text ? `${text} [${label}]` : `[${label}]`;
}

function firstSystemText(req: TransportRequest): string {
  const sys = req.request.messages.find((m) => m.role === "system");
  if (!sys) return "";
  if (typeof sys.content === "string") return sys.content;
  if (!Array.isArray(sys.content)) return "";
  return sys.content
    .filter((part): part is { type: "text"; text: string } => part.type === "text")
    .map((part) => part.text)
    .join("\n");
}

function messageText(content: TransportRequest["request"]["messages"][number]["content"]): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part): part is { type: "text"; text: string } => part.type === "text")
    .map((part) => part.text)
    .join("\n");
}

function findGradeUserText(req: TransportRequest): string {
  for (let i = req.request.messages.length - 1; i >= 0; i -= 1) {
    const msg = req.request.messages[i];
    if (msg?.role !== "user") continue;
    const text = messageText(msg.content);
    if (text.includes("<learner_explanation>")) {
      return text;
    }
  }
  return lastUserSummary(req);
}

/** Offline Mode: a zero-secret transport that streams a deterministic reply (card-aware for tutor & active recall grading). */
function offlineTransport(): Transport {
  const reply = (req: TransportRequest) => {
    const systemText = firstSystemText(req);
    const gradeContext = extractRecallGradeContextFromSystemPrompt(systemText);
    if (gradeContext) {
      const graded = evaluateOfflineActiveRecall(
        gradeContext,
        extractLearnerExplanation(findGradeUserText(req)),
      );
      return JSON.stringify({
        verdict: graded.verdict,
        feedback: graded.feedback,
        matchedPoints: graded.matchedPoints,
        missingPoints: graded.missingPoints,
      });
    }
    const prompt = lastUserSummary(req);
    const cardContext = extractCardContextFromSystemPrompt(systemText);
    if (cardContext) {
      return buildOfflineCardTutorReply(cardContext, prompt);
    }
    return `${OFFLINE_REPLY}\n\nYou said: "${prompt.slice(0, 200)}"`;
  };
  return {
    async complete(req) {
      return { route: req.route, text: reply(req), toolCalls: [], finishReason: "stop" };
    },
    async *stream(req): AsyncIterable<StreamEvent> {
      yield { type: "start", route: req.route };
      for (const word of reply(req).split(/(?<= )/)) {
        if (req.signal.aborted) return;
        yield { type: "text-delta", text: word };
      }
      yield { type: "finish", route: req.route, reason: "stop" };
    },
  };
}

function resolveDefaultOpenCodeAuthPath(env: AppEnv): string | null {
  const home =
    process.platform === "win32"
      ? env.USERPROFILE?.trim() || env.HOME?.trim() || homedir()
      : env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
  if (!home) return null;
  return join(home, ".local", "share", "opencode", "auth.json");
}

export function resolveOpenCodeAuthFilePath(
  env: AppEnv,
  allowOpenCodeAuthFile?: boolean,
): string | null {
  const explicitAuthPath = env.OPENCODE_AUTH_FILE?.trim();
  if (explicitAuthPath?.toLowerCase() === "none") {
    return null;
  }
  const allow = allowOpenCodeAuthFile ?? (Boolean(explicitAuthPath) || env === process.env);
  if (!allow) return null;
  return explicitAuthPath || resolveDefaultOpenCodeAuthPath(env);
}

/**
 * Checks whether an OpenCode auth.json file contains a non-empty `opencode-go.key`
 * without ever returning or logging the secret itself.
 */
export function hasOpenCodeAuthFileKey(authPath: string | null): boolean {
  if (!authPath || !existsSync(authPath)) return false;
  try {
    const raw = readFileSync(authPath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    const entry = (parsed as Record<string, unknown>)["opencode-go"];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
    const key = (entry as Record<string, unknown>).key;
    return typeof key === "string" && key.trim().length > 0;
  } catch {
    return false;
  }
}

function resolveEnvLmStudioFallback(env: AppEnv): EffectiveLmStudioConfig {
  const baseUrlRaw = env.LMSTUDIO_BASE_URL?.trim();
  let model = DEFAULT_LMSTUDIO_MODEL;
  if (env.LMSTUDIO_MODEL?.trim()) {
    try {
      model = validateLmStudioModel(env.LMSTUDIO_MODEL);
    } catch {
      model = DEFAULT_LMSTUDIO_MODEL;
    }
  }
  if (baseUrlRaw) {
    try {
      const baseUrl = validateLmStudioBaseUrl(baseUrlRaw, { allowRemote: true });
      return {
        enabled: true,
        baseUrl,
        defaultModel: model,
        source: "env",
      };
    } catch {
      // Malformed env URL falls back cleanly to disabled default.
    }
  }
  return {
    enabled: false,
    baseUrl: DEFAULT_LMSTUDIO_BASE_URL,
    defaultModel: model,
    source: "default",
  };
}

/**
 * Re-validates the LM Studio URL right before the server connects to it, so a tampered or stale
 * config can never reach a blocked host. Returns `null` when the provider must not be registered.
 */
function resolveLmStudioProviderUrl(config: EffectiveLmStudioConfig, env: AppEnv): string | null {
  if (!config.enabled || !config.baseUrl) return null;
  try {
    const baseUrl = validateLmStudioBaseUrl(config.baseUrl, {
      allowRemote: config.source === "env" || isRemoteLmStudioAllowed(env),
    });
    // LM Studio serves its OpenAI-compatible API under /v1; accept a bare origin too.
    return new URL(baseUrl).pathname === "/" ? `${baseUrl}/v1` : baseUrl;
  } catch {
    return null;
  }
}

/** Resolves the LM Studio embedding model. It never falls back to the chat `defaultModel`. */
export function resolveLmStudioEmbeddingModel(env: AppEnv): string {
  try {
    return validateLmStudioModel(env.LMSTUDIO_EMBEDDING_MODEL);
  } catch {
    return DEFAULT_LMSTUDIO_EMBEDDING_MODEL;
  }
}

/**
 * Builds the multi-provider Router from server `env` and persisted LM Studio settings.
 * Supports Anthropic, OpenCode Go (env or auth.json), OpenAI, Google Gemini, and LM Studio, with clean Offline Mode fallback.
 * Keys are read strictly on the server and never serialized to clients.
 */
export function createRouter(
  env: AppEnv,
  options: CreateRouterOptions = {},
): CreateRouterResult {
  const anthropicKey = env.ANTHROPIC_API_KEY?.trim();
  const openaiKey = env.OPENAI_API_KEY?.trim();
  const opencodeKey = env.OPENCODE_API_KEY?.trim();
  const geminiApiKey = env.GEMINI_API_KEY?.trim();
  const googleApiKey = env.GOOGLE_API_KEY?.trim();
  const geminiKey = geminiApiKey || googleApiKey;

  const explicitAuthPath = env.OPENCODE_AUTH_FILE?.trim();
  const resolvedAuthPath = resolveOpenCodeAuthFilePath(env, options.allowOpenCodeAuthFile);
  const allowAuthFile = resolvedAuthPath !== null;
  const openCodeAuthHasKey = !opencodeKey && hasOpenCodeAuthFileKey(resolvedAuthPath);

  const lmstudioConfig = options.lmstudio ?? resolveEnvLmStudioFallback(env);
  const cooldowns = options.cooldowns ?? memoryCooldownStore();

  const anthropicModel = env.ANTHROPIC_MODEL?.trim() || "claude-sonnet-5-5";
  const opencodeModel = env.OPENCODE_MODEL?.trim() || "glm-5.4";
  const openaiModel = env.OPENAI_MODEL?.trim() || "gpt-6.2-sol";
  const geminiModel = env.GEMINI_MODEL?.trim() || "gemini-3.8-flash";
  const lmstudioModel = lmstudioConfig.defaultModel || DEFAULT_LMSTUDIO_MODEL;

  const anthropicProvider = anthropic({
    ...(anthropicKey ? { apiKey: anthropicKey } : {}),
    defaultModel: anthropicModel,
    models: [
      { id: anthropicModel, name: anthropicModel },
      { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
      { id: "claude-haiku-5-5", name: "Claude Haiku 5.5" },
      { id: "claude-opus-5-5", name: "Claude Opus 5.5" },
    ].filter((m, i, arr) => arr.findIndex((x) => x.id === m.id) === i),
  });

  const opencodeProvider = opencodeGo({
    ...(opencodeKey ? { apiKey: opencodeKey } : {}),
    ...(allowAuthFile
      ? {
          credentialSource: openCodeAuthFile(
            explicitAuthPath ? { path: explicitAuthPath } : undefined,
          ),
        }
      : {}),
    defaultModel: opencodeModel,
    models: [
      { id: opencodeModel, name: opencodeModel },
      { id: "glm-5.4", name: "GLM 5.4" },
      { id: "muse-ember-1.1", name: "Muse Ember 1.1" },
      { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" },
      { id: "gpt-6-luna", name: "GPT-6 Luna" },
      { id: "claude-haiku-5-5", name: "Claude Haiku 5.5" },
    ].filter((m, i, arr) => arr.findIndex((x) => x.id === m.id) === i),
  });

  const openaiProvider = openai({
    ...(openaiKey ? { apiKey: openaiKey } : {}),
    defaultModel: openaiModel,
    models: [
      { id: openaiModel, name: openaiModel },
      { id: "gpt-6.2-sol", name: "GPT-6.2 Sol" },
      { id: "gpt-6-luna", name: "GPT-6 Luna" },
    ].filter((m, i, arr) => arr.findIndex((x) => x.id === m.id) === i),
  });

  const defaultGeminiModels = [
    { id: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
    { id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
    { id: "gemini-4-carbon", name: "Gemini 4 Carbon" },
    { id: "gemini-3.5-flash", name: "Gemini 3.5 Flash" },
  ];
  const geminiProvider = gemini({
    ...(geminiKey ? { apiKey: geminiKey } : {}),
    defaultModel: geminiModel,
    models: defaultGeminiModels.some((m) => m.id === geminiModel)
      ? defaultGeminiModels
      : [{ id: geminiModel, name: geminiModel }, ...defaultGeminiModels],
  });

  const lmstudioUrl = resolveLmStudioProviderUrl(lmstudioConfig, env);
  const lmstudioConfigured = lmstudioUrl !== null;
  const lmstudioProvider = lmstudioUrl
    ? lmstudio({
        id: "lmstudio",
        baseURL: lmstudioUrl,
        defaultModel: lmstudioModel,
        models: [{ id: lmstudioModel, name: lmstudioModel }],
        // One failing local model must not block another one, nor a corrected endpoint URL.
        quotaScope: (route) => `lmstudio:${lmstudioUrl}:${route.model}`,
        ...(options.lmstudioFetch ? { fetch: options.lmstudioFetch } : {}),
      })
    : null;

  const providersSummary: ProviderSummary[] = [
    {
      id: "anthropic",
      label: "Anthropic",
      configured: Boolean(anthropicKey),
      source: anthropicKey ? "env" : "none",
      defaultModel: anthropicModel,
      envVar: "ANTHROPIC_API_KEY",
    },
    {
      id: "opencode-go",
      label: "OpenCode Go",
      configured: Boolean(opencodeKey) || openCodeAuthHasKey,
      source: opencodeKey ? "env" : openCodeAuthHasKey ? "auth_file" : "none",
      defaultModel: opencodeModel,
      envVar: "OPENCODE_API_KEY",
    },
    {
      id: "openai",
      label: "OpenAI",
      configured: Boolean(openaiKey),
      source: openaiKey ? "env" : "none",
      defaultModel: openaiModel,
      envVar: "OPENAI_API_KEY",
    },
    {
      id: "gemini",
      label: "Google Gemini",
      configured: Boolean(geminiKey),
      source: geminiKey ? "env" : "none",
      defaultModel: geminiModel,
      envVar: geminiApiKey ? "GEMINI_API_KEY" : googleApiKey ? "GOOGLE_API_KEY" : "GEMINI_API_KEY",
    },
    {
      id: "lmstudio",
      label: "LM Studio",
      configured: lmstudioConfigured,
      source: lmstudioConfigured ? (lmstudioConfig.source === "saved" ? "saved" : "env") : "none",
      defaultModel: lmstudioModel,
      envVar: "LMSTUDIO_BASE_URL",
      baseUrl: lmstudioConfig.baseUrl,
    },
  ];

  // Every step of an embedding ladder must share one Embedding Space, so the default is a single step:
  // the local model when LM Studio is configured, else the first configured cloud provider.
  // OpenAI and Gemini models come from the kit's KNOWN_EMBEDDING_MODELS catalog.
  const lmstudioEmbeddingModel = resolveLmStudioEmbeddingModel(env);
  const embeddingRoutes: Route[] = lmstudioConfigured
    ? [{ provider: "lmstudio", model: lmstudioEmbeddingModel }]
    : ([openaiKey ? "openai" : null, geminiKey ? "gemini" : null] as const)
        .flatMap((id) => {
          const model = id && KNOWN_EMBEDDING_MODELS[id].find((entry) => entry.default)?.id;
          return id && model ? [{ provider: id, model }] : [];
        })
        .slice(0, 1);
  const embedding: EmbeddingConfig = {
    timeoutMs: EMBEDDING_TIMEOUT_MS,
    ...(embeddingRoutes.length > 0 ? { routes: embeddingRoutes } : {}),
    ...(lmstudioConfigured
      ? {
          models: [
            {
              provider: "lmstudio",
              id: lmstudioEmbeddingModel,
              ...(lmstudioEmbeddingModel === DEFAULT_LMSTUDIO_EMBEDDING_MODEL
                ? { label: "Qwen3 Embedding 8B", dimensions: 4096 }
                : { label: lmstudioEmbeddingModel }),
              default: true,
            },
          ],
        }
      : {}),
  };

  const configuredIds = providersSummary.filter((p) => p.configured).map((p) => p.id);

  if (configuredIds.length === 0) {
    const offline = custom({
      id: "offline",
      defaultModel: "offline",
      models: [{ id: "offline", name: "Offline" }],
      transport: offlineTransport(),
    });
    const offlineProviders: ProviderConfig[] = [
      offline,
      anthropicProvider,
      opencodeProvider,
      openaiProvider,
      geminiProvider,
    ];
    return {
      router: pelen({
        env,
        providers: offlineProviders,
        fallback: ["offline", "anthropic", "opencode-go", "openai", "gemini"],
        cooldowns,
        embedding,
      }),
      embeddingRoutes,
      mode: "offline",
      providers: providersSummary,
      lmstudio: lmstudioConfig,
      registeredProviderIds: ["offline", "anthropic", "opencode-go", "openai", "gemini"],
      openCodeAuthConfigured: openCodeAuthHasKey,
    };
  }

  const liveProviders: ProviderConfig[] = [
    anthropicProvider,
    opencodeProvider,
    openaiProvider,
    geminiProvider,
    ...(lmstudioProvider ? [lmstudioProvider] : []),
  ];
  const registeredIds = liveProviders.map((p) => p.id ?? p.kind);
  const unconfiguredIds = registeredIds.filter(
    (id) => !configuredIds.includes(id as ProviderSummary["id"]),
  );
  const fallbackOrder = [...configuredIds, ...unconfiguredIds];

  return {
    router: pelen({
      env,
      providers: liveProviders,
      fallback: fallbackOrder,
      cooldowns,
      embedding,
      ...(lmstudioProvider
        ? {
            transcription: {
              routes: ["openai", "gemini", "lmstudio"],
              models: [{ provider: "lmstudio", id: lmstudioModel, label: lmstudioModel }],
            },
          }
        : {}),
    }),
    embeddingRoutes,
    mode: "live",
    providers: providersSummary,
    lmstudio: lmstudioConfig,
    registeredProviderIds: registeredIds,
    openCodeAuthConfigured: openCodeAuthHasKey,
  };
}
