import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { RoutesExhaustedError, type Route, type TextEmbedder } from "@pelen/kit/ai";
import {
  parseTagsJson,
  slugify,
  type CardEmbeddingRow,
  type CardWithDomainRow,
  type EmbeddingBackend,
} from "./db.ts";
import { MASTERED_STABILITY_DAYS, type CardState } from "./fsrs.ts";

export const LOCAL_EMBEDDING_MODEL = "local-semantic-tfidf-v1";
export const LOCAL_EMBEDDING_DIMENSIONS = 384;
export const DEFAULT_LOCAL_MIN_SIMILARITY = 0.12;
export const DEFAULT_MODEL_MIN_SIMILARITY = 0.35;
const LOCAL_BACKEND = "local-semantic";
/** Texts per `router.embed()` call, so each batch gets its own Deadline. */
const EMBEDDING_BATCH_SIZE = 32;
/** Per-batch Deadline of a reindex: a local model may first have to load. No graph read waits for it. */
const REINDEX_TIMEOUT_MS = 120_000;
/** Longer than the Router's 60 s default cooldown, so a retry really reaches the provider. */
const REINDEX_RETRY_MS = 65_000;
const MAX_BACKGROUND_ATTEMPTS = 3;
const EMBEDDING_CONTENT_VERSION = "v2";
const KEY_EMBEDDINGS_META = "embeddings_meta";
const MAX_NEIGHBORS_PER_NODE = 10;

/** Embedding access for the card index: the Router plus the ladder that is in use right now. */
export interface CardEmbedder extends TextEmbedder {
  /** Resolves the ladder steps that can run; empty when no configured provider can embed text. */
  resolveRoutes(): Promise<readonly Route[]>;
}

export interface EmbeddingServiceOptions {
  /** Omit to use only the local semantic index. */
  embedder?: CardEmbedder;
  now?: () => Date;
  /** Delay before a failed background reindex runs again (primarily for tests). */
  retryDelayMs?: number;
}

export interface EmbeddingStatusDTO {
  backend: EmbeddingBackend;
  model: string;
  dimensions: number;
  indexedCards: number;
  totalCards: number;
  embeddingConfigured: boolean;
  /** A reindex is running, so these vectors come from the previous index. */
  reindexing: boolean;
  fallbackReason: string | null;
  updatedAt: string | null;
}

export interface GraphDomainSummaryDTO {
  id: number;
  slug: string;
  name: string;
  color: string;
  icon: string;
  nodeCount: number;
}

export interface GraphNodeDTO {
  id: number;
  term: string;
  termSlug: string;
  shortDefinition: string;
  paraphraseTrigger: string;
  tags: string[];
  domainId: number;
  domainSlug: string;
  domainName: string;
  domainColor: string;
  domainIcon: string;
  state: CardState;
  stability: number;
  reps: number;
  lapses: number;
  dueAt: string;
  mastered: boolean;
  degree: number;
  crossDomainDegree: number;
  clusterIndex: number;
  x: number;
  y: number;
}

export interface GraphEdgeDTO {
  id: string;
  source: number;
  target: number;
  similarity: number;
  crossDomain: boolean;
}

export interface GraphStatsDTO {
  totalNodes: number;
  totalEdges: number;
  crossDomainEdges: number;
  intraDomainEdges: number;
  avgSimilarity: number;
  minSimilarity: number;
  defaultMinSimilarity: number;
}

export interface GraphResponseDTO {
  nodes: GraphNodeDTO[];
  edges: GraphEdgeDTO[];
  domains: GraphDomainSummaryDTO[];
  status: EmbeddingStatusDTO;
  stats: GraphStatsDTO;
}

export interface RelatedCardDTO {
  id: number;
  term: string;
  termSlug: string;
  shortDefinition: string;
  domainId: number;
  domainSlug: string;
  domainName: string;
  domainColor: string;
  domainIcon: string;
  state: CardState;
  mastered: boolean;
  similarity: number;
  crossDomain: boolean;
}

export interface RelatedCardsResponseDTO {
  cardId: number;
  related: RelatedCardDTO[];
  status: EmbeddingStatusDTO;
}

export interface ReindexResultDTO {
  indexedCards: number;
  reusedCards: number;
  totalCards: number;
  backend: EmbeddingBackend;
  model: string;
  dimensions: number;
  embeddingConfigured: boolean;
  fallbackReason: string | null;
  updatedAt: string;
}

export interface GraphQueryOptions {
  domain?: string;
  minSimilarity?: number;
  limit?: number;
}

export interface RelatedQueryOptions {
  limit?: number;
  minSimilarity?: number;
}

interface CardForEmbedding {
  id: number;
  domain_id: number;
  domain_slug: string;
  domain_name: string;
  domain_color: string;
  domain_icon: string;
  term: string;
  term_slug: string;
  short_definition: string;
  paraphrase_trigger: string;
  example: string;
  source_signal: string;
  tags_json: string;
  state: CardState;
  stability: number;
  reps: number;
  lapses: number;
  due_at: string;
}

interface IndexedCardVector {
  cardId: number;
  vector: number[];
  contentHash: string;
  updatedAt: string;
}

interface EmbeddingsMeta {
  backend: EmbeddingBackend;
  /** Model of the first ladder step when the index was built. */
  requestedModel: string;
  /** Embedding Space of the stored vectors; also written to `card_embeddings.model`. */
  resolvedModel: string;
  dimensions: number;
  corpusHash: string | null;
}

interface EnsureEmbeddingsOutcome {
  cards: CardForEmbedding[];
  vectorsByCardId: Map<number, number[]>;
  status: EmbeddingStatusDTO;
  indexedCards: number;
  reusedCards: number;
}

const activeReadByDb = new WeakMap<Database, Promise<EnsureEmbeddingsOutcome>>();
const forceQueueTailByDb = new WeakMap<Database, Promise<void>>();
/** Queued and running reindexes; graph reads do not wait for them. */
const reindexCountByDb = new WeakMap<Database, number>();
/** Latest background reindex; an older one stops retrying. */
const backgroundRunByDb = new WeakMap<Database, symbol>();

const STOPWORDS = new Set([
  "a", "about", "above", "after", "again", "against", "all", "also", "am", "an", "and", "any",
  "are", "as", "at", "be", "because", "been", "before", "being", "below", "between", "both",
  "but", "by", "can", "cannot", "could", "did", "do", "does", "doing", "down", "during", "each",
  "either", "even", "every", "few", "for", "from", "further", "get", "gets", "had", "has", "have",
  "having", "he", "her", "here", "hers", "herself", "him", "himself", "his", "how", "i", "if",
  "in", "instead", "into", "is", "it", "its", "itself", "just", "let", "lets", "like", "make",
  "makes", "may", "me", "mean", "more", "most", "much", "must", "my", "never", "no", "nor", "not",
  "now", "of", "off", "on", "once", "one", "only", "or", "other", "our", "out", "over", "own",
  "rather", "reach", "same", "say", "she", "should", "since", "so", "some", "someone", "something",
  "still", "such", "term", "than", "that", "the", "their", "theirs", "them", "then", "there",
  "these", "they", "thing", "this", "those", "through", "to", "too", "under", "until", "up", "use",
  "used", "using", "very", "was", "way", "we", "were", "what", "when", "where", "which", "while",
  "who", "whom", "why", "will", "with", "without", "word", "would", "you", "your", "yours",
]);

const CARD_EMBEDDING_SELECT = `
  SELECT
    c.id,
    c.domain_id,
    d.slug AS domain_slug,
    d.name AS domain_name,
    d.color AS domain_color,
    d.icon AS domain_icon,
    c.term,
    c.term_slug,
    c.short_definition,
    c.paraphrase_trigger,
    c.example,
    c.source_signal,
    c.tags_json,
    c.state,
    c.stability,
    c.reps,
    c.lapses,
    c.due_at
  FROM cards c
  JOIN domains d ON d.id = c.domain_id
  ORDER BY c.id ASC
`;

function roundNum(value: number, decimals = 6): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

/** Builds canonical semantic text for a card used by both embedding models and content hashing. */
export function buildCardEmbeddingText(
  card: Pick<
    CardWithDomainRow,
    "term" | "short_definition" | "paraphrase_trigger" | "example" | "source_signal" | "tags_json"
  >,
): string {
  const tags = parseTagsJson(card.tags_json);
  const parts: string[] = [
    `Term: ${card.term.trim()}`,
    `Definition: ${card.short_definition.trim()}`,
  ];
  if (card.paraphrase_trigger.trim()) {
    parts.push(`Trigger: ${card.paraphrase_trigger.trim()}`);
  }
  if (card.example.trim()) {
    parts.push(`Example: ${card.example.trim()}`);
  }
  if (tags.length > 0) {
    parts.push(`Tags: ${tags.join(", ")}`);
  }
  if (card.source_signal.trim()) {
    parts.push(`Source: ${card.source_signal.trim()}`);
  }
  return parts.join("\n");
}

