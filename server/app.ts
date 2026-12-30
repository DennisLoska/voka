import type { Database } from "bun:sqlite";
import {
  PelenError,
  memoryCooldownStore,
  type CapabilitySettings,
  type Route,
  type Router,
  type RouterCapabilitySettings,
  type TextEmbedder,
} from "@pelen/kit/ai";
import { CHAT_PROTOCOL_HEADER, CHAT_PROTOCOL_VERSION } from "@pelen/kit/chat";
import {
  createAiSettingsService,
  createChatEngine,
  createChatHandler,
  memoryAttachmentStore,
  memorySessionStore,
  type AiChatRouting,
  type AiLadderStore,
} from "@pelen/kit/chat/server";
import {
  aiSettingsFeature,
  chatFeature,
  createPelenServer,
} from "@pelen/kit/server";
import { Hono, type Context } from "hono";
import {
  EMBEDDING_LADDER_SCOPE,
  createSqliteAiLadderStore,
  createSqliteDisabledModelStore,
  createSqliteModelOverrideStore,
  createSqliteVoiceOverrideStore,
  isRemoteLmStudioAllowed,
  resolveEffectiveLmStudioConfig,
  validateLmStudioConfigInput,
  writeSavedLmStudioConfig,
  type EffectiveLmStudioConfig,
} from "./ai-store.ts";
import {
  ValidationError,
  openDb,
  seedFromFileIfEmpty,
  type CardWithDomainRow,
} from "./db.ts";
import { scheduleCardReindex, type CardEmbedder, type EmbeddingServiceOptions } from "./embeddings.ts";
import {
  ACTIVE_RECALL_GRADE_SCHEMA,
  MAX_EXPLANATION_CHARS,
  buildActiveRecallGradeSystemPrompt,
  buildActiveRecallGradeUserMessage,
  isValidRecallDirection,
  type RecallDirection,
} from "./grader.ts";
import {
  createGetCardRecallHistoryTool,
  recordRecallAttempt,
} from "./recall-history.ts";
import {
  createRouter,
  hasOpenCodeAuthFileKey,
  resolveOpenCodeAuthFilePath,
  type AppEnv,
  type AppMode,
  type ProviderSummary,
} from "./router.ts";
import { createVocaRoutes } from "./routes/voka.ts";
import {
  buildCardTutorSystemPrompt,
  getCardWithDomainById,
} from "./tutor.ts";

export interface CreateAppOptions {
  db?: Database;
  autoSeed?: boolean;
  seedPath?: string;
  now?: () => Date;
  /** Optional custom Router override (primarily for tests). */
  router?: Router & TextEmbedder;
  /** Optional mode override when supplying a custom `router`. */
  mode?: AppMode;
  /** Optional fetch override for every LM Studio request (primarily for tests). */
  lmstudioFetch?: typeof fetch;
  /** Delay before a failed background reindex runs again (primarily for tests). */
  reindexRetryMs?: number;
}

interface TutorContext {
  principal: string;
  card: CardWithDomainRow;
}

interface ActiveRouterSnapshot {
  router: Router & TextEmbedder;
  embeddingRoutes: readonly Route[];
  mode: AppMode;
  providers: ProviderSummary[];
  lmstudio: EffectiveLmStudioConfig;
  registeredProviderIds: ReadonlySet<string>;
  openCodeAuthConfigured: boolean;
}

const RUNTIME_MAX_BODY_BYTES = 16_384;
const GRADE_MAX_BODY_BYTES = 16_384;

function normalizeOriginHost(url: URL): string {
  const host = url.hostname.toLowerCase();
  const port = url.port;
  if (!port) return host;
  if ((url.protocol === "http:" && port === "80") || (url.protocol === "https:" && port === "443")) {
    return host;
  }
  return `${host}:${port}`;
}

/**
 * Matches `@pelen/kit`'s Origin Guard semantics:
 * - Compares host (not scheme) so TLS-terminating reverse proxies work cleanly.
 * - Allows only `Sec-Fetch-Site: same-origin` or `none` (rejects `same-site` and `cross-site`).
 */
