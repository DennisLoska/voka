import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import type { CardState, Rating } from "./fsrs.ts";

export const DIAGRAM_TYPES = ["none", "ascii", "svg", "image"] as const;
export type DiagramType = (typeof DIAGRAM_TYPES)[number];

export const DEFAULT_DB_PATH = "data/voka.sqlite";
export const DEFAULT_SEED_PATH = "seed/initial-deck.json";

export class ValidationError extends Error {
  readonly status = 400;
  constructor(message: string) {
    super(message);
    this.name = "ValidationError";
  }
}

export interface DomainRow {
  id: number;
  slug: string;
  name: string;
  description: string;
  color: string;
  icon: string;
  created_at: string;
}

export interface CardRow {
  id: number;
  domain_id: number;
  term: string;
  term_slug: string;
  short_definition: string;
  paraphrase_trigger: string;
  example: string;
  diagram_type: DiagramType;
  diagram_content: string;
  source_signal: string;
  tags_json: string;
  state: CardState;
  due_at: string;
  stability: number;
  difficulty: number;
  elapsed_days: number;
  scheduled_days: number;
  reps: number;
  lapses: number;
  last_review_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface CardWithDomainRow extends CardRow {
  domain_slug: string;
  domain_name: string;
  domain_color: string;
  domain_icon: string;
}

export interface ReviewLogRow {
  id: number;
  card_id: number;
  rating: Rating;
  state_before: CardState;
  state_after: CardState;
  stability_before: number;
  stability_after: number;
  difficulty_before: number;
  difficulty_after: number;
  scheduled_days: number;
  reviewed_at: string;
}

export interface CurationRunRow {
  id: number;
  source: string;
  summary: string;
  cards_added: number;
  cards_updated: number;
  ran_at: string;
}

/** Provider ID that produced the vectors, or `"local-semantic"` for the built-in TF-IDF fallback. */
export type EmbeddingBackend = string;

export interface CardEmbeddingRow {
  card_id: number;
  backend: EmbeddingBackend;
  model: string;
  dimensions: number;
  vector_json: string;
  content_hash: string;
  updated_at: string;
}

export interface RecallAttemptRow {
  id: number;
  card_id: number;
  direction: "term-first" | "paraphrase-first";
  user_input: string;
  correct: number;
  verdict: "correct" | "partial" | "incorrect";
  feedback: string;
  matched_points_json: string;
  missing_points_json: string;
  provider: string;
  model: string;
  mode: "live" | "offline";
  created_at: string;
}

export interface DeckDomainInput {
  slug?: string;
  name: string;
  description?: string;
  color?: string;
  icon?: string;
}

export interface DeckCardInput {
  domain_slug?: string;
  domainSlug?: string;
  domain?: string;
  term: string;
  term_slug?: string;
  termSlug?: string;
  short_definition?: string;
  shortDefinition?: string;
  paraphrase_trigger?: string;
  paraphraseTrigger?: string;
  example?: string;
  diagram_type?: string;
  diagramType?: string;
  diagram_content?: string;
  diagramContent?: string;
  source_signal?: string;
  sourceSignal?: string;
  tags?: unknown;
  tags_json?: string;
}

export interface DeckPayload {
  source?: string;
  summary?: string;
  domains?: DeckDomainInput[];
  cards: DeckCardInput[];
}

export interface UpsertDeckOptions {
  recordRun?: boolean;
  source?: string;
  summary?: string;
  now?: Date;
}

export interface UpsertDeckResult {
  domainsUpserted: number;
  cardsAdded: number;
  cardsUpdated: number;
  curationRunId?: number;
}

export interface SeedResult {
  seeded: boolean;
  reason?: "already_populated" | "disabled" | "file_not_found";
  domainsUpserted: number;
  cardsAdded: number;
  cardsUpdated: number;
  curationRunId?: number;
}

export function isValidDiagramType(value: unknown): value is DiagramType {
  return value === "none" || value === "ascii" || value === "svg" || value === "image";
}

/** Produces a URL-safe lowercase slug for domain or term deduplication keys. */
export function slugify(input: string): string {
  return input
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function parseTagsJson(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((item): item is string => typeof item === "string");
    }
    return [];
  } catch {
    return [];
  }
}