/** Deterministic SHA-256 content hash for automatic embedding staleness detection. */
export function computeCardContentHash(
  card: Pick<
    CardWithDomainRow,
    "term" | "short_definition" | "paraphrase_trigger" | "example" | "source_signal" | "tags_json"
  >,
): string {
  const text = `${EMBEDDING_CONTENT_VERSION}\n${buildCardEmbeddingText(card)}`;
  return createHash("sha256").update(text).digest("hex");
}

/** Deterministic corpus fingerprint over all card IDs and content hashes (detects additions, edits, and deletions). */
function computeCorpusHash(
  cards: readonly CardForEmbedding[],
  hashesByCardId: ReadonlyMap<number, string>,
): string {
  const hash = createHash("sha256");
  hash.update(`${EMBEDDING_CONTENT_VERSION}:${cards.length}\n`);
  for (const card of cards) {
    hash.update(`${card.id}:${hashesByCardId.get(card.id) ?? ""}\n`);
  }
  return hash.digest("hex");
}

/** Light deterministic English suffix normalization to group morphological variants. */
function stemToken(token: string): string {
  if (token.length <= 3) return token;
  if (token.endsWith("ies") && token.length > 4) {
    return `${token.slice(0, -3)}y`;
  }
  if (token.endsWith("ied") && token.length > 4) {
    return `${token.slice(0, -3)}y`;
  }
  if (token.endsWith("ation") && token.length > 7) {
    return token.slice(0, -5);
  }
  if (token.endsWith("tion") && token.length > 6) {
    return `${token.slice(0, -4)}t`;
  }
  if (token.endsWith("ment") && token.length > 6) {
    return token.slice(0, -4);
  }
  if (token.endsWith("ness") && token.length > 6) {
    return token.slice(0, -4);
  }
  if (token.endsWith("ity") && token.length > 6) {
    return token.slice(0, -3);
  }
  if (token.endsWith("ing") && token.length > 5) {
    const base = token.slice(0, -3);
    if (base.length >= 3 && base[base.length - 1] === base[base.length - 2]) {
      return base.slice(0, -1);
    }
    return base;
  }
  if (token.endsWith("ed") && token.length > 4) {
    const base = token.slice(0, -2);
    if (base.length >= 3 && base[base.length - 1] === base[base.length - 2]) {
      return base.slice(0, -1);
    }
    return base;
  }
  if (token.endsWith("es") && token.length > 4) {
    return token.slice(0, -2);
  }
  if (token.endsWith("s") && !token.endsWith("ss") && token.length > 4) {
    return token.slice(0, -1);
  }
  return token;
}

function tokenizeField(raw: string): string[] {
  const normalized = raw
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();

  const matches = normalized.match(/[a-z0-9]+(?:-[a-z0-9]+)*/g);
  if (!matches) return [];

  const tokens: string[] = [];
  for (const part of matches) {
    if (part.includes("-")) {
      const pieces = part.split("-").filter((p) => p.length >= 2);
      for (const piece of pieces) {
        if (!STOPWORDS.has(piece) && !/^\d+$/.test(piece)) {
          tokens.push(stemToken(piece));
        }
      }
      if (part.length >= 4 && !STOPWORDS.has(part)) {
        tokens.push(part);
      }
    } else if (part.length >= 2 && !STOPWORDS.has(part) && !/^\d+$/.test(part)) {
      tokens.push(stemToken(part));
    }
  }
  return tokens;
}

function addWeightedFeatures(
  counts: Map<string, number>,
  tokens: string[],
  unigramWeight: number,
  bigramWeight: number,
  prefixWeight: number,
): void {
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    counts.set(`u:${tok}`, (counts.get(`u:${tok}`) ?? 0) + unigramWeight);

    if (bigramWeight > 0 && i + 1 < tokens.length) {
      const next = tokens[i + 1]!;
      counts.set(`b:${tok}_${next}`, (counts.get(`b:${tok}_${next}`) ?? 0) + bigramWeight);
    }

    if (prefixWeight > 0 && tok.length >= 5) {
      const p4 = tok.slice(0, 4);
      const p5 = tok.slice(0, 5);
      counts.set(`p4:${p4}`, (counts.get(`p4:${p4}`) ?? 0) + prefixWeight * 0.6);
      counts.set(`p5:${p5}`, (counts.get(`p5:${p5}`) ?? 0) + prefixWeight);
    }
  }
}

function fnv1a32(input: string, seed = 2166136261): number {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash >>> 0;
}

export function normalizeVector(vec: readonly number[]): number[] {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i += 1) {
    const val = vec[i] ?? 0;
    sumSq += val * val;
  }
  if (!Number.isFinite(sumSq) || sumSq <= 0) {
    return vec.map(() => 0);
  }
  const invNorm = 1 / Math.sqrt(sumSq);
  return vec.map((v) => roundNum(v * invNorm, 6));
}

/** Computes cosine similarity between two equal-length numeric vectors. */
export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const va = a[i] ?? 0;
    const vb = b[i] ?? 0;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  if (normA <= 0 || normB <= 0) return 0;
  const sim = dot / (Math.sqrt(normA) * Math.sqrt(normB));
  if (!Number.isFinite(sim)) return 0;
  return Math.max(-1, Math.min(1, sim));
}

/**
 * Computes deterministic, corpus-aware TF-IDF + prefix/token n-gram semantic vectors
 * projected into a fixed 384-dimensional unit-normalized embedding space.
 * Isolated cards with zero shared features receive a zero vector so cosine similarity
 * stays strictly 0 (never fabricating collisions).
 */
export function computeLocalSemanticVectors(
  cards: ReadonlyArray<
    Pick<
      CardWithDomainRow,
      "id" | "term" | "short_definition" | "paraphrase_trigger" | "example" | "source_signal" | "tags_json"
    >
  >,
  dimensions = LOCAL_EMBEDDING_DIMENSIONS,
): Map<number, number[]> {
  const result = new Map<number, number[]>();
  if (cards.length === 0) return result;

  const featureMaps = new Map<number, Map<string, number>>();
  const docFreq = new Map<string, number>();

  for (const card of cards) {
    const counts = new Map<string, number>();
    const tags = parseTagsJson(card.tags_json).join(" ");

    addWeightedFeatures(counts, tokenizeField(card.term), 2.8, 0.5, 0.5);
    addWeightedFeatures(counts, tokenizeField(tags), 2.6, 0, 0.4);
    addWeightedFeatures(counts, tokenizeField(card.short_definition), 1.8, 0.35, 0.35);
    addWeightedFeatures(counts, tokenizeField(card.paraphrase_trigger), 1.3, 0.25, 0.25);
    addWeightedFeatures(counts, tokenizeField(card.example), 1.2, 0.25, 0.22);
    addWeightedFeatures(counts, tokenizeField(card.source_signal), 1.1, 0.2, 0.2);

    featureMaps.set(card.id, counts);
    for (const feature of counts.keys()) {
      docFreq.set(feature, (docFreq.get(feature) ?? 0) + 1);
    }
  }

  const docCount = cards.length;
  // Assign shared semantic features (df >= 2) to collision-free exact slots first.
  const sharedFeatures = [...docFreq.entries()]
    .filter(([, df]) => (docCount > 1 ? df >= 2 : df >= 1))
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([feature]) => feature);

  const featureSlot = new Map<string, number>();
  for (let i = 0; i < sharedFeatures.length && i < dimensions; i += 1) {
    featureSlot.set(sharedFeatures[i]!, i);
  }

  for (const card of cards) {
    const counts = featureMaps.get(card.id)!;
    const rawVec = new Float64Array(dimensions);

    for (const [feature, rawWeight] of counts.entries()) {
      const df = docFreq.get(feature) ?? 1;
      if (docCount > 1 && df < 2) continue;
      const idf = docCount <= 1 ? 1 : Math.log((docCount + 1) / (df + 0.5)) + 0.15;
      if (idf <= 0) continue;
      const tf = Math.log1p(rawWeight);
      const weight = tf * idf;

      const directSlot = featureSlot.get(feature);
      if (directSlot !== undefined) {
        rawVec[directSlot] += weight;
      } else {
        const h1 = fnv1a32(feature, 2166136261);
        const h2 = fnv1a32(`${feature}#s`, 374761393);
        const idx1 = h1 % dimensions;
        const sign1 = (((h2 >>> 16) ^ h2) & 1) === 0 ? 1 : -1;
        rawVec[idx1] += sign1 * weight;
      }
    }

    result.set(card.id, normalizeVector(Array.from(rawVec)));
  }

  return result;
}