function checkSameOrigin(c: Context): Response | null {
  const secFetchSite = c.req.header("sec-fetch-site")?.trim().toLowerCase();
  if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
    return c.json({ error: "Cross-origin request forbidden" }, 403);
  }

  const origin = c.req.header("origin")?.trim();
  if (origin) {
    let originUrl: URL;
    try {
      originUrl = new URL(origin);
    } catch {
      return c.json({ error: "Cross-origin request forbidden" }, 403);
    }
    if (originUrl.protocol !== "http:" && originUrl.protocol !== "https:") {
      return c.json({ error: "Cross-origin request forbidden" }, 403);
    }
    const reqUrl = new URL(c.req.url);
    const reqHostHeader = c.req.header("host")?.trim().toLowerCase();
    const expectedHost = reqHostHeader || normalizeOriginHost(reqUrl);
    const actualHost = normalizeOriginHost(originUrl);
    if (actualHost !== expectedHost && actualHost !== reqUrl.host.toLowerCase()) {
      return c.json({ error: "Cross-origin request forbidden" }, 403);
    }
  }
  return null;
}

function checkJsonContentType(c: Context): Response | null {
  const raw = c.req.header("content-type") ?? "";
  const mediaType = raw.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (mediaType !== "application/json") {
    return c.json({ error: "Content-Type must be application/json" }, 415);
  }
  return null;
}

async function readBoundedJson(
  req: Request,
  maxBytes: number,
): Promise<{ ok: true; value: unknown } | { ok: false; status: 400 | 413; error: string }> {
  const declared = req.headers.get("content-length")?.trim();
  if (declared && /^\d+$/.test(declared) && Number(declared) > maxBytes) {
    return { ok: false, status: 413, error: "Request body too large" };
  }

  if (!req.body) {
    return { ok: false, status: 400, error: "Request body must be valid JSON" };
  }

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => undefined);
          return { ok: false, status: 413, error: "Request body too large" };
        }
        chunks.push(value);
      }
    }
  } catch {
    return { ok: false, status: 400, error: "Could not read request body" };
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  try {
    const text = new TextDecoder().decode(combined);
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, status: 400, error: "Request body must be valid JSON" };
  }
}

function parseCardId(raw: string | undefined): number | null {
  if (!raw || !/^\d+$/.test(raw.trim())) return null;
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value <= 0) return null;
  return value;
}

/**
 * Wraps a swappable `Router` behind a stable object reference so `createPelenServer`
 * and `createChatEngine` keep persistent session locks and cooldowns when LM Studio
 * runtime settings change.
 */
function createDelegatingRouter(
  getCurrent: () => Router & TextEmbedder,
): Router & TextEmbedder {
  const initial = getCurrent();
  const delegateCapability = (name: keyof RouterCapabilitySettings): CapabilitySettings => {
    const settings = () => {
      const current = getCurrent().capabilitySettings;
      if (!current) {
        throw new Error("Router does not support capability settings");
      }
      return current[name];
    };
    return {
      status: (opts) => settings().status(opts),
      validateRoutes: (routes) => settings().validateRoutes(routes),
      listProviderModels: (provider, opts) => settings().listProviderModels(provider, opts),
    };
  };
  return {
    embed: (req) => getCurrent().embed(req),
    complete: (req) => getCurrent().complete(req),
    stream: (req) => getCurrent().stream(req),
    completeObject: (req) => getCurrent().completeObject(req),
    transcribe: (req) => getCurrent().transcribe(req),
    status: (opts) => getCurrent().status(opts),
    listModels: (opts) => getCurrent().listModels(opts),
    ...(initial.ladderSettings
      ? {
          ladderSettings: {
            validateLadder: (ladder) => {
              const settings = getCurrent().ladderSettings;
              if (!settings) {
                throw new Error("Router does not support ladder settings");
              }
              return settings.validateLadder(ladder);
            },
            listProviderModels: (provider, opts) => {
              const settings = getCurrent().ladderSettings;
              if (!settings) {
                throw new Error("Router does not support ladder settings");
              }
              return settings.listProviderModels(provider, opts);
            },
          },
        }
      : {}),
    ...(initial.capabilitySettings
      ? {
          capabilitySettings: {
            embedding: delegateCapability("embedding"),
            image: delegateCapability("image"),
            transcription: delegateCapability("transcription"),
          },
        }
      : {}),
    ...(initial.modelSettings
      ? {
          modelSettings: {
            allows: (route) => getCurrent().modelSettings?.allows(route) ?? false,
            listProviderModels: (provider, opts) => {
              const settings = getCurrent().modelSettings;
              if (!settings) {
                throw new Error("Router does not support model settings");
              }
              return settings.listProviderModels(provider, opts);
            },
          },
        }
      : {}),
    ...(initial.transcriptionSettings
      ? {
          transcriptionSettings: {
            status: (opts) => {
              const settings = getCurrent().transcriptionSettings;
              if (!settings) {
                throw new Error("Router does not support transcription settings");
              }
              return settings.status(opts);
            },
            allows: (route) => getCurrent().transcriptionSettings?.allows(route) ?? false,
          },
        }
      : {}),
  };
}

