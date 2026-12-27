import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  isRemoteLmStudioAllowed,
  resolveEffectiveLmStudioConfig,
  validateLmStudioBaseUrl,
  validateLmStudioModel,
  type EffectiveLmStudioConfig,
} from "./ai-store.ts";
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
export const DEFAULT_LMSTUDIO_MIN_SIMILARITY = 0.35;
const DEFAULT_LMSTUDIO_TIMEOUT_MS = 8_000;
const LMSTUDIO_BATCH_SIZE = 32;
const EMBEDDING_CONTENT_VERSION = "v1";

export interface EmbeddingServiceOptions {
  env?: Record<string, string | undefined>;
  now?: () => Date;
  fetchFn?: typeof fetch;
  lmstudioTimeoutMs?: number;
}

export interface EmbeddingStatusDTO {
  backend: EmbeddingBackend;
  model: string;
  dimensions: number;
  indexedCards: number;
  totalCards: number;
  lmstudioConfigured: boolean;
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
  lmstudioConfigured: boolean;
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

interface EnsureEmbeddingsOutcome {
  cards: CardForEmbedding[];
  vectorsByCardId: Map<number, number[]>;
  status: EmbeddingStatusDTO;
  indexedCards: number;
  reusedCards: number;
}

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

/** Builds canonical semantic text for a card used by both LM Studio and content hashing. */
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
 * Computes deterministic, corpus-aware TF-IDF + character/token n-gram semantic vectors
 * projected into a fixed 256-dimensional unit-normalized embedding space.
 * Always succeeds offline with zero external dependencies.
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
  // Collect shared semantic features (df >= 2) first for collision-free exact slots;
  // fall back to all features when a deck has only 1 card.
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

    const normalized = normalizeVector(Array.from(rawVec));
    // Ensure even a card with zero shared features produces a deterministic orthogonal unit vector.
    const hasSignal = normalized.some((v) => v !== 0);
    if (!hasSignal) {
      const fallback = new Array<number>(dimensions).fill(0);
      fallback[fnv1a32(`isolated:${card.id}:${card.term.toLowerCase()}`) % dimensions] = 1;
      result.set(card.id, fallback);
    } else {
      result.set(card.id, normalized);
    }
  }

  return result;
}

function buildLmStudioEmbeddingsUrl(baseUrl: string): string {
  const cleaned = baseUrl.replace(/\/+$/, "");
  const parsed = new URL(cleaned);
  if (parsed.pathname === "" || parsed.pathname === "/") {
    return `${cleaned}/v1/embeddings`;
  }
  return `${cleaned}/embeddings`;
}

export function resolveLmStudioEmbeddingModel(
  lmstudio: EffectiveLmStudioConfig,
  env: Record<string, string | undefined>,
): string {
  const envModel = env.LMSTUDIO_EMBEDDING_MODEL?.trim();
  if (envModel) {
    try {
      return validateLmStudioModel(envModel);
    } catch {
      // Fall back to LM Studio defaultModel when override is malformed.
    }
  }
  return lmstudio.defaultModel;
}

export interface LmStudioEmbeddingResult {
  vectors: number[][];
  model: string;
  dimensions: number;
}

/**
 * Fetches OpenAI-compatible embeddings from local LM Studio `/v1/embeddings`.
 * Re-validates baseUrl against SSRF/local-only policy, disables redirects, and bounds timeouts.
 */