interface EmbeddedTexts {
  vectors: number[][];
  provider: string;
  space: string;
  dimensions: number;
}

/**
 * Embeds card texts through the Router's embedding ladder in batches and unit-normalizes the vectors.
 * Throws when batches come back from different Embedding Spaces, because one index cannot mix them.
 */
async function embedCardTexts(
  embedder: CardEmbedder,
  routes: readonly Route[],
  texts: readonly string[],
  timeoutMs?: number,
): Promise<EmbeddedTexts> {
  const vectors: number[][] = [];
  let source: Omit<EmbeddedTexts, "vectors"> | null = null;

  for (let start = 0; start < texts.length; start += EMBEDDING_BATCH_SIZE) {
    const result = await embedder.embed({
      input: texts.slice(start, start + EMBEDDING_BATCH_SIZE),
      routes,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    });
    source ??= {
      provider: result.route.provider,
      space: result.space,
      dimensions: result.dimensions,
    };
    if (result.space !== source.space || result.dimensions !== source.dimensions) {
      throw new Error("Inconsistent Embedding Space across batches");
    }
    for (const raw of result.embeddings) {
      const vector = normalizeVector(raw);
      if (vector.every((value) => value === 0)) {
        throw new Error("Zero-norm embedding vector");
      }
      vectors.push(vector);
    }
  }

  if (!source) {
    throw new Error("No texts provided for embedding");
  }
  return { vectors, ...source };
}

/** Explains a fallback without ever leaking upstream URLs or response bodies. */
function describeEmbeddingFailure(err: unknown): string {
  if (
    err instanceof RoutesExhaustedError &&
    err.attempts.length > 0 &&
    err.attempts.every(
      (attempt) => attempt.outcome === "skipped" && attempt.reason === "cooldown",
    )
  ) {
    return "Embedding provider is cooling down after a recent failure; using local semantic fallback, reindex again in a minute";
  }
  return "Embedding model unavailable; using local semantic fallback";
}

function parseVectorJson(raw: string, expectedDims: number): number[] | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length !== expectedDims || parsed.length === 0) {
      return null;
    }
    const out: number[] = [];
    for (const item of parsed) {
      if (typeof item !== "number" || !Number.isFinite(item)) {
        return null;
      }
      out.push(item);
    }
    return out;
  } catch {
    return null;
  }
}

function readEmbeddingsMeta(db: Database): EmbeddingsMeta | null {
  const row = db
    .query<{ value_json: string }, [string]>("SELECT value_json FROM ai_settings WHERE key = ?")
    .get(KEY_EMBEDDINGS_META);
  if (!row) return null;
  try {
    const parsed: unknown = JSON.parse(row.value_json);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    if (typeof obj.backend !== "string" || obj.backend.length === 0) return null;
    if (typeof obj.requestedModel !== "string" || typeof obj.resolvedModel !== "string") return null;
    if (typeof obj.dimensions !== "number" || !Number.isInteger(obj.dimensions) || obj.dimensions <= 0) {
      return null;
    }
    const corpusHash = typeof obj.corpusHash === "string" ? obj.corpusHash : null;
    return {
      backend: obj.backend,
      requestedModel: obj.requestedModel,
      resolvedModel: obj.resolvedModel,
      dimensions: obj.dimensions,
      corpusHash,
    };
  } catch {
    return null;
  }
}

function loadAllCardsForEmbedding(db: Database): CardForEmbedding[] {
  return db.query<CardForEmbedding, []>(CARD_EMBEDDING_SELECT).all();
}

function loadStoredEmbeddings(db: Database): Map<number, CardEmbeddingRow> {
  const rows = db
    .query<CardEmbeddingRow, []>(
      "SELECT card_id, backend, model, dimensions, vector_json, content_hash, updated_at FROM card_embeddings",
    )
    .all();
  return new Map(rows.map((r) => [r.card_id, r]));
}

/**
 * Persists embeddings atomically, verifying both card existence and current content_hash
 * inside the SQLite transaction so concurrent DELETEs never fail FK checks and concurrent
 * edits never get overwritten by stale pre-edit vectors.
 */
function persistEmbeddings(
  db: Database,
  meta: EmbeddingsMeta,
  entries: ReadonlyArray<IndexedCardVector>,
  replaceAll: boolean,
  updatedAt: string,
): { persistedIds: Set<number>; skippedStaleOrDeleted: number } {
  const writeTx = db.transaction(() => {
    const liveCards = loadAllCardsForEmbedding(db);
    const liveHashById = new Map<number, string>();
    for (const card of liveCards) {
      liveHashById.set(card.id, computeCardContentHash(card));
    }

    if (replaceAll) {
      db.prepare("DELETE FROM card_embeddings").run();
    }

    const upsertStmt = db.prepare<
      unknown,
      [number, EmbeddingBackend, string, number, string, string, string]
    >(`
      INSERT INTO card_embeddings (card_id, backend, model, dimensions, vector_json, content_hash, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(card_id) DO UPDATE SET
        backend = excluded.backend,
        model = excluded.model,
        dimensions = excluded.dimensions,
        vector_json = excluded.vector_json,
        content_hash = excluded.content_hash,
        updated_at = excluded.updated_at
    `);

    const persistedIds = new Set<number>();
    let skippedStaleOrDeleted = 0;
    for (const entry of entries) {
      const currentHash = liveHashById.get(entry.cardId);
      if (currentHash === undefined || currentHash !== entry.contentHash) {
        skippedStaleOrDeleted += 1;
        continue;
      }
      upsertStmt.run(
        entry.cardId,
        meta.backend,
        meta.resolvedModel,
        meta.dimensions,
        JSON.stringify(entry.vector),
        entry.contentHash,
        entry.updatedAt,
      );
      persistedIds.add(entry.cardId);
    }

    db.prepare<unknown, [string, string, string]>(`
      INSERT INTO ai_settings (key, value_json, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET
        value_json = excluded.value_json,
        updated_at = excluded.updated_at
    `).run(KEY_EMBEDDINGS_META, JSON.stringify(meta), updatedAt);

    return { persistedIds, skippedStaleOrDeleted };
  });

  return writeTx();
}

/**
 * Returns the best index available without any network call: the stored model vectors that still match
 * their cards, or local semantic vectors held in memory. Used by reads while a reindex runs.
 */
function readCurrentIndex(db: Database, embeddingConfigured: boolean): EnsureEmbeddingsOutcome {
  const cards = loadAllCardsForEmbedding(db);
  const meta = readEmbeddingsMeta(db);
  const vectorsByCardId = new Map<number, number[]>();
  let updatedAt: string | null = null;

  if (meta && meta.backend !== LOCAL_BACKEND) {
    const stored = loadStoredEmbeddings(db);
    for (const card of cards) {
      const row = stored.get(card.id);
      if (
        !row ||
        row.backend === LOCAL_BACKEND ||
        row.model !== meta.resolvedModel ||
        row.dimensions !== meta.dimensions ||
        row.content_hash !== computeCardContentHash(card)
      ) {
        continue;
      }
      const vector = parseVectorJson(row.vector_json, meta.dimensions);
      if (!vector) continue;
      vectorsByCardId.set(card.id, vector);
      if (!updatedAt || row.updated_at > updatedAt) updatedAt = row.updated_at;
    }
  }

  const usesModel = meta !== null && vectorsByCardId.size > 0;
  const vectors = usesModel ? vectorsByCardId : computeLocalSemanticVectors(cards);
  return {
    cards,
    vectorsByCardId: vectors,
    indexedCards: 0,
    reusedCards: vectors.size,
    status: {
      backend: usesModel ? meta.backend : LOCAL_BACKEND,
      model: usesModel ? meta.resolvedModel : LOCAL_EMBEDDING_MODEL,
      dimensions: usesModel ? meta.dimensions : LOCAL_EMBEDDING_DIMENSIONS,
      indexedCards: vectors.size,
      totalCards: cards.length,
      embeddingConfigured,
      reindexing: cards.length > 0,
      fallbackReason: "Cards are being re-indexed; showing the previous index",
      updatedAt,
    },
  };
}