export function normalizeTags(tags: unknown, tagsJson?: unknown): string[] {
  if (tags !== undefined) {
    if (!Array.isArray(tags) || !tags.every((item) => typeof item === "string")) {
      throw new ValidationError("tags must be an array of strings");
    }
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of tags) {
      const cleaned = raw.trim();
      if (cleaned && !seen.has(cleaned)) {
        seen.add(cleaned);
        out.push(cleaned);
      }
    }
    return out;
  }
  if (tagsJson !== undefined) {
    if (typeof tagsJson !== "string") {
      throw new ValidationError("tags_json must be a JSON string");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(tagsJson);
    } catch {
      throw new ValidationError("tags_json must be valid JSON");
    }
    return normalizeTags(parsed);
  }
  return [];
}

const CARD_EMBEDDINGS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS card_embeddings (
  card_id INTEGER PRIMARY KEY REFERENCES cards(id) ON DELETE CASCADE,
  backend TEXT NOT NULL,
  model TEXT NOT NULL,
  dimensions INTEGER NOT NULL CHECK (dimensions > 0),
  vector_json TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  updated_at TEXT NOT NULL
);`;
const CARD_EMBEDDINGS_INDEX_SQL =
  "CREATE INDEX IF NOT EXISTS idx_card_embeddings_backend ON card_embeddings(backend);";

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS domains (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  color TEXT NOT NULL DEFAULT '#6366f1',
  icon TEXT NOT NULL DEFAULT 'book',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cards (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  domain_id INTEGER NOT NULL REFERENCES domains(id) ON DELETE CASCADE,
  term TEXT NOT NULL,
  term_slug TEXT NOT NULL,
  short_definition TEXT NOT NULL,
  paraphrase_trigger TEXT NOT NULL DEFAULT '',
  example TEXT NOT NULL DEFAULT '',
  diagram_type TEXT NOT NULL DEFAULT 'none' CHECK (diagram_type IN ('none', 'ascii', 'svg', 'image')),
  diagram_content TEXT NOT NULL DEFAULT '',
  source_signal TEXT NOT NULL DEFAULT '',
  tags_json TEXT NOT NULL DEFAULT '[]',
  state TEXT NOT NULL DEFAULT 'new' CHECK (state IN ('new', 'learning', 'review', 'relearning')),
  due_at TEXT NOT NULL,
  stability REAL NOT NULL DEFAULT 0,
  difficulty REAL NOT NULL DEFAULT 0,
  elapsed_days REAL NOT NULL DEFAULT 0,
  scheduled_days REAL NOT NULL DEFAULT 0,
  reps INTEGER NOT NULL DEFAULT 0,
  lapses INTEGER NOT NULL DEFAULT 0,
  last_review_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(domain_id, term_slug)
);

CREATE TABLE IF NOT EXISTS review_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  card_id INTEGER NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 4),
  state_before TEXT NOT NULL CHECK (state_before IN ('new', 'learning', 'review', 'relearning')),
  state_after TEXT NOT NULL CHECK (state_after IN ('new', 'learning', 'review', 'relearning')),
  stability_before REAL NOT NULL,
  stability_after REAL NOT NULL,
  difficulty_before REAL NOT NULL,
  difficulty_after REAL NOT NULL,
  scheduled_days REAL NOT NULL,
  reviewed_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS curation_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  cards_added INTEGER NOT NULL DEFAULT 0,
  cards_updated INTEGER NOT NULL DEFAULT 0,
  ran_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ai_settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ai_ladder (
  scope TEXT PRIMARY KEY,
  revision INTEGER NOT NULL DEFAULT 0,
  routes_json TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ai_disabled_models (
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  disabled_at TEXT NOT NULL,
  PRIMARY KEY (provider, model)
);

${CARD_EMBEDDINGS_TABLE_SQL}

CREATE TABLE IF NOT EXISTS recall_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  card_id INTEGER NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  direction TEXT NOT NULL DEFAULT 'term-first' CHECK (direction IN ('term-first', 'paraphrase-first')),
  user_input TEXT NOT NULL,
  correct INTEGER NOT NULL CHECK (correct IN (0, 1)),
  verdict TEXT NOT NULL CHECK (verdict IN ('correct', 'partial', 'incorrect')),
  feedback TEXT NOT NULL,
  matched_points_json TEXT NOT NULL DEFAULT '[]',
  missing_points_json TEXT NOT NULL DEFAULT '[]',
  provider TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  mode TEXT NOT NULL DEFAULT 'offline' CHECK (mode IN ('live', 'offline')),
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_cards_domain_state_due ON cards(domain_id, state, due_at);
CREATE INDEX IF NOT EXISTS idx_cards_state_due ON cards(state, due_at);
CREATE INDEX IF NOT EXISTS idx_review_logs_card_id ON review_logs(card_id);
CREATE INDEX IF NOT EXISTS idx_review_logs_reviewed_at ON review_logs(reviewed_at);
CREATE INDEX IF NOT EXISTS idx_curation_runs_ran_at ON curation_runs(ran_at DESC, id DESC);
${CARD_EMBEDDINGS_INDEX_SQL}
CREATE INDEX IF NOT EXISTS idx_recall_attempts_card_created ON recall_attempts(card_id, created_at DESC, id DESC);
`;

