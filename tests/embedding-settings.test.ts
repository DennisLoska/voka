import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, unlinkSync, rmdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PelenError } from "@pelen/kit/ai";
import { capabilityState, type AiSettingsSnapshot } from "@pelen/kit/chat";
import { writeSavedLmStudioConfig } from "../server/ai-store.ts";
import { createApp } from "../server/app.ts";
import { openDb, upsertDeck } from "../server/db.ts";
import { LOCAL_EMBEDDING_MODEL, type ReindexResultDTO } from "../server/embeddings.ts";
import { createRouter } from "../server/router.ts";

const BASE = "http://127.0.0.1:3010";
const LM_URL = "http://127.0.0.1:1234/v1";
const QWEN = "text-embedding-qwen3-embedding-8b";
const NOMIC = "text-embedding-nomic-embed-text-v1.5";
const CHAT_MODEL = "qwen-chat-model";
const LM_ENV = { LMSTUDIO_BASE_URL: LM_URL, LMSTUDIO_MODEL: CHAT_MODEL, OPENCODE_AUTH_FILE: "none" };

/** Minimal LM Studio server: one chat model, two embedding models with different vector lengths. */
function fakeLmStudio() {
  const embedCalls: Array<{ url: string; model: string; size: number }> = [];
  const state = { chatStatus: 200, embedStatus: 200, chatCalls: 0 };
  const lmstudioFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.endsWith("/api/v1/models")) {
      return Response.json({
        models: [
          { key: CHAT_MODEL, type: "llm", loaded_instances: [{ id: CHAT_MODEL }] },
          { key: QWEN, type: "embedding", loaded_instances: [{ id: QWEN }] },
          { key: NOMIC, type: "embedding", loaded_instances: [] },
        ],
      });
    }
    if (url.endsWith("/models")) {
      return Response.json({ data: [CHAT_MODEL, QWEN, NOMIC].map((id) => ({ id })) });
    }
    const body = JSON.parse(String(init?.body ?? "{}")) as { model: string; input: string[] };
    if (url.endsWith("/embeddings")) {
      embedCalls.push({ url, model: body.model, size: body.input.length });
      if (state.embedStatus !== 200) return new Response("down", { status: state.embedStatus });
      const length = body.model === QWEN ? 4 : 3;
      return Response.json({
        data: body.input.map((_text, index) => ({
          index,
          embedding: Array.from({ length }, (_v, i) => (i === index % length ? 1 : 0.1)),
        })),
      });
    }
    state.chatCalls += 1;
    if (state.chatStatus !== 200) {
      return Response.json({ error: { message: "busy" } }, { status: state.chatStatus });
    }
    return Response.json({
      id: "c1",
      object: "chat.completion",
      model: CHAT_MODEL,
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
    });
  }) as typeof fetch;
  return { state, embedCalls, lmstudioFetch };
}

function seededDb(path = ":memory:") {
  const db = openDb(path);
  upsertDeck(db, {
    domains: [{ slug: "systems", name: "Systems" }],
    cards: ["Backpressure", "Quorum", "Idempotency"].map((term) => ({
      domain_slug: "systems",
      term,
      short_definition: `${term} definition`,
    })),
  });
  return db;
}

type App = ReturnType<typeof createApp>;

async function readSettings(app: App) {
  const res = await app.fetch(new Request(`${BASE}/api/ai/settings`));
  expect(res.status).toBe(200);
  return (await res.json()) as AiSettingsSnapshot;
}

