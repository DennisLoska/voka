import type { Database } from "bun:sqlite";
import type { AiLadderWrite, AiModelOverride, AiVoiceOverride } from "@pelen/kit/chat";
import type {
  AiDisabledModelStore,
  AiLadderStore,
  AiLadderWriteResult,
  StoredAiLadder,
} from "@pelen/kit/chat/server";
import { ValidationError } from "./db.ts";

export const DEFAULT_LMSTUDIO_BASE_URL = "http://127.0.0.1:1234/v1";
export const DEFAULT_LMSTUDIO_MODEL = "local-model";

const DEFAULT_SCOPE = "default";
/** `ai_ladder` scope of the embedding ladder; the chat ladder uses the default scope. */
export const EMBEDDING_LADDER_SCOPE = "embedding";
const KEY_MODEL_OVERRIDE = "model_override";
const KEY_VOICE_OVERRIDE = "voice_override";
const KEY_LMSTUDIO = "lmstudio";

export interface LmStudioRuntimeConfig {
  enabled: boolean;
  baseUrl: string;
  defaultModel: string;
}

export interface EffectiveLmStudioConfig extends LmStudioRuntimeConfig {
  source: "saved" | "env" | "default";
}

export interface LmStudioUrlValidationOptions {
  /** Allow non-loopback hosts when explicitly enabled by server config (`VOKA_LMSTUDIO_ALLOW_REMOTE=1`). */
  allowRemote?: boolean;
}

export interface SqliteModelOverrideStore {
  getOverride(): AiModelOverride | null;
  setOverride(override: AiModelOverride | null): void;
}

export interface SqliteVoiceOverrideStore {
  getOverride(): AiVoiceOverride | null;
  setOverride(override: AiVoiceOverride | null): void;
}

function isNonEmptyString(value: unknown, maxLen = 200): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.trim().length <= maxLen;
}

function parseOverride(raw: unknown): AiModelOverride | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  if (!isNonEmptyString(obj.provider) || !isNonEmptyString(obj.model)) {
    return null;
  }
  return { provider: obj.provider.trim(), model: obj.model.trim() };
}

function parseRoutesJson(raw: string | null): AiModelOverride[] | null {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    const routes: AiModelOverride[] = [];
    for (const item of parsed) {
      const route = parseOverride(item);
      if (!route) return null;
      routes.push(route);
    }
    return routes.length > 0 ? routes : null;
  } catch {
    return null;
  }
}

function normalizeHost(hostname: string): string {
  return hostname.replace(/^\[|\]$/g, "").toLowerCase();
}

function isLoopbackHost(hostname: string): boolean {
  const host = normalizeHost(hostname);
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "0:0:0:0:0:0:0:1";
}

function isBlockedMetadataOrUnspecifiedHost(hostname: string): boolean {
  const host = normalizeHost(hostname);
  if (host === "0.0.0.0" || host === "::" || host === "0:0:0:0:0:0:0:0") {
    return true;
  }
  // IPv4 link-local / cloud metadata 169.254.0.0/16
  if (/^169\.254\./.test(host)) {
    return true;
  }
  // IPv4-mapped IPv6 for 169.254.0.0/16 (both dotted and hex forms) or 0.0.0.0
  if (
    host.startsWith("::ffff:169.254.") ||
    host.startsWith("::ffff:a9fe:") ||
    host === "::ffff:0.0.0.0" ||
    host === "::ffff:0:0"
  ) {
    return true;
  }
  // IPv6 link-local fe80::/10 (fe80..febf)
  if (/^fe[89ab][0-9a-f]:/.test(host)) {
    return true;
  }
  return false;
}

export function isRemoteLmStudioAllowed(env: Record<string, string | undefined>): boolean {
  const flag = env.VOKA_LMSTUDIO_ALLOW_REMOTE?.trim().toLowerCase();
  return flag === "1" || flag === "true" || flag === "yes";
}