export async function fetchLmStudioEmbeddings(
  texts: readonly string[],
  lmstudio: EffectiveLmStudioConfig,
  options: {
    env?: Record<string, string | undefined>;
    fetchFn?: typeof fetch;
    timeoutMs?: number;
  } = {},
): Promise<LmStudioEmbeddingResult> {
  if (!lmstudio.enabled) {
    throw new Error("LM Studio is disabled");
  }
  if (texts.length === 0) {
    throw new Error("No texts provided for embedding");
  }

  const env = options.env ?? process.env;
  const allowRemote = lmstudio.source === "env" ? true : isRemoteLmStudioAllowed(env);
  const validatedBaseUrl = validateLmStudioBaseUrl(lmstudio.baseUrl, { allowRemote });
  const endpoint = buildLmStudioEmbeddingsUrl(validatedBaseUrl);
  const model = resolveLmStudioEmbeddingModel(lmstudio, env);
  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_LMSTUDIO_TIMEOUT_MS;

  const allVectors: number[][] = [];
  let expectedDims = 0;
  let reportedModel = model;

  for (let start = 0; start < texts.length; start += LMSTUDIO_BATCH_SIZE) {
    const batch = texts.slice(start, start + LMSTUDIO_BATCH_SIZE);
    const response = await fetchFn(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, input: batch }),
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!response.ok) {
      throw new Error(`LM Studio embeddings HTTP ${response.status}`);
    }

    const payload: unknown = await response.json();
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new Error("LM Studio embeddings response is not a JSON object");
    }

    const obj = payload as Record<string, unknown>;
    if (typeof obj.model === "string" && obj.model.trim().length > 0) {
      reportedModel = obj.model.trim();
    }
    if (!Array.isArray(obj.data) || obj.data.length !== batch.length) {
      throw new Error("LM Studio embeddings response count mismatch");
    }

    const ordered: Array<number[] | undefined> = new Array(batch.length);
    for (let i = 0; i < obj.data.length; i += 1) {
      const entry = obj.data[i];
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        throw new Error("Invalid embedding entry");
      }
      const record = entry as Record<string, unknown>;
      const index = typeof record.index === "number" ? record.index : i;
      if (!Number.isInteger(index) || index < 0 || index >= batch.length) {
        throw new Error("Invalid embedding index");
      }
      const rawVec = record.embedding;
      if (!Array.isArray(rawVec) || rawVec.length === 0) {
        throw new Error("Empty embedding vector");
      }
      const nums: number[] = [];
      let normSq = 0;
      for (const value of rawVec) {
        if (typeof value !== "number" || !Number.isFinite(value)) {
          throw new Error("Non-finite embedding value");
        }
        nums.push(value);
        normSq += value * value;
      }
      if (normSq <= 0) {
        throw new Error("Zero-norm embedding vector");
      }
      if (expectedDims === 0) {
        expectedDims = nums.length;
      } else if (nums.length !== expectedDims) {
        throw new Error("Inconsistent embedding dimensions");
      }
      ordered[index] = normalizeVector(nums);
    }

    for (const vec of ordered) {
      if (!vec) {
        throw new Error("Missing embedding vector in batch");
      }
      allVectors.push(vec);
    }
  }

  return {
    vectors: allVectors,
    model: reportedModel,
    dimensions: expectedDims,
  };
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

function persistEmbeddings(
  db: Database,
  backend: EmbeddingBackend,
  model: string,
  dimensions: number,
  entries: ReadonlyArray<IndexedCardVector>,
  replaceAll: boolean,
): void {
  const writeTx = db.transaction(() => {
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
    for (const entry of entries) {
      upsertStmt.run(
        entry.cardId,
        backend,
        model,
        dimensions,
        JSON.stringify(entry.vector),
        entry.contentHash,
        entry.updatedAt,
      );
    }
  });
  writeTx();
}

/**
 * Ensures every card in SQLite has an up-to-date embedding in a uniform vector space.
 * Uses LM Studio `/v1/embeddings` when enabled & reachable, otherwise falls back cleanly
 * and deterministically to local TF-IDF + n-gram semantic vectors.
 */
