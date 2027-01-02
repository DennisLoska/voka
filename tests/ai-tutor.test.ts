import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHAT_PROTOCOL_HEADER, CHAT_PROTOCOL_VERSION, type AiSettingsSnapshot } from "@pelen/kit/chat";
import {
  createTestRouter,
  expectRoutes,
  fail,
  readChatEvents,
  reply,
  runChatTurn,
  scriptedProvider,
} from "@pelen/kit/testing";
import {
  createSqliteAiSettingsStore,
  resolveEffectiveLmStudioConfig,
  writeSavedLmStudioConfig,
} from "../server/ai-store.ts";
import { createApp } from "../server/app.ts";
import { openDb, upsertDeck, type DeckPayload } from "../server/db.ts";
import { createRouter } from "../server/router.ts";
import { buildCardTutorSystemPrompt, extractCardContextFromSystemPrompt, getCardWithDomainById } from "../server/tutor.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "voka-ai-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

const TUTOR_TEST_DECK: DeckPayload = {
  source: "ai-tutor-test",
  domains: [
    {
      slug: "distributed-systems",
      name: "Distributed Systems",
      description: "Consensus and replication",
      color: "#2563eb",
      icon: "server",
    },
  ],
  cards: [
    {
      domain_slug: "distributed-systems",
      term: "Idempotency Key",
      short_definition: "Client-generated token ensuring retried mutations apply at most once.",
      paraphrase_trigger: "When you reach for 'a retry token so double-clicks do not double-charge'",
      example: "Stripe POST /v1/charges accepts an Idempotency-Key header for safe retries.",
      diagram_type: "ascii",
      diagram_content: "[Client] --(key=abc)--> [API] -> [Dedup Table]",
      tags: ["api", "reliability", "retries"],
    },
    {
      domain_slug: "distributed-systems",
      term: "Backpressure",
      short_definition: "Flow-control signal telling upstream producers to slow down.",
      paraphrase_trigger: "When you mean 'queue pushback so fast senders do not overwhelm consumers'",
      example: "TCP receive window shrinks to zero when the receiver buffer is full.",
      diagram_type: "image",
      diagram_content: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB",
      tags: ["networking", "streaming"],
    },
  ],
};