function sendJson(app: App, method: string, path: string, body: unknown) {
  return Promise.resolve(
    app.fetch(
      new Request(`${BASE}${path}`, {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    ),
  );
}

async function saveEmbeddingLadder(
  app: App,
  routes: Array<{ provider: string; model: string }> | null,
) {
  const revision = capabilityState(await readSettings(app), "embedding")?.ladder?.revision;
  return sendJson(app, "PUT", "/api/ai/settings/capabilities", {
    capability: "embedding",
    expectedRevision: revision,
    routes,
  });
}

/** Waits for queued background work: a non-forced reindex runs after it and is a no-op when fresh. */
async function settleIndex(app: App) {
  const res = await sendJson(app, "POST", "/api/graph/reindex", { force: false });
  expect(res.status).toBe(200);
  return (await res.json()) as ReindexResultDTO;
}

function storedSpaces(db: Database) {
  return db
    .query<{ backend: string; model: string; dimensions: number; count: number }, []>(
      "SELECT backend, model, dimensions, COUNT(*) AS count FROM card_embeddings GROUP BY 1, 2, 3",
    )
    .all();
}

describe("embedding route resolution", () => {
  test("embeds with the LM Studio Qwen3 embedding model and never with the chat model", async () => {
    const lm = fakeLmStudio();
    const { router, embeddingRoutes } = createRouter(LM_ENV, { lmstudioFetch: lm.lmstudioFetch });
    expect(embeddingRoutes).toEqual([{ provider: "lmstudio", model: QWEN }]);

    const result = await router.embed({ input: ["one", "two"] });
    expect(result.route).toEqual({ provider: "lmstudio", model: QWEN });
    expect(result.space).toBe(QWEN);
    expect(result.embeddings).toHaveLength(2);
    expect(lm.embedCalls).toEqual([{ url: `${LM_URL}/embeddings`, model: QWEN, size: 2 }]);
  });

  test("honors LMSTUDIO_EMBEDDING_MODEL and accepts a bare LM Studio origin", async () => {
    const lm = fakeLmStudio();
    const { router } = createRouter(
      { ...LM_ENV, LMSTUDIO_BASE_URL: "http://127.0.0.1:1234", LMSTUDIO_EMBEDDING_MODEL: NOMIC },
      { lmstudioFetch: lm.lmstudioFetch },
    );
    await router.embed({ input: "one" });
    expect(lm.embedCalls).toEqual([{ url: `${LM_URL}/embeddings`, model: NOMIC, size: 1 }]);
  });

  test("defaults to one configured provider: LM Studio, then OpenAI, then Gemini, else none", () => {
    const keys = { OPENAI_API_KEY: "test-oai-key", GEMINI_API_KEY: "test-gem-key" };
    const routesOf = (env: Record<string, string>) =>
      createRouter({ OPENCODE_AUTH_FILE: "none", ...env }).embeddingRoutes;
    expect(routesOf({ ...LM_ENV, ...keys })).toEqual([{ provider: "lmstudio", model: QWEN }]);
    expect(routesOf(keys)).toEqual([{ provider: "openai", model: "text-embedding-3-small" }]);
    expect(routesOf({ GEMINI_API_KEY: "test-gem-key" })).toEqual([
      { provider: "gemini", model: "gemini-embedding-2" },
    ]);
    expect(routesOf({ ANTHROPIC_API_KEY: "test-ant-key" })).toEqual([]);
    expect(routesOf({})).toEqual([]);
  });

  test("re-validates the LM Studio URL before registering the provider", () => {
    const build = (baseUrl: string, source: "saved" | "env") =>
      createRouter(
        { OPENCODE_AUTH_FILE: "none" },
        { lmstudio: { enabled: true, baseUrl, defaultModel: CHAT_MODEL, source } },
      );
    for (const [url, source] of [
      ["http://169.254.169.254/v1", "env"],
      ["http://192.168.1.20:1234/v1", "saved"],
      ["file:///etc/passwd", "saved"],
    ] as const) {
      const result = build(url, source);
      expect(result.embeddingRoutes).toEqual([]);
      expect(result.registeredProviderIds.includes("lmstudio")).toBe(false);
    }
    expect(build("http://192.168.1.20:1234/v1", "env").embeddingRoutes).toHaveLength(1);
  });
});

describe("separate chat and embedding cooldowns", () => {
  test("a chat cooldown does not block router.embed(), and an embedding cooldown does not block chat", async () => {
    const chat = { messages: [{ role: "user" as const, content: "hi" }], provider: "lmstudio" };
    const failure = (promise: Promise<unknown>) =>
      promise.then(
        () => null,
        (err: unknown) => (err instanceof PelenError ? err.code : "other"),
      );

    const lm = fakeLmStudio();
    lm.state.chatStatus = 429;
    const first = createRouter(LM_ENV, { lmstudioFetch: lm.lmstudioFetch }).router;
    expect(await failure(first.complete(chat))).not.toBeNull();
    const callsBefore = lm.state.chatCalls;
    expect(await failure(first.complete(chat))).not.toBeNull();
    // The second chat call never reached the server: chat really is cooling down.
    expect(lm.state.chatCalls).toBe(callsBefore);
    expect((await first.embed({ input: "still works" })).route.model).toBe(QWEN);

    const other = fakeLmStudio();
    other.state.embedStatus = 503;
    const second = createRouter(LM_ENV, { lmstudioFetch: other.lmstudioFetch }).router;
    expect(await failure(second.embed({ input: "x" }))).not.toBeNull();
    const embedsBefore = other.embedCalls.length;
    expect(await failure(second.embed({ input: "x" }))).not.toBeNull();
    expect(other.embedCalls.length).toBe(embedsBefore);
    expect((await second.complete(chat)).text).toBe("ok");
  });
});

describe("embedding capability settings", () => {
  const tempPaths: string[] = [];
  afterEach(() => {
    for (const dir of tempPaths.splice(0)) {
      for (const suffix of ["", "-wal", "-shm"]) {
        const file = join(dir, `voka.sqlite${suffix}`);
        if (existsSync(file)) unlinkSync(file);
      }
      rmdirSync(dir);
    }
  });
  const tempDbPath = () => {
    const dir = mkdtempSync(join(tmpdir(), "voka-embedding-"));
    tempPaths.push(dir);
    return join(dir, "voka.sqlite");
  };

  test("saves, survives a restart, and resets without touching the chat ladder", async () => {
    const path = tempDbPath();
    const lm = fakeLmStudio();
    const db1 = seededDb(path);
    try {
      const app = createApp(LM_ENV, { db: db1, autoSeed: false, lmstudioFetch: lm.lmstudioFetch });
      const before = await readSettings(app);
      const embedding = capabilityState(before, "embedding");
      expect(embedding?.effective).toEqual({ provider: "lmstudio", model: QWEN });
      expect(embedding?.ladder).toEqual({
        revision: "0",
        deployment: [{ provider: "lmstudio", model: QWEN }],
        saved: null,
        invalid: false,
      });
      expect(embedding?.catalog.map((entry) => entry.model)).toContain(NOMIC);
      // The local TF-IDF index is an app-level fallback, never a selectable step.
      expect(JSON.stringify(before)).not.toContain(LOCAL_EMBEDDING_MODEL);
      // Voka has no image generation, and voice keeps its own override card.
      expect(capabilityState(before, "image")).toBeUndefined();
      expect(before.voiceSettings?.ladderSettings).toBeUndefined();

      const saved = await saveEmbeddingLadder(app, [{ provider: "lmstudio", model: NOMIC }]);
      expect(saved.status).toBe(200);
      const stale = await sendJson(app, "PUT", "/api/ai/settings/capabilities", {
        capability: "embedding",
        expectedRevision: "0",
        routes: null,
      });
      expect(stale.status).toBe(409);
      const mixed = await saveEmbeddingLadder(app, [
        { provider: "lmstudio", model: NOMIC },
        { provider: "lmstudio", model: QWEN },
      ]);
      expect(mixed.status).toBe(400);
      await settleIndex(app);
    } finally {
      db1.close();
    }

    const db2 = openDb(path);
    try {
      const app = createApp(LM_ENV, { db: db2, autoSeed: false, lmstudioFetch: lm.lmstudioFetch });
      const after = await readSettings(app);
      const embedding = capabilityState(after, "embedding");
      expect(embedding?.ladder?.revision).toBe("1");
      expect(embedding?.ladder?.saved).toEqual([{ provider: "lmstudio", model: NOMIC }]);
      expect(embedding?.effective).toEqual({ provider: "lmstudio", model: NOMIC });
      expect(after.ladderSettings?.revision).toBe("0");
      expect(after.ladderSettings?.saved).toBeNull();

      expect((await saveEmbeddingLadder(app, null)).status).toBe(200);
      const reset = capabilityState(await readSettings(app), "embedding");
      expect(reset?.ladder?.saved).toBeNull();
      expect(reset?.effective).toEqual({ provider: "lmstudio", model: QWEN });
      await settleIndex(app);
    } finally {
      db2.close();
    }
  });

  test("re-indexes every card when the saved Embedding Space changes, and only then", async () => {
    const lm = fakeLmStudio();
    const db = seededDb();
    try {
      const app = createApp(LM_ENV, { db, autoSeed: false, lmstudioFetch: lm.lmstudioFetch });
      expect((await sendJson(app, "POST", "/api/graph/reindex", { force: true })).status).toBe(200);
      expect(storedSpaces(db)).toEqual([
        { backend: "lmstudio", model: QWEN, dimensions: 4, count: 3 },
      ]);

      // Saving the ladder that is already in use keeps the vectors.
      expect((await saveEmbeddingLadder(app, [{ provider: "lmstudio", model: QWEN }])).status).toBe(200);
      expect((await settleIndex(app)).reusedCards).toBe(3);
      expect(lm.embedCalls).toHaveLength(1);

      expect((await saveEmbeddingLadder(app, [{ provider: "lmstudio", model: NOMIC }])).status).toBe(200);
      expect((await settleIndex(app)).reusedCards).toBe(3);
      expect(storedSpaces(db)).toEqual([
        { backend: "lmstudio", model: NOMIC, dimensions: 3, count: 3 },
      ]);
      expect(lm.embedCalls.map((call) => [call.model, call.size])).toEqual([
        [QWEN, 3],
        [NOMIC, 3],
      ]);
    } finally {
      db.close();
    }
  });

  test("falls back to a full local index, and explains the cooldown on the next attempt", async () => {
    const lm = fakeLmStudio();
    const db = seededDb();
    try {
      const app = createApp(LM_ENV, { db, autoSeed: false, lmstudioFetch: lm.lmstudioFetch });
      await sendJson(app, "POST", "/api/graph/reindex", { force: true });
      lm.state.embedStatus = 503;

      const reindex = async () =>
        (await (await sendJson(app, "POST", "/api/graph/reindex", { force: true })).json()) as ReindexResultDTO;
      const failed = await reindex();
      expect(failed.backend).toBe("local-semantic");
      expect(failed.embeddingConfigured).toBe(true);
      expect(failed.fallbackReason).toContain("unavailable");
      expect(storedSpaces(db)).toEqual([
        { backend: "local-semantic", model: LOCAL_EMBEDDING_MODEL, dimensions: 384, count: 3 },
      ]);
      expect((await reindex()).fallbackReason).toContain("cooling down");
    } finally {
      db.close();
    }
  });

  test("migrates a card_embeddings table that only allowed LM Studio, keeping its vectors", async () => {
    const path = tempDbPath();
    const db1 = seededDb(path);
    db1.exec(`
      DROP TABLE card_embeddings;
      CREATE TABLE card_embeddings (
        card_id INTEGER PRIMARY KEY REFERENCES cards(id) ON DELETE CASCADE,
        backend TEXT NOT NULL CHECK (backend IN ('lmstudio', 'local-semantic')),
        model TEXT NOT NULL,
        dimensions INTEGER NOT NULL CHECK (dimensions > 0),
        vector_json TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX idx_card_embeddings_backend ON card_embeddings(backend);
      INSERT INTO card_embeddings SELECT id, 'lmstudio', '${QWEN}', 2, '[1,0]', 'hash', 'now' FROM cards;
    `);
    db1.close();

    for (let open = 0; open < 2; open += 1) {
      const db = openDb(path);
      try {
        expect(storedSpaces(db)).toEqual([
          { backend: "lmstudio", model: QWEN, dimensions: 2, count: 3 },
        ]);
        db.exec("BEGIN; UPDATE card_embeddings SET backend = 'openai'; ROLLBACK;");
        db.exec("BEGIN; DELETE FROM cards;");
        expect(storedSpaces(db)).toEqual([]);
        db.exec("ROLLBACK;");
        const index = db
          .query<{ name: string }, []>(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_card_embeddings_backend'",
          )
          .get();
        expect(index?.name).toBe("idx_card_embeddings_backend");
      } finally {
        db.close();
      }
    }
  });

  test("keeps vectors from the previous LM Studio client when they came from the same model", async () => {
    const lm = fakeLmStudio();
    const db = seededDb();
    try {
      writeSavedLmStudioConfig(db, { enabled: true, baseUrl: LM_URL, defaultModel: CHAT_MODEL });
      const app = createApp(
        { OPENCODE_AUTH_FILE: "none" },
        { db, autoSeed: false, lmstudioFetch: lm.lmstudioFetch },
      );
      await sendJson(app, "POST", "/api/graph/reindex", { force: true });
      const setRequestedModel = (model: string) =>
        db
          .prepare(
            "UPDATE ai_settings SET value_json = json_set(value_json, '$.requestedModel', ?) WHERE key = 'embeddings_meta'",
          )
          .run(model);

      setRequestedModel(QWEN);
      expect((await settleIndex(app)).reusedCards).toBe(3);
      // The old bug asked LM Studio to embed with its chat model; those vectors must be replaced.
      setRequestedModel(CHAT_MODEL);
      expect((await settleIndex(app)).indexedCards).toBe(3);
    } finally {
      db.close();
    }
  });
});