export function validateLmStudioBaseUrl(
  raw: unknown,
  options: LmStudioUrlValidationOptions = {},
): string {
  if (typeof raw !== "string") {
    throw new ValidationError("lmstudio.baseUrl must be a string");
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new ValidationError("lmstudio.baseUrl is required");
  }
  if (trimmed.length > 256) {
    throw new ValidationError("lmstudio.baseUrl must be 256 characters or fewer");
  }
  if (trimmed.includes("?") || trimmed.includes("#")) {
    throw new ValidationError("lmstudio.baseUrl must not include query parameters or fragments");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ValidationError("lmstudio.baseUrl must be a valid http(s) URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ValidationError("lmstudio.baseUrl must use http:// or https://");
  }
  if (parsed.username || parsed.password) {
    throw new ValidationError("lmstudio.baseUrl must not embed credentials");
  }
  if (parsed.search || parsed.hash) {
    throw new ValidationError("lmstudio.baseUrl must not include query parameters or fragments");
  }
  if (isBlockedMetadataOrUnspecifiedHost(parsed.hostname)) {
    throw new ValidationError("lmstudio.baseUrl host is not allowed");
  }
  if (!options.allowRemote && !isLoopbackHost(parsed.hostname)) {
    throw new ValidationError(
      "lmstudio.baseUrl must target localhost or loopback (set VOKA_LMSTUDIO_ALLOW_REMOTE=1 on the server to allow remote hosts)",
    );
  }
  // Remove trailing slashes for consistent display while preserving path segments like /v1.
  return trimmed.replace(/\/+$/, "");
}

export function validateLmStudioModel(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new ValidationError("lmstudio.defaultModel must be a string");
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new ValidationError("lmstudio.defaultModel is required");
  }
  if (trimmed.length > 200) {
    throw new ValidationError("lmstudio.defaultModel must be 200 characters or fewer");
  }
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      throw new ValidationError("lmstudio.defaultModel contains invalid control characters");
    }
  }
  return trimmed;
}

export function validateLmStudioConfigInput(
  raw: unknown,
  options: LmStudioUrlValidationOptions = {},
): LmStudioRuntimeConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ValidationError("LM Studio settings payload must be a JSON object");
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.enabled !== "boolean") {
    throw new ValidationError("enabled must be a boolean");
  }
  const baseUrlRaw = obj.baseUrl ?? obj.baseURL ?? DEFAULT_LMSTUDIO_BASE_URL;
  const modelRaw = obj.defaultModel ?? obj.model ?? DEFAULT_LMSTUDIO_MODEL;
  return {
    enabled: obj.enabled,
    baseUrl: validateLmStudioBaseUrl(baseUrlRaw, options),
    defaultModel: validateLmStudioModel(modelRaw),
  };
}

/**
 * SQLite-backed `AiLadderStore` with atomic optimistic concurrency control.
 */