/**
 * Rebuilds a `card_embeddings` table created before Voka supported embedding providers other than
 * LM Studio. SQLite cannot drop its old `CHECK (backend IN (...))` in place, so rows are copied over.
 */
function migrateEmbeddingBackendCheck(db: Database): void {
  const isLegacy = () =>
    db
      .query<{ sql: string }, []>(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'card_embeddings'",
      )
      .get()
      ?.sql.includes("backend IN (") ?? false;
  if (!isLegacy()) return;

  db.exec("BEGIN IMMEDIATE;");
  try {
    // Another process may have migrated while this one waited for the write lock.
    if (isLegacy()) {
      // One statement per call: Bun does not throw when an earlier statement of a batch fails,
      // which would drop the old table after a failed copy.
      for (const sql of [
        "DROP INDEX IF EXISTS idx_card_embeddings_backend",
        "ALTER TABLE card_embeddings RENAME TO card_embeddings_legacy",
        CARD_EMBEDDINGS_TABLE_SQL,
        // Skip vectors of deleted cards, which would violate the foreign key.
        `INSERT INTO card_embeddings (card_id, backend, model, dimensions, vector_json, content_hash, updated_at)
          SELECT card_id, backend, model, dimensions, vector_json, content_hash, updated_at
          FROM card_embeddings_legacy
          WHERE card_id IN (SELECT id FROM cards)`,
        "DROP TABLE card_embeddings_legacy",
        CARD_EMBEDDINGS_INDEX_SQL,
      ]) {
        db.run(sql);
      }
    }
    db.exec("COMMIT;");
  } catch (err) {
    try {
      db.exec("ROLLBACK;");
    } catch {
      // SQLite may have rolled back already; report the original error.
    }
    throw err;
  }
}

/**
 * Opens a Voka SQLite database, enables WAL mode and foreign keys,
 * and initializes all tables and indexes idempotently.
 */
/**
 * Removes the pre-0.16 model overrides from `ai_settings`. A saved choice becomes the first step of
 * that capability's fallback ladder, which is now the only way to choose a model.
 */
