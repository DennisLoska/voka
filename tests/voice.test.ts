import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PelenError } from "@pelen/kit/ai";
import {
  createVoiceSettingsClient,
  transcribeChatAudio,
  type AiSettingsSnapshot,
} from "@pelen/kit/chat";
import {
  createTestRouter,
  expectRoutes,
  fail,
  reply,
  scriptedProvider,
} from "@pelen/kit/testing";
import { createSqliteVoiceOverrideStore } from "../server/ai-store.ts";
import { createApp } from "../server/app.ts";
import { openDb } from "../server/db.ts";
import {
  DEFAULT_LOCAL_VOICE_MODEL_ID_WASM,
  DEFAULT_LOCAL_VOICE_MODEL_ID_WEBGPU,
  createLocalVoiceOrtLoader,
  getInitialLocalVoiceModelId,
  hasWebGpuApi,
  reconcileAutoLocalVoiceModelId,
  resolvePreferredLocalVoiceModelId,
} from "../src/lib/local-voice.ts";
import { applyVoiceTranscriptToDraft } from "../src/lib/voice-draft.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "voka-voice-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Voice draft merging helper", () => {
  test("deduplicates cumulative Browser Web Speech utterances while preserving base draft and manual edits", () => {
    const first = applyVoiceTranscriptToDraft({
      currentDraft: "Explain",
      transcript: "idempotency",
      mode: "browser",
      browserAnchor: null,
    });
    expect(first.nextDraft).toBe("Explain idempotency");
    expect(first.nextBrowserAnchor).not.toBeNull();

    // Second cumulative callback from continuous Web Speech API must not repeat "idempotency"
    const second = applyVoiceTranscriptToDraft({
      currentDraft: first.nextDraft,
      transcript: "idempotency keys in APIs",
      mode: "browser",
      browserAnchor: first.nextBrowserAnchor,
    });
    expect(second.nextDraft).toBe("Explain idempotency keys in APIs");

    // Retroactive punctuation/capitalization revision by browser engine replaces cleanly from baseDraft
    const revised = applyVoiceTranscriptToDraft({
      currentDraft: second.nextDraft,
      transcript: "Idempotency keys in APIs.",
      mode: "browser",
      browserAnchor: second.nextBrowserAnchor,
    });
    expect(revised.nextDraft).toBe("Explain Idempotency keys in APIs.");

    // Manual edit mid-dictation preserves user text and appends only new delta suffix
    const manualDraft = `${revised.nextDraft} (for Stripe)`;
    const afterManual1 = applyVoiceTranscriptToDraft({
      currentDraft: manualDraft,
      transcript: "Idempotency keys in APIs. What about retries?",
      mode: "browser",
      browserAnchor: revised.nextBrowserAnchor,
    });
    expect(afterManual1.nextDraft).toBe(
      "Explain Idempotency keys in APIs. (for Stripe) What about retries?",
    );

    // Second cumulative utterance after manual edit must NOT duplicate pre-edit speech
    const afterManual2 = applyVoiceTranscriptToDraft({
      currentDraft: afterManual1.nextDraft,
      transcript: "Idempotency keys in APIs. What about retries? And timeouts?",
      mode: "browser",
      browserAnchor: afterManual1.nextBrowserAnchor,
    });
    expect(afterManual2.nextDraft).toBe(
      "Explain Idempotency keys in APIs. (for Stripe) What about retries? And timeouts?",
    );

    // Pressing Enter/Send clears the draft while continuous dictation remains active;
    // multiple subsequent cumulative utterances must never resurrect the already-sent text.
    const afterSend1 = applyVoiceTranscriptToDraft({
      currentDraft: "",
      transcript: "Idempotency keys in APIs. What about retries? And timeouts? Compare with Raft.",
      mode: "browser",
      browserAnchor: afterManual2.nextBrowserAnchor,
    });
    expect(afterSend1.nextDraft).toBe("Compare with Raft.");

    const afterSend2 = applyVoiceTranscriptToDraft({
      currentDraft: afterSend1.nextDraft,
      transcript:
        "Idempotency keys in APIs. What about retries? And timeouts? Compare with Raft. Also Paxos.",
      mode: "browser",
      browserAnchor: afterSend1.nextBrowserAnchor,
    });
    expect(afterSend2.nextDraft).toBe("Compare with Raft. Also Paxos.");
  });

  test("does not split partial words when stripping transcript prefixes", () => {
    const first = applyVoiceTranscriptToDraft({
      currentDraft: "",
      transcript: "cat",
      mode: "browser",
      browserAnchor: null,
    });
    expect(first.nextDraft).toBe("cat");

    // Re-anchor via manual edit, then browser revises "cat" -> "category"
    const edited = applyVoiceTranscriptToDraft({
      currentDraft: "Define",
      transcript: "category",
      mode: "browser",
      browserAnchor: first.nextBrowserAnchor,
    });
    expect(edited.nextDraft).toBe("Define category");
  });

  test("appends single-shot Provider and Local transcripts cleanly and ignores whitespace", () => {
    const empty = applyVoiceTranscriptToDraft({
      currentDraft: "Hello",
      transcript: "   ",
      mode: "provider",
      browserAnchor: null,
    });
    expect(empty.nextDraft).toBe("Hello");

    const providerResult = applyVoiceTranscriptToDraft({
      currentDraft: "Explain",
      transcript: "backpressure in TCP",
      mode: "provider",
      browserAnchor: null,
    });
    expect(providerResult.nextDraft).toBe("Explain backpressure in TCP");
    expect(providerResult.nextBrowserAnchor).toBeNull();

    const localResult = applyVoiceTranscriptToDraft({
      currentDraft: "",
      transcript: "What is linearizability?",
      mode: "local",
      browserAnchor: null,
    });
    expect(localResult.nextDraft).toBe("What is linearizability?");
    expect(localResult.nextBrowserAnchor).toBeNull();
  });
});