export async function ensureCardEmbeddings(
  db: Database,
  options: EmbeddingServiceOptions & { forceReindex?: boolean; preferCachedOnRead?: boolean } = {},
): Promise<EnsureEmbeddingsOutcome> {
  const env = options.env ?? process.env;
  const nowIso = (options.now ?? (() => new Date()))().toISOString();
  const lmstudio = resolveEffectiveLmStudioConfig(db, env);
  const lmstudioConfigured = Boolean(lmstudio.enabled && lmstudio.baseUrl);
  const cards = loadAllCardsForEmbedding(db);

  if (cards.length === 0) {
    if (options.forceReindex) {
      db.prepare("DELETE FROM card_embeddings").run();
    }
    return {
      cards: [],
      vectorsByCardId: new Map(),
      indexedCards: 0,
      reusedCards: 0,
      status: {
        backend: "local-semantic",
        model: LOCAL_EMBEDDING_MODEL,
        dimensions: LOCAL_EMBEDDING_DIMENSIONS,
        indexedCards: 0,
        totalCards: 0,
        lmstudioConfigured,
        fallbackReason: lmstudioConfigured ? null : "LM Studio not enabled; using local semantic vectors",
        updatedAt: null,
      },
    };
  }

  const hashesByCardId = new Map<number, string>();
  for (const card of cards) {
    hashesByCardId.set(card.id, computeCardContentHash(card));
  }

  const stored = loadStoredEmbeddings(db);

  // Fast path on read endpoints: reuse existing uniform cache if every card is fresh.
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
        row.backend !== uniformBackend ||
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

    if (
      allFresh &&
      uniformBackend !== null &&
      uniformModel !== null &&
      (uniformBackend === "lmstudio" || !lmstudioConfigured || options.preferCachedOnRead === true)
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
          lmstudioConfigured,
          fallbackReason:
            uniformBackend === "local-semantic"
              ? lmstudioConfigured
                ? "Using cached local semantic vectors; reindex to query LM Studio"
                : "Offline / local semantic mode"
              : null,
          updatedAt: latestUpdatedAt,
        },
      };
    }
  }

  // Try LM Studio when enabled.
  let fallbackReason: string | null = lmstudioConfigured ? null : "Offline / local semantic mode";

  if (lmstudioConfigured) {
    const targetModel = resolveLmStudioEmbeddingModel(lmstudio, env);
    const reusableLmVectors = new Map<number, IndexedCardVector>();
    let cachedLmDims = 0;

    if (!options.forceReindex) {
      for (const card of cards) {
        const row = stored.get(card.id);
        if (
          row &&
          row.backend === "lmstudio" &&
          row.model === targetModel &&
          row.content_hash === hashesByCardId.get(card.id)
        ) {
          const parsed = parseVectorJson(row.vector_json, row.dimensions);
          if (parsed && (cachedLmDims === 0 || cachedLmDims === row.dimensions)) {
            cachedLmDims = row.dimensions;
            reusableLmVectors.set(card.id, {
              cardId: card.id,
              vector: parsed,
              contentHash: row.content_hash,
              updatedAt: row.updated_at,
            });
          }
        }
      }
    }

    const cardsToEmbed = cards.filter((card) => !reusableLmVectors.has(card.id));

    try {
      let dims = cachedLmDims;
      let actualModel = targetModel;
      const newEntries: IndexedCardVector[] = [];

      if (cardsToEmbed.length > 0) {
        const texts = cardsToEmbed.map((c) => buildCardEmbeddingText(c));
        const fetched = await fetchLmStudioEmbeddings(texts, lmstudio, {
          env,
          fetchFn: options.fetchFn,
          timeoutMs: options.lmstudioTimeoutMs,
        });

        // If LM Studio returned different dimensions than cached vectors, re-embed all cards uniformly.
        if (cachedLmDims > 0 && fetched.dimensions !== cachedLmDims) {
          reusableLmVectors.clear();
          const allTexts = cards.map((c) => buildCardEmbeddingText(c));
          const allFetched = await fetchLmStudioEmbeddings(allTexts, lmstudio, {
            env,
            fetchFn: options.fetchFn,
            timeoutMs: options.lmstudioTimeoutMs,
          });
          dims = allFetched.dimensions;
          actualModel = allFetched.model;
          for (let i = 0; i < cards.length; i += 1) {
            const card = cards[i]!;
            newEntries.push({
              cardId: card.id,
              vector: allFetched.vectors[i]!,
              contentHash: hashesByCardId.get(card.id)!,
              updatedAt: nowIso,
            });
          }
        } else {
          dims = fetched.dimensions;
          actualModel = fetched.model;
          for (let i = 0; i < cardsToEmbed.length; i += 1) {
            const card = cardsToEmbed[i]!;
            newEntries.push({
              cardId: card.id,
              vector: fetched.vectors[i]!,
              contentHash: hashesByCardId.get(card.id)!,
              updatedAt: nowIso,
            });
          }
        }
      }

      const combinedEntries: IndexedCardVector[] = [
        ...reusableLmVectors.values(),
        ...newEntries,
      ];

      // Replace all rows if any non-matching backend/model existed so vector space stays uniform.
      const needsReplaceAll =
        options.forceReindex === true ||
        reusableLmVectors.size === 0 ||
        [...stored.values()].some(
          (row) => row.backend !== "lmstudio" || row.model !== actualModel || row.dimensions !== dims,
        );

      if (needsReplaceAll) {
        persistEmbeddings(db, "lmstudio", actualModel, dims, combinedEntries, true);
      } else if (newEntries.length > 0) {
        persistEmbeddings(db, "lmstudio", actualModel, dims, newEntries, false);
      }

      const vectorsByCardId = new Map<number, number[]>();
      let latestUpdatedAt: string | null = null;
      for (const entry of combinedEntries) {
        vectorsByCardId.set(entry.cardId, entry.vector);
        if (!latestUpdatedAt || entry.updatedAt > latestUpdatedAt) {
          latestUpdatedAt = entry.updatedAt;
        }
      }

      return {
        cards,
        vectorsByCardId,
        indexedCards: newEntries.length,
        reusedCards: reusableLmVectors.size,
        status: {
          backend: "lmstudio",
          model: actualModel,
          dimensions: dims,
          indexedCards: cards.length,
          totalCards: cards.length,
          lmstudioConfigured: true,
          fallbackReason: null,
          updatedAt: latestUpdatedAt ?? nowIso,
        },
      };
    } catch {
      // Never leak upstream URLs or response bodies; cleanly fall back to deterministic local vectors.
      fallbackReason = "LM Studio embeddings unavailable; using local semantic fallback";
    }
  }

  // Deterministic local TF-IDF + n-gram fallback.
  const localVectors = computeLocalSemanticVectors(cards, LOCAL_EMBEDDING_DIMENSIONS);
  const entries: IndexedCardVector[] = cards.map((card) => ({
    cardId: card.id,
    vector: localVectors.get(card.id)!,
    contentHash: hashesByCardId.get(card.id)!,
    updatedAt: nowIso,
  }));

  persistEmbeddings(
    db,
    "local-semantic",
    LOCAL_EMBEDDING_MODEL,
    LOCAL_EMBEDDING_DIMENSIONS,
    entries,
    true,
  );

  return {
    cards,
    vectorsByCardId: localVectors,
    indexedCards: entries.length,
    reusedCards: 0,
    status: {
      backend: "local-semantic",
      model: LOCAL_EMBEDDING_MODEL,
      dimensions: LOCAL_EMBEDDING_DIMENSIONS,
      indexedCards: entries.length,
      totalCards: cards.length,
      lmstudioConfigured,
      fallbackReason,
      updatedAt: nowIso,
    },
  };
}