function migrateModelOverrides(db: Database): void {
  const pins = [
    ["model_override", "default"],
    ["voice_override", "transcription"],
  ] as const;
  const readPin = db.query<{ value_json: string }, [string]>(
    "SELECT value_json FROM ai_settings WHERE key = ?",
  );
  if (!pins.some(([key]) => readPin.get(key))) return;

  db.transaction(() => {
    for (const [key, scope] of pins) {
      const row = readPin.get(key);
      if (!row) continue;
      const pin = parseStoredRoute(row.value_json);
      if (pin) {
        const ladder = db
          .query<{ revision: number; routes_json: string | null }, [string]>(
            "SELECT revision, routes_json FROM ai_ladder WHERE scope = ?",
          )
          .get(scope);
        const saved = ladder?.routes_json
          ? (JSON.parse(ladder.routes_json) as { provider: string; model: string }[])
          : [];
        const routes = [
          pin,
          ...saved.filter((r) => r.provider !== pin.provider || r.model !== pin.model),
        ];
        db.query(
          `INSERT INTO ai_ladder (scope, revision, routes_json, updated_at) VALUES (?, ?, ?, ?)
           ON CONFLICT(scope) DO UPDATE SET revision = excluded.revision,
             routes_json = excluded.routes_json, updated_at = excluded.updated_at`,
        ).run(scope, (ladder?.revision ?? 0) + 1, JSON.stringify(routes), new Date().toISOString());
      }
      db.query("DELETE FROM ai_settings WHERE key = ?").run(key);
    }
  }).immediate();
}

function parseStoredRoute(raw: string): { provider: string; model: string } | null {
  try {
    const value = JSON.parse(raw) as { provider?: unknown; model?: unknown } | null;
    const provider = typeof value?.provider === "string" ? value.provider.trim() : "";
    const model = typeof value?.model === "string" ? value.model.trim() : "";
    return provider && model ? { provider, model } : null;
  } catch {
    return null;
  }
}

export function openDb(path?: string): Database {
  const dbPath = (path ?? process.env.VOKA_DB_PATH ?? DEFAULT_DB_PATH).trim() || DEFAULT_DB_PATH;
  if (dbPath !== ":memory:") {
    const parent = dirname(resolve(dbPath));
    mkdirSync(parent, { recursive: true });
  }

  const db = new Database(dbPath, { create: true });
  try {
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec("PRAGMA busy_timeout = 5000;");
    migrateEmbeddingBackendCheck(db);
    db.exec(SCHEMA_SQL);
    migrateModelOverrides(db);
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}

/** Removes any cached embedding vector for a card so it is recomputed on next read or reindex. */
export function invalidateCardEmbedding(db: Database, cardId: number): void {
  db.prepare<unknown, [number]>("DELETE FROM card_embeddings WHERE card_id = ?").run(cardId);
}

interface NormalizedDomain {
  slug: string;
  name: string;
  description?: string;
  color?: string;
  icon?: string;
}

interface NormalizedCard {
  domainSlug: string;
  term: string;
  termSlug: string;
  shortDefinition: string;
  paraphraseTrigger: string;
  example: string;
  diagramType: DiagramType;
  diagramContent: string;
  sourceSignal: string;
  tagsJson: string;
}

function asOptionalString(value: unknown, field: string): string {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") {
    throw new ValidationError(`${field} must be a string`);
  }
  return value.trim();
}

function asOptionalRawString(value: unknown, field: string): string {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") {
    throw new ValidationError(`${field} must be a string`);
  }
  return value;
}