describe("Local WebGPU FP16 & ONNX worker voice setup", () => {
  test("prefers WebGPU FP16 catalog variants when WebGPU is available and INT8 variants on WASM", () => {
    expect(hasWebGpuApi({ gpu: { requestAdapter: () => Promise.resolve(null) } })).toBe(true);
    expect(hasWebGpuApi({ gpu: {} })).toBe(false);
    expect(hasWebGpuApi(null)).toBe(false);

    expect(
      getInitialLocalVoiceModelId({ gpu: { requestAdapter: () => Promise.resolve(null) } }),
    ).toBe(DEFAULT_LOCAL_VOICE_MODEL_ID_WEBGPU);
    expect(getInitialLocalVoiceModelId(null)).toBe(DEFAULT_LOCAL_VOICE_MODEL_ID_WASM);

    expect(resolvePreferredLocalVoiceModelId("parakeet-tdt-0.6b-v2-int8", true)).toBe(
      "parakeet-tdt-0.6b-v2-fp16",
    );
    expect(resolvePreferredLocalVoiceModelId("whisper-base-int8", true)).toBe("whisper-base-fp16");
    expect(resolvePreferredLocalVoiceModelId("whisper-tiny-int8", true)).toBe("whisper-tiny-fp16");

    expect(resolvePreferredLocalVoiceModelId("parakeet-tdt-0.6b-v2-fp16", false)).toBe(
      "parakeet-tdt-0.6b-v2-int8",
    );
    expect(resolvePreferredLocalVoiceModelId("whisper-base-fp16", false)).toBe("whisper-base-int8");
    expect(resolvePreferredLocalVoiceModelId("whisper-tiny-fp16", false)).toBe("whisper-tiny-int8");

    // Unknown/custom model IDs pass through untouched
    expect(resolvePreferredLocalVoiceModelId("custom-stt-model", true)).toBe("custom-stt-model");
    expect(resolvePreferredLocalVoiceModelId("custom-stt-model", false)).toBe("custom-stt-model");
  });

  test("reconciles auto-selected model after runtime probe without overriding explicit user selection", () => {
    // WebGPU probe failed -> downgrade initial FP16 selection to INT8
    expect(
      reconcileAutoLocalVoiceModelId({
        currentModelId: "parakeet-tdt-0.6b-v2-fp16",
        lastAutoModelId: "parakeet-tdt-0.6b-v2-fp16",
        runtime: { executionProvider: "wasm" },
      }),
    ).toBe("parakeet-tdt-0.6b-v2-int8");

    // WebGPU probe succeeded -> upgrade initial INT8 selection to FP16
    expect(
      reconcileAutoLocalVoiceModelId({
        currentModelId: "parakeet-tdt-0.6b-v2-int8",
        lastAutoModelId: "parakeet-tdt-0.6b-v2-int8",
        runtime: { executionProvider: "webgpu" },
      }),
    ).toBe("parakeet-tdt-0.6b-v2-fp16");

    // User explicitly picked whisper-base-int8 -> never override it
    expect(
      reconcileAutoLocalVoiceModelId({
        currentModelId: "whisper-base-int8",
        lastAutoModelId: "parakeet-tdt-0.6b-v2-fp16",
        runtime: { executionProvider: "webgpu" },
      }),
    ).toBe("whisper-base-int8");
  });

  test("uses worker-backed ONNX runtime when Worker is available and falls back otherwise", async () => {
    let spawned = 0;
    let workerRuntimeCalls = 0;
    let fallbackCalls = 0;

    const fakeWorkerRuntime = {
      Tensor: class {} as unknown,
      InferenceSession: { create: async () => ({}) },
    } as never;
    const fakeFallbackRuntime = {
      Tensor: class {} as unknown,
      InferenceSession: { create: async () => ({}) },
    } as never;

    const workerLoader = createLocalVoiceOrtLoader({
      hasWorker: true,
      spawnWorker: () => {
        spawned += 1;
        return {
          postMessage() {},
          terminate() {},
          onmessage: null,
          onerror: null,
        };
      },
      createWorkerRuntime: (spawn) => {
        workerRuntimeCalls += 1;
        const w = spawn();
        w.terminate();
        return fakeWorkerRuntime;
      },
      loadFallbackOrt: async () => {
        fallbackCalls += 1;
        return fakeFallbackRuntime;
      },
    });

    const loadedWorkerOrt = await workerLoader();
    expect(loadedWorkerOrt).toBe(fakeWorkerRuntime);
    expect(workerRuntimeCalls).toBe(1);
    expect(spawned).toBe(1);
    expect(fallbackCalls).toBe(0);

    const fallbackLoader = createLocalVoiceOrtLoader({
      hasWorker: false,
      createWorkerRuntime: () => {
        workerRuntimeCalls += 1;
        return fakeWorkerRuntime;
      },
      loadFallbackOrt: async () => {
        fallbackCalls += 1;
        return fakeFallbackRuntime;
      },
    });

    const loadedFallbackOrt = await fallbackLoader();
    expect(loadedFallbackOrt).toBe(fakeFallbackRuntime);
    expect(workerRuntimeCalls).toBe(1);
    expect(fallbackCalls).toBe(1);
  });
});

