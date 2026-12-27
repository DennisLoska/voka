import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createVoiceSettingsClient,
  transcribeChatAudio,
  type AiSettingsSnapshot,
} from "@pelen/kit/chat";
import {
  createTestRouter,
  expectRoutes,
  reply,
  scriptedProvider,
} from "@pelen/kit/testing";
import { createSqliteVoiceOverrideStore } from "../server/ai-store.ts";
import { createApp } from "../server/app.ts";
import { openDb } from "../server/db.ts";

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

  test("exposes editable voiceSettings, persists override across restart, and rejects non-STT providers", async () => {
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

  test("disabling LM Studio clears a stale lmstudio voice override", async () => {
    const db = openDb(":memory:");
    try {
      const app = createApp(
        {
          VOKA_DB_PATH: ":memory:",
          LMSTUDIO_BASE_URL: "http://127.0.0.1:1234/v1",
          LMSTUDIO_MODEL: "whisper-local",
        },
        { db, autoSeed: false },
      );

      const saveRes = await app.fetch(
        new Request(`${base}/api/ai/settings/voice`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ provider: "lmstudio", model: "whisper-local" }),
        }),
      );
      expect(saveRes.status).toBe(200);

      // Disable LM Studio via /api/ai/runtime
      const disableRes = await app.fetch(
        new Request(`${base}/api/ai/runtime`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            enabled: false,
            baseUrl: "http://127.0.0.1:1234/v1",
            defaultModel: "whisper-local",
          }),
        }),
      );
      expect(disableRes.status).toBe(200);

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

  test("transcribes audio via transcribeChatAudio and respects persisted voice override", async () => {
    const db = openDb(":memory:");
    try {
      const rig = createTestRouter({
        providers: [
          scriptedProvider("openai", [], {
            defaultModel: "gpt-6.2-sol",
            transcription: [
              reply.transcript("Explain idempotency keys.", { language: "en" }),
              reply.transcript("Second turn via whisper-1.", { language: "en" }),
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

      // Default STT route via client helper (raw mode matches Voka's browser client for audio/webm)
      const audioBlob = new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x02])], {
        type: "audio/webm",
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

      const transcribeCalls = rig
        .provider("openai")
        .calls.filter((call) => call.method === "transcribe");
      expect(transcribeCalls).toHaveLength(2);
      expect(transcribeCalls[1]?.route.model).toBe("whisper-1");
      rig.verify();
    } finally {
      db.close();
    }
  });

  test("enforces MIME validation, non-empty payload, and cross-origin guards on /api/chat/transcribe", async () => {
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