async function runEnsureCardEmbeddings(
  db: Database,
  options: EmbeddingServiceOptions & {
    forceReindex?: boolean;
    preferCachedOnRead?: boolean;
    keepModelIndexOnFailure?: boolean;
    convergenceDepth?: number;
    accumulatedIndexedIds?: Set<number>;
  } = {},
): Promise<EnsureEmbeddingsOutcome> {
  const getNow = options.now ?? (() => new Date());
  const nowIso = getNow().toISOString();
  const runAtStart = backgroundRunByDb.get(db);
  const { embedder } = options;
  const routes = embedder ? await embedder.resolveRoutes() : [];
  const targetModel = routes[0]?.model ?? null;
  const embeddingConfigured = targetModel !== null;
  const cards = loadAllCardsForEmbedding(db);

  if (cards.length === 0) {
    if (options.forceReindex) {
      db.transaction(() => {
        db.prepare("DELETE FROM card_embeddings").run();
        db.prepare("DELETE FROM ai_settings WHERE key = ?").run(KEY_EMBEDDINGS_META);
      })();
    }
    return {
      cards: [],
      vectorsByCardId: new Map(),
      indexedCards: 0,
      reusedCards: 0,
      status: {
        backend: LOCAL_BACKEND,
        model: LOCAL_EMBEDDING_MODEL,
        dimensions: LOCAL_EMBEDDING_DIMENSIONS,
        indexedCards: 0,
        totalCards: 0,
        embeddingConfigured,
        reindexing: false,
        fallbackReason: embeddingConfigured
          ? null
          : "No embedding model configured; using local semantic vectors",
        updatedAt: null,
      },
    };
  }

  const hashesByCardId = new Map<number, string>();
  for (const card of cards) {
    hashesByCardId.set(card.id, computeCardContentHash(card));
  }
  const corpusHash = computeCorpusHash(cards, hashesByCardId);
  const stored = loadStoredEmbeddings(db);
  const meta = readEmbeddingsMeta(db);

  // Fast path: reuse uniform cache when every card matches its content hash AND
  // (for local-semantic) corpusHash matches, OR (for an embedding model) the configured model matches.
  if (!options.forceReindex) {
    let uniformBackend: EmbeddingBackend | null = null;
    let uniformModel: string | null = null;
    let uniformDims = 0;
    let latestUpdatedAt: string | null = null;
    let allFresh = true;
    const cachedVectors = new Map<number, number[]>();

    for (const card of cards) {
      const row = stored.get(card.id);
      if (!row || row.content_hash !== hashesByCardId.get(card.id)) {
        allFresh = false;
        break;
      }
      if (uniformBackend === null) {
        uniformBackend = row.backend;
        uniformModel = row.model;
        uniformDims = row.dimensions;
      } else if (
        (row.backend === LOCAL_BACKEND) !== (uniformBackend === LOCAL_BACKEND) ||
        row.model !== uniformModel ||
        row.dimensions !== uniformDims
      ) {
        allFresh = false;
        break;
      }
      const parsed = parseVectorJson(row.vector_json, uniformDims);
      if (!parsed) {
        allFresh = false;
        break;
      }
      cachedVectors.set(card.id, parsed);
      if (!latestUpdatedAt || row.updated_at > latestUpdatedAt) {
        latestUpdatedAt = row.updated_at;
      }
    }

    const localCorpusValid =
      uniformBackend !== LOCAL_BACKEND || (meta !== null && meta.corpusHash === corpusHash);

    const modelValid =
      uniformBackend === LOCAL_BACKEND ||
      !embeddingConfigured ||
      (meta !== null &&
        meta.backend !== LOCAL_BACKEND &&
        meta.requestedModel === targetModel &&
        meta.resolvedModel === uniformModel &&
        meta.dimensions === uniformDims);

    const backendMatchesPolicy =
      uniformBackend !== LOCAL_BACKEND || !embeddingConfigured || options.preferCachedOnRead === true;

    if (
      allFresh &&
      uniformBackend !== null &&
      uniformModel !== null &&
      localCorpusValid &&
      modelValid &&
      backendMatchesPolicy
    ) {
      return {
        cards,
        vectorsByCardId: cachedVectors,
        indexedCards: 0,
        reusedCards: cards.length,
        status: {
          backend: uniformBackend,
          model: uniformModel,
          dimensions: uniformDims,
          indexedCards: cards.length,
          totalCards: cards.length,
          embeddingConfigured,
          reindexing: false,
          fallbackReason:
            uniformBackend === LOCAL_BACKEND
              ? embeddingConfigured
                ? "Using cached local semantic vectors; reindex to use the embedding model"
                : "Offline / local semantic mode"
              : null,
          updatedAt: latestUpdatedAt,
        },
      };
    }
  }

  // Try the embedding ladder when configured. Keep DB writes OUTSIDE the try/catch so
  // SQLite errors are never misattributed to an unavailable embedding model.
  let fallbackReason: string | null = embeddingConfigured ? null : "Offline / local semantic mode";

  if (embedder && targetModel !== null) {
    const canReusePartial =
      !options.forceReindex &&
      meta !== null &&
      meta.backend !== LOCAL_BACKEND &&
      meta.requestedModel === targetModel;

    const reusableVectors = new Map<number, IndexedCardVector>();
    let cachedDims = 0;
    let cachedSpace: string | null = null;

    if (canReusePartial) {
      for (const card of cards) {
        const row = stored.get(card.id);
        if (
          row &&
          row.backend !== LOCAL_BACKEND &&
          row.model === meta.resolvedModel &&
          row.dimensions === meta.dimensions &&
          row.content_hash === hashesByCardId.get(card.id)
        ) {
          const parsed = parseVectorJson(row.vector_json, row.dimensions);
          if (parsed) {
            cachedDims = row.dimensions;
            cachedSpace = row.model;
            reusableVectors.set(card.id, {
              cardId: card.id,
              vector: parsed,
              contentHash: row.content_hash,
              updatedAt: row.updated_at,
            });
          }
        }
      }
    }

    const cardsToEmbed = cards.filter((card) => !reusableVectors.has(card.id));

    // A graph read embeds at most one batch itself. Larger jobs, such as a new Embedding Space, would
    // outlast the request, so they run in the background while reads keep using the current index.
    const isRead = options.preferCachedOnRead === true;
    const continueInBackground = (): EnsureEmbeddingsOutcome => {
      scheduleCardReindex(db, options);
      return readCurrentIndex(db, true);
    };
    if (
      isRead &&
      (cardsToEmbed.length > EMBEDDING_BATCH_SIZE ||
        (stored.size > 0 && reusableVectors.size === 0))
    ) {
      return continueInBackground();
    }
    const timeoutMs = isRead ? undefined : REINDEX_TIMEOUT_MS;

    let remoteOutcome:
      | {
          backend: EmbeddingBackend;
          dims: number;
          resolvedModel: string;
          newEntries: IndexedCardVector[];
          reused: Map<number, IndexedCardVector>;
          fullRebuild: boolean;
        }
      | null = null;

    try {
      let backend = canReusePartial ? meta.backend : routes[0]!.provider;
      let dims = cachedDims;
      let resolvedModel = cachedSpace ?? targetModel;
      let newEntries: IndexedCardVector[] = [];
      let fullRebuild = false;

      if (cardsToEmbed.length > 0) {
        const texts = cardsToEmbed.map((c) => buildCardEmbeddingText(c));
        const fetched = await embedCardTexts(embedder, routes, texts, timeoutMs);
        backend = fetched.provider;

        // If the ladder returned a different Embedding Space OR dimension count than cached entries,
        // rebuild ALL cards uniformly so incompatible vector spaces are never mixed.
        const modelChanged =
          reusableVectors.size > 0 &&
          cachedSpace !== null &&
          fetched.space !== cachedSpace;
        const dimsChanged = cachedDims > 0 && fetched.dimensions !== cachedDims;

        if (modelChanged || dimsChanged) {
          if (isRead) return continueInBackground();
          reusableVectors.clear();
          fullRebuild = true;
          const freshCards = loadAllCardsForEmbedding(db);
          if (freshCards.length > 0) {
            const allTexts = freshCards.map((c) => buildCardEmbeddingText(c));
            const allFetched = await embedCardTexts(embedder, routes, allTexts, timeoutMs);
            backend = allFetched.provider;
            dims = allFetched.dimensions;
            resolvedModel = allFetched.space;
            newEntries = freshCards.map((card, idx) => ({
              cardId: card.id,
              vector: allFetched.vectors[idx]!,
              contentHash: computeCardContentHash(card),
              updatedAt: nowIso,
            }));
          }
        } else {
          dims = fetched.dimensions;
          resolvedModel = fetched.space;
          newEntries = cardsToEmbed.map((card, idx) => ({
            cardId: card.id,
            vector: fetched.vectors[idx]!,
            contentHash: hashesByCardId.get(card.id)!,
            updatedAt: nowIso,
          }));
        }
      }

      remoteOutcome = {
        backend,
        dims,
        resolvedModel,
        newEntries,
        reused: reusableVectors,
        fullRebuild,
      };
    } catch (err) {
      if (isRead) {
        // The model may only need longer to load than a request can wait. Keep the current index and
        // let a background reindex, which waits longer, decide whether to fall back.
        return continueInBackground();
      }
      const currentRun = backgroundRunByDb.get(db);
      const replaced = currentRun !== undefined && currentRun !== runAtStart;
      if (options.keepModelIndexOnFailure || replaced) {
        // Another attempt or a newer run follows, so one outage does not discard every model vector.
        const current = readCurrentIndex(db, true);
        if (current.status.backend !== LOCAL_BACKEND) return current;
      }
      // TF-IDF vectors live in their own space: never a ladder step, always a full local rebuild.
      fallbackReason = describeEmbeddingFailure(err);
    }

    if (remoteOutcome && remoteOutcome.dims > 0) {
      const combinedEntries: IndexedCardVector[] = [
        ...remoteOutcome.reused.values(),
        ...remoteOutcome.newEntries,
      ];

      const needsReplaceAll =
        options.forceReindex === true ||
        remoteOutcome.fullRebuild ||
        remoteOutcome.reused.size === 0 ||
        [...stored.values()].some(
          (row) =>
            row.backend === LOCAL_BACKEND ||
            row.model !== remoteOutcome.resolvedModel ||
            row.dimensions !== remoteOutcome.dims,
        );

      const { persistedIds } = persistEmbeddings(
        db,
        {
          backend: remoteOutcome.backend,
          requestedModel: targetModel,
          resolvedModel: remoteOutcome.resolvedModel,
          dimensions: remoteOutcome.dims,
          corpusHash: null,
        },
        needsReplaceAll ? combinedEntries : remoteOutcome.newEntries,
        needsReplaceAll,
        nowIso,
      );

      // Reload current live cards and validate hashes so concurrent edits/additions
      // during the async embedding call are immediately indexed rather than returning stale results.
      const liveCards = loadAllCardsForEmbedding(db);
      const vectorsByCardId = new Map<number, number[]>();
      let latestUpdatedAt: string | null = null;
      const entryById = new Map(combinedEntries.map((e) => [e.cardId, e]));
      let needsConvergence = false;

      for (const card of liveCards) {
        const entry = entryById.get(card.id);
        const liveHash = computeCardContentHash(card);
        if (
          entry &&
          entry.contentHash === liveHash &&
          (persistedIds.has(card.id) || remoteOutcome.reused.has(card.id))
        ) {
          vectorsByCardId.set(card.id, entry.vector);
          if (!latestUpdatedAt || entry.updatedAt > latestUpdatedAt) {
            latestUpdatedAt = entry.updatedAt;
          }
        } else {
          needsConvergence = true;
        }
      }

      const indexedIds = new Set<number>(options.accumulatedIndexedIds);
      for (const entry of remoteOutcome.newEntries) {
        if (persistedIds.has(entry.cardId)) {
          indexedIds.add(entry.cardId);
        }
      }

      const depth = options.convergenceDepth ?? 0;
      if (needsConvergence && isRead) return continueInBackground();
      if (needsConvergence && depth < 2) {
        return runEnsureCardEmbeddings(db, {
          ...options,
          forceReindex: false,
          convergenceDepth: depth + 1,
          accumulatedIndexedIds: indexedIds,
        });
      }

      const liveIndexedCount = liveCards.filter((c) => indexedIds.has(c.id)).length;
      const liveReusedCount = [...remoteOutcome.reused.keys()].filter(
        (id) => vectorsByCardId.has(id) && !indexedIds.has(id),
      ).length;

      return {
        cards: liveCards,
        vectorsByCardId,
        indexedCards: liveIndexedCount,
        reusedCards: liveReusedCount,
        status: {
          backend: remoteOutcome.backend,
          model: remoteOutcome.resolvedModel,
          dimensions: remoteOutcome.dims,
          indexedCards: vectorsByCardId.size,
          totalCards: liveCards.length,
          embeddingConfigured: true,
          reindexing: false,
          fallbackReason: null,
          updatedAt: latestUpdatedAt ?? nowIso,
        },
      };
    }
  }

  // Deterministic local TF-IDF + n-gram fallback.
  // Re-snapshot live cards so any concurrent deletion/addition during a slow embedding call is reflected accurately.
  const liveCards = loadAllCardsForEmbedding(db);
  if (liveCards.length === 0) {
    db.transaction(() => {
      db.prepare("DELETE FROM card_embeddings").run();
      db.prepare("DELETE FROM ai_settings WHERE key = ?").run(KEY_EMBEDDINGS_META);
    })();
    return {
      cards: [],
      vectorsByCardId: new Map(),
      indexedCards: 0,
      reusedCards: 0,
      status: {
        backend: LOCAL_BACKEND,
        model: LOCAL_EMBEDDING_MODEL,
        dimensions: LOCAL_EMBEDDING_DIMENSIONS,
        indexedCards: 0,
        totalCards: 0,
        embeddingConfigured,
        reindexing: false,
        fallbackReason,
        updatedAt: nowIso,
      },
    };
  }

  const liveHashes = new Map<number, string>();
  for (const card of liveCards) {
    liveHashes.set(card.id, computeCardContentHash(card));
  }
  const liveCorpusHash = computeCorpusHash(liveCards, liveHashes);
  const localVectors = computeLocalSemanticVectors(liveCards, LOCAL_EMBEDDING_DIMENSIONS);
  const entries: IndexedCardVector[] = liveCards.map((card) => ({
    cardId: card.id,
    vector: localVectors.get(card.id)!,
    contentHash: liveHashes.get(card.id)!,
    updatedAt: nowIso,
  }));

  const { persistedIds } = persistEmbeddings(
    db,
    {
      backend: LOCAL_BACKEND,
      requestedModel: LOCAL_EMBEDDING_MODEL,
      resolvedModel: LOCAL_EMBEDDING_MODEL,
      dimensions: LOCAL_EMBEDDING_DIMENSIONS,
      corpusHash: liveCorpusHash,
    },
    entries,
    true,
    nowIso,
  );

  const finalCards =
    persistedIds.size === liveCards.length
      ? liveCards
      : liveCards.filter((card) => persistedIds.has(card.id));

  return {
    cards: finalCards,
    vectorsByCardId: localVectors,
    indexedCards: persistedIds.size,
    reusedCards: 0,
    status: {
      backend: LOCAL_BACKEND,
      model: LOCAL_EMBEDDING_MODEL,
      dimensions: LOCAL_EMBEDDING_DIMENSIONS,
      indexedCards: persistedIds.size,
      totalCards: finalCards.length,
      embeddingConfigured,
      reindexing: false,
      fallbackReason,
      updatedAt: nowIso,
    },
  };
}