export function createSqliteAiLadderStore<Ctx = undefined>(
  db: Database,
  options: { scope?: string; now?: () => Date } = {},
): AiLadderStore<Ctx> {
  const scope = options.scope ?? DEFAULT_SCOPE;
  const getNow = options.now ?? (() => new Date());

  const selectStmt = db.prepare<{ revision: number; routes_json: string | null }, [string]>(
    "SELECT revision, routes_json FROM ai_ladder WHERE scope = ?",
  );

  const upsertStmt = db.prepare<unknown, [string, number, string | null, string]>(`
    INSERT INTO ai_ladder (scope, revision, routes_json, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(scope) DO UPDATE SET
      revision = excluded.revision,
      routes_json = excluded.routes_json,
      updated_at = excluded.updated_at
  `);

  const readCurrent = (): StoredAiLadder => {
    const row = selectStmt.get(scope);
    if (!row) {
      return { revision: "0", routes: null };
    }
    return {
      revision: String(row.revision),
      routes: parseRoutesJson(row.routes_json),
    };
  };

  const casTransaction = db.transaction((input: AiLadderWrite): AiLadderWriteResult => {
    const row = selectStmt.get(scope);
    const currentRevision = row ? row.revision : 0;
    if (String(currentRevision) !== input.expectedRevision) {
      return { ok: false };
    }

    const nextRevision = currentRevision + 1;
    const cleanRoutes =
      input.routes === null || input.routes.length === 0
        ? null
        : input.routes.map((route) => ({
            provider: route.provider,
            model: route.model,
          }));
    const routesJson = cleanRoutes === null ? null : JSON.stringify(cleanRoutes);

    upsertStmt.run(scope, nextRevision, routesJson, getNow().toISOString());

    return {
      ok: true,
      value: {
        revision: String(nextRevision),
        routes: cleanRoutes,
      },
    };
  });

  const casImmediate = (
    casTransaction as ((input: AiLadderWrite) => AiLadderWriteResult) & {
      immediate?: (input: AiLadderWrite) => AiLadderWriteResult;
    }
  ).immediate;

  return {
    read() {
      return readCurrent();
    },
    compareAndSet(_ctx, input) {
      return casImmediate ? casImmediate(input) : casTransaction(input);
    },
  };
}

/**
 * SQLite-backed `AiDisabledModelStore`.
 */
export function createSqliteDisabledModelStore<Ctx = undefined>(
  db: Database,
  options: { now?: () => Date } = {},
): AiDisabledModelStore<Ctx> {
  const getNow = options.now ?? (() => new Date());

  const listStmt = db.prepare<{ provider: string; model: string }, []>(
    "SELECT provider, model FROM ai_disabled_models ORDER BY provider ASC, model ASC",
  );
  const insertStmt = db.prepare<unknown, [string, string, string]>(`
    INSERT OR IGNORE INTO ai_disabled_models (provider, model, disabled_at)
    VALUES (?, ?, ?)
  `);
  const deleteStmt = db.prepare<unknown, [string, string]>(
    "DELETE FROM ai_disabled_models WHERE provider = ? AND model = ?",
  );

  return {
    list() {
      return listStmt.all().map((row) => ({
        provider: row.provider,
        model: row.model,
      }));
    },
    setDisabled(_ctx, model, disabled) {
      if (disabled) {
        insertStmt.run(model.provider, model.model, getNow().toISOString());
      } else {
        deleteStmt.run(model.provider, model.model);
      }
    },
  };
}

/**
 * SQLite-backed single-tenant Model Override store persisted in `ai_settings`.
 */
export function createSqliteModelOverrideStore(
  db: Database,
  options: { now?: () => Date } = {},
): SqliteModelOverrideStore {
  const getNow = options.now ?? (() => new Date());

  const readStmt = db.prepare<{ value_json: string }, [string]>(
    "SELECT value_json FROM ai_settings WHERE key = ?",
  );
  const writeStmt = db.prepare<unknown, [string, string, string]>(`
    INSERT INTO ai_settings (key, value_json, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET
      value_json = excluded.value_json,
      updated_at = excluded.updated_at
  `);
  const deleteStmt = db.prepare<unknown, [string]>("DELETE FROM ai_settings WHERE key = ?");

  return {
    getOverride() {
      const row = readStmt.get(KEY_MODEL_OVERRIDE);
      if (!row) return null;
      try {
        return parseOverride(JSON.parse(row.value_json));
      } catch {
        return null;
      }
    },
    setOverride(override) {
      if (override === null) {
        deleteStmt.run(KEY_MODEL_OVERRIDE);
      } else {
        writeStmt.run(
          KEY_MODEL_OVERRIDE,
          JSON.stringify({ provider: override.provider, model: override.model }),
          getNow().toISOString(),
        );
      }
    },
  };
}

/**
 * SQLite-backed single-tenant Voice Transcription Override store persisted in `ai_settings`.
 */