function validateAndNormalizePayload(raw: unknown): {
  source?: string;
  summary?: string;
  domains: NormalizedDomain[];
  cards: NormalizedCard[];
} {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ValidationError("Deck payload must be a JSON object");
  }
  const payload = raw as Record<string, unknown>;

  const source = payload.source === undefined ? undefined : asOptionalString(payload.source, "source");
  const summary = payload.summary === undefined ? undefined : asOptionalString(payload.summary, "summary");

  if (payload.domains !== undefined && !Array.isArray(payload.domains)) {
    throw new ValidationError("domains must be an array");
  }
  if (!Array.isArray(payload.cards)) {
    throw new ValidationError("cards must be an array");
  }

  const rawDomains = (payload.domains ?? []) as unknown[];
  const domainMap = new Map<string, NormalizedDomain>();
  for (let idx = 0; idx < rawDomains.length; idx += 1) {
    const item = rawDomains[idx];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new ValidationError(`domains[${idx}] must be an object`);
    }
    const obj = item as Record<string, unknown>;
    const name = asOptionalString(obj.name, `domains[${idx}].name`);
    if (!name) {
      throw new ValidationError(`domains[${idx}].name is required`);
    }
    const slugInput = asOptionalString(obj.slug, `domains[${idx}].slug`) || name;
    const slug = slugify(slugInput);
    if (!slug) {
      throw new ValidationError(`domains[${idx}].slug could not be derived from "${slugInput}"`);
    }

    const prev = domainMap.get(slug);
    const hasDescription = obj.description !== undefined && obj.description !== null;
    const description = hasDescription
      ? asOptionalString(obj.description, `domains[${idx}].description`)
      : prev?.description;
    const colorRaw =
      obj.color !== undefined && obj.color !== null
        ? asOptionalString(obj.color, `domains[${idx}].color`)
        : undefined;
    const iconRaw =
      obj.icon !== undefined && obj.icon !== null
        ? asOptionalString(obj.icon, `domains[${idx}].icon`)
        : undefined;

    domainMap.set(slug, {
      slug,
      name,
      ...(description !== undefined ? { description } : {}),
      ...(colorRaw ? { color: colorRaw } : prev?.color ? { color: prev.color } : {}),
      ...(iconRaw ? { icon: iconRaw } : prev?.icon ? { icon: prev.icon } : {}),
    });
  }
  const domains = [...domainMap.values()];

  const cardMap = new Map<string, NormalizedCard>();
  const rawCards = payload.cards as unknown[];
  for (let idx = 0; idx < rawCards.length; idx += 1) {
    const item = rawCards[idx];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new ValidationError(`cards[${idx}] must be an object`);
    }
    const obj = item as Record<string, unknown>;
    const rawDomain = asOptionalString(
      obj.domain_slug ?? obj.domainSlug ?? obj.domain,
      `cards[${idx}].domain_slug`,
    );
    const domainSlug = slugify(rawDomain);
    if (!domainSlug) {
      throw new ValidationError(`cards[${idx}].domain_slug is required`);
    }

    const term = asOptionalString(obj.term, `cards[${idx}].term`);
    if (!term) {
      throw new ValidationError(`cards[${idx}].term is required`);
    }
    const rawTermSlug = asOptionalString(obj.term_slug ?? obj.termSlug, `cards[${idx}].term_slug`) || term;
    const termSlug = slugify(rawTermSlug);
    if (!termSlug) {
      throw new ValidationError(`cards[${idx}].term_slug could not be derived from "${rawTermSlug}"`);
    }

    const shortDefinition = asOptionalString(
      obj.short_definition ?? obj.shortDefinition,
      `cards[${idx}].short_definition`,
    );
    if (!shortDefinition) {
      throw new ValidationError(`cards[${idx}].short_definition is required`);
    }

    const diagramTypeRaw =
      asOptionalString(obj.diagram_type ?? obj.diagramType, `cards[${idx}].diagram_type`) || "none";
    if (!isValidDiagramType(diagramTypeRaw)) {
      throw new ValidationError(
        `cards[${idx}].diagram_type must be one of ${DIAGRAM_TYPES.join(", ")}`,
      );
    }

    const tags = normalizeTags(obj.tags, obj.tags_json);

    // Deduplicate duplicate (domain_slug, term_slug) within a single payload (last-wins).
    cardMap.set(`${domainSlug}\0${termSlug}`, {
      domainSlug,
      term,
      termSlug,
      shortDefinition,
      paraphraseTrigger: asOptionalString(
        obj.paraphrase_trigger ?? obj.paraphraseTrigger,
        `cards[${idx}].paraphrase_trigger`,
      ),
      example: asOptionalString(obj.example, `cards[${idx}].example`),
      diagramType: diagramTypeRaw,
      diagramContent:
        diagramTypeRaw === "ascii"
          ? asOptionalRawString(obj.diagram_content ?? obj.diagramContent, `cards[${idx}].diagram_content`)
          : asOptionalString(obj.diagram_content ?? obj.diagramContent, `cards[${idx}].diagram_content`),
      sourceSignal: asOptionalString(
        obj.source_signal ?? obj.sourceSignal,
        `cards[${idx}].source_signal`,
      ),
      tagsJson: JSON.stringify(tags),
    });
  }
  const cards = [...cardMap.values()];

  return { source, summary, domains, cards };
}