describe("Multi-provider router creation and Offline Mode", () => {
  test("falls back to Offline Mode when no live provider is configured", async () => {
    const result = createRouter({});
    expect(result.mode).toBe("offline");
    expect(result.providers.map((p) => p.id)).toEqual([
      "anthropic",
      "opencode-go",
      "openai",
      "gemini",
      "lmstudio",
    ]);
    expect(result.providers.every((p) => p.configured === false)).toBe(true);
    expect(result.providers.find((p) => p.id === "gemini")?.defaultModel).toBe("gemini-3.8-flash");

    const status = await result.router.status();
    expect(status.ladder?.[0]).toBe("offline");
    expect(status.providers.find((p) => p.provider === "offline")?.configured).toBe(true);
    expect(status.providers.find((p) => p.provider === "anthropic")?.configured).toBe(false);
    expect(status.providers.find((p) => p.provider === "opencode-go")?.configured).toBe(false);
    expect(status.providers.find((p) => p.provider === "openai")?.configured).toBe(false);
    expect(status.providers.find((p) => p.provider === "gemini")?.configured).toBe(false);
  });

  test("registers all 5 live providers (Anthropic, OpenCode Go, OpenAI, Google Gemini, LM Studio) with zero secret leaks", async () => {
    const fakeAnthropic = `test-ant-${"a".repeat(24)}`;
    const fakeOpenAi = `test-oai-${"b".repeat(24)}`;
    const fakeOpenCode = `test-ocg-${"c".repeat(24)}`;
    const fakeGemini = `test-gem-${"g".repeat(24)}`;

    const result = createRouter({
      ANTHROPIC_API_KEY: fakeAnthropic,
      OPENCODE_API_KEY: fakeOpenCode,
      OPENAI_API_KEY: fakeOpenAi,
      GEMINI_API_KEY: fakeGemini,
      LMSTUDIO_BASE_URL: "http://127.0.0.1:1234/v1",
      LMSTUDIO_MODEL: "qwen-local",
    });

    expect(result.mode).toBe("live");
    expect(result.providers.map((p) => ({ id: p.id, configured: p.configured, source: p.source }))).toEqual([
      { id: "anthropic", configured: true, source: "env" },
      { id: "opencode-go", configured: true, source: "env" },
      { id: "openai", configured: true, source: "env" },
      { id: "gemini", configured: true, source: "env" },
      { id: "lmstudio", configured: true, source: "env" },
    ]);

    const status = await result.router.status();
    expect(status.ladder).toEqual(["anthropic", "opencode-go", "openai", "gemini", "lmstudio"]);
    for (const id of ["anthropic", "opencode-go", "openai", "gemini", "lmstudio"]) {
      expect(status.providers.find((p) => p.provider === id)?.configured).toBe(true);
    }

    // Verify secrets never appear in /api/ai/settings or /api/ai/runtime
    const app = createApp(
      {
        VOKA_DB_PATH: ":memory:",
        ANTHROPIC_API_KEY: fakeAnthropic,
        OPENCODE_API_KEY: fakeOpenCode,
        OPENAI_API_KEY: fakeOpenAi,
        GEMINI_API_KEY: fakeGemini,
        LMSTUDIO_BASE_URL: "http://127.0.0.1:1234/v1",
        LMSTUDIO_MODEL: "qwen-local",
      },
      { autoSeed: false },
    );

    const settingsText = await (await app.fetch(new Request("http://127.0.0.1:3010/api/ai/settings"))).text();
    const runtimeText = await (await app.fetch(new Request("http://127.0.0.1:3010/api/ai/runtime"))).text();

    for (const secret of [fakeAnthropic, fakeOpenAi, fakeOpenCode, fakeGemini]) {
      expect(settingsText).not.toContain(secret);
      expect(runtimeText).not.toContain(secret);
    }
  });

  test("configures Google Gemini via GEMINI_API_KEY with gemini-3.8-flash default and selectable Gemini models", async () => {
    const fakeGemini = `test-gem-${"d".repeat(24)}`;
    const result = createRouter({ GEMINI_API_KEY: fakeGemini });

    expect(result.mode).toBe("live");
    const geminiSummary = result.providers.find((p) => p.id === "gemini");
    expect(geminiSummary).toEqual({
      id: "gemini",
      label: "Google Gemini",
      configured: true,
      source: "env",
      defaultModel: "gemini-3.8-flash",
      envVar: "GEMINI_API_KEY",
    });

    const status = await result.router.status();
    expect(status.ladder?.[0]).toBe("gemini");
    expect(status.routes?.[0]).toEqual({ provider: "gemini", model: "gemini-3.8-flash" });
    expect(status.providers.find((p) => p.provider === "gemini")?.configured).toBe(true);

    // Other Gemini models remain selectable via catalog / model settings
    const catalog = await result.router.listModels({ provider: "gemini" });
    const modelIds = catalog.models.map((m) => m.id);
    expect(modelIds).toContain("gemini-3.8-flash");
    expect(modelIds).toContain("gemini-4-hydrogen");
    expect(modelIds).toContain("gemini-4-carbon");
    expect(result.router.modelSettings?.allows({ provider: "gemini", model: "gemini-3.8-flash" })).toBe(true);
    expect(result.router.modelSettings?.allows({ provider: "gemini", model: "gemini-4-hydrogen" })).toBe(true);

    // Appears in /api/ai/settings and saved as the first ladder step
    const app = createApp(
      { VOKA_DB_PATH: ":memory:", GEMINI_API_KEY: fakeGemini },
      { autoSeed: false },
    );
    const snapRes = await app.fetch(new Request("http://127.0.0.1:3010/api/ai/settings"));
    expect(snapRes.status).toBe(200);
    const snap = (await snapRes.json()) as AiSettingsSnapshot;
    const chat = snap.capabilities.chat!;
    expect(chat.effective).toEqual({ provider: "gemini", model: "gemini-3.8-flash" });
    const geminiSnap = snap.providers.find((p) => p.id === "gemini");
    expect(geminiSnap?.state).toBe("ready");
    const has = (model: string) => chat.catalog.some((m) => m.provider === "gemini" && m.model === model);
    expect(has("gemini-3.8-flash")).toBe(true);
    expect(has("gemini-4-hydrogen")).toBe(true);

    const saveRes = await app.fetch(
      new Request("http://127.0.0.1:3010/api/ai/settings/ladders", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          capability: "chat",
          expectedRevision: chat.ladder!.revision,
          routes: [{ provider: "gemini", model: "gemini-4-hydrogen" }],
        }),
      }),
    );
    expect(saveRes.status).toBe(200);
    const saved = (await saveRes.json()) as AiSettingsSnapshot;
    expect(saved.capabilities.chat?.ladder?.saved).toEqual([
      { provider: "gemini", model: "gemini-4-hydrogen" },
    ]);
    expect(saved.capabilities.chat?.effective).toEqual({
      provider: "gemini",
      model: "gemini-4-hydrogen",
    });
  });

  test("supports GOOGLE_API_KEY fallback and GEMINI_MODEL override without leaking secrets", async () => {
    const fakeGoogle = `test-goog-${"e".repeat(24)}`;
    const result = createRouter({
      GOOGLE_API_KEY: fakeGoogle,
      GEMINI_MODEL: "gemini-4-carbon",
    });

    expect(result.mode).toBe("live");
    const geminiSummary = result.providers.find((p) => p.id === "gemini");
    expect(geminiSummary).toEqual({
      id: "gemini",
      label: "Google Gemini",
      configured: true,
      source: "env",
      defaultModel: "gemini-4-carbon",
      envVar: "GOOGLE_API_KEY",
    });

    const status = await result.router.status();
    expect(status.ladder?.[0]).toBe("gemini");
    expect(status.routes?.[0]).toEqual({ provider: "gemini", model: "gemini-4-carbon" });
    expect(status.providers.find((p) => p.provider === "gemini")?.configured).toBe(true);

    const catalog = await result.router.listModels({ provider: "gemini" });
    const modelIds = catalog.models.map((m) => m.id);
    expect(modelIds).toContain("gemini-3.8-flash");
    expect(modelIds).toContain("gemini-4-carbon");
    expect(JSON.stringify(result.providers)).not.toContain(fakeGoogle);
  });

  test("supports OpenCode Go via openCodeAuthFile() when OPENCODE_AUTH_FILE is provided", async () => {
    const dir = makeTempDir();
    const authFile = join(dir, "auth.json");
    const fakeAuthKey = `test-authfile-${"z".repeat(20)}`;
    writeFileSync(
      authFile,
      JSON.stringify({ "opencode-go": { key: fakeAuthKey } }),
      "utf8",
    );

    const result = createRouter({
      OPENCODE_AUTH_FILE: authFile,
    });

    expect(result.mode).toBe("live");
    const ocSummary = result.providers.find((p) => p.id === "opencode-go");
    expect(ocSummary?.configured).toBe(true);
    expect(ocSummary?.source).toBe("auth_file");

    const status = await result.router.status();
    expect(status.ladder?.[0]).toBe("opencode-go");
    expect(status.providers.find((p) => p.provider === "opencode-go")?.configured).toBe(true);
    expect(JSON.stringify(result.providers)).not.toContain(fakeAuthKey);
  });

  test("OPENCODE_AUTH_FILE=none and malformed auth.json fall back cleanly to Offline Mode", async () => {
    const dir = makeTempDir();
    const corruptFile = join(dir, "corrupt-auth.json");
    writeFileSync(corruptFile, "{not valid json", "utf8");

    const resDisabled = createRouter({ OPENCODE_AUTH_FILE: "none" });
    expect(resDisabled.mode).toBe("offline");

    const resCorrupt = createRouter({ OPENCODE_AUTH_FILE: corruptFile });
    expect(resCorrupt.mode).toBe("offline");

    // Dynamic detection: creating auth.json after app startup transitions cleanly to live mode
    const dynamicFile = join(dir, "dynamic-auth.json");
    const app = createApp({ VOKA_DB_PATH: ":memory:", OPENCODE_AUTH_FILE: dynamicFile }, { autoSeed: false });
    const before = (await (await app.fetch(new Request("http://127.0.0.1:3010/api/ai/runtime"))).json()) as {
      mode: string;
    };
    expect(before.mode).toBe("offline");

    writeFileSync(
      dynamicFile,
      JSON.stringify({ "opencode-go": { key: "test-dynamic-key-12345" } }),
      "utf8",
    );
    const after = (await (await app.fetch(new Request("http://127.0.0.1:3010/api/ai/runtime"))).json()) as {
      mode: string;
    };
    expect(after.mode).toBe("live");
  });
});