export function createSqliteVoiceOverrideStore(
  db: Database,
  options: { now?: () => Date } = {},
): SqliteVoiceOverrideStore {
  const getNow = options.now ?? (() => new Date());

  const readStmt = db.prepare<{ value_json: string }, [string]>(
    "SELECT value_json FROM ai_settings WHERE key = ?",
  );
  const writeStmt = db.prepare<unknown, [string, string, string]>(`
    INSERT INTO ai_settings (key, value_json, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET
      value_json = excluded.value_json,
      updated_at = excluded.updated_at
  `);
  const deleteStmt = db.prepare<unknown, [string]>("DELETE FROM ai_settings WHERE key = ?");

  return {
    getOverride() {
      const row = readStmt.get(KEY_VOICE_OVERRIDE);
      if (!row) return null;
      try {
        return parseOverride(JSON.parse(row.value_json));
      } catch {
        return null;
      }
    },
    setOverride(override) {
      if (override === null) {
        deleteStmt.run(KEY_VOICE_OVERRIDE);
      } else {
        writeStmt.run(
          KEY_VOICE_OVERRIDE,
          JSON.stringify({ provider: override.provider, model: override.model }),
          getNow().toISOString(),
        );
      }
    },
  };
}

/** Reads the saved LM Studio runtime config from SQLite, or `null` if never saved. */
export function readSavedLmStudioConfig(
  db: Database,
  options: LmStudioUrlValidationOptions = {},
): LmStudioRuntimeConfig | null {
  const row = db
    .query<{ value_json: string }, [string]>("SELECT value_json FROM ai_settings WHERE key = ?")
    .get(KEY_LMSTUDIO);
  if (!row) return null;
  try {
    const parsed: unknown = JSON.parse(row.value_json);
    return validateLmStudioConfigInput(parsed, options);
  } catch {
    return null;
  }
}

/** Persists the validated LM Studio runtime config into SQLite `ai_settings`. */
export function writeSavedLmStudioConfig(
  db: Database,
  input: LmStudioRuntimeConfig,
  now: Date = new Date(),
  options: LmStudioUrlValidationOptions = {},
): LmStudioRuntimeConfig {
  const validated = validateLmStudioConfigInput(input, options);
  db.prepare<unknown, [string, string, string]>(`
    INSERT INTO ai_settings (key, value_json, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET
      value_json = excluded.value_json,
      updated_at = excluded.updated_at
  `).run(KEY_LMSTUDIO, JSON.stringify(validated), now.toISOString());
  return validated;
}

/**
 * Resolves the effective LM Studio runtime configuration:
 * SQLite saved settings take precedence, then `LMSTUDIO_BASE_URL` env, then disabled default.
 */
export function resolveEffectiveLmStudioConfig(
  db: Database,
  env: Record<string, string | undefined>,
): EffectiveLmStudioConfig {
  const allowRemote = isRemoteLmStudioAllowed(env);
  const saved = readSavedLmStudioConfig(db, { allowRemote });
  if (saved) {
    return { ...saved, source: "saved" };
  }

  const envUrlRaw = env.LMSTUDIO_BASE_URL?.trim();
  const envModelRaw = env.LMSTUDIO_MODEL?.trim();
  let model = DEFAULT_LMSTUDIO_MODEL;
  if (envModelRaw) {
    try {
      model = validateLmStudioModel(envModelRaw);
    } catch {
      model = DEFAULT_LMSTUDIO_MODEL;
    }
  }

  if (envUrlRaw) {
    try {
      // Server env configuration is trusted to point at a remote LAN host if desired,
      // while still blocking link-local / cloud metadata addresses.
      const baseUrl = validateLmStudioBaseUrl(envUrlRaw, { allowRemote: true });
      return {
        enabled: true,
        baseUrl,
        defaultModel: model,
        source: "env",
      };
    } catch {
      // Fall through to disabled default when env URL is malformed.
    }
  }

  return {
    enabled: false,
    baseUrl: DEFAULT_LMSTUDIO_BASE_URL,
    defaultModel: model,
    source: "default",
  };
}