/**
 * Ensures every card in SQLite has an up-to-date embedding in a uniform vector space.
 * Coalesces concurrent cached reads per Database and strictly serializes reindexes
 * through a per-Database queue so an older request can never overwrite a newer one.
 * Reads never wait for a reindex: they return the current index with `status.reindexing`.
 */
export async function ensureCardEmbeddings(
  db: Database,
  options: EmbeddingServiceOptions & {
    forceReindex?: boolean;
    preferCachedOnRead?: boolean;
    /** Set by background attempts that will run again: a failure then keeps usable model vectors. */
    keepModelIndexOnFailure?: boolean;
  } = {},
): Promise<EnsureEmbeddingsOutcome> {
  // A reindex must not join a read that started earlier, because that read may use an older ladder.
  const isRead = !options.forceReindex && options.preferCachedOnRead === true;
  if (isRead) {
    const isRunning = () => (reindexCountByDb.get(db) ?? 0) > 0;
    // A run that waits for its next attempt also covers this read. Starting another one here would
    // reset its attempts and call a failing model on every read.
    if (isReindexPending(db)) {
      const routes = options.embedder ? await options.embedder.resolveRoutes() : [];
      // Checked again because the reindex may have finished in the meantime.
      if (isRunning() || (backgroundRunByDb.has(db) && routes.length > 0)) {
        return readCurrentIndex(db, routes.length > 0);
      }
    }
    const activeRead = activeReadByDb.get(db);
    if (activeRead) {
      return activeRead;
    }
  }

  if (!isRead) {
    reindexCountByDb.set(db, (reindexCountByDb.get(db) ?? 0) + 1);
  }
  const prevTail = forceQueueTailByDb.get(db) ?? Promise.resolve();
  let releaseTail!: () => void;
  const nextTail = new Promise<void>((resolve) => {
    releaseTail = resolve;
  });
  forceQueueTailByDb.set(db, nextTail);

  let runPromise!: Promise<EnsureEmbeddingsOutcome>;
  runPromise = (async (): Promise<EnsureEmbeddingsOutcome> => {
    await prevTail.catch(() => undefined);
    // Read before the routes are resolved: a run scheduled later may be for a newer ladder.
    const waitingRun = backgroundRunByDb.get(db);
    try {
      const outcome = await runEnsureCardEmbeddings(db, options);
      const upToDate = !outcome.status.reindexing && outcome.status.backend !== LOCAL_BACKEND;
      if (!isRead && upToDate && backgroundRunByDb.get(db) === waitingRun) {
        backgroundRunByDb.delete(db);
      }
      return outcome;
    } finally {
      if (!isRead) {
        reindexCountByDb.set(db, (reindexCountByDb.get(db) ?? 1) - 1);
      }
      releaseTail();
      if (forceQueueTailByDb.get(db) === nextTail) {
        forceQueueTailByDb.delete(db);
      }
      if (isRead && activeReadByDb.get(db) === runPromise) {
        activeReadByDb.delete(db);
      }
    }
  })();

  if (isRead) {
    activeReadByDb.set(db, runPromise);
  }

  return runPromise;
}