/**
 * Idempotently upserts domains and cards by `(domain_slug, term_slug)`.
 * Existing cards keep their FSRS scheduling progress (`state`, `due_at`, `stability`,
 * `difficulty`, `elapsed_days`, `scheduled_days`, `reps`, `lapses`, `last_review_at`).
 */
export function upsertDeck(
  db: Database,
  payload: DeckPayload | unknown,
  options: UpsertDeckOptions = {},
): UpsertDeckResult {
  const normalized = validateAndNormalizePayload(payload);
  const nowIso = (options.now ?? new Date()).toISOString();

  const runTransaction = db.transaction((): UpsertDeckResult => {
    const domainIdBySlug = new Map<string, number>();

    // Load existing domains first so cards can reference previously created domains.
    const existingDomains = db
      .query<{ id: number; slug: string }, []>("SELECT id, slug FROM domains")
      .all();
    for (const row of existingDomains) {
      domainIdBySlug.set(row.slug, row.id);
    }

    const upsertDomainStmt = db.prepare<
      { id: number },
      [string, string, string, string, string, string, string | null, string | null, string | null]
    >(`
      INSERT INTO domains (slug, name, description, color, icon, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(slug) DO UPDATE SET
        name = excluded.name,
        description = COALESCE(?, domains.description),
        color = COALESCE(?, domains.color),
        icon = COALESCE(?, domains.icon)
      RETURNING id
    `);

    const uniqueDomainSlugs = new Set<string>();
    for (const domain of normalized.domains) {
      const inserted = upsertDomainStmt.get(
        domain.slug,
        domain.name,
        domain.description ?? "",
        domain.color ?? "#6366f1",
        domain.icon ?? "book",
        nowIso,
        domain.description ?? null,
        domain.color ?? null,
        domain.icon ?? null,
      );
      if (inserted) {
        domainIdBySlug.set(domain.slug, inserted.id);
        uniqueDomainSlugs.add(domain.slug);
      }
    }

    const selectExistingCardStmt = db.prepare<
      {
        id: number;
        term: string;
        short_definition: string;
        paraphrase_trigger: string;
        example: string;
        diagram_type: DiagramType;
        diagram_content: string;
        source_signal: string;
        tags_json: string;
      },
      [number, string]
    >(`
      SELECT id, term, short_definition, paraphrase_trigger, example,
             diagram_type, diagram_content, source_signal, tags_json
      FROM cards
      WHERE domain_id = ? AND term_slug = ?
    `);

    const insertCardStmt = db.prepare<
      unknown,
      [number, string, string, string, string, string, DiagramType, string, string, string, string, string, string]
    >(`
      INSERT INTO cards (
        domain_id, term, term_slug, short_definition, paraphrase_trigger,
        example, diagram_type, diagram_content, source_signal, tags_json,
        state, due_at, stability, difficulty, elapsed_days, scheduled_days,
        reps, lapses, last_review_at, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'new', ?, 0, 0, 0, 0, 0, 0, NULL, ?, ?)
    `);

    const updateCardContentStmt = db.prepare<
      unknown,
      [string, string, string, string, DiagramType, string, string, string, string, number]
    >(`
      UPDATE cards
      SET term = ?,
          short_definition = ?,
          paraphrase_trigger = ?,
          example = ?,
          diagram_type = ?,
          diagram_content = ?,
          source_signal = ?,
          tags_json = ?,
          updated_at = ?
      WHERE id = ?
    `);

    const deleteEmbeddingStmt = db.prepare<unknown, [number]>(
      "DELETE FROM card_embeddings WHERE card_id = ?",
    );

    let cardsAdded = 0;
    let cardsUpdated = 0;

    for (const card of normalized.cards) {
      const domainId = domainIdBySlug.get(card.domainSlug);
      if (domainId === undefined) {
        throw new ValidationError(
          `Unknown domain_slug "${card.domainSlug}" referenced by card "${card.term}"`,
        );
      }

      const existing = selectExistingCardStmt.get(domainId, card.termSlug);
      if (!existing) {
        insertCardStmt.run(
          domainId,
          card.term,
          card.termSlug,
          card.shortDefinition,
          card.paraphraseTrigger,
          card.example,
          card.diagramType,
          card.diagramContent,
          card.sourceSignal,
          card.tagsJson,
          nowIso,
          nowIso,
          nowIso,
        );
        cardsAdded += 1;
      } else {
        const changed =
          existing.term !== card.term ||
          existing.short_definition !== card.shortDefinition ||
          existing.paraphrase_trigger !== card.paraphraseTrigger ||
          existing.example !== card.example ||
          existing.diagram_type !== card.diagramType ||
          existing.diagram_content !== card.diagramContent ||
          existing.source_signal !== card.sourceSignal ||
          existing.tags_json !== card.tagsJson;

        if (changed) {
          updateCardContentStmt.run(
            card.term,
            card.shortDefinition,
            card.paraphraseTrigger,
            card.example,
            card.diagramType,
            card.diagramContent,
            card.sourceSignal,
            card.tagsJson,
            nowIso,
            existing.id,
          );
          deleteEmbeddingStmt.run(existing.id);
          cardsUpdated += 1;
        }
      }
    }

    let curationRunId: number | undefined;
    if (options.recordRun) {
      const runSource = options.source ?? normalized.source ?? "upsert";
      const runSummary = options.summary ?? normalized.summary ?? "";
      const runRes = db
        .prepare<unknown, [string, string, number, number, string]>(`
          INSERT INTO curation_runs (source, summary, cards_added, cards_updated, ran_at)
          VALUES (?, ?, ?, ?, ?)
        `)
        .run(runSource, runSummary, cardsAdded, cardsUpdated, nowIso);
      curationRunId = Number(runRes.lastInsertRowid);
    }

    return {
      domainsUpserted: uniqueDomainSlugs.size,
      cardsAdded,
      cardsUpdated,
      ...(curationRunId !== undefined ? { curationRunId } : {}),
    };
  });

  return runTransaction();
}