describe("SQLite voice override store", () => {
  test("persists and clears voice transcription override across DB reopen", () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "voice-store.sqlite");

    const db1 = openDb(dbPath);
    try {
      const store = createSqliteVoiceOverrideStore(db1);
      expect(store.getOverride()).toBeNull();

      store.setOverride({ provider: "openai", model: "whisper-1" });
      expect(store.getOverride()).toEqual({ provider: "openai", model: "whisper-1" });
    } finally {
      db1.close();
    }

    const db2 = openDb(dbPath);
    try {
      const store = createSqliteVoiceOverrideStore(db2);
      expect(store.getOverride()).toEqual({ provider: "openai", model: "whisper-1" });

      store.setOverride(null);
      expect(store.getOverride()).toBeNull();
    } finally {
      db2.close();
    }
  });
});

describe("Voice AI settings endpoints (/api/ai/settings & /api/ai/settings/voice)", () => {
  const base = "http://127.0.0.1:3010";

  test("exposes editable voiceSettings, persists override across restart, and rejects invalid providers/models", async () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "voice-settings.sqlite");
    const env = {
      VOKA_DB_PATH: dbPath,
      ANTHROPIC_API_KEY: "test-ant-key",
      OPENAI_API_KEY: "test-oai-key",
    };

    const db1 = openDb(dbPath);
    try {
      const app1 = createApp(env, { db: db1, autoSeed: false });

      const snapRes = await app1.fetch(new Request(`${base}/api/ai/settings`));
      expect(snapRes.status).toBe(200);
      const snap = (await snapRes.json()) as AiSettingsSnapshot;

      expect(snap.voiceSettings).toBeDefined();
      expect(snap.voiceSettings?.editable).toBe(true);
      expect(snap.voiceSettings?.source).toBe("defaults");
      expect(snap.voiceSettings?.override).toBeNull();
      expect(snap.voiceSettings?.providers.some((p) => p.id === "openai")).toBe(true);
      expect(snap.voiceSettings?.providers.some((p) => p.id === "anthropic")).toBe(false);
      expect(snap.voiceSettings?.providers.some((p) => p.id === "opencode-go")).toBe(false);

      // Non-STT provider (Anthropic) must be rejected with HTTP 400
      const rejectAnthropic = await app1.fetch(
        new Request(`${base}/api/ai/settings/voice`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ provider: "anthropic", model: "claude-sonnet-5-5" }),
        }),
      );
      expect(rejectAnthropic.status).toBe(400);

      // Chat-only model on a valid STT provider must also be rejected with HTTP 400
      const rejectChatModel = await app1.fetch(
        new Request(`${base}/api/ai/settings/voice`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ provider: "openai", model: "gpt-6.2-sol" }),
        }),
      );
      expect(rejectChatModel.status).toBe(400);

      // Save an OpenAI STT override via the @pelen/kit/chat client helper
      const voiceClient = createVoiceSettingsClient({
        apiBase: `${base}/api`,
        fetch: (input, init) => Promise.resolve(app1.fetch(new Request(input, init))),
      });
      const updated = await voiceClient.save({ provider: "openai", model: "whisper-1" });
      expect(updated.voiceSettings?.source).toBe("override");
      expect(updated.voiceSettings?.override).toEqual({
        provider: "openai",
        model: "whisper-1",
      });
    } finally {
      db1.close();
    }

    // Reopen SQLite and verify the voice override survived restart, then reset it
    const db2 = openDb(dbPath);
    try {
      const app2 = createApp(env, { db: db2, autoSeed: false });
      const snap2Res = await app2.fetch(new Request(`${base}/api/ai/settings`));
      expect(snap2Res.status).toBe(200);
      const snap2 = (await snap2Res.json()) as AiSettingsSnapshot;
      expect(snap2.voiceSettings?.source).toBe("override");
      expect(snap2.voiceSettings?.override).toEqual({
        provider: "openai",
        model: "whisper-1",
      });

      const voiceClient = createVoiceSettingsClient({
        apiBase: `${base}/api`,
        fetch: (input, init) => Promise.resolve(app2.fetch(new Request(input, init))),
      });
      const resetSnap = await voiceClient.reset();
      expect(resetSnap.voiceSettings?.source).toBe("defaults");
      expect(resetSnap.voiceSettings?.override).toBeNull();
    } finally {
      db2.close();
    }
  });

  test("enforces CSRF Origin/Sec-Fetch-Site, JSON Content-Type, and 16 KiB body cap on /api/ai/settings/voice", async () => {
    const db = openDb(":memory:");
    try {
      const app = createApp(
        { VOKA_DB_PATH: ":memory:", OPENAI_API_KEY: "test-oai-key" },
        { db, autoSeed: false },
      );

      const putCrossOrigin = await app.fetch(
        new Request(`${base}/api/ai/settings/voice`, {
          method: "PUT",
          headers: {
            "content-type": "application/json",
            origin: "https://evil.example",
          },
          body: JSON.stringify({ provider: "openai", model: "whisper-1" }),
        }),
      );
      expect(putCrossOrigin.status).toBe(403);

      const deleteCrossSite = await app.fetch(
        new Request(`${base}/api/ai/settings/voice`, {
          method: "DELETE",
          headers: {
            "sec-fetch-site": "cross-site",
          },
        }),
      );
      expect(deleteCrossSite.status).toBe(403);

      const badCt = await app.fetch(
        new Request(`${base}/api/ai/settings/voice`, {
          method: "PUT",
          headers: { "content-type": "text/plain" },
          body: JSON.stringify({ provider: "openai", model: "whisper-1" }),
        }),
      );
      expect(badCt.status).toBe(415);

      const oversized = await app.fetch(
        new Request(`${base}/api/ai/settings/voice`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ provider: "openai", model: "a".repeat(20_000) }),
        }),
      );
      expect(oversized.status).toBe(413);
    } finally {
      db.close();
    }
  });

  test("LM Studio enablement from Offline Mode, model changes, and disablement keep SQLite voice overrides consistent", async () => {
    const db = openDb(":memory:");
    try {
      // Start in Offline Mode, then enable LM Studio dynamically via /api/ai/runtime
      const app = createApp(
        { VOKA_DB_PATH: ":memory:", OPENCODE_AUTH_FILE: "none" },
        { db, autoSeed: false },
      );
      const store = createSqliteVoiceOverrideStore(db);

      const enableRes = await app.fetch(
        new Request(`${base}/api/ai/runtime`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            enabled: true,
            baseUrl: "http://127.0.0.1:1234/v1",
            defaultModel: "whisper-local",
          }),
        }),
      );
      expect(enableRes.status).toBe(200);

      const saveRes = await app.fetch(
        new Request(`${base}/api/ai/settings/voice`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ provider: "lmstudio", model: "whisper-local" }),
        }),
      );
      expect(saveRes.status).toBe(200);
      expect(store.getOverride()).toEqual({ provider: "lmstudio", model: "whisper-local" });

      // Changing defaultModel while enabled stays valid for openai-compatible custom STT model IDs
      const changeModelRes = await app.fetch(
        new Request(`${base}/api/ai/runtime`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            enabled: true,
            baseUrl: "http://127.0.0.1:1234/v1",
            defaultModel: "whisper-v3-local",
          }),
        }),
      );
      expect(changeModelRes.status).toBe(200);

      // Disabling LM Studio must actually delete the persisted SQLite voice_override row
      const disableRes = await app.fetch(
        new Request(`${base}/api/ai/runtime`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            enabled: false,
            baseUrl: "http://127.0.0.1:1234/v1",
            defaultModel: "whisper-v3-local",
          }),
        }),
      );
      expect(disableRes.status).toBe(200);
      expect(store.getOverride()).toBeNull();

      // Re-enabling LM Studio must NOT resurrect the previously cleared override
      const reEnableRes = await app.fetch(
        new Request(`${base}/api/ai/runtime`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            enabled: true,
            baseUrl: "http://127.0.0.1:1234/v1",
            defaultModel: "whisper-local",
          }),
        }),
      );
      expect(reEnableRes.status).toBe(200);
      const afterRes = await app.fetch(new Request(`${base}/api/ai/settings`));
      expect(afterRes.status).toBe(200);
      const afterSnap = (await afterRes.json()) as AiSettingsSnapshot;
      expect(afterSnap.voiceSettings?.source).toBe("defaults");
      expect(afterSnap.voiceSettings?.override).toBeNull();
    } finally {
      db.close();
    }
  });
});