/** Builds the HTTP app: Voka REST routes, card-aware tutor, AI runtime config, and Pelen routes under /api. */
export function createApp(env: AppEnv, options: CreateAppOptions = {}): Hono {
  const db = options.db ?? openDb(env.VOKA_DB_PATH);
  if (!options.db && options.autoSeed !== false) {
    seedFromFileIfEmpty(db, options.seedPath, env);
  }

  const getNow = options.now ?? (() => new Date());
  const allowRemoteLmStudio = isRemoteLmStudioAllowed(env);
  const openCodeAuthPath = resolveOpenCodeAuthFilePath(env);

  // Persistent SQLite stores for AI routing preferences + shared cooldowns across runtime updates.
  const cooldowns = memoryCooldownStore();
  const ladderStore = createSqliteAiLadderStore(db, { now: getNow });
  const disabledModelStore = createSqliteDisabledModelStore(db, { now: getNow });
  const overrideStore = createSqliteModelOverrideStore(db, { now: getNow });
  const voiceOverrideStore = createSqliteVoiceOverrideStore(db, { now: getNow });

  const buildActiveSnapshot = (): ActiveRouterSnapshot => {
    const lmstudio = resolveEffectiveLmStudioConfig(db, env);
    if (options.router) {
      const summary = createRouter(env, { lmstudio, cooldowns });
      return {
        router: options.router,
        embeddingRoutes: summary.embeddingRoutes,
        mode: options.mode ?? "live",
        providers: summary.providers,
        lmstudio,
        // Custom injected routers own their own provider IDs; do not filter overrides against default IDs.
        registeredProviderIds: new Set<string>(),
        openCodeAuthConfigured: summary.openCodeAuthConfigured,
      };
    }

    const created = createRouter(env, {
      lmstudio,
      cooldowns,
      ...(options.lmstudioFetch ? { lmstudioFetch: options.lmstudioFetch } : {}),
    });
    return {
      router: created.router,
      embeddingRoutes: created.embeddingRoutes,
      mode: created.mode,
      providers: created.providers,
      lmstudio: created.lmstudio,
      registeredProviderIds: new Set(created.registeredProviderIds),
      openCodeAuthConfigured: created.openCodeAuthConfigured,
    };
  };

  let active = buildActiveSnapshot();

  const refreshIfOpenCodeAuthChanged = () => {
    if (options.router || env.OPENCODE_API_KEY?.trim() || !openCodeAuthPath) {
      return;
    }
    const nowHasAuth = hasOpenCodeAuthFileKey(openCodeAuthPath);
    if (nowHasAuth !== active.openCodeAuthConfigured) {
      active = buildActiveSnapshot();
    }
  };

  /**
   * Reads the persisted Model Override, ignoring any stale override whose provider
   * is no longer registered (e.g., after disabling LM Studio or leaving Offline Mode).
   */
  const getValidOverride = () => {
    refreshIfOpenCodeAuthChanged();
    const saved = overrideStore.getOverride();
    if (!saved) return null;
    if (
      active.registeredProviderIds.size > 0 &&
      !active.registeredProviderIds.has(saved.provider)
    ) {
      return null;
    }
    return saved;
  };

  /**
   * Reads the persisted Voice Transcription Override, ignoring any stale override whose
   * provider is no longer registered or no longer allowed for transcription.
   */
  const getValidVoiceOverride = () => {
    refreshIfOpenCodeAuthChanged();
    const saved = voiceOverrideStore.getOverride();
    if (!saved) return null;
    if (
      active.registeredProviderIds.size > 0 &&
      !active.registeredProviderIds.has(saved.provider)
    ) {
      return null;
    }
    if (
      active.router.transcriptionSettings &&
      !active.router.transcriptionSettings.allows(saved)
    ) {
      return null;
    }
    return saved;
  };

  // Single stable Router proxy + single ChatEngine instances so session locks are never bypassed.
  const delegatingRouter = createDelegatingRouter(() => {
    refreshIfOpenCodeAuthChanged();
    return active.router;
  });

  const savedEmbeddingLadder = createSqliteAiLadderStore(db, {
    scope: EMBEDDING_LADDER_SCOPE,
    now: getNow,
  });
  /** Rebuilds the card index after a save when the ladder now uses another Embedding Space. */
  const embeddingLadderStore: AiLadderStore = {
    read: (ctx) => savedEmbeddingLadder.read(ctx),
    async compareAndSet(ctx, input) {
      const result = await savedEmbeddingLadder.compareAndSet(ctx, input);
      if (result.ok) scheduleCardReindex(db, embeddingOptions);
      return result;
    },
  };

  const generalRecallHistoryTool = createGetCardRecallHistoryTool<undefined>(db);

  const pelen = createPelenServer({
    router: delegatingRouter,
    // Open by default: every caller is allowed. Before exposing publicly, add authorize.
    // Logs the error class only, never the message (it may echo provider responses).
    onError: (err, info) =>
      console.error(`[pelen:${info.feature}]`, err instanceof Error ? err.name : "unknown"),
    health: {
      details: () => {
        refreshIfOpenCodeAuthChanged();
        return { mode: active.mode };
      },
    },
    chat: chatFeature({
      system:
        "You are Voka's concise, helpful vocabulary and concept mastery assistant. Help the learner understand concepts, compare adjacent terms, and build durable mental models. You have access to the get_card_recall_history tool whenever the learner asks about their past active-recall answers, mistakes, strengths, or weaknesses on a card. Do not use the emdash character.",
      tools: [generalRecallHistoryTool],
      attachments: {
        principal: () => "default",
        store: memoryAttachmentStore(),
      },
      voice: true,
    }),
    settings: aiSettingsFeature({
      ladder: { store: ladderStore },
      models: { store: disabledModelStore },
      ...(delegatingRouter.transcriptionSettings
        ? {
            voice: {
              getOverride: () => getValidVoiceOverride(),
              setOverride: (_ctx, override) => voiceOverrideStore.setOverride(override),
            },
          }
        : {}),
      ...(delegatingRouter.capabilitySettings
        ? { capabilities: { embedding: { store: embeddingLadderStore } } }
        : {}),
      getOverride: () => getValidOverride(),
      setOverride: (_ctx, override) => overrideStore.setOverride(override),
      now: getNow,
    }),
  });

  /** Resolves the saved chat and embedding ladders for requests outside the Pelen chat routes. */
  const routingService = createAiSettingsService({
    router: delegatingRouter,
    ...(delegatingRouter.capabilitySettings
      ? { capabilityLadders: { embedding: embeddingLadderStore } }
      : {}),
    ...(delegatingRouter.ladderSettings ? { ladderStore } : {}),
    ...(delegatingRouter.modelSettings ? { disabledModelStore } : {}),
    getOverride: () => getValidOverride(),
    setOverride: (_ctx, override) => overrideStore.setOverride(override),
    now: getNow,
  });

  const cardEmbedder: CardEmbedder = {
    async resolveRoutes() {
      refreshIfOpenCodeAuthChanged();
      const saved = await routingService.capabilities?.resolveRoutes(undefined, "embedding");
      // A saved ladder whose provider is gone must not send card text to another provider: the user
      // may have picked a local model on purpose. Voka then uses local semantic vectors.
      const hasSavedLadder = (await savedEmbeddingLadder.read(undefined)).routes !== null;
      // An injected Router owns its default ladder and provider IDs.
      if (options.router) {
        if (saved || hasSavedLadder) return saved ?? [];
        return (await options.router.capabilitySettings?.embedding.status())?.routes ?? [];
      }
      const ladder = saved ?? (hasSavedLadder ? [] : active.embeddingRoutes);
      return ladder.filter((route) =>
        active.providers.some((provider) => provider.id === route.provider && provider.configured),
      );
    },
    embed: (request) => delegatingRouter.embed(request),
  };

  const embeddingOptions: EmbeddingServiceOptions = {
    embedder: cardEmbedder,
    now: getNow,
    ...(options.reindexRetryMs !== undefined ? { retryDelayMs: options.reindexRetryMs } : {}),
  };

  const tutorEngine = createChatEngine<TutorContext>({
    router: delegatingRouter,
    store: memorySessionStore<TutorContext>({
      principal: (ctx) => ctx.principal,
    }),
    system: (ctx) => buildCardTutorSystemPrompt(ctx.card),
    tools: (ctx) => [
      createGetCardRecallHistoryTool<TutorContext>(db, {
        getDefaultCardId: () => ctx.card.id,
      }),
    ],
    resolveRouting: async () => {
      refreshIfOpenCodeAuthChanged();
      if (routingService.ladder) {
        return routingService.ladder.resolveRouting(undefined);
      }
      const override = getValidOverride();
      return override ? { override } : {};
    },
    usageAttribution: (ctx, { sessionId }) => ({
      scope: "chat",
      sessionId,
      tags: { surface: "card-tutor", cardId: String(ctx.card.id) },
    }),
    onError: (err) =>
      console.error("[voka:tutor]", err instanceof Error ? err.name : "unknown"),
  });

  const app = new Hono();

  // AI provider runtime configuration & status (zero secrets; persists LM Studio config in SQLite).
  app.get("/api/ai/runtime", (c) => {
    refreshIfOpenCodeAuthChanged();
    c.header("cache-control", "no-store");
    return c.json({
      mode: active.mode,
      lmstudio: active.lmstudio,
      providers: active.providers,
    });
  });

  app.put("/api/ai/runtime", async (c) => {
    const originErr = checkSameOrigin(c);
    if (originErr) return originErr;
    const ctErr = checkJsonContentType(c);
    if (ctErr) return ctErr;

    const parsed = await readBoundedJson(c.req.raw, RUNTIME_MAX_BODY_BYTES);
    if (!parsed.ok) {
      return c.json({ error: parsed.error }, parsed.status);
    }

    const body = parsed.value;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json({ error: "Request body must be a JSON object" }, 400);
    }

    const record = body as Record<string, unknown>;
    const lmstudioPayload = record.lmstudio !== undefined ? record.lmstudio : record;

    try {
      const validated = validateLmStudioConfigInput(lmstudioPayload, {
        allowRemote: allowRemoteLmStudio,
      });
      writeSavedLmStudioConfig(db, validated, getNow(), {
        allowRemote: allowRemoteLmStudio,
      });
      active = buildActiveSnapshot();

      // Clear a persisted override if its provider was just removed (e.g. disabling LM Studio).
      const currentOverride = overrideStore.getOverride();
      if (
        currentOverride &&
        active.registeredProviderIds.size > 0 &&
        !active.registeredProviderIds.has(currentOverride.provider)
      ) {
        overrideStore.setOverride(null);
      }

      // Another endpoint or, once LM Studio is off, another provider may now be the default embedder.
      // This keeps an index that is still valid, and stops new reads from joining one on the old endpoint.
      scheduleCardReindex(db, embeddingOptions);

      const currentVoiceOverride = voiceOverrideStore.getOverride();
      if (
        currentVoiceOverride &&
        ((active.registeredProviderIds.size > 0 &&
          !active.registeredProviderIds.has(currentVoiceOverride.provider)) ||
          (active.router.transcriptionSettings &&
            !active.router.transcriptionSettings.allows(currentVoiceOverride)))
      ) {
        voiceOverrideStore.setOverride(null);
      }

      c.header("cache-control", "no-store");
      return c.json({
        mode: active.mode,
        lmstudio: active.lmstudio,
        providers: active.providers,
      });
    } catch (err) {
      if (err instanceof ValidationError) {
        return c.json({ error: err.message }, 400);
      }
      console.error("[voka:ai-runtime]", err instanceof Error ? err.name : "unknown");
      return c.json({ error: "Failed to save AI runtime settings" }, 500);
    }
  });

  // Active recall AI grading endpoint (structured output via @pelen/kit/ai completeObject).
  app.post("/api/review/grade", async (c) => {
    c.header("cache-control", "no-store");

    const originErr = checkSameOrigin(c);
    if (originErr) return originErr;
    const ctErr = checkJsonContentType(c);
    if (ctErr) return ctErr;

    const parsed = await readBoundedJson(c.req.raw, GRADE_MAX_BODY_BYTES);
    if (!parsed.ok) {
      return c.json({ error: parsed.error }, parsed.status);
    }

    const body = parsed.value;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json({ error: "Request body must be a JSON object" }, 400);
    }

    const record = body as Record<string, unknown>;
    const cardId = record.cardId;
    if (typeof cardId !== "number" || !Number.isSafeInteger(cardId) || cardId <= 0) {
      return c.json({ error: "cardId must be a positive integer" }, 400);
    }

    const rawExplanation = record.explanation;
    if (typeof rawExplanation !== "string") {
      return c.json({ error: "explanation must be a string" }, 400);
    }
    const explanation = rawExplanation.trim();
    if (!explanation) {
      return c.json({ error: "explanation cannot be empty" }, 400);
    }
    if (explanation.length > MAX_EXPLANATION_CHARS) {
      return c.json(
        { error: `explanation must be at most ${MAX_EXPLANATION_CHARS} characters` },
        400,
      );
    }

    let direction: RecallDirection = "term-first";
    if (record.direction !== undefined) {
      if (!isValidRecallDirection(record.direction)) {
        return c.json(
          { error: "direction must be 'term-first' or 'paraphrase-first'" },
          400,
        );
      }
      direction = record.direction;
    }

    const card = getCardWithDomainById(db, cardId);
    if (!card) {
      return c.json({ error: "Card not found" }, 404);
    }

    try {
      refreshIfOpenCodeAuthChanged();
      const modeSnapshot = active.mode;

      let routeSelection:
        | { provider: string; model: string }
        | { ladder: NonNullable<AiChatRouting["ladder"]> }
        | Record<string, never> = {};

      if (modeSnapshot === "offline" && !options.router) {
        // In Offline Mode, always route deterministically to the offline evaluator regardless of
        // any persisted live-provider ladder or override left over in SQLite.
        routeSelection = { provider: "offline", model: "offline" };
      } else {
        const routing: AiChatRouting = routingService.ladder
          ? await routingService.ladder.resolveRouting(undefined)
          : (() => {
              const override = getValidOverride();
              return override ? { override } : {};
            })();
        if (routing.override) {
          routeSelection = {
            provider: routing.override.provider,
            model: routing.override.model,
          };
        } else if (routing.ladder) {
          routeSelection = { ladder: routing.ladder };
        }
      }

      // Omit sampling parameters (such as temperature) for cross-model compatibility:
      // newer Anthropic Messages models reject `temperature` with invalid_request_error.
      const structured = await delegatingRouter.completeObject({
        messages: [
          { role: "system", content: buildActiveRecallGradeSystemPrompt(card, direction) },
          { role: "user", content: buildActiveRecallGradeUserMessage(explanation) },
        ],
        schema: ACTIVE_RECALL_GRADE_SCHEMA,
        ...routeSelection,
        maxTokens: 1536,
        timeoutMs: 25_000,
        signal: c.req.raw.signal,
        attribution: {
          scope: "review-grade",
          tags: { surface: "active-recall", cardId: String(card.id) },
        },
      });

      const persistedAttempt = recordRecallAttempt(db, {
        cardId: card.id,
        direction,
        userInput: explanation,
        correct: structured.value.correct,
        verdict: structured.value.verdict,
        feedback: structured.value.feedback,
        matchedPoints: structured.value.matchedPoints,
        missingPoints: structured.value.missingPoints,
        provider: structured.completion.route.provider,
        model: structured.completion.route.model,
        mode: modeSnapshot,
        createdAt: getNow().toISOString(),
      });

      return c.json({
        attemptId: persistedAttempt.id,
        cardId: card.id,
        correct: structured.value.correct,
        verdict: structured.value.verdict,
        feedback: structured.value.feedback,
        matchedPoints: structured.value.matchedPoints,
        missingPoints: structured.value.missingPoints,
        mode: modeSnapshot,
        route: structured.completion.route,
      });
    } catch (err) {
      if (err instanceof PelenError) {
        console.error("[voka:grade]", err.name, err.code);
        if (err.code === "aborted") {
          return c.json({ error: "Grading request was cancelled" }, 408);
        }
        if (err.code === "invalid_output") {
          return c.json(
            {
              error:
                "AI returned an invalid grading response. Please try again or flip manually.",
            },
            502,
          );
        }
        if (
          err.code === "routes_exhausted" ||
          err.code === "rate_limited" ||
          err.code === "provider_unavailable" ||
          err.code === "timeout" ||
          err.code === "auth" ||
          err.code === "policy" ||
          err.code === "unsupported_capability" ||
          err.code === "model_not_allowed" ||
          err.code === "route_unresolved"
        ) {
          return c.json(
            {
              error:
                "AI grading service is temporarily unavailable. You can still flip and rate manually.",
            },
            503,
          );
        }
      } else {
        console.error("[voka:grade]", err instanceof Error ? err.name : "unknown");
      }
      return c.json({ error: "Failed to grade explanation" }, 500);
    }
  });

  // Card-aware AI Tutor SSE chat endpoint.
  app.post("/api/tutor/chat", async (c) => {
    const originErr = checkSameOrigin(c);
    if (originErr) return originErr;
    const ctErr = checkJsonContentType(c);
    if (ctErr) return ctErr;

    const protocol = c.req.header(CHAT_PROTOCOL_HEADER);
    if (protocol !== String(CHAT_PROTOCOL_VERSION)) {
      return c.json(
        { error: `Missing or unsupported ${CHAT_PROTOCOL_HEADER} header` },
        400,
      );
    }

    const rawCardId = c.req.query("cardId") ?? c.req.header("x-voka-card-id");
    const cardId = parseCardId(rawCardId);
    if (cardId === null) {
      return c.json({ error: "cardId query parameter must be a positive integer" }, 400);
    }

    const card = getCardWithDomainById(db, cardId);
    if (!card) {
      return c.json({ error: "Card not found" }, 404);
    }

    const handler = createChatHandler<TutorContext>({
      engine: tutorEngine,
      authorize: () => ({ principal: `card:${card.id}`, card }),
      heartbeatMs: 15_000,
      onError: (err) =>
        console.error("[voka:tutor]", err instanceof Error ? err.name : "unknown"),
    });

    return handler(c.req.raw);
  });

  app.route(
    "/api",
    createVocaRoutes(db, {
      now: getNow,
      embedding: embeddingOptions,
    }),
  );
  app.all("/api/*", (c) => pelen(c.req.raw));
  return app;
}