/**
 * Reindexes cards with the embedding ladder in use, or with local semantic vectors when it fails.
 * With `force: false` it only does work when the index is stale or belongs to another Embedding Space.
 */
export async function reindexCardEmbeddings(
  db: Database,
  options: EmbeddingServiceOptions & { force?: boolean } = {},
): Promise<ReindexResultDTO> {
  const outcome = await ensureCardEmbeddings(db, {
    ...options,
    forceReindex: options.force ?? true,
    preferCachedOnRead: false,
  });

  return {
    indexedCards: outcome.indexedCards,
    reusedCards: outcome.reusedCards,
    totalCards: outcome.status.totalCards,
    backend: outcome.status.backend,
    model: outcome.status.model,
    dimensions: outcome.status.dimensions,
    embeddingConfigured: outcome.status.embeddingConfigured,
    fallbackReason: outcome.status.fallbackReason,
    updatedAt: outcome.status.updatedAt ?? (options.now ?? (() => new Date()))().toISOString(),
  };
}

/** Whether a reindex is queued, running or waiting for its next attempt. Cheap enough to poll. */
export function isReindexPending(db: Database): boolean {
  return (reindexCountByDb.get(db) ?? 0) > 0 || backgroundRunByDb.has(db);
}

/**
 * Starts a background reindex that only does work when the index is stale or belongs to another
 * Embedding Space. When the embedding model fails, it runs again a few times after its cooldown and
 * keeps usable model vectors until the last attempt, which falls back to a full local index.
 */
export function scheduleCardReindex(db: Database, options: EmbeddingServiceOptions): void {
  const run = Symbol("background reindex");
  backgroundRunByDb.set(db, run);
  const finish = () => {
    if (backgroundRunByDb.get(db) === run) backgroundRunByDb.delete(db);
  };

  const attempt = async (count: number): Promise<void> => {
    const isLast = count >= MAX_BACKGROUND_ATTEMPTS;
    try {
      const { status } = await ensureCardEmbeddings(db, {
        embedder: options.embedder,
        now: options.now,
        keepModelIndexOnFailure: !isLast,
      });
      const failed =
        status.embeddingConfigured &&
        status.totalCards > 0 &&
        (status.reindexing || status.backend === LOCAL_BACKEND);
      if (!failed || isLast) {
        finish();
        return;
      }
      if (backgroundRunByDb.get(db) !== run) return;
      const timer = setTimeout(() => {
        if (backgroundRunByDb.get(db) === run) void attempt(count + 1);
      }, options.retryDelayMs ?? REINDEX_RETRY_MS);
      (timer as { unref?: () => void }).unref?.();
    } catch (err) {
      finish();
      console.error("[voka:reindex]", err instanceof Error ? err.name : "unknown");
    }
  };
  void attempt(1);
}

interface LayoutNodeInput {
  id: number;
  clusterIndex: number;
}

/**
 * Deterministic density-scaled cluster + force + collision-avoidance layout returning
 * normalized coordinates in [0.06, 0.94]. Scales world spacing with sqrt(N) and enforces
 * minimum pairwise separation before normalizing so dense decks never stack nodes on top
 * of each other while keeping snapshots and API coordinates rock-steady.
 */