/**
 * Resolves the effective startup seed path from an explicit argument or `VOKA_SEED_PATH`.
 * Returns `null` when seeding is explicitly disabled (`VOKA_SEED_PATH=none`).
 */
export function resolveSeedPath(
  seedPath?: string,
  env: Record<string, string | undefined> = process.env,
): string | null {
  const raw = seedPath?.trim() || env.VOKA_SEED_PATH?.trim() || DEFAULT_SEED_PATH;
  if (raw.toLowerCase() === "none") {
    return null;
  }
  return raw;
}

/**
 * Idempotently seeds the database from `seedPath` (or `env.VOKA_SEED_PATH`,
 * defaulting to `seed/initial-deck.json`) if and only if seeding is enabled,
 * the `cards` table is currently empty, and the seed file exists.
 * Setting `VOKA_SEED_PATH=none` skips startup seeding.
 */
export function seedFromFileIfEmpty(
  db: Database,
  seedPath?: string,
  env: Record<string, string | undefined> = process.env,
): SeedResult {
  const effectiveSeedPath = resolveSeedPath(seedPath, env);
  if (effectiveSeedPath === null) {
    return {
      seeded: false,
      reason: "disabled",
      domainsUpserted: 0,
      cardsAdded: 0,
      cardsUpdated: 0,
    };
  }

  const row = db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM cards").get();
  if ((row?.count ?? 0) > 0) {
    return {
      seeded: false,
      reason: "already_populated",
      domainsUpserted: 0,
      cardsAdded: 0,
      cardsUpdated: 0,
    };
  }

  const resolvedPath = resolve(effectiveSeedPath);
  if (!existsSync(resolvedPath)) {
    return {
      seeded: false,
      reason: "file_not_found",
      domainsUpserted: 0,
      cardsAdded: 0,
      cardsUpdated: 0,
    };
  }

  const raw = readFileSync(resolvedPath, "utf8");
  const payload: unknown = JSON.parse(raw);
  const record =
    payload && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : null;
  const source =
    record && typeof record.source === "string" && record.source.trim()
      ? record.source.trim()
      : basename(resolvedPath);
  const result = upsertDeck(db, payload, {
    recordRun: true,
    source,
    summary: "Initial deck auto-seed",
  });

  return {
    seeded: true,
    ...result,
  };
}
