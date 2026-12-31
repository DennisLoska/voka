import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, unlinkSync, rmdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PelenError } from "@pelen/kit/ai";
import { capabilityState, type AiSettingsSnapshot } from "@pelen/kit/chat";
import { createTestRouter, reply, scriptedProvider } from "@pelen/kit/testing";
import { createApp } from "../server/app.ts";
import { openDb, upsertDeck, type CardWithDomainRow } from "../server/db.ts";
import {
  LOCAL_EMBEDDING_MODEL,
  computeCardContentHash,
  ensureCardEmbeddings,
  isReindexPending,
  reindexCardEmbeddings,
  scheduleCardReindex,
  type GraphResponseDTO,
  type ReindexResultDTO,
} from "../server/embeddings.ts";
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
  const state = {
    chatStatus: 200,
    embedStatus: 200,
    chatCalls: 0,
    /** Resolves before each embedding reply; replace it to hold a request open. */
    embedGate: Promise.resolve(),
  };
  const lmstudioFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.endsWith("/api/v1/models")) {
      return Response.json({
        models: [
          { key: CHAT_MODEL, type: "llm", loaded_instances: [{ id: CHAT_MODEL }] },
          { key: QWEN, type: "embedding", loaded_instances: [{ id: QWEN }] },
          { key: NOMIC, type: "embedding", loaded_instances: [{ id: NOMIC }] },
        ],
      });
    }
    if (url.endsWith("/models")) {
      return Response.json({ data: [CHAT_MODEL, QWEN, NOMIC].map((id) => ({ id })) });
    }
    const body = JSON.parse(String(init?.body ?? "{}")) as { model: string; input: string[] };
    if (url.endsWith("/embeddings")) {
      embedCalls.push({ url, model: body.model, size: body.input.length });
      await state.embedGate;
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

async function readGraph(app: App) {
  const res = await app.fetch(new Request(`${BASE}/api/graph`));
  expect(res.status).toBe(200);
  return (await res.json()) as GraphResponseDTO;
}

function saveEndpoint(app: App, baseUrl: string, enabled = true) {
  return sendJson(app, "PUT", "/api/ai/runtime", { enabled, baseUrl, defaultModel: CHAT_MODEL });
}

async function waitFor(condition: () => boolean) {
  for (let i = 0; i < 200 && !condition(); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  expect(condition()).toBe(true);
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

      // The cooldown belongs to one model on one endpoint: another model is tried right away.
      lm.state.embedStatus = 200;
      expect((await saveEmbeddingLadder(app, [{ provider: "lmstudio", model: NOMIC }])).status).toBe(200);
      await waitFor(() => storedSpaces(db)[0]?.model === NOMIC);
    } finally {
      db.close();
    }
  });

  test("a corrected LM Studio endpoint is used at once and replaces the local index", async () => {
    const lm = fakeLmStudio();
    const db = seededDb();
    try {
      const app = createApp(
        { OPENCODE_AUTH_FILE: "none" },
        {
          db,
          autoSeed: false,
          lmstudioFetch: ((input: RequestInfo | URL, init?: RequestInit) =>
            String(input).includes(":9999")
              ? Promise.reject(new TypeError("fetch failed"))
              : lm.lmstudioFetch(input, init)) as typeof fetch,
        },
      );
      expect((await readGraph(app)).status.backend).toBe("local-semantic");

      expect((await saveEndpoint(app, "http://127.0.0.1:9999/v1")).status).toBe(200);
      expect((await settleIndex(app)).backend).toBe("local-semantic");
      expect((await saveEndpoint(app, LM_URL)).status).toBe(200);
      await waitFor(() => storedSpaces(db)[0]?.model === QWEN);
    } finally {
      db.close();
    }
  });

  test("a failed background re-index runs again", async () => {
    const lm = fakeLmStudio();
    const db = seededDb();
    try {
      let malformed = 1;
      const app = createApp(LM_ENV, {
        db,
        autoSeed: false,
        reindexRetryMs: 20,
        lmstudioFetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const reply = await lm.lmstudioFetch(input, init);
          if (!String(input).endsWith("/embeddings") || malformed === 0) return reply;
          malformed -= 1;
          return Response.json({ data: [] });
        }) as typeof fetch,
      });
      expect((await saveEmbeddingLadder(app, [{ provider: "lmstudio", model: NOMIC }])).status).toBe(200);
      await waitFor(() => storedSpaces(db)[0]?.backend === "local-semantic");
      await waitFor(() => storedSpaces(db)[0]?.model === NOMIC);
      expect(lm.embedCalls).toHaveLength(2);
    } finally {
      db.close();
    }
  });

  test("graph reads show the previous index while a re-index runs", async () => {
    const lm = fakeLmStudio();
    const db = seededDb();
    try {
      const app = createApp(LM_ENV, { db, autoSeed: false, lmstudioFetch: lm.lmstudioFetch });
      await sendJson(app, "POST", "/api/graph/reindex", { force: true });

      let open = () => {};
      lm.state.embedGate = new Promise((resolve) => {
        open = resolve;
      });
      expect((await saveEmbeddingLadder(app, [{ provider: "lmstudio", model: NOMIC }])).status).toBe(200);
      const pollStatus = async () =>
        (await app.fetch(new Request(`${BASE}/api/graph/status`))).json() as Promise<unknown>;
      expect(await pollStatus()).toEqual({ reindexing: true });
      const during = (await readGraph(app)).status;
      expect([during.model, during.reindexing, during.indexedCards]).toEqual([QWEN, true, 3]);

      open();
      await settleIndex(app);
      expect(await pollStatus()).toEqual({ reindexing: false });
      const after = (await readGraph(app)).status;
      expect([after.model, after.reindexing, after.indexedCards]).toEqual([NOMIC, false, 3]);
    } finally {
      db.close();
    }
  });

  test("a graph read never replaces model vectors when the model fails, and leaves large jobs to the background", async () => {
    const lm = fakeLmStudio();
    const db = seededDb();
    try {
      const app = createApp(LM_ENV, { db, autoSeed: false, lmstudioFetch: lm.lmstudioFetch });
      await sendJson(app, "POST", "/api/graph/reindex", { force: true });

      let open = () => {};
      const gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      upsertDeck(db, {
        domains: [{ slug: "systems", name: "Systems" }],
        cards: Array.from({ length: 40 }, (_v, i) => ({
          domain_slug: "systems",
          term: `Extra ${i}`,
          short_definition: `Extra definition ${i}`,
        })),
      });
      lm.state.embedGate = gate;
      const large = (await readGraph(app)).status;
      expect([large.model, large.reindexing, large.indexedCards, large.totalCards]).toEqual([QWEN, true, 3, 43]);
      open();
      expect((await settleIndex(app)).reusedCards).toBe(43);

      db.prepare("UPDATE cards SET short_definition = 'edited' WHERE term = 'Quorum'").run();
      lm.state.embedStatus = 400;
      const failed = (await readGraph(app)).status;
      expect([failed.model, failed.reindexing, failed.indexedCards]).toEqual([QWEN, true, 42]);
      await settleIndex(app);
    } finally {
      db.close();
    }
  });

  test("turning LM Studio off moves the index to the next default provider at once", async () => {
    const lm = fakeLmStudio();
    const db = seededDb();
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const { input } = JSON.parse(String(init?.body)) as { input: string[] };
      return Response.json({ data: input.map((_text, index) => ({ index, embedding: [1, 0.5] })) });
    }) as typeof fetch;
    try {
      const app = createApp(
        { ...LM_ENV, OPENAI_API_KEY: "test-oai-key" },
        { db, autoSeed: false, lmstudioFetch: lm.lmstudioFetch },
      );
      let open = () => {};
      lm.state.embedGate = new Promise((resolve) => {
        open = resolve;
      });
      const older = readGraph(app);
      await waitFor(() => lm.embedCalls.length === 1);
      expect((await saveEndpoint(app, LM_URL, false)).status).toBe(200);
      // Answers while the read on the old endpoint is still open, so it did not join that read.
      expect((await readGraph(app)).status.reindexing).toBe(true);
      open();
      await older;
      await waitFor(() => storedSpaces(db)[0]?.backend === "openai");
      expect(storedSpaces(db)).toHaveLength(1);

      // A local index left by a broken endpoint is replaced as well.
      lm.state.embedGate = Promise.resolve();
      lm.state.embedStatus = 503;
      expect((await saveEndpoint(app, LM_URL)).status).toBe(200);
      await sendJson(app, "POST", "/api/graph/reindex", { force: true });
      expect(storedSpaces(db)[0]?.backend).toBe("local-semantic");
      expect((await saveEndpoint(app, LM_URL, false)).status).toBe(200);
      await waitFor(() => storedSpaces(db)[0]?.backend === "openai");
    } finally {
      globalThis.fetch = realFetch;
      db.close();
    }
  });

  test("a short outage keeps the model index, and only the last failed attempt falls back", async () => {
    const lm = fakeLmStudio();
    const db = seededDb();
    let attempts = 0;
    let clock = 0;
    const embed = async (request: { input: readonly string[] }) => {
      attempts += 1;
      if (lm.state.embedStatus !== 200) throw new Error("down");
      return {
        route: { provider: "lmstudio", model: QWEN },
        space: QWEN,
        dimensions: 2,
        embeddings: request.input.map(() => [1, clock]),
      };
    };
    const options = {
      embedder: {
        resolveRoutes: async () => [{ provider: "lmstudio", model: QWEN }],
        embed: embed as never,
      },
      retryDelayMs: 40,
    };
    const read = () => ensureCardEmbeddings(db, { ...options, preferCachedOnRead: true });
    const edit = () => {
      clock += 1;
      db.prepare("UPDATE cards SET short_definition = ? WHERE term = 'Quorum'").run(`edit ${clock}`);
    };
    try {
      await reindexCardEmbeddings(db, options);
      lm.state.embedStatus = 503;
      edit();
      attempts = 0;
      expect((await read()).status.reindexing).toBe(true);
      await waitFor(() => attempts === 2);
      // Reads while the run waits for its next attempt neither call the model nor restart the run.
      for (let i = 0; i < 20; i += 1) {
        const { status } = await read();
        expect([status.model, status.reindexing]).toEqual([QWEN, true]);
      }
      expect(attempts).toBe(2);
      expect(storedSpaces(db)).toEqual([{ backend: "lmstudio", model: QWEN, dimensions: 2, count: 3 }]);

      // The model is back before the last attempt: only the edited card is embedded again.
      lm.state.embedStatus = 200;
      await waitFor(() => attempts === 3);
      const recovered = await read();
      expect([recovered.status.model, recovered.status.reindexing, recovered.reusedCards]).toEqual([
        QWEN,
        false,
        3,
      ]);

      // The model stays down: one inline try, then three background attempts, then the local index.
      lm.state.embedStatus = 503;
      edit();
      attempts = 0;
      await read();
      await waitFor(() => storedSpaces(db)[0]?.backend === "local-semantic");
      expect(attempts).toBe(4);
      const local = (await read()).status;
      expect([local.backend, local.reindexing, local.indexedCards]).toEqual(["local-semantic", false, 3]);
    } finally {
      db.close();
    }
  });

  test("a replaced run that fails on its last attempt keeps the model index for the newer run", async () => {
    const db = seededDb();
    let down = false;
    let attempts = 0;
    let fail = () => {};
    const sizes: number[] = [];
    const resolveRoutes = async () => [{ provider: "lmstudio", model: QWEN }];
    const embed = (async ({ input }: { input: readonly string[] }) => {
      if (down) {
        attempts += 1;
        // The third attempt hangs until the newer run is queued.
        if (attempts === 3) {
          await new Promise<void>((resolve) => {
            fail = resolve;
          });
        }
        throw new Error("down");
      }
      sizes.push(input.length);
      return {
        route: { provider: "lmstudio", model: QWEN },
        space: QWEN,
        dimensions: 2,
        embeddings: input.map(() => [1, 1]),
      };
    }) as never;
    const options = { embedder: { resolveRoutes, embed }, retryDelayMs: 5 };
    try {
      await reindexCardEmbeddings(db, options);
      db.prepare("UPDATE cards SET short_definition = 'edited' WHERE term = 'Quorum'").run();
      down = true;
      scheduleCardReindex(db, options);
      await waitFor(() => attempts === 3);
      expect(isReindexPending(db)).toBe(true);
      scheduleCardReindex(db, options);
      down = false;
      fail();
      await waitFor(() => !isReindexPending(db));
      expect(sizes).toEqual([3, 1]);
      expect(storedSpaces(db)).toEqual([{ backend: "lmstudio", model: QWEN, dimensions: 2, count: 3 }]);
    } finally {
      db.close();
    }
  });

  test("an empty deck never reports a re-index while a failed run waits to retry", async () => {
    const db = seededDb();
    try {
      const options = {
        embedder: {
          resolveRoutes: async () => [{ provider: "lmstudio", model: QWEN }],
          embed: (async () => {
            throw new Error("down");
          }) as never,
        },
        retryDelayMs: 60_000,
      };
      scheduleCardReindex(db, options);
      await waitFor(() => storedSpaces(db)[0]?.backend === "local-semantic");
      db.run("DELETE FROM cards");
      const { status } = await ensureCardEmbeddings(db, { ...options, preferCachedOnRead: true });
      expect([status.totalCards, status.reindexing]).toEqual([0, false]);
    } finally {
      db.close();
    }
  });

  test("a read calls the model once, even when a card changes meanwhile", async () => {
    const lm = fakeLmStudio();
    const db = seededDb();
    try {
      const app = createApp(LM_ENV, {
        db,
        autoSeed: false,
        reindexRetryMs: 20,
        lmstudioFetch: lm.lmstudioFetch,
      });
      await sendJson(app, "POST", "/api/graph/reindex", { force: true });
      let open = () => {};
      lm.state.embedGate = new Promise((resolve) => {
        open = resolve;
      });
      db.prepare("UPDATE cards SET short_definition = 'edited' WHERE term = 'Quorum'").run();
      const pending = readGraph(app);
      await waitFor(() => lm.embedCalls.length === 2);
      db.prepare("UPDATE cards SET short_definition = 'edited' WHERE term = 'Backpressure'").run();
      open();
      const { status } = await pending;
      expect([status.model, status.reindexing, status.indexedCards]).toEqual([QWEN, true, 2]);
      await waitFor(() => lm.embedCalls.length === 3);
      expect((await settleIndex(app)).reusedCards).toBe(3);
      expect(lm.embedCalls.map((call) => call.size)).toEqual([3, 1, 1]);
      expect((await readGraph(app)).status.reindexing).toBe(false);
    } finally {
      db.close();
    }
  });

  test("a saved local ladder never falls through to a cloud provider", async () => {
    const lm = fakeLmStudio();
    const db = seededDb();
    const cloudUrls: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      cloudUrls.push(input instanceof Request ? input.url : String(input));
      return new Response("blocked", { status: 503 });
    }) as typeof fetch;
    try {
      const app = createApp(
        { ...LM_ENV, OPENAI_API_KEY: "test-oai-key" },
        { db, autoSeed: false, lmstudioFetch: lm.lmstudioFetch },
      );
      expect((await saveEmbeddingLadder(app, [{ provider: "lmstudio", model: QWEN }])).status).toBe(200);
      await settleIndex(app);
      expect((await saveEndpoint(app, LM_URL, false)).status).toBe(200);
      db.prepare("UPDATE cards SET short_definition = 'edited'").run();
      const status = (await readGraph(app)).status;
      expect([status.backend, status.embeddingConfigured]).toEqual(["local-semantic", false]);
      expect(cloudUrls.filter((url) => url.includes("embeddings"))).toEqual([]);

      // Without a saved ladder the configured cloud provider is the documented default.
      expect((await saveEmbeddingLadder(app, null)).status).toBe(200);
      await waitFor(() => cloudUrls.some((url) => url === "https://api.openai.com/v1/embeddings"));
    } finally {
      globalThis.fetch = realFetch;
      db.close();
    }
  });

  test("migrates a card_embeddings table that only allowed LM Studio, keeping every vector that still has a card", async () => {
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
      PRAGMA foreign_keys = OFF;
      INSERT INTO card_embeddings VALUES (999999, 'lmstudio', '${QWEN}', 2, '[1,0]', 'hash', 'now');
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

  test("upgrades an index built by the old LM Studio client", async () => {
    const lm = fakeLmStudio();
    const db = seededDb();
    try {
      const app = createApp(LM_ENV, { db, autoSeed: false, lmstudioFetch: lm.lmstudioFetch });
      const cards = db
        .query<CardWithDomainRow, []>("SELECT * FROM cards ORDER BY id")
        .all();
      /** Rows as the old client stored them: `model` is the ID that LM Studio reported. */
      const seedLegacyIndex = (requestedModel: string, resolvedModel: string) => {
        db.run("DELETE FROM card_embeddings");
        for (const card of cards) {
          db.prepare(
            "INSERT INTO card_embeddings VALUES (?, 'lmstudio', ?, 4, '[1,0,0,0]', ?, 'old')",
          ).run(card.id, resolvedModel, computeCardContentHash(card));
        }
        db.prepare(
          "INSERT OR REPLACE INTO ai_settings (key, value_json, updated_at) VALUES ('embeddings_meta', ?, 'old')",
        ).run(
          JSON.stringify({
            backend: "lmstudio",
            requestedModel,
            resolvedModel,
            dimensions: 4,
            corpusHash: null,
          }),
        );
      };

      // Vectors of the same embedding model stay.
      seedLegacyIndex(QWEN, QWEN);
      expect((await settleIndex(app)).reusedCards).toBe(3);
      expect(lm.embedCalls).toHaveLength(0);

      // The old bug embedded with the chat model; those vectors are replaced in the background.
      seedLegacyIndex(CHAT_MODEL, CHAT_MODEL);
      const status = (await readGraph(app)).status;
      expect([status.model, status.reindexing]).toEqual([CHAT_MODEL, true]);
      await waitFor(() => storedSpaces(db)[0]?.model === QWEN);
      expect(storedSpaces(db)).toHaveLength(1);
      expect(lm.embedCalls.map((call) => [call.model, call.size])).toEqual([[QWEN, 3]]);
    } finally {
      db.close();
    }
  });

  test("a read that starts after a save does not join an older read", async () => {
    const lm = fakeLmStudio();
    const db = seededDb();
    try {
      const app = createApp(LM_ENV, { db, autoSeed: false, lmstudioFetch: lm.lmstudioFetch });
      let open = () => {};
      lm.state.embedGate = new Promise((resolve) => {
        open = resolve;
      });
      const older = readGraph(app);
      await waitFor(() => lm.embedCalls.length === 1);
      expect((await saveEmbeddingLadder(app, [{ provider: "lmstudio", model: NOMIC }])).status).toBe(200);
      expect((await readGraph(app)).status.reindexing).toBe(true);
      open();
      expect((await older).status.model).toBe(QWEN);
      await settleIndex(app);
      expect((await readGraph(app)).status.model).toBe(NOMIC);
    } finally {
      db.close();
    }
  });

  test("uses the default embedding ladder of an injected Router", async () => {
    const rig = createTestRouter({
      providers: [
        scriptedProvider("my-embedder", [], {
          embedding: [reply.embedding([1, 0, 0]), reply.embedding([1, 0, 0])],
          whenExhausted: "repeat-last",
        }),
      ],
      embedding: { routes: [{ provider: "my-embedder", model: "embed-v1" }] },
    });
    const db = seededDb();
    try {
      const app = createApp({}, { db, autoSeed: false, router: rig.router, mode: "live" });
      await sendJson(app, "POST", "/api/graph/reindex", { force: true });
      expect(storedSpaces(db)).toEqual([
        { backend: "my-embedder", model: "embed-v1", dimensions: 3, count: 3 },
      ]);
    } finally {
      db.close();
    }
  });
});