function computeDeterministicLayout(
  nodes: readonly LayoutNodeInput[],
  edges: readonly GraphEdgeDTO[],
  clusterCount: number,
): Map<number, { x: number; y: number }> {
  const coords = new Map<number, { x: number; y: number }>();
  const n = nodes.length;
  if (n === 0) return coords;
  if (n === 1) {
    coords.set(nodes[0]!.id, { x: 0.5, y: 0.5 });
    return coords;
  }

  const effectiveClusters = Math.max(1, clusterCount);
  const clusterMembers = new Map<number, number[]>();
  const indexById = new Map<number, number>();

  for (let i = 0; i < n; i += 1) {
    indexById.set(nodes[i]!.id, i);
    const cluster = nodes[i]!.clusterIndex;
    const list = clusterMembers.get(cluster) ?? [];
    list.push(i);
    clusterMembers.set(cluster, list);
  }

  const nodeStep = 1.0;
  const clusterRadii: number[] = [];
  for (let c = 0; c < effectiveClusters; c += 1) {
    const count = clusterMembers.get(c)?.length ?? 0;
    clusterRadii.push(count <= 1 ? nodeStep * 0.8 : nodeStep * (0.65 * Math.sqrt(count) + 0.5));
  }

  const anchors: Array<{ x: number; y: number }> = [];
  if (effectiveClusters === 1) {
    anchors.push({ x: 0, y: 0 });
  } else {
    const clusterPad = nodeStep * 1.6;
    const totalR = clusterRadii.reduce((acc, r) => acc + r, 0);
    const ringRadius = Math.max(2.2, (totalR * 2 + effectiveClusters * clusterPad) / (2 * Math.PI));
    for (let c = 0; c < effectiveClusters; c += 1) {
      const angle = (2 * Math.PI * c) / effectiveClusters - Math.PI / 2;
      anchors.push({
        x: Math.cos(angle) * ringRadius * 1.2,
        y: Math.sin(angle) * ringRadius * 0.9,
      });
    }
  }

  const posX = new Float64Array(n);
  const posY = new Float64Array(n);
  const goldenAngle = Math.PI * (3 - Math.sqrt(5));

  for (const [cluster, memberIndices] of clusterMembers.entries()) {
    const anchor = anchors[cluster % anchors.length] ?? { x: 0, y: 0 };
    const count = memberIndices.length;
    for (let k = 0; k < count; k += 1) {
      const idx = memberIndices[k]!;
      if (count === 1) {
        posX[idx] = anchor.x;
        posY[idx] = anchor.y;
      } else {
        const spiralR = nodeStep * 0.62 * Math.sqrt(k + 0.45);
        const angle = k * goldenAngle + cluster * 0.65;
        posX[idx] = anchor.x + Math.cos(angle) * spiralR;
        posY[idx] = anchor.y + Math.sin(angle) * spiralR;
      }
    }
  }

  const edgePairs: Array<{ a: number; b: number; weight: number; crossDomain: boolean }> = [];
  for (const edge of edges) {
    const a = indexById.get(edge.source);
    const b = indexById.get(edge.target);
    if (a !== undefined && b !== undefined) {
      edgePairs.push({ a, b, weight: edge.similarity, crossDomain: edge.crossDomain });
    }
  }

  const dispX = new Float64Array(n);
  const dispY = new Float64Array(n);
  const iterations = n > 250 ? 24 : n > 100 ? 36 : 55;
  const repulseRange = nodeStep * 3.0;
  const repulseRangeSq = repulseRange * repulseRange;

  for (let iter = 0; iter < iterations; iter += 1) {
    dispX.fill(0);
    dispY.fill(0);

    if (n <= 180) {
      for (let i = 0; i < n; i += 1) {
        for (let j = i + 1; j < n; j += 1) {
          let dx = posX[i]! - posX[j]!;
          let dy = posY[i]! - posY[j]!;
          let distSq = dx * dx + dy * dy;
          if (distSq > repulseRangeSq) continue;
          if (distSq < 1e-6) {
            dx = ((i + 1) % 3 - 1) * 0.02 + 0.01;
            dy = ((j + 1) % 3 - 1) * 0.02 - 0.01;
            distSq = dx * dx + dy * dy;
          }
          const dist = Math.sqrt(distSq);
          const force = (nodeStep * nodeStep * 0.5) / Math.max(0.15, distSq);
          const fx = (dx / dist) * force;
          const fy = (dy / dist) * force;
          dispX[i]! += fx;
          dispY[i]! += fy;
          dispX[j]! -= fx;
          dispY[j]! -= fy;
        }
      }
    } else {
      const invCell = 1 / repulseRange;
      const grid = new Map<string, number[]>();
      for (let i = 0; i < n; i += 1) {
        const key = `${Math.floor(posX[i]! * invCell)},${Math.floor(posY[i]! * invCell)}`;
        let bucket = grid.get(key);
        if (!bucket) {
          bucket = [];
          grid.set(key, bucket);
        }
        bucket.push(i);
      }
      for (let i = 0; i < n; i += 1) {
        const gx = Math.floor(posX[i]! * invCell);
        const gy = Math.floor(posY[i]! * invCell);
        for (let ox = -1; ox <= 1; ox += 1) {
          for (let oy = -1; oy <= 1; oy += 1) {
            const bucket = grid.get(`${gx + ox},${gy + oy}`);
            if (!bucket) continue;
            for (let b = 0; b < bucket.length; b += 1) {
              const j = bucket[b]!;
              if (j <= i) continue;
              let dx = posX[i]! - posX[j]!;
              let dy = posY[i]! - posY[j]!;
              let distSq = dx * dx + dy * dy;
              if (distSq > repulseRangeSq) continue;
              if (distSq < 1e-6) {
                dx = ((i + 1) % 3 - 1) * 0.02 + 0.01;
                dy = ((j + 1) % 3 - 1) * 0.02 - 0.01;
                distSq = dx * dx + dy * dy;
              }
              const dist = Math.sqrt(distSq);
              const force = (nodeStep * nodeStep * 0.5) / Math.max(0.15, distSq);
              const fx = (dx / dist) * force;
              const fy = (dy / dist) * force;
              dispX[i]! += fx;
              dispY[i]! += fy;
              dispX[j]! -= fx;
              dispY[j]! -= fy;
            }
          }
        }
      }
    }

    for (const edge of edgePairs) {
      const dx = posX[edge.b]! - posX[edge.a]!;
      const dy = posY[edge.b]! - posY[edge.a]!;
      const dist = Math.sqrt(dx * dx + dy * dy) || 0.001;
      const targetDist = edge.crossDomain ? nodeStep * 2.4 : nodeStep * 1.1;
      const spring = (dist - targetDist) * (edge.crossDomain ? 0.06 : 0.22) * (0.5 + edge.weight);
      const fx = (dx / dist) * spring;
      const fy = (dy / dist) * spring;
      dispX[edge.a]! += fx;
      dispY[edge.a]! += fy;
      dispX[edge.b]! -= fx;
      dispY[edge.b]! -= fy;
    }

    for (let i = 0; i < n; i += 1) {
      const anchor = anchors[nodes[i]!.clusterIndex % anchors.length] ?? { x: 0, y: 0 };
      dispX[i]! += (anchor.x - posX[i]!) * 0.14;
      dispY[i]! += (anchor.y - posY[i]!) * 0.14;
    }

    const temp = 0.4 * (1 - iter / iterations) + 0.03;
    for (let i = 0; i < n; i += 1) {
      const dx = dispX[i]!;
      const dy = dispY[i]!;
      const mag = Math.sqrt(dx * dx + dy * dy);
      if (mag > 0) {
        const step = Math.min(mag, temp);
        posX[i]! += (dx / mag) * step;
        posY[i]! += (dy / mag) * step;
      }
    }
  }

  // Collision-resolution pass ensuring minimum pairwise separation in world coordinates.
  const minSep = nodeStep * 0.92;
  const invSepCell = 1 / (minSep * 1.2);
  for (let pass = 0; pass < 45; pass += 1) {
    const grid = new Map<string, number[]>();
    for (let i = 0; i < n; i += 1) {
      const key = `${Math.floor(posX[i]! * invSepCell)},${Math.floor(posY[i]! * invSepCell)}`;
      let bucket = grid.get(key);
      if (!bucket) {
        bucket = [];
        grid.set(key, bucket);
      }
      bucket.push(i);
    }
    let moved = false;
    for (let i = 0; i < n; i += 1) {
      const gx = Math.floor(posX[i]! * invSepCell);
      const gy = Math.floor(posY[i]! * invSepCell);
      for (let ox = -1; ox <= 1; ox += 1) {
        for (let oy = -1; oy <= 1; oy += 1) {
          const bucket = grid.get(`${gx + ox},${gy + oy}`);
          if (!bucket) continue;
          for (let b = 0; b < bucket.length; b += 1) {
            const j = bucket[b]!;
            if (j <= i) continue;
            let dx = posX[j]! - posX[i]!;
            let dy = posY[j]! - posY[i]!;
            const distSq = dx * dx + dy * dy;
            if (distSq >= minSep * minSep) continue;
            moved = true;
            let dist = Math.sqrt(distSq);
            if (dist < 1e-6) {
              const angle = ((i * 7 + j * 13) % 360) * (Math.PI / 180);
              dx = Math.cos(angle);
              dy = Math.sin(angle);
              dist = 1;
            }
            const push = (minSep - dist) * 0.52;
            posX[i]! -= (dx / dist) * push;
            posY[i]! -= (dy / dist) * push;
            posX[j]! += (dx / dist) * push;
            posY[j]! += (dy / dist) * push;
          }
        }
      }
    }
    if (!moved) break;
  }

  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < n; i += 1) {
    minX = Math.min(minX, posX[i]!);
    maxX = Math.max(maxX, posX[i]!);
    minY = Math.min(minY, posY[i]!);
    maxY = Math.max(maxY, posY[i]!);
  }

  const spanX = maxX - minX;
  const spanY = maxY - minY;

  for (let i = 0; i < n; i += 1) {
    const nx = spanX < 1e-4 ? 0.5 : 0.06 + ((posX[i]! - minX) / spanX) * 0.88;
    const ny = spanY < 1e-4 ? 0.5 : 0.08 + ((posY[i]! - minY) / spanY) * 0.84;
    coords.set(nodes[i]!.id, {
      x: roundNum(nx, 4),
      y: roundNum(ny, 4),
    });
  }

  return coords;
}

/** Inserts an edge into a node's bounded top-K list sorted by descending similarity. */
function insertBoundedNeighbor(list: GraphEdgeDTO[], edge: GraphEdgeDTO, maxK: number): void {
  if (list.length >= maxK) {
    const tail = list[list.length - 1]!;
    if (
      edge.similarity < tail.similarity ||
      (edge.similarity === tail.similarity && edge.id >= tail.id)
    ) {
      return;
    }
  }
  let pos = list.length;
  while (pos > 0) {
    const prev = list[pos - 1]!;
    if (
      edge.similarity > prev.similarity ||
      (edge.similarity === prev.similarity && edge.id < prev.id)
    ) {
      pos -= 1;
    } else {
      break;
    }
  }
  list.splice(pos, 0, edge);
  if (list.length > maxK) {
    list.length = maxK;
  }
}

/**
 * Selects bounded graph edges without materializing O(N^2) candidates and while preserving
 * each node's strongest neighbor so large decks never starve smaller domains into islands.
 */
function selectBoundedSemanticEdges(
  scopedCards: readonly CardForEmbedding[],
  vectorsByCardId: ReadonlyMap<number, number[]>,
  minSimilarity: number,
  edgeLimit: number,
): GraphEdgeDTO[] {
  const topByNode = new Map<number, GraphEdgeDTO[]>();
  const maxPerNode = Math.min(MAX_NEIGHBORS_PER_NODE, Math.max(4, edgeLimit));

  for (let i = 0; i < scopedCards.length; i += 1) {
    const cardA = scopedCards[i]!;
    const vecA = vectorsByCardId.get(cardA.id);
    if (!vecA) continue;

    for (let j = i + 1; j < scopedCards.length; j += 1) {
      const cardB = scopedCards[j]!;
      const vecB = vectorsByCardId.get(cardB.id);
      if (!vecB) continue;

      const sim = cosineSimilarity(vecA, vecB);
      if (sim < minSimilarity) continue;

      const source = Math.min(cardA.id, cardB.id);
      const target = Math.max(cardA.id, cardB.id);
      const edge: GraphEdgeDTO = {
        id: `${source}-${target}`,
        source,
        target,
        similarity: roundNum(sim, 4),
        crossDomain: cardA.domain_id !== cardB.domain_id,
      };

      let listA = topByNode.get(cardA.id);
      if (!listA) {
        listA = [];
        topByNode.set(cardA.id, listA);
      }
      insertBoundedNeighbor(listA, edge, maxPerNode);

      let listB = topByNode.get(cardB.id);
      if (!listB) {
        listB = [];
        topByNode.set(cardB.id, listB);
      }
      insertBoundedNeighbor(listB, edge, maxPerNode);
    }
  }

  // Deduplicate bounded candidate pool.
  const deduped = new Map<string, GraphEdgeDTO>();
  for (const list of topByNode.values()) {
    for (const edge of list) {
      deduped.set(edge.id, edge);
    }
  }

  const allCandidates = [...deduped.values()].sort(
    (a, b) => b.similarity - a.similarity || a.source - b.source || a.target - b.target,
  );
  if (allCandidates.length <= edgeLimit) {
    return allCandidates;
  }

  // Pass 1: preserve each connected node's single strongest edge first (up to edgeLimit).
  const selectedIds = new Set<string>();
  const selected: GraphEdgeDTO[] = [];
  const strongestPerNode: GraphEdgeDTO[] = [];
  for (const list of topByNode.values()) {
    if (list[0]) strongestPerNode.push(list[0]);
  }
  strongestPerNode.sort(
    (a, b) => b.similarity - a.similarity || a.source - b.source || a.target - b.target,
  );
  for (const edge of strongestPerNode) {
    if (selected.length >= edgeLimit) break;
    if (!selectedIds.has(edge.id)) {
      selectedIds.add(edge.id);
      selected.push(edge);
    }
  }

  // Pass 2: fill remaining budget with highest-similarity edges overall.
  for (const edge of allCandidates) {
    if (selected.length >= edgeLimit) break;
    if (!selectedIds.has(edge.id)) {
      selectedIds.add(edge.id);
      selected.push(edge);
    }
  }

  selected.sort(
    (a, b) => b.similarity - a.similarity || a.source - b.source || a.target - b.target,
  );
  return selected;
}