/** Triggers explicit embedding reindexing via LM Studio (if reachable) or local semantic fallback. */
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
    lmstudioConfigured: outcome.status.lmstudioConfigured,
    fallbackReason: outcome.status.fallbackReason,
    updatedAt: outcome.status.updatedAt ?? (options.now ?? (() => new Date()))().toISOString(),
  };
}

interface LayoutNodeInput {
  id: number;
  clusterIndex: number;
}

/**
 * Deterministic radial-cluster + spring-embedder layout returning normalized coordinates in [0.08, 0.92].
 * Uses zero randomness so snapshots, SSR, and visual tests remain rock-steady.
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
  const anchors: Array<{ x: number; y: number }> = [];
  if (effectiveClusters === 1) {
    anchors.push({ x: 0, y: 0 });
  } else {
    const clusterRadius = 1.15;
    for (let c = 0; c < effectiveClusters; c += 1) {
      const angle = (2 * Math.PI * c) / effectiveClusters - Math.PI / 2;
      anchors.push({
        x: Math.cos(angle) * clusterRadius,
        y: Math.sin(angle) * clusterRadius,
      });
    }
  }

  // Group nodes by cluster so initial placement forms clean rings around each domain centroid.
  const clusterMembers = new Map<number, number[]>();
  for (let i = 0; i < n; i += 1) {
    const cluster = nodes[i]!.clusterIndex;
    const list = clusterMembers.get(cluster) ?? [];
    list.push(i);
    clusterMembers.set(cluster, list);
  }

  const posX = new Float64Array(n);
  const posY = new Float64Array(n);
  const indexById = new Map<number, number>();

  for (let i = 0; i < n; i += 1) {
    indexById.set(nodes[i]!.id, i);
  }

  for (const [cluster, memberIndices] of clusterMembers.entries()) {
    const anchor = anchors[cluster % anchors.length] ?? { x: 0, y: 0 };
    const count = memberIndices.length;
    const ringRadius = count === 1 ? 0 : Math.min(0.62, 0.28 + Math.sqrt(count) * 0.14);
    for (let k = 0; k < count; k += 1) {
      const idx = memberIndices[k]!;
      const angle = (2 * Math.PI * k) / Math.max(1, count) + cluster * 0.65;
      posX[idx] = anchor.x + Math.cos(angle) * ringRadius;
      posY[idx] = anchor.y + Math.sin(angle) * ringRadius;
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
  const iterations = Math.min(85, Math.max(40, n * 3));
  const repulsionK = 0.24;

  for (let iter = 0; iter < iterations; iter += 1) {
    dispX.fill(0);
    dispY.fill(0);

    // Pairwise repulsion prevents node overlap.
    for (let i = 0; i < n; i += 1) {
      for (let j = i + 1; j < n; j += 1) {
        let dx = posX[i]! - posX[j]!;
        let dy = posY[i]! - posY[j]!;
        let distSq = dx * dx + dy * dy;
        if (distSq < 1e-6) {
          dx = ((i + 1) % 3 - 1) * 0.01 + 0.005;
          dy = ((j + 1) % 3 - 1) * 0.01 - 0.005;
          distSq = dx * dx + dy * dy;
        }
        const dist = Math.sqrt(distSq);
        const force = (repulsionK * repulsionK) / Math.max(0.08, distSq);
        const fx = (dx / dist) * force;
        const fy = (dy / dist) * force;
        dispX[i]! += fx;
        dispY[i]! += fy;
        dispX[j]! -= fx;
        dispY[j]! -= fy;
      }
    }

    // Semantic spring attraction along edges.
    for (const edge of edgePairs) {
      const dx = posX[edge.b]! - posX[edge.a]!;
      const dy = posY[edge.b]! - posY[edge.a]!;
      const dist = Math.sqrt(dx * dx + dy * dy) || 0.001;
      const targetDist = edge.crossDomain ? 0.95 : 0.48;
      const spring = (dist - targetDist) * (edge.crossDomain ? 0.18 : 0.35) * (0.5 + edge.weight);
      const fx = (dx / dist) * spring;
      const fy = (dy / dist) * spring;
      dispX[edge.a]! += fx;
      dispY[edge.a]! += fy;
      dispX[edge.b]! -= fx;
      dispY[edge.b]! -= fy;
    }

    // Gentle gravity toward each node's domain anchor preserves domain legibility.
    for (let i = 0; i < n; i += 1) {
      const anchor = anchors[nodes[i]!.clusterIndex % anchors.length] ?? { x: 0, y: 0 };
      dispX[i]! += (anchor.x - posX[i]!) * 0.14;
      dispY[i]! += (anchor.y - posY[i]!) * 0.14;
    }

    const temp = 0.22 * (1 - iter / iterations) + 0.015;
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

  const spanX = Math.max(1e-4, maxX - minX);
  const spanY = Math.max(1e-4, maxY - minY);

  for (let i = 0; i < n; i += 1) {
    const nx = 0.1 + ((posX[i]! - minX) / spanX) * 0.8;
    const ny = 0.12 + ((posY[i]! - minY) / spanY) * 0.76;
    coords.set(nodes[i]!.id, {
      x: roundNum(nx, 4),
      y: roundNum(ny, 4),
    });
  }

  return coords;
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
    outcome.status.backend === "lmstudio"
      ? DEFAULT_LMSTUDIO_MIN_SIMILARITY
      : DEFAULT_LOCAL_MIN_SIMILARITY;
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

  // Optional domain filter.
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

  // Compute all pairwise cosine similarities above minSimilarity.
  const candidateEdges: GraphEdgeDTO[] = [];
  for (let i = 0; i < scopedCards.length; i += 1) {
    const cardA = scopedCards[i]!;
    const vecA = outcome.vectorsByCardId.get(cardA.id);
    if (!vecA) continue;

    for (let j = i + 1; j < scopedCards.length; j += 1) {
      const cardB = scopedCards[j]!;
      const vecB = outcome.vectorsByCardId.get(cardB.id);
      if (!vecB) continue;

      const sim = cosineSimilarity(vecA, vecB);
      if (sim >= minSimilarity) {
        const source = Math.min(cardA.id, cardB.id);
        const target = Math.max(cardA.id, cardB.id);
        candidateEdges.push({
          id: `${source}-${target}`,
          source,
          target,
          similarity: roundNum(sim, 4),
          crossDomain: cardA.domain_id !== cardB.domain_id,
        });
      }
    }
  }

  candidateEdges.sort(
    (a, b) =>
      b.similarity - a.similarity || a.source - b.source || a.target - b.target,
  );
  const edges = candidateEdges.slice(0, edgeLimit);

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

  // Re-index clusters present in the visible subgraph so single-domain views center neatly.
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