describe("Chat audio transcription endpoint (POST /api/chat/transcribe)", () => {
  const base = "http://127.0.0.1:3010";

  test("transcribes raw/multipart audio, respects persisted voice override, and restores default on reset", async () => {
    const db = openDb(":memory:");
    try {
      const rig = createTestRouter({
        providers: [
          scriptedProvider("openai", [], {
            defaultModel: "gpt-6.2-sol",
            transcription: [
              reply.transcript("Explain idempotency keys.", { language: "en" }),
              reply.transcript("Second turn via whisper-1.", { language: "en" }),
              reply.transcript("Third turn restored to default.", { language: "en" }),
            ],
          }),
          scriptedProvider("anthropic", [], {
            defaultModel: "claude-sonnet-5-5",
            supportsTranscription: false,
          }),
        ],
        transcription: {
          routes: [
            { provider: "openai", model: "gpt-4o-mini-transcribe" },
            { provider: "openai", model: "whisper-1" },
          ],
        },
      });

      const app = createApp(
        { VOKA_DB_PATH: ":memory:" },
        { db, autoSeed: false, router: rig.router, mode: "live" },
      );

      const appFetch: typeof fetch = (input, init) =>
        Promise.resolve(app.fetch(new Request(input, init)));

      // Default STT route via client helper (raw mode with parameterized codecs MIME from MediaRecorder)
      const audioBlob = new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x02])], {
        type: "audio/webm;codecs=opus",
      });
      const first = await transcribeChatAudio(audioBlob, {
        apiBase: `${base}/api`,
        language: "en-US",
        mode: "raw",
        fetch: appFetch,
      });
      expect(first.text).toBe("Explain idempotency keys.");
      expect(first.language).toBe("en");
      expectRoutes(rig.trace.last()!).toHaveSucceededOn("openai");

      // Save an explicit voice override and verify subsequent multipart transcription uses that model
      const voiceClient = createVoiceSettingsClient({
        apiBase: `${base}/api`,
        fetch: appFetch,
      });
      const updated = await voiceClient.save({ provider: "openai", model: "whisper-1" });
      expect(updated.voiceSettings?.override).toEqual({
        provider: "openai",
        model: "whisper-1",
      });

      const oggBlob = new Blob([new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0x00, 0x02])], {
        type: "audio/ogg",
      });
      const second = await transcribeChatAudio(oggBlob, {
        apiBase: `${base}/api`,
        language: "en",
        mode: "multipart",
        fetch: appFetch,
      });
      expect(second.text).toBe("Second turn via whisper-1.");

      // Reset override and verify transcription returns to default STT model
      const reset = await voiceClient.reset();
      expect(reset.voiceSettings?.source).toBe("defaults");

      const third = await transcribeChatAudio(audioBlob, {
        apiBase: `${base}/api`,
        language: "en",
        mode: "raw",
        fetch: appFetch,
      });
      expect(third.text).toBe("Third turn restored to default.");

      const transcribeCalls = rig
        .provider("openai")
        .calls.filter((call) => call.method === "transcribe");
      expect(transcribeCalls).toHaveLength(3);
      expect(transcribeCalls[0]?.route.model).toBe("gpt-4o-mini-transcribe");
      expect(transcribeCalls[1]?.route.model).toBe("whisper-1");
      expect(transcribeCalls[2]?.route.model).toBe("gpt-4o-mini-transcribe");
      rig.verify();
    } finally {
      db.close();
    }
  });

  test("sanitizes upstream provider errors without leaking internal secrets", async () => {
    const db = openDb(":memory:");
    try {
      const secretLeak = "upstream-internal-detail-should-not-echo";
      const rig = createTestRouter({
        providers: [
          scriptedProvider("openai", [], {
            defaultModel: "gpt-6.2-sol",
            transcription: [
              fail.error(
                new PelenError("provider_unavailable", {
                  status: 503,
                  hint: secretLeak,
                }),
              ),
            ],
          }),
        ],
        transcription: {
          routes: [{ provider: "openai", model: "gpt-4o-mini-transcribe" }],
        },
      });

      const app = createApp(
        { VOKA_DB_PATH: ":memory:" },
        { db, autoSeed: false, router: rig.router, mode: "live" },
      );

      const res = await app.fetch(
        new Request(`${base}/api/chat/transcribe`, {
          method: "POST",
          headers: { "content-type": "audio/webm" },
          body: new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]),
        }),
      );
      expect(res.status).toBe(503);
      const rawText = await res.text();
      expect(rawText).not.toContain(secretLeak);
      const body = JSON.parse(rawText) as { error?: { code?: string; retryable?: boolean } };
      expect(body.error?.code).toBe("unavailable");
      expect(body.error?.retryable).toBe(true);
    } finally {
      db.close();
    }
  });

  test("enforces MIME, Content-Encoding, size cap, non-empty payload, and cross-origin guards on /api/chat/transcribe", async () => {
    const db = openDb(":memory:");
    try {
      const app = createApp(
        { VOKA_DB_PATH: ":memory:", OPENCODE_AUTH_FILE: "none" },
        { db, autoSeed: false },
      );

      // Cross-origin request must be rejected with 403
      const crossOrigin = await app.fetch(
        new Request(`${base}/api/chat/transcribe`, {
          method: "POST",
          headers: {
            "content-type": "audio/webm",
            origin: "https://evil.example",
          },
          body: new Uint8Array([1, 2, 3, 4]),
        }),
      );
      expect(crossOrigin.status).toBe(403);

      // Unsupported content-type must be rejected with 415
      const badMime = await app.fetch(
        new Request(`${base}/api/chat/transcribe`, {
          method: "POST",
          headers: { "content-type": "text/plain" },
          body: "not audio",
        }),
      );
      expect(badMime.status).toBe(415);

      // Unsupported Content-Encoding must be rejected with 415
      const gzipEncoded = await app.fetch(
        new Request(`${base}/api/chat/transcribe`, {
          method: "POST",
          headers: {
            "content-type": "audio/webm",
            "content-encoding": "gzip",
          },
          body: new Uint8Array([0x1f, 0x8b, 0x08, 0x00]),
        }),
      );
      expect(gzipEncoded.status).toBe(415);

      // Declared > 10 MiB payload must be rejected with 413
      const declaredOversized = await app.fetch(
        new Request(`${base}/api/chat/transcribe`, {
          method: "POST",
          headers: {
            "content-type": "audio/webm",
            "content-length": String(10 * 1024 * 1024 + 1024),
          },
          body: new Uint8Array([1, 2, 3, 4]),
        }),
      );
      expect(declaredOversized.status).toBe(413);

      // Empty audio payload must be rejected with 400
      const emptyAudio = await app.fetch(
        new Request(`${base}/api/chat/transcribe`, {
          method: "POST",
          headers: { "content-type": "audio/webm" },
          body: new Uint8Array([]),
        }),
      );
      expect(emptyAudio.status).toBe(400);

      // Offline Mode (no configured STT provider) returns a sanitized error without leaking internals
      const offlineRes = await app.fetch(
        new Request(`${base}/api/chat/transcribe`, {
          method: "POST",
          headers: { "content-type": "audio/webm" },
          body: new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]),
        }),
      );
      expect(offlineRes.status).toBe(503);
      const offlineBody = (await offlineRes.json()) as {
        error?: { code?: string; message?: string };
      };
      expect(offlineBody.error?.code).toBe("unavailable");
      expect(typeof offlineBody.error?.message).toBe("string");
    } finally {
      db.close();
    }
  });
});