/** Builds the semantic concept graph payload for `GET /api/graph`. */
export async function getConceptGraph(
  db: Database,
  query: GraphQueryOptions = {},
  options: EmbeddingServiceOptions = {},
): Promise<GraphResponseDTO> {
  const outcome = await ensureCardEmbeddings(db, {
    ...options,
    preferCachedOnRead: true,
  });

  const defaultMinSim =
    outcome.status.backend === LOCAL_BACKEND
      ? DEFAULT_LOCAL_MIN_SIMILARITY
      : DEFAULT_MODEL_MIN_SIMILARITY;
  const minSimilarity = query.minSimilarity ?? defaultMinSim;
  const edgeLimit = query.limit ?? 80;

  // Always return all domains with total node counts so filter pills stay complete.
  const domainRows = db
    .query<
      { id: number; slug: string; name: string; color: string; icon: string; node_count: number },
      []
    >(`
      SELECT
        d.id,
        d.slug,
        d.name,
        d.color,
        d.icon,
        COUNT(c.id) AS node_count
      FROM domains d
      LEFT JOIN cards c ON c.domain_id = d.id
      GROUP BY d.id
      ORDER BY d.name COLLATE NOCASE ASC, d.id ASC
    `)
    .all();

  const domains: GraphDomainSummaryDTO[] = domainRows.map((row) => ({
    id: row.id,
    slug: row.slug,
    name: row.name,
    color: row.color,
    icon: row.icon,
    nodeCount: row.node_count,
  }));

  const clusterIndexByDomainId = new Map<number, number>();
  domains.forEach((d, idx) => {
    clusterIndexByDomainId.set(d.id, idx);
  });

  const domainFilter = query.domain?.trim();
  let scopedCards = outcome.cards;
  if (domainFilter) {
    if (/^\d+$/.test(domainFilter)) {
      const targetId = Number(domainFilter);
      scopedCards = outcome.cards.filter((c) => c.domain_id === targetId);
    } else {
      const targetSlug = slugify(domainFilter);
      scopedCards = outcome.cards.filter((c) => c.domain_slug === targetSlug);
    }
  }

  const edges = selectBoundedSemanticEdges(
    scopedCards,
    outcome.vectorsByCardId,
    minSimilarity,
    edgeLimit,
  );

  const degreeByCardId = new Map<number, number>();
  const crossDegreeByCardId = new Map<number, number>();
  let crossDomainEdges = 0;
  let simSum = 0;

  for (const edge of edges) {
    degreeByCardId.set(edge.source, (degreeByCardId.get(edge.source) ?? 0) + 1);
    degreeByCardId.set(edge.target, (degreeByCardId.get(edge.target) ?? 0) + 1);
    if (edge.crossDomain) {
      crossDomainEdges += 1;
      crossDegreeByCardId.set(edge.source, (crossDegreeByCardId.get(edge.source) ?? 0) + 1);
      crossDegreeByCardId.set(edge.target, (crossDegreeByCardId.get(edge.target) ?? 0) + 1);
    }
    simSum += edge.similarity;
  }

  const visibleDomainIds = [...new Set(scopedCards.map((c) => c.domain_id))];
  const visibleClusterMap = new Map<number, number>();
  visibleDomainIds.forEach((id, idx) => {
    visibleClusterMap.set(id, idx);
  });

  const layoutInputs: LayoutNodeInput[] = scopedCards.map((card) => ({
    id: card.id,
    clusterIndex: visibleClusterMap.get(card.domain_id) ?? 0,
  }));
  const layoutCoords = computeDeterministicLayout(
    layoutInputs,
    edges,
    Math.max(1, visibleDomainIds.length),
  );

  const nodes: GraphNodeDTO[] = scopedCards.map((card) => {
    const pos = layoutCoords.get(card.id) ?? { x: 0.5, y: 0.5 };
    return {
      id: card.id,
      term: card.term,
      termSlug: card.term_slug,
      shortDefinition: card.short_definition,
      paraphraseTrigger: card.paraphrase_trigger,
      tags: parseTagsJson(card.tags_json),
      domainId: card.domain_id,
      domainSlug: card.domain_slug,
      domainName: card.domain_name,
      domainColor: card.domain_color,
      domainIcon: card.domain_icon,
      state: card.state,
      stability: card.stability,
      reps: card.reps,
      lapses: card.lapses,
      dueAt: card.due_at,
      mastered: card.state === "review" && card.stability >= MASTERED_STABILITY_DAYS,
      degree: degreeByCardId.get(card.id) ?? 0,
      crossDomainDegree: crossDegreeByCardId.get(card.id) ?? 0,
      clusterIndex: clusterIndexByDomainId.get(card.domain_id) ?? 0,
      x: pos.x,
      y: pos.y,
    };
  });

  return {
    nodes,
    edges,
    domains,
    status: outcome.status,
    stats: {
      totalNodes: nodes.length,
      totalEdges: edges.length,
      crossDomainEdges,
      intraDomainEdges: edges.length - crossDomainEdges,
      avgSimilarity: edges.length > 0 ? roundNum(simSum / edges.length, 4) : 0,
      minSimilarity: roundNum(minSimilarity, 4),
      defaultMinSimilarity: roundNum(defaultMinSim, 4),
    },
  };
}

/** Returns top semantically related cards for a target card (`GET /api/cards/:id/related`). */
export async function getRelatedCards(
  db: Database,
  cardId: number,
  query: RelatedQueryOptions = {},
  options: EmbeddingServiceOptions = {},
): Promise<RelatedCardsResponseDTO | null> {
  // Check target card existence before triggering any lazy embedding work.
  const exists = db.query<{ id: number }, [number]>("SELECT id FROM cards WHERE id = ?").get(cardId);
  if (!exists) {
    return null;
  }

  const outcome = await ensureCardEmbeddings(db, {
    ...options,
    preferCachedOnRead: true,
  });

  const target = outcome.cards.find((c) => c.id === cardId);
  if (!target) {
    return null;
  }

  const targetVec = outcome.vectorsByCardId.get(cardId);
  if (!targetVec) {
    return {
      cardId,
      related: [],
      status: outcome.status,
    };
  }

  const limit = query.limit ?? 5;
  const minSim = query.minSimilarity ?? 0.03;

  const scored: RelatedCardDTO[] = [];
  for (const candidate of outcome.cards) {
    if (candidate.id === cardId) continue;
    const vec = outcome.vectorsByCardId.get(candidate.id);
    if (!vec) continue;

    const sim = cosineSimilarity(targetVec, vec);
    if (sim >= minSim) {
      scored.push({
        id: candidate.id,
        term: candidate.term,
        termSlug: candidate.term_slug,
        shortDefinition: candidate.short_definition,
        domainId: candidate.domain_id,
        domainSlug: candidate.domain_slug,
        domainName: candidate.domain_name,
        domainColor: candidate.domain_color,
        domainIcon: candidate.domain_icon,
        state: candidate.state,
        mastered: candidate.state === "review" && candidate.stability >= MASTERED_STABILITY_DAYS,
        similarity: roundNum(sim, 4),
        crossDomain: candidate.domain_id !== target.domain_id,
      });
    }
  }

  scored.sort((a, b) => b.similarity - a.similarity || a.id - b.id);

  return {
    cardId,
    related: scored.slice(0, limit),
    status: outcome.status,
  };
}