describe("SQLite AI settings persistence across DB reopen", () => {
  test("persists fallback ladder, disabled models, and LM Studio config across restarts", async () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "voka.sqlite");
    const base = "http://127.0.0.1:3010";
    const env = {
      VOKA_DB_PATH: dbPath,
      ANTHROPIC_API_KEY: "test-ant-key",
      OPENAI_API_KEY: "test-oai-key",
    };

    // Session 1: configure LM Studio, save custom ladder, disable a model
    const db1 = openDb(dbPath);
    try {
      const app1 = createApp(env, { db: db1, autoSeed: false });

      // Enable LM Studio via PUT /api/ai/runtime
      const lmRes = await app1.fetch(
        new Request(`${base}/api/ai/runtime`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            lmstudio: {
              enabled: true,
              baseUrl: "http://127.0.0.1:1234/v1/",
              defaultModel: "qwen-tutor-local",
            },
          }),
        }),
      );
      expect(lmRes.status).toBe(200);
      const lmPayload = (await lmRes.json()) as {
        mode: string;
        lmstudio: { enabled: boolean; baseUrl: string; defaultModel: string; source: string };
      };
      expect(lmPayload.mode).toBe("live");
      expect(lmPayload.lmstudio).toEqual({
        enabled: true,
        baseUrl: "http://127.0.0.1:1234/v1",
        defaultModel: "qwen-tutor-local",
        source: "saved",
      });

      // Read settings & save a reordered fallback ladder putting lmstudio first
      const snap1Res = await app1.fetch(new Request(`${base}/api/ai/settings`));
      expect(snap1Res.status).toBe(200);
      const snap1 = (await snap1Res.json()) as AiSettingsSnapshot;
      const revision = snap1.capabilities.chat!.ladder!.revision;

      const customRoutes = [
        { provider: "lmstudio", model: "qwen-tutor-local" },
        { provider: "openai", model: "gpt-6.2-sol" },
        { provider: "anthropic", model: "claude-sonnet-5-5" },
      ];

      const saveLadderRes = await app1.fetch(
        new Request(`${base}/api/ai/settings/ladders`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            capability: "chat",
            expectedRevision: revision,
            routes: customRoutes,
          }),
        }),
      );
      expect(saveLadderRes.status).toBe(200);

      // Stale revision write should fail with 409 conflict
      const staleRes = await app1.fetch(
        new Request(`${base}/api/ai/settings/ladders`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            capability: "chat",
            expectedRevision: revision,
            routes: null,
          }),
        }),
      );
      expect(staleRes.status).toBe(409);

      // Disable an unused model via PUT /api/ai/settings/models
      const disableRes = await app1.fetch(
        new Request(`${base}/api/ai/settings/models`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            provider: "openai",
            model: "gpt-6-luna",
            enabled: false,
          }),
        }),
      );
      expect(disableRes.status).toBe(200);

    } finally {
      db1.close();
    }

    // Session 2: reopen the same SQLite file and verify everything survived restart!
    const db2 = openDb(dbPath);
    try {
      const app2 = createApp(env, { db: db2, autoSeed: false });

      const runtimeRes = await app2.fetch(new Request(`${base}/api/ai/runtime`));
      expect(runtimeRes.status).toBe(200);
      const runtime = (await runtimeRes.json()) as {
        lmstudio: { enabled: boolean; baseUrl: string; defaultModel: string; source: string };
      };
      expect(runtime.lmstudio).toEqual({
        enabled: true,
        baseUrl: "http://127.0.0.1:1234/v1",
        defaultModel: "qwen-tutor-local",
        source: "saved",
      });

      const snap2Res = await app2.fetch(new Request(`${base}/api/ai/settings`));
      expect(snap2Res.status).toBe(200);
      const snap2 = (await snap2Res.json()) as AiSettingsSnapshot;
      const chat = snap2.capabilities.chat!;

      expect(chat.effective).toEqual({ provider: "lmstudio", model: "qwen-tutor-local" });
      expect(chat.ladder?.revision).toBe("1");
      expect(chat.ladder?.invalid).toBe(false);
      expect(chat.ladder?.saved).toEqual([
        { provider: "lmstudio", model: "qwen-tutor-local" },
        { provider: "openai", model: "gpt-6.2-sol" },
        { provider: "anthropic", model: "claude-sonnet-5-5" },
      ]);
      expect(snap2.models.editable).toBe(true);
      expect(snap2.models.disabled).toEqual([{ provider: "openai", model: "gpt-6-luna" }]);
    } finally {
      db2.close();
    }
  });

  test("validates LM Studio URLs and rejects embedded credentials or non-http schemes", async () => {
    const db = openDb(":memory:");
    try {
      const app = createApp({ VOKA_DB_PATH: ":memory:" }, { db, autoSeed: false });
      const base = "http://127.0.0.1:3010";

      const badScheme = await app.fetch(
        new Request(`${base}/api/ai/runtime`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            enabled: true,
            baseUrl: "javascript:alert(1)",
            defaultModel: "local-model",
          }),
        }),
      );
      expect(badScheme.status).toBe(400);

      const embeddedSecret = await app.fetch(
        new Request(`${base}/api/ai/runtime`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            enabled: true,
            baseUrl: "http://user:secret@127.0.0.1:1234/v1",
            defaultModel: "local-model",
          }),
        }),
      );
      expect(embeddedSecret.status).toBe(400);

      const crossOrigin = await app.fetch(
        new Request(`${base}/api/ai/runtime`, {
          method: "PUT",
          headers: {
            "content-type": "application/json",
            origin: "https://evil.example",
          },
          body: JSON.stringify({
            enabled: true,
            baseUrl: "http://127.0.0.1:1234/v1",
            defaultModel: "local-model",
          }),
        }),
      );
      expect(crossOrigin.status).toBe(403);

      // Query/fragment, SSRF remote host, metadata IP, control chars, oversized payload, Sec-Fetch-Site
      const queryUrl = await app.fetch(
        new Request(`${base}/api/ai/runtime`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            enabled: true,
            baseUrl: "http://127.0.0.1:1234/v1?foo=bar",
            defaultModel: "local-model",
          }),
        }),
      );
      expect(queryUrl.status).toBe(400);

      const remoteBlocked = await app.fetch(
        new Request(`${base}/api/ai/runtime`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            enabled: true,
            baseUrl: "http://192.168.1.50:1234/v1",
            defaultModel: "local-model",
          }),
        }),
      );
      expect(remoteBlocked.status).toBe(400);

      const metadataBlocked = await app.fetch(
        new Request(`${base}/api/ai/runtime`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            enabled: true,
            baseUrl: "http://169.254.169.254/latest/meta-data",
            defaultModel: "local-model",
          }),
        }),
      );
      expect(metadataBlocked.status).toBe(400);

      const badModelControlChar = await app.fetch(
        new Request(`${base}/api/ai/runtime`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            enabled: true,
            baseUrl: "http://127.0.0.1:1234/v1",
            defaultModel: "bad\nmodel",
          }),
        }),
      );
      expect(badModelControlChar.status).toBe(400);

      const smuggledCt = await app.fetch(
        new Request(`${base}/api/ai/runtime`, {
          method: "PUT",
          headers: { "content-type": "text/plain; x=application/json" },
          body: JSON.stringify({
            enabled: true,
            baseUrl: "http://127.0.0.1:1234/v1",
            defaultModel: "local-model",
          }),
        }),
      );
      expect(smuggledCt.status).toBe(415);

      const sameSiteBlocked = await app.fetch(
        new Request(`${base}/api/ai/runtime`, {
          method: "PUT",
          headers: {
            "content-type": "application/json",
            "sec-fetch-site": "same-site",
          },
          body: JSON.stringify({
            enabled: true,
            baseUrl: "http://127.0.0.1:1234/v1",
            defaultModel: "local-model",
          }),
        }),
      );
      expect(sameSiteBlocked.status).toBe(403);

      const oversized = await app.fetch(
        new Request(`${base}/api/ai/runtime`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            enabled: true,
            baseUrl: "http://127.0.0.1:1234/v1",
            defaultModel: "a".repeat(20_000),
          }),
        }),
      );
      expect(oversized.status).toBe(413);

      // TLS-terminating reverse proxy: Origin https://voka.example matching Host voka.example works
      const tlsProxyOk = await app.fetch(
        new Request("http://voka.example/api/ai/runtime", {
          method: "PUT",
          headers: {
            "content-type": "application/json",
            host: "voka.example",
            origin: "https://voka.example",
            "sec-fetch-site": "same-origin",
          },
          body: JSON.stringify({
            enabled: true,
            baseUrl: "http://127.0.0.1:1234/v1",
            defaultModel: "local-model",
          }),
        }),
      );
      expect(tlsProxyOk.status).toBe(200);

      // Even with VOKA_LMSTUDIO_ALLOW_REMOTE=1, cloud metadata IPs remain blocked while LAN hosts work
      const remoteApp = createApp(
        { VOKA_DB_PATH: ":memory:", VOKA_LMSTUDIO_ALLOW_REMOTE: "1" },
        { autoSeed: false },
      );
      const remoteOk = await remoteApp.fetch(
        new Request(`${base}/api/ai/runtime`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            enabled: true,
            baseUrl: "http://192.168.1.50:1234/v1",
            defaultModel: "lan-model",
          }),
        }),
      );
      expect(remoteOk.status).toBe(200);
      const remoteMetaBlocked = await remoteApp.fetch(
        new Request(`${base}/api/ai/runtime`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            enabled: true,
            baseUrl: "http://169.254.169.254/v1",
            defaultModel: "lan-model",
          }),
        }),
      );
      expect(remoteMetaBlocked.status).toBe(400);
    } finally {
      db.close();
    }
  });

  test("disabling LM Studio keeps chat/tutor working with a saved lmstudio ladder", async () => {
    const db = openDb(":memory:");
    try {
      upsertDeck(db, TUTOR_TEST_DECK);
      const cardRow = db.query<{ id: number }, []>("SELECT id FROM cards LIMIT 1").get()!;
      const app = createApp(
        { VOKA_DB_PATH: ":memory:", LMSTUDIO_BASE_URL: "http://127.0.0.1:1234/v1" },
        { db, autoSeed: false },
      );
      const base = "http://127.0.0.1:3010";

      const saveRes = await app.fetch(
        new Request(`${base}/api/ai/settings/ladders`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            capability: "chat",
            expectedRevision: "0",
            routes: [{ provider: "lmstudio", model: "local-model" }],
          }),
        }),
      );
      expect(saveRes.status).toBe(200);

      // Now disable LM Studio via /api/ai/runtime (overrides env and returns to offline mode)
      const disableRes = await app.fetch(
        new Request(`${base}/api/ai/runtime`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            enabled: false,
            baseUrl: "http://127.0.0.1:1234/v1",
            defaultModel: "local-model",
          }),
        }),
      );
      expect(disableRes.status).toBe(200);
      const disableData = (await disableRes.json()) as { mode: string };
      expect(disableData.mode).toBe("offline");

      // A saved ladder with a removed provider is ignored, so tutor works cleanly in Offline Mode
      const tutorRes = await app.fetch(
        new Request(`${base}/api/tutor/chat?cardId=${cardRow.id}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [CHAT_PROTOCOL_HEADER]: String(CHAT_PROTOCOL_VERSION),
          },
          body: JSON.stringify({ message: { content: "Explain" } }),
        }),
      );
      expect(tutorRes.status).toBe(200);
      const events = await readChatEvents(tutorRes);
      expect(events.at(-1)?.type).toBe("done");
    } finally {
      db.close();
    }
  });

  test("turns a pre-0.16 model override into the first ladder step and deletes it", () => {
    const pin = { provider: "anthropic", model: "claude-haiku-5-5" };
    const other = { provider: "openai", model: "gpt-6-luna" };
    const gone = { provider: "lmstudio", model: "local-model" };
    const env = { VOKA_DB_PATH: ":memory:", ANTHROPIC_API_KEY: "a", OPENAI_API_KEY: "o" };
    const migrate = (override: unknown, ladder: string | null) => {
      const db = openDb(":memory:");
      try {
        if (ladder !== null) {
          db.run("INSERT INTO ai_ladder (scope, revision, routes_json, updated_at) VALUES ('default', 1, ?, '')", ladder);
        }
        db.run(
          "INSERT INTO ai_settings (key, value_json, updated_at) VALUES ('model_override', ?, '')",
          JSON.stringify(override),
        );
        createApp(env, { db, autoSeed: false });
        expect(db.query("SELECT key FROM ai_settings WHERE key = 'model_override'").all()).toEqual([]);
        const row = db
          .query<{ routes_json: string }, []>("SELECT routes_json FROM ai_ladder WHERE scope = 'default'")
          .get();
        return row ? row.routes_json : null;
      } finally {
        db.close();
      }
    };

    // The choice goes first, ahead of the saved ladder.
    expect(migrate(pin, JSON.stringify([other, pin]))).toBe(JSON.stringify([pin, other]));
    expect(migrate(pin, null)).toBe(JSON.stringify([pin]));
    // A step whose provider is gone stays saved; the kit skips it.
    expect(migrate(gone, JSON.stringify([other]))).toBe(JSON.stringify([gone, other]));
    expect(migrate(pin, JSON.stringify([gone]))).toBe(JSON.stringify([pin, gone]));
    // A damaged ladder row does not stop the server from starting.
    expect(migrate(pin, "{bad")).toBe(JSON.stringify([pin]));
  });

  test("skips only the unavailable step of a saved ladder", async () => {
    const db = openDb(":memory:");
    try {
      const saved = [
        { provider: "lmstudio", model: "local-model" },
        { provider: "openai", model: "gpt-6-luna" },
      ];
      createSqliteAiSettingsStore(db).saveLadder(undefined, {
        capability: "chat",
        expectedRevision: "0",
        routes: saved,
      });
      const app = createApp(
        { VOKA_DB_PATH: ":memory:", ANTHROPIC_API_KEY: "a", OPENAI_API_KEY: "o" },
        { db, autoSeed: false },
      );
      const res = await app.fetch(new Request("http://127.0.0.1:3010/api/ai/settings"));
      const chat = ((await res.json()) as AiSettingsSnapshot).capabilities.chat!;
      expect(chat.ladder?.saved).toEqual(saved);
      expect(chat.effective).toEqual({ provider: "openai", model: "gpt-6-luna" });
    } finally {
      db.close();
    }
  });

  test("keeps a pre-0.16 voice override as the speech-to-text ladder", () => {
    const db = openDb(":memory:");
    try {
      const route = { provider: "openai", model: "whisper-1" };
      db.run(
        "INSERT INTO ai_settings (key, value_json, updated_at) VALUES ('voice_override', ?, '')",
        JSON.stringify(route),
      );
      createApp({ VOKA_DB_PATH: ":memory:", OPENAI_API_KEY: "o" }, { db, autoSeed: false });
      expect(createSqliteAiSettingsStore(db).readLadder(undefined, "transcription")).toEqual({
        revision: "1",
        routes: [route],
      });
    } finally {
      db.close();
    }
  });

  test("direct SQLite store helpers work cleanly across reopen", () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "stores.sqlite");

    const db1 = openDb(dbPath);
    try {
      const store = createSqliteAiSettingsStore(db1);

      const cas = store.saveLadder(undefined, {
        capability: "chat",
        expectedRevision: "0",
        routes: [{ provider: "anthropic", model: "claude-sonnet-5-5" }],
      });
      expect(cas).toEqual({
        ok: true,
        value: {
          revision: "1",
          routes: [{ provider: "anthropic", model: "claude-sonnet-5-5" }],
        },
      });

      store.setModelDisabled(undefined, { provider: "openai", model: "gpt-6-luna" }, true);
      writeSavedLmStudioConfig(db1, {
        enabled: true,
        baseUrl: "http://127.0.0.1:1234/v1",
        defaultModel: "my-local-llm",
      });
    } finally {
      db1.close();
    }

    const db2 = openDb(dbPath);
    try {
      const store = createSqliteAiSettingsStore(db2);

      expect(store.readLadder(undefined, "chat")).toEqual({
        revision: "1",
        routes: [{ provider: "anthropic", model: "claude-sonnet-5-5" }],
      });
      expect(store.listDisabledModels(undefined)).toEqual([
        { provider: "openai", model: "gpt-6-luna" },
      ]);
      expect(resolveEffectiveLmStudioConfig(db2, {})).toEqual({
        enabled: true,
        baseUrl: "http://127.0.0.1:1234/v1",
        defaultModel: "my-local-llm",
        source: "saved",
      });
    } finally {
      db2.close();
    }
  });
});

describe("Card-aware AI Tutor endpoint (/api/tutor/chat)", () => {
  const base = "http://127.0.0.1:3010";
  const chatHeaders = {
    "content-type": "application/json",
    [CHAT_PROTOCOL_HEADER]: String(CHAT_PROTOCOL_VERSION),
  };

  test("streams card-aware SSE reply in Offline Mode and persists multi-turn session", async () => {
    const db = openDb(":memory:");
    try {
      upsertDeck(db, TUTOR_TEST_DECK);
      const cardRow = db
        .query<{ id: number }, []>("SELECT id FROM cards WHERE term_slug = 'idempotency-key'")
        .get()!;
      const fullCard = getCardWithDomainById(db, cardRow.id)!;
      const sysPrompt = buildCardTutorSystemPrompt(fullCard);
      const extracted = extractCardContextFromSystemPrompt(sysPrompt);
      expect(extracted?.term).toBe("Idempotency Key");
      expect(extracted?.domain).toContain("Distributed Systems");

      const app = createApp({ VOKA_DB_PATH: ":memory:" }, { db, autoSeed: false });
      const url = `${base}/api/tutor/chat?cardId=${cardRow.id}`;

      const turn1 = await runChatTurn(
        (req) => Promise.resolve(app.fetch(req)),
        { message: { content: "Explain with an analogy" } },
        { url, headers: chatHeaders },
      );
      expect(turn1.status).toBe(200);
      expect(turn1.response.headers.get(CHAT_PROTOCOL_HEADER)).toBe(String(CHAT_PROTOCOL_VERSION));
      expect(turn1.done?.finishReason).toBe("stop");
      expect(typeof turn1.sessionId).toBe("string");
      expect(turn1.text).toContain("Idempotency Key");
      expect(turn1.text).toContain("Distributed Systems");

      // Follow-up turn using the returned sessionId
      const turn2 = await runChatTurn(
        (req) => Promise.resolve(app.fetch(req)),
        { sessionId: turn1.sessionId, message: { content: "Give me a quick scenario" } },
        { url, headers: chatHeaders },
      );
      expect(turn2.status).toBe(200);
      expect(turn2.done?.finishReason).toBe("stop");
      expect(turn2.text).toContain("Stripe POST /v1/charges");
    } finally {
      db.close();
    }
  });

  test("injects authoritative SQLite card context into LLM system prompt in Live Mode", async () => {
    const db = openDb(":memory:");
    try {
      upsertDeck(db, TUTOR_TEST_DECK);
      const cardRow = db
        .query<{ id: number }, []>("SELECT id FROM cards WHERE term_slug = 'idempotency-key'")
        .get()!;

      const rig = createTestRouter({
        providers: [
          scriptedProvider(
            "anthropic",
            [reply.text("Think of an Idempotency Key like a numbered check.")],
            { defaultModel: "claude-sonnet-5-5" },
          ),
        ],
      });

      const app = createApp(
        { VOKA_DB_PATH: ":memory:" },
        { db, autoSeed: false, router: rig.router, mode: "live" },
      );

      const turn = await runChatTurn(
        (req) => Promise.resolve(app.fetch(req)),
        { message: { content: "Contrast with related concepts" } },
        {
          url: `${base}/api/tutor/chat?cardId=${cardRow.id}`,
          headers: chatHeaders,
        },
      );
      expect(turn.status).toBe(200);
      expect(turn.done?.finishReason).toBe("stop");
      expect(turn.text).toContain("numbered check");

      const calls = rig.provider("anthropic").calls;
      expect(calls).toHaveLength(1);
      const systemMsg = calls[0]!.request.messages.find((m) => m.role === "system");
      const systemText = typeof systemMsg?.content === "string" ? systemMsg.content : "";
      expect(systemText).toContain("Term: Idempotency Key");
      expect(systemText).toContain("Domain: Distributed Systems (distributed-systems)");
      expect(systemText).toContain(
        "Short Definition: Client-generated token ensuring retried mutations apply at most once.",
      );
      expect(systemText).toContain("Paraphrase Trigger:");
      expect(systemText).toContain("Example: Stripe POST /v1/charges");
      expect(systemText).toContain("Diagram (ascii): [Client]");
      expect(systemText).toContain("Tags: api, reliability, retries");

      expectRoutes(rig.trace.last()!).toHaveSucceededOn("anthropic");
      rig.verify();
    } finally {
      db.close();
    }
  });

  test("falls back across scripted providers and honors Test Clock cooldowns in Live Mode", async () => {
    const db = openDb(":memory:");
    try {
      upsertDeck(db, TUTOR_TEST_DECK);
      const cardRow = db
        .query<{ id: number }, []>("SELECT id FROM cards WHERE term_slug = 'idempotency-key'")
        .get()!;

      const rig = createTestRouter({
        providers: [
          scriptedProvider(
            "anthropic",
            [
              fail.rateLimited({ retryAfterMs: 30_000 }),
              reply.text("Recovered on Anthropic after cooldown."),
            ],
            { defaultModel: "claude-sonnet-5-5" },
          ),
          scriptedProvider(
            "openai",
            [reply.text("Fallback explanation from OpenAI.")],
            { defaultModel: "gpt-6.2-sol" },
          ),
        ],
      });

      const app = createApp(
        { VOKA_DB_PATH: ":memory:" },
        { db, autoSeed: false, router: rig.router, mode: "live" },
      );

      const url = `${base}/api/tutor/chat?cardId=${cardRow.id}`;
      const turn1 = await runChatTurn(
        (req) => Promise.resolve(app.fetch(req)),
        { message: { content: "Explain with an analogy" } },
        { url, headers: chatHeaders },
      );
      expect(turn1.status).toBe(200);
      expect(turn1.text).toBe("Fallback explanation from OpenAI.");
      expect(typeof turn1.sessionId).toBe("string");

      expectRoutes(rig.trace.last()!)
        .toHaveFailedWith("anthropic", "rate_limited")
        .toHaveSetCooldown("anthropic", { forMs: 30_000 })
        .toHaveSucceededOn("openai");

      rig.clock.advance(30_000);

      const turn2 = await runChatTurn(
        (req) => Promise.resolve(app.fetch(req)),
        { sessionId: turn1.sessionId, message: { content: "Give me a quick scenario" } },
        { url, headers: chatHeaders },
      );
      expect(turn2.status).toBe(200);
      expect(turn2.text).toBe("Recovered on Anthropic after cooldown.");
      expectRoutes(rig.trace.last()!).toHaveSucceededOn("anthropic");

      rig.verify();
    } finally {
      db.close();
    }
  });

  test("enforces validation, 404, protocol header, Content-Type, and Origin guards", async () => {
    const db = openDb(":memory:");
    try {
      upsertDeck(db, TUTOR_TEST_DECK);
      const cardRow = db
        .query<{ id: number }, []>("SELECT id FROM cards LIMIT 1")
        .get()!;
      const app = createApp({ VOKA_DB_PATH: ":memory:" }, { db, autoSeed: false });

      const missingCardId = await app.fetch(
        new Request(`${base}/api/tutor/chat`, {
          method: "POST",
          headers: chatHeaders,
          body: JSON.stringify({ message: { content: "hello" } }),
        }),
      );
      expect(missingCardId.status).toBe(400);

      const unknownCard = await app.fetch(
        new Request(`${base}/api/tutor/chat?cardId=999999`, {
          method: "POST",
          headers: chatHeaders,
          body: JSON.stringify({ message: { content: "hello" } }),
        }),
      );
      expect(unknownCard.status).toBe(404);

      const noProtocol = await app.fetch(
        new Request(`${base}/api/tutor/chat?cardId=${cardRow.id}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ message: { content: "hello" } }),
        }),
      );
      expect(noProtocol.status).toBe(400);

      const wrongCt = await app.fetch(
        new Request(`${base}/api/tutor/chat?cardId=${cardRow.id}`, {
          method: "POST",
          headers: {
            "content-type": "text/plain",
            [CHAT_PROTOCOL_HEADER]: String(CHAT_PROTOCOL_VERSION),
          },
          body: "hello",
        }),
      );
      expect(wrongCt.status).toBe(415);

      const crossOrigin = await app.fetch(
        new Request(`${base}/api/tutor/chat?cardId=${cardRow.id}`, {
          method: "POST",
          headers: { ...chatHeaders, origin: "https://evil.example" },
          body: JSON.stringify({ message: { content: "hello" } }),
        }),
      );
      expect(crossOrigin.status).toBe(403);

      const smuggledCt = await app.fetch(
        new Request(`${base}/api/tutor/chat?cardId=${cardRow.id}`, {
          method: "POST",
          headers: {
            "content-type": "text/plain; x=application/json",
            [CHAT_PROTOCOL_HEADER]: String(CHAT_PROTOCOL_VERSION),
          },
          body: JSON.stringify({ message: { content: "hello" } }),
        }),
      );
      expect(smuggledCt.status).toBe(415);

      const sameSiteBlocked = await app.fetch(
        new Request(`${base}/api/tutor/chat?cardId=${cardRow.id}`, {
          method: "POST",
          headers: { ...chatHeaders, "sec-fetch-site": "same-site" },
          body: JSON.stringify({ message: { content: "hello" } }),
        }),
      );
      expect(sameSiteBlocked.status).toBe(403);
    } finally {
      db.close();
    }
  });

  test("isolates tutor sessions per card and strips base64 image data from prompts", async () => {
    const db = openDb(":memory:");
    try {
      upsertDeck(db, TUTOR_TEST_DECK);
      const cardA = db
        .query<{ id: number }, []>("SELECT id FROM cards WHERE term_slug = 'idempotency-key'")
        .get()!;
      const cardB = db
        .query<{ id: number }, []>("SELECT id FROM cards WHERE term_slug = 'backpressure'")
        .get()!;

      const cardBFull = getCardWithDomainById(db, cardB.id)!;
      const cardBPrompt = buildCardTutorSystemPrompt(cardBFull);
      expect(cardBPrompt).toContain("<flashcard_context");
      expect(cardBPrompt).not.toContain("iVBORw0KGgo");
      expect(cardBPrompt).toContain("[embedded image diagram attached on card]");

      const app = createApp({ VOKA_DB_PATH: ":memory:" }, { db, autoSeed: false });

      // Start session on Card A
      const turnA = await runChatTurn(
        (req) => Promise.resolve(app.fetch(req)),
        { message: { content: "Explain" } },
        { url: `${base}/api/tutor/chat?cardId=${cardA.id}`, headers: chatHeaders },
      );
      expect(turnA.status).toBe(200);
      expect(typeof turnA.sessionId).toBe("string");

      // Reusing Card A's sessionId on Card B must fail with 404 (principal isolation)
      const turnCross = await runChatTurn(
        (req) => Promise.resolve(app.fetch(req)),
        { sessionId: turnA.sessionId, message: { content: "Leak check" } },
        { url: `${base}/api/tutor/chat?cardId=${cardB.id}`, headers: chatHeaders },
      );
      expect(turnCross.status).toBe(404);
    } finally {
      db.close();
    }
  });

  test("aborted tutor stream releases session lock for subsequent turn", async () => {
    const db = openDb(":memory:");
    try {
      upsertDeck(db, TUTOR_TEST_DECK);
      const cardRow = db.query<{ id: number }, []>("SELECT id FROM cards LIMIT 1").get()!;

      const abortCtrl = new AbortController();
      const rig = createTestRouter({
        providers: [
          scriptedProvider(
            "openai",
            (call) => {
              if (call.index === 0) return reply.text("First answer.");
              if (call.index === 1) {
                queueMicrotask(() => abortCtrl.abort());
                return fail.hang();
              }
              return reply.text("Follow up after abort.");
            },
            { defaultModel: "gpt-6.2-sol" },
          ),
        ],
      });

      const app = createApp(
        { VOKA_DB_PATH: ":memory:" },
        {
          db,
          autoSeed: false,
          router: rig.router,
          mode: "live",
        },
      );

      const url = `${base}/api/tutor/chat?cardId=${cardRow.id}`;

      // First turn completes to get a sessionId
      const turn1 = await runChatTurn(
        (req) => Promise.resolve(app.fetch(req)),
        { message: { content: "First" } },
        { url, headers: chatHeaders },
      );
      expect(turn1.status).toBe(200);
      expect(turn1.text).toBe("First answer.");
      expect(typeof turn1.sessionId).toBe("string");

      // Second turn deterministically aborts once the scripted provider receives call 1
      const turn2 = await runChatTurn(
        (req) => Promise.resolve(app.fetch(req)),
        { sessionId: turn1.sessionId, message: { content: "Abort me" } },
        { url, headers: chatHeaders, signal: abortCtrl.signal },
      );
      expect(turn2.status).toBe(200);

      // Third turn on the same session must succeed (lock released, not 409)
      const turn3 = await runChatTurn(
        (req) => Promise.resolve(app.fetch(req)),
        { sessionId: turn1.sessionId, message: { content: "Follow up after abort" } },
        { url, headers: chatHeaders },
      );
      expect(turn3.status).toBe(200);
      expect(turn3.done?.finishReason).toBe("stop");
      expect(turn3.text).toBe("Follow up after abort.");

      expect(rig.provider("openai").calls).toHaveLength(3);
      rig.verify();
    } finally {
      db.close();
    }
  });
});
