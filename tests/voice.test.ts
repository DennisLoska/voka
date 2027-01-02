import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PelenError } from "@pelen/kit/ai";
import {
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
import { createSqliteAiSettingsStore } from "../server/ai-store.ts";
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

function saveVoiceLadder(
  app: ReturnType<typeof createApp>,
  expectedRevision: string,
  routes: { provider: string; model: string }[] | null,
  headers: Record<string, string> = { "content-type": "application/json" },
) {
  return Promise.resolve(
    app.fetch(
      new Request("http://127.0.0.1:3010/api/ai/settings/ladders", {
        method: "PUT",
        headers,
        body: JSON.stringify({ capability: "transcription", expectedRevision, routes }),
      }),
    ),
  );
}

async function readVoiceState(app: ReturnType<typeof createApp>) {
  const res = await app.fetch(new Request("http://127.0.0.1:3010/api/ai/settings"));
  expect(res.status).toBe(200);
  return ((await res.json()) as AiSettingsSnapshot).capabilities.transcription!;
}

describe("Speech-to-text ladder in /api/ai/settings", () => {
  test("persists the ladder across restart, resets it, and rejects providers without speech-to-text", async () => {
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
      const voice = await readVoiceState(app1);
      expect(voice.editable).toBe(true);
      expect(voice.ladder?.saved).toBeNull();
      expect(voice.providers.some((p) => p.id === "openai")).toBe(true);
      expect(voice.providers.some((p) => p.id === "anthropic")).toBe(false);
      expect(voice.providers.some((p) => p.id === "opencode-go")).toBe(false);

      const rejected = await saveVoiceLadder(app1, "0", [
        { provider: "anthropic", model: "claude-sonnet-5-5" },
      ]);
      expect(rejected.status).toBe(400);

      const saved = await saveVoiceLadder(app1, "0", [{ provider: "openai", model: "whisper-1" }]);
      expect(saved.status).toBe(200);
    } finally {
      db1.close();
    }

    const db2 = openDb(dbPath);
    try {
      const app2 = createApp(env, { db: db2, autoSeed: false });
      const voice = await readVoiceState(app2);
      expect(voice.ladder?.saved).toEqual([{ provider: "openai", model: "whisper-1" }]);
      expect((await saveVoiceLadder(app2, voice.ladder!.revision, null)).status).toBe(200);
      expect((await readVoiceState(app2)).ladder?.saved).toBeNull();
    } finally {
      db2.close();
    }
  });

  test("enforces same-origin, JSON Content-Type and a body cap on ladder writes", async () => {
    const db = openDb(":memory:");
    try {
      const app = createApp(
        { VOKA_DB_PATH: ":memory:", OPENAI_API_KEY: "test-oai-key" },
        { db, autoSeed: false },
      );
      const routes = [{ provider: "openai", model: "whisper-1" }];
      const json = { "content-type": "application/json" };

      const cross = await saveVoiceLadder(app, "0", routes, { ...json, origin: "https://evil.example" });
      expect(cross.status).toBe(403);
      const badType = await saveVoiceLadder(app, "0", routes, { "content-type": "text/plain" });
      expect(badType.status).toBe(415);
      const oversized = await saveVoiceLadder(app, "0", [
        { provider: "openai", model: "a".repeat(20_000) },
      ]);
      expect(oversized.status).toBe(413);
      expect(createSqliteAiSettingsStore(db).readLadder(undefined, "transcription")).toEqual({
        revision: "0",
        routes: null,
      });
    } finally {
      db.close();
    }
  });
});

describe("Chat audio transcription endpoint (POST /api/chat/transcribe)", () => {
  const base = "http://127.0.0.1:3010";

  test("transcribes raw/multipart audio, follows the saved ladder, and restores the default on reset", async () => {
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

      // Save a ladder and verify subsequent multipart transcription uses that model
      const saved = await saveVoiceLadder(app, "0", [{ provider: "openai", model: "whisper-1" }]);
      expect(saved.status).toBe(200);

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

      // Reset the ladder and verify transcription returns to the default STT model
      expect((await saveVoiceLadder(app, "1", null)).status).toBe(200);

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
