import type { Database } from "bun:sqlite";
import { Hono, type Context } from "hono";
import {
  DIAGRAM_TYPES,
  ValidationError,
  invalidateCardEmbedding,
  isValidDiagramType,
  normalizeTags,
  parseTagsJson,
  slugify,
  upsertDeck,
  type CardWithDomainRow,
  type CurationRunRow,
  type DiagramType,
  type ReviewLogRow,
} from "../db.ts";
import {
  getConceptGraph,
  getRelatedCards,
  reindexCardEmbeddings,
} from "../embeddings.ts";
import {
  MASTERED_STABILITY_DAYS,
  isValidCardState,
  isValidRating,
  previewIntervals,
  scheduleCard,
  type CardState,
  type FsrsCard,
  type IntervalPreviews,
  type Rating,
} from "../fsrs.ts";

export interface DomainDTO {
  id: number;
  slug: string;
  name: string;
  description: string;
  color: string;
  icon: string;
  createdAt: string;
  totalCards: number;
  dueCards: number;
  masteredCards: number;
}

export interface CardDTO {
  id: number;
  domainId: number;
  domainSlug: string;
  domainName: string;
  domainColor: string;
  domainIcon: string;
  term: string;
  termSlug: string;
  shortDefinition: string;
  paraphraseTrigger: string;
  example: string;
  diagramType: DiagramType;
  diagramContent: string;
  sourceSignal: string;
  tags: string[];
  state: CardState;
  dueAt: string;
  stability: number;
  difficulty: number;
  elapsedDays: number;
  scheduledDays: number;
  reps: number;
  lapses: number;
  lastReviewAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CardWithPreviewsDTO extends CardDTO {
  intervalPreviews: IntervalPreviews;
}

export interface ReviewLogDTO {
  id: number;
  cardId: number;
  rating: Rating;
  stateBefore: CardState;
  stateAfter: CardState;
  stabilityBefore: number;
  stabilityAfter: number;
  difficultyBefore: number;
  difficultyAfter: number;
  scheduledDays: number;
  reviewedAt: string;
}

export interface DailyStatsDTO {
  dueNow: number;
  dueToday: number;
  reviewedToday: number;
  currentStreakDays: number;
}

export interface VokaRoutesOptions {
  now?: () => Date;
  env?: Record<string, string | undefined>;
  embeddingFetch?: typeof fetch;
  lmstudioTimeoutMs?: number;
}

const CARD_WITH_DOMAIN_SELECT = `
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
    c.diagram_type,
    c.diagram_content,
    c.source_signal,
    c.tags_json,
    c.state,
    c.due_at,
    c.stability,
    c.difficulty,
    c.elapsed_days,
    c.scheduled_days,
    c.reps,
    c.lapses,
    c.last_review_at,
    c.created_at,
    c.updated_at
  FROM cards c
  JOIN domains d ON d.id = c.domain_id
`;

function toCardDto(row: CardWithDomainRow): CardDTO {
  return {
    id: row.id,
    domainId: row.domain_id,
    domainSlug: row.domain_slug,
    domainName: row.domain_name,
    domainColor: row.domain_color,
    domainIcon: row.domain_icon,
    term: row.term,
    termSlug: row.term_slug,
    shortDefinition: row.short_definition,
    paraphraseTrigger: row.paraphrase_trigger,
    example: row.example,
    diagramType: row.diagram_type,
    diagramContent: row.diagram_content,
    sourceSignal: row.source_signal,
    tags: parseTagsJson(row.tags_json),
    state: row.state,
    dueAt: row.due_at,
    stability: row.stability,
    difficulty: row.difficulty,
    elapsedDays: row.elapsed_days,
    scheduledDays: row.scheduled_days,
    reps: row.reps,
    lapses: row.lapses,
    lastReviewAt: row.last_review_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toFsrsCard(row: CardWithDomainRow): FsrsCard {
  return {
    state: row.state,
    due_at: row.due_at,
    stability: row.stability,
    difficulty: row.difficulty,
    elapsed_days: row.elapsed_days,
    scheduled_days: row.scheduled_days,
    reps: row.reps,
    lapses: row.lapses,
    last_review_at: row.last_review_at,
  };
}

function toCardWithPreviews(row: CardWithDomainRow, now: Date): CardWithPreviewsDTO {
  return {
    ...toCardDto(row),
    intervalPreviews: previewIntervals(toFsrsCard(row), now),
  };
}

function toReviewLogDto(row: ReviewLogRow): ReviewLogDTO {
  return {
    id: row.id,
    cardId: row.card_id,
    rating: row.rating,
    stateBefore: row.state_before,
    stateAfter: row.state_after,
    stabilityBefore: row.stability_before,
    stabilityAfter: row.stability_after,
    difficultyBefore: row.difficulty_before,
    difficultyAfter: row.difficulty_after,
    scheduledDays: row.scheduled_days,
    reviewedAt: row.reviewed_at,
  };
}

function parsePositiveInt(raw: string | undefined, name: string): number {
  if (!raw || !/^\d+$/.test(raw)) {
    throw new ValidationError(`${name} must be a positive integer`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new ValidationError(`${name} must be a positive integer`);
  }
  return value;
}

function parseOptionalInt(
  raw: string | undefined,
  name: string,
  defaultValue: number,
  min: number,
  max: number,
): number {
  if (raw === undefined || raw === "") {
    return defaultValue;
  }
  if (!/^-?\d+$/.test(raw)) {
    throw new ValidationError(`${name} must be an integer`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min) {
    throw new ValidationError(`${name} must be at least ${min}`);
  }
  return Math.min(value, max);
}

function parseOptionalFloat(
  raw: string | undefined,
  name: string,
  min: number,
  max: number,
): number | undefined {
  if (raw === undefined || raw === "") {
    return undefined;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new ValidationError(`${name} must be a number between ${min} and ${max}`);
  }
  return value;
}

async function parseJsonObject(c: Context): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    throw new ValidationError("Request body must be valid JSON");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ValidationError("Request body must be a JSON object");
  }
  return body as Record<string, unknown>;
}

function escapeLike(input: string): string {
  return input.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function toUtcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function addUtcDays(date: Date, deltaDays: number): Date {
  const copy = new Date(date.getTime());
  copy.setUTCDate(copy.getUTCDate() + deltaDays);
  return copy;
}

function startOfUtcDayIso(date: Date): string {
  return `${toUtcDay(date)}T00:00:00.000Z`;
}

function endOfUtcDayIso(date: Date): string {
  return `${toUtcDay(date)}T23:59:59.999Z`;
}

function isUniqueConstraintError(err: unknown): boolean {
  return err instanceof Error && /UNIQUE constraint failed/i.test(err.message);
}

function computeStreakDays(db: Database, now: Date): number {
  const rows = db
    .query<{ day: string }, []>(
      "SELECT DISTINCT substr(reviewed_at, 1, 10) AS day FROM review_logs ORDER BY day DESC",
    )
    .all();

  if (rows.length === 0) return 0;

  const reviewedDays = new Set(rows.map((r) => r.day));
  const today = toUtcDay(now);
  const yesterday = toUtcDay(addUtcDays(now, -1));

  let cursorDate: Date;
  if (reviewedDays.has(today)) {
    cursorDate = new Date(`${today}T00:00:00.000Z`);
  } else if (reviewedDays.has(yesterday)) {
    cursorDate = new Date(`${yesterday}T00:00:00.000Z`);
  } else {
    return 0;
  }

  let streak = 0;
  while (reviewedDays.has(toUtcDay(cursorDate))) {
    streak += 1;
    cursorDate = addUtcDays(cursorDate, -1);
  }
  return streak;
}

function computeDailyStats(db: Database, now: Date): DailyStatsDTO {
  const nowIso = now.toISOString();
  const startOfToday = startOfUtcDayIso(now);
  const endOfToday = endOfUtcDayIso(now);

  const dueRow = db
    .query<{ due_now: number; due_today: number }, [string, string]>(`
      SELECT
        COALESCE(SUM(CASE WHEN state = 'new' OR due_at <= ? THEN 1 ELSE 0 END), 0) AS due_now,
        COALESCE(SUM(CASE WHEN state = 'new' OR due_at <= ? THEN 1 ELSE 0 END), 0) AS due_today
      FROM cards
    `)
    .get(nowIso, endOfToday);

  const reviewedRow = db
    .query<{ count: number }, [string, string]>(
      "SELECT COUNT(*) AS count FROM review_logs WHERE reviewed_at >= ? AND reviewed_at <= ?",
    )
    .get(startOfToday, endOfToday);

  return {
    dueNow: dueRow?.due_now ?? 0,
    dueToday: dueRow?.due_today ?? 0,
    reviewedToday: reviewedRow?.count ?? 0,
    currentStreakDays: computeStreakDays(db, now),
  };
}

function readOptionalString(
  obj: Record<string, unknown>,
  keys: string[],
  fieldLabel: string,
  preserveWhitespace = false,
): string | undefined {
  for (const key of keys) {
    if (key in obj && obj[key] !== undefined) {
      const val = obj[key];
      if (typeof val !== "string") {
        throw new ValidationError(`${fieldLabel} must be a string`);
      }
      return preserveWhitespace ? val : val.trim();
    }
  }
  return undefined;
}

function resolveDomainId(db: Database, body: Record<string, unknown>): number | null {
  const hasDomainId = "domainId" in body || "domain_id" in body;
  if (hasDomainId) {
    const rawId = "domainId" in body ? body.domainId : body.domain_id;
    if (rawId !== undefined) {
      if (typeof rawId !== "number" || !Number.isSafeInteger(rawId) || rawId <= 0) {
        throw new ValidationError("domainId must be a positive integer");
      }
      const found = db.query<{ id: number }, [number]>("SELECT id FROM domains WHERE id = ?").get(rawId);
      if (!found) {
        throw new ValidationError(`Domain with id ${rawId} not found`);
      }
      return found.id;
    }
  }

  const rawSlug = readOptionalString(body, ["domainSlug", "domain_slug", "domain"], "domainSlug");
  if (rawSlug !== undefined) {
    const slug = slugify(rawSlug);
    const found = db.query<{ id: number }, [string]>("SELECT id FROM domains WHERE slug = ?").get(slug);
    if (!found) {
      throw new ValidationError(`Domain "${rawSlug}" not found`);
    }
    return found.id;
  }

  return null;
}

function getCardById(db: Database, id: number): CardWithDomainRow | null {
  return db
    .query<CardWithDomainRow, [number]>(`${CARD_WITH_DOMAIN_SELECT} WHERE c.id = ?`)
    .get(id);
}

/** Creates the Hono sub-app serving all Voka REST API endpoints under `/api`. */
export function createVocaRoutes(db: Database, options: VokaRoutesOptions = {}): Hono {
  const app = new Hono();
  const getNow = options.now ?? (() => new Date());
  const embeddingOptions = {
    env: options.env ?? process.env,
    now: getNow,
    ...(options.embeddingFetch ? { fetchFn: options.embeddingFetch } : {}),
    ...(options.lmstudioTimeoutMs !== undefined ? { lmstudioTimeoutMs: options.lmstudioTimeoutMs } : {}),
  };

  const checkSameOriginRead = (c: Context): Response | null => {
    const secFetchSite = c.req.header("sec-fetch-site")?.trim().toLowerCase();
    if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
      return c.json({ error: "Cross-origin request forbidden" }, 403);
    }
    const origin = c.req.header("origin");
    if (origin) {
      const expectedOrigin = new URL(c.req.url).origin;
      if (origin !== expectedOrigin) {
        return c.json({ error: "Cross-origin request forbidden" }, 403);
      }
    }
    return null;
  };

  // Same-origin and JSON Content-Type guard scoped strictly to Voka mutating routes
  // (never intercepts Pelen routes such as binary uploads to /api/chat/attachments).
  const guardVocaMutation = async (c: Context, next: () => Promise<void>) => {
    const method = c.req.method.toUpperCase();
    const originErr = checkSameOriginRead(c);
    if (originErr) return originErr;
    if (method !== "DELETE") {
      const contentType = c.req.header("content-type")?.toLowerCase() ?? "";
      if (!contentType.includes("application/json")) {
        return c.json({ error: "Content-Type must be application/json" }, 415);
      }
    }
    await next();
  };

  app.onError((err, c) => {
    if (err instanceof ValidationError) {
      return c.json({ error: err.message }, 400);
    }
    if (isUniqueConstraintError(err)) {
      return c.json({ error: "A card with this term already exists in this domain" }, 409);
    }
    console.error("[voka:api]", err instanceof Error ? err.name : "unknown");
    return c.json({ error: "Internal server error" }, 500);
  });

  // GET /api/domains
  app.get("/domains", (c) => {
    const nowIso = getNow().toISOString();
    const rows = db
      .query<
        {
          id: number;
          slug: string;
          name: string;
          description: string;
          color: string;
          icon: string;
          created_at: string;
          total_cards: number;
          due_cards: number;
          mastered_cards: number;
        },
        [string, number]
      >(`
        SELECT
          d.id,
          d.slug,
          d.name,
          d.description,
          d.color,
          d.icon,
          d.created_at,
          COUNT(c.id) AS total_cards,
          COALESCE(SUM(CASE WHEN c.id IS NOT NULL AND (c.state = 'new' OR c.due_at <= ?) THEN 1 ELSE 0 END), 0) AS due_cards,
          COALESCE(SUM(CASE WHEN c.state = 'review' AND c.stability >= ? THEN 1 ELSE 0 END), 0) AS mastered_cards
        FROM domains d
        LEFT JOIN cards c ON c.domain_id = d.id
        GROUP BY d.id
        ORDER BY d.name COLLATE NOCASE ASC, d.id ASC
      `)
      .all(nowIso, MASTERED_STABILITY_DAYS);

    const domains: DomainDTO[] = rows.map((row) => ({
      id: row.id,
      slug: row.slug,
      name: row.name,
      description: row.description,
      color: row.color,
      icon: row.icon,
      createdAt: row.created_at,
      totalCards: row.total_cards,
      dueCards: row.due_cards,
      masteredCards: row.mastered_cards,
    }));

    return c.json({ domains });
  });

  // GET /api/cards?domain=&q=&state=&limit=&offset=
  app.get("/cards", (c) => {
    const domain = c.req.query("domain")?.trim();
    const q = c.req.query("q")?.trim();
    const state = c.req.query("state")?.trim();
    const limit = parseOptionalInt(c.req.query("limit"), "limit", 50, 1, 200);
    const offset = parseOptionalInt(c.req.query("offset"), "offset", 0, 0, 1_000_000);

    if (state && !isValidCardState(state)) {
      throw new ValidationError("state must be one of new, learning, review, relearning");
    }

    const where: string[] = [];
    const params: (string | number)[] = [];

    if (domain) {
      if (/^\d+$/.test(domain)) {
        where.push("d.id = ?");
        params.push(Number(domain));
      } else {
        where.push("d.slug = ?");
        params.push(slugify(domain));
      }
    }

    if (state) {
      where.push("c.state = ?");
      params.push(state);
    }

    if (q) {
      const pattern = `%${escapeLike(q)}%`;
      where.push(`(
        c.term LIKE ? ESCAPE '\\'
        OR c.short_definition LIKE ? ESCAPE '\\'
        OR c.paraphrase_trigger LIKE ? ESCAPE '\\'
        OR c.example LIKE ? ESCAPE '\\'
        OR c.tags_json LIKE ? ESCAPE '\\'
        OR c.source_signal LIKE ? ESCAPE '\\'
      )`);
      params.push(pattern, pattern, pattern, pattern, pattern, pattern);
    }

    const whereClause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";

    const totalRow = db
      .query<{ total: number }, (string | number)[]>(`
        SELECT COUNT(*) AS total
        FROM cards c
        JOIN domains d ON d.id = c.domain_id
        ${whereClause}
      `)
      .get(...params);

    const rows = db
      .query<CardWithDomainRow, (string | number)[]>(`
        ${CARD_WITH_DOMAIN_SELECT}
        ${whereClause}
        ORDER BY c.term COLLATE NOCASE ASC, c.id ASC
        LIMIT ? OFFSET ?
      `)
      .all(...params, limit, offset);

    return c.json({
      cards: rows.map(toCardDto),
      total: totalRow?.total ?? 0,
      limit,
      offset,
    });
  });

  // GET /api/cards/:id/related?limit=5&minSimilarity=
  app.get("/cards/:id/related", async (c) => {
    const originErr = checkSameOriginRead(c);
    if (originErr) return originErr;

    const id = parsePositiveInt(c.req.param("id"), "id");
    const limit = parseOptionalInt(c.req.query("limit"), "limit", 5, 1, 20);
    const minSimilarity = parseOptionalFloat(c.req.query("minSimilarity"), "minSimilarity", 0, 1);

    const existing = getCardById(db, id);
    if (!existing) {
      return c.json({ error: "Card not found" }, 404);
    }

    const result = await getRelatedCards(
      db,
      id,
      { limit, ...(minSimilarity !== undefined ? { minSimilarity } : {}) },
      embeddingOptions,
    );
    if (!result) {
      return c.json({ error: "Card not found" }, 404);
    }
    c.header("cache-control", "no-store");
    return c.json(result);
  });

  // GET /api/cards/:id
  app.get("/cards/:id", (c) => {
    const id = parsePositiveInt(c.req.param("id"), "id");
    const row = getCardById(db, id);
    if (!row) {
      return c.json({ error: "Card not found" }, 404);
    }
    return c.json({ card: toCardWithPreviews(row, getNow()) });
  });

  // POST /api/cards
  app.post("/cards", guardVocaMutation, async (c) => {
    const body = await parseJsonObject(c);
    const domainId = resolveDomainId(db, body);
    if (domainId === null) {
      throw new ValidationError("domainId or domainSlug is required");
    }

    const term = readOptionalString(body, ["term"], "term");
    if (!term) {
      throw new ValidationError("term is required");
    }
    const rawTermSlug = readOptionalString(body, ["termSlug", "term_slug"], "termSlug") || term;
    const termSlug = slugify(rawTermSlug);
    if (!termSlug) {
      throw new ValidationError("termSlug could not be derived from term");
    }

    const shortDefinition = readOptionalString(
      body,
      ["shortDefinition", "short_definition"],
      "shortDefinition",
    );
    if (!shortDefinition) {
      throw new ValidationError("shortDefinition is required");
    }

    const diagramTypeRaw =
      readOptionalString(body, ["diagramType", "diagram_type"], "diagramType") || "none";
    if (!isValidDiagramType(diagramTypeRaw)) {
      throw new ValidationError(`diagramType must be one of ${DIAGRAM_TYPES.join(", ")}`);
    }

    const paraphraseTrigger =
      readOptionalString(body, ["paraphraseTrigger", "paraphrase_trigger"], "paraphraseTrigger") ?? "";
    const example = readOptionalString(body, ["example"], "example") ?? "";
    const diagramContent =
      readOptionalString(
        body,
        ["diagramContent", "diagram_content"],
        "diagramContent",
        diagramTypeRaw === "ascii",
      ) ?? "";
    const sourceSignal =
      readOptionalString(body, ["sourceSignal", "source_signal"], "sourceSignal") ?? "";
    const tags = normalizeTags(body.tags, body.tags_json);

    const now = getNow();
    const nowIso = now.toISOString();

    const insertRes = db
      .prepare<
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
      `)
      .run(
        domainId,
        term,
        termSlug,
        shortDefinition,
        paraphraseTrigger,
        example,
        diagramTypeRaw,
        diagramContent,
        sourceSignal,
        JSON.stringify(tags),
        nowIso,
        nowIso,
        nowIso,
      );

    const created = getCardById(db, Number(insertRes.lastInsertRowid));
    if (!created) {
      return c.json({ error: "Failed to load created card" }, 500);
    }
    return c.json({ card: toCardWithPreviews(created, now) }, 201);
  });

  // PATCH /api/cards/:id
  app.patch("/cards/:id", guardVocaMutation, async (c) => {
    const id = parsePositiveInt(c.req.param("id"), "id");
    const existing = getCardById(db, id);
    if (!existing) {
      return c.json({ error: "Card not found" }, 404);
    }

    const body = await parseJsonObject(c);
    const resolvedDomainId = resolveDomainId(db, body);
    const domainId = resolvedDomainId ?? existing.domain_id;

    const termInput = readOptionalString(body, ["term"], "term");
    if (termInput !== undefined && !termInput) {
      throw new ValidationError("term cannot be empty");
    }
    const term = termInput ?? existing.term;

    const termSlugInput = readOptionalString(body, ["termSlug", "term_slug"], "termSlug");
    let termSlug = existing.term_slug;
    if (termSlugInput !== undefined) {
      const derived = slugify(termSlugInput);
      if (!derived) throw new ValidationError("termSlug cannot be empty");
      termSlug = derived;
    } else if (
      termInput !== undefined &&
      termInput !== existing.term &&
      existing.term_slug === slugify(existing.term)
    ) {
      const derived = slugify(termInput);
      if (!derived) throw new ValidationError("termSlug could not be derived from term");
      termSlug = derived;
    }

    const shortDefInput = readOptionalString(
      body,
      ["shortDefinition", "short_definition"],
      "shortDefinition",
    );
    if (shortDefInput !== undefined && !shortDefInput) {
      throw new ValidationError("shortDefinition cannot be empty");
    }
    const shortDefinition = shortDefInput ?? existing.short_definition;

    const diagramTypeInput = readOptionalString(body, ["diagramType", "diagram_type"], "diagramType");
    let diagramType: DiagramType = existing.diagram_type;
    if (diagramTypeInput !== undefined) {
      if (!isValidDiagramType(diagramTypeInput)) {
        throw new ValidationError(`diagramType must be one of ${DIAGRAM_TYPES.join(", ")}`);
      }
      diagramType = diagramTypeInput;
    }

    const paraphraseTrigger =
      readOptionalString(body, ["paraphraseTrigger", "paraphrase_trigger"], "paraphraseTrigger") ??
      existing.paraphrase_trigger;
    const example = readOptionalString(body, ["example"], "example") ?? existing.example;
    const diagramContent =
      readOptionalString(
        body,
        ["diagramContent", "diagram_content"],
        "diagramContent",
        diagramType === "ascii",
      ) ?? existing.diagram_content;
    const sourceSignal =
      readOptionalString(body, ["sourceSignal", "source_signal"], "sourceSignal") ??
      existing.source_signal;

    const tagsJson =
      "tags" in body || "tags_json" in body
        ? JSON.stringify(normalizeTags(body.tags, body.tags_json))
        : existing.tags_json;

    const now = getNow();
    const nowIso = now.toISOString();

    db.prepare<
      unknown,
      [number, string, string, string, string, string, DiagramType, string, string, string, string, number]
    >(`
      UPDATE cards
      SET domain_id = ?,
          term = ?,
          term_slug = ?,
          short_definition = ?,
          paraphrase_trigger = ?,
          example = ?,
          diagram_type = ?,
          diagram_content = ?,
          source_signal = ?,
          tags_json = ?,
          updated_at = ?
      WHERE id = ?
    `).run(
      domainId,
      term,
      termSlug,
      shortDefinition,
      paraphraseTrigger,
      example,
      diagramType,
      diagramContent,
      sourceSignal,
      tagsJson,
      nowIso,
      id,
    );

    invalidateCardEmbedding(db, id);

    const updated = getCardById(db, id);
    if (!updated) {
      return c.json({ error: "Card not found" }, 404);
    }
    return c.json({ card: toCardWithPreviews(updated, now) });
  });

  // DELETE /api/cards/:id
  app.delete("/cards/:id", guardVocaMutation, (c) => {
    const id = parsePositiveInt(c.req.param("id"), "id");
    const result = db.prepare<unknown, [number]>("DELETE FROM cards WHERE id = ?").run(id);
    if (result.changes === 0) {
      return c.json({ error: "Card not found" }, 404);
    }
    return c.json({ deleted: true, id });
  });

  // GET /api/review/due?domain=&limit=20
  app.get("/review/due", (c) => {
    const domain = c.req.query("domain")?.trim();
    const limit = parseOptionalInt(c.req.query("limit"), "limit", 20, 1, 100);
    const now = getNow();
    const nowIso = now.toISOString();

    const where: string[] = ["(c.state = 'new' OR c.due_at <= ?)"];
    const params: (string | number)[] = [nowIso];

    if (domain) {
      if (/^\d+$/.test(domain)) {
        where.push("d.id = ?");
        params.push(Number(domain));
      } else {
        where.push("d.slug = ?");
        params.push(slugify(domain));
      }
    }

    const whereClause = `WHERE ${where.join(" AND ")}`;

    const countsRow = db
      .query<{ total_due: number; overdue: number; learning: number; new_cards: number }, (string | number)[]>(`
        SELECT
          COUNT(*) AS total_due,
          COALESCE(SUM(CASE WHEN c.state = 'review' AND c.due_at <= ? THEN 1 ELSE 0 END), 0) AS overdue,
          COALESCE(SUM(CASE WHEN c.state IN ('learning', 'relearning') AND c.due_at <= ? THEN 1 ELSE 0 END), 0) AS learning,
          COALESCE(SUM(CASE WHEN c.state = 'new' THEN 1 ELSE 0 END), 0) AS new_cards
        FROM cards c
        JOIN domains d ON d.id = c.domain_id
        ${whereClause}
      `)
      .get(nowIso, nowIso, ...params);

    const rows = db
      .query<CardWithDomainRow, (string | number)[]>(`
        ${CARD_WITH_DOMAIN_SELECT}
        ${whereClause}
        ORDER BY
          CASE
            WHEN c.state = 'review' THEN 0
            WHEN c.state IN ('learning', 'relearning') THEN 1
            ELSE 2
          END ASC,
          c.due_at ASC,
          c.id ASC
        LIMIT ?
      `)
      .all(...params, limit);

    return c.json({
      cards: rows.map((row) => toCardWithPreviews(row, now)),
      totalDue: countsRow?.total_due ?? 0,
      counts: {
        overdue: countsRow?.overdue ?? 0,
        learning: countsRow?.learning ?? 0,
        newCards: countsRow?.new_cards ?? 0,
      },
    });
  });

  // POST /api/review/answer
  app.post("/review/answer", guardVocaMutation, async (c) => {
    const body = await parseJsonObject(c);
    const cardId = body.cardId;
    const rating = body.rating;

    if (typeof cardId !== "number" || !Number.isSafeInteger(cardId) || cardId <= 0) {
      throw new ValidationError("cardId must be a positive integer");
    }
    if (!isValidRating(rating)) {
      throw new ValidationError("rating must be 1 (Again), 2 (Hard), 3 (Good), or 4 (Easy)");
    }

    const now = getNow();
    const nowIso = now.toISOString();

    const applyReview = db.transaction(() => {
      const existing = getCardById(db, cardId);
      if (!existing) {
        return null;
      }

      const scheduled = scheduleCard(toFsrsCard(existing), rating, now);
      const next = scheduled.card;

      db.prepare<
        unknown,
        [CardState, string, number, number, number, number, number, number, string | null, string, number]
      >(`
        UPDATE cards
        SET state = ?,
            due_at = ?,
            stability = ?,
            difficulty = ?,
            elapsed_days = ?,
            scheduled_days = ?,
            reps = ?,
            lapses = ?,
            last_review_at = ?,
            updated_at = ?
        WHERE id = ?
      `).run(
        next.state,
        next.due_at,
        next.stability,
        next.difficulty,
        next.elapsed_days,
        next.scheduled_days,
        next.reps,
        next.lapses,
        next.last_review_at,
        nowIso,
        cardId,
      );

      const logInsert = db
        .prepare<
          unknown,
          [number, Rating, CardState, CardState, number, number, number, number, number, string]
        >(`
          INSERT INTO review_logs (
            card_id, rating, state_before, state_after,
            stability_before, stability_after,
            difficulty_before, difficulty_after,
            scheduled_days, reviewed_at
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          cardId,
          rating,
          existing.state,
          next.state,
          existing.stability,
          next.stability,
          existing.difficulty,
          next.difficulty,
          next.scheduled_days,
          nowIso,
        );

      const updatedRow = getCardById(db, cardId)!;
      const reviewLogRow = db
        .query<ReviewLogRow, [number]>("SELECT * FROM review_logs WHERE id = ?")
        .get(Number(logInsert.lastInsertRowid))!;

      return { updatedRow, reviewLogRow };
    });

    const outcome = applyReview();
    if (!outcome) {
      return c.json({ error: "Card not found" }, 404);
    }

    const nextIntervals = previewIntervals(toFsrsCard(outcome.updatedRow), now);
    const dailyStats = computeDailyStats(db, now);

    return c.json({
      card: {
        ...toCardDto(outcome.updatedRow),
        intervalPreviews: nextIntervals,
      },
      reviewLog: toReviewLogDto(outcome.reviewLogRow),
      intervalPreviews: nextIntervals,
      dailyStats,
    });
  });

  // GET /api/stats
  app.get("/stats", (c) => {
    const now = getNow();
    const nowIso = now.toISOString();
    const dailyStats = computeDailyStats(db, now);

    const totalsRow = db
      .query<
        {
          total_cards: number;
          new_count: number;
          learning_count: number;
          review_count: number;
          relearning_count: number;
          mastered_count: number;
        },
        [number]
      >(`
        SELECT
          COUNT(*) AS total_cards,
          COALESCE(SUM(CASE WHEN state = 'new' THEN 1 ELSE 0 END), 0) AS new_count,
          COALESCE(SUM(CASE WHEN state = 'learning' THEN 1 ELSE 0 END), 0) AS learning_count,
          COALESCE(SUM(CASE WHEN state = 'review' THEN 1 ELSE 0 END), 0) AS review_count,
          COALESCE(SUM(CASE WHEN state = 'relearning' THEN 1 ELSE 0 END), 0) AS relearning_count,
          COALESCE(SUM(CASE WHEN state = 'review' AND stability >= ? THEN 1 ELSE 0 END), 0) AS mastered_count
        FROM cards
      `)
      .get(MASTERED_STABILITY_DAYS);

    const domainRows = db
      .query<
        {
          id: number;
          slug: string;
          name: string;
          color: string;
          icon: string;
          total_cards: number;
          new_cards: number;
          learning_cards: number;
          review_cards: number;
          mastered_cards: number;
          due_cards: number;
        },
        [number, string]
      >(`
        SELECT
          d.id,
          d.slug,
          d.name,
          d.color,
          d.icon,
          COUNT(c.id) AS total_cards,
          COALESCE(SUM(CASE WHEN c.state = 'new' THEN 1 ELSE 0 END), 0) AS new_cards,
          COALESCE(SUM(CASE WHEN c.state IN ('learning', 'relearning') THEN 1 ELSE 0 END), 0) AS learning_cards,
          COALESCE(SUM(CASE WHEN c.state = 'review' THEN 1 ELSE 0 END), 0) AS review_cards,
          COALESCE(SUM(CASE WHEN c.state = 'review' AND c.stability >= ? THEN 1 ELSE 0 END), 0) AS mastered_cards,
          COALESCE(SUM(CASE WHEN c.id IS NOT NULL AND (c.state = 'new' OR c.due_at <= ?) THEN 1 ELSE 0 END), 0) AS due_cards
        FROM domains d
        LEFT JOIN cards c ON c.domain_id = d.id
        GROUP BY d.id
        ORDER BY d.name COLLATE NOCASE ASC, d.id ASC
      `)
      .all(MASTERED_STABILITY_DAYS, nowIso);

    const domainMastery = domainRows.map((row) => ({
      id: row.id,
      slug: row.slug,
      name: row.name,
      color: row.color,
      icon: row.icon,
      totalCards: row.total_cards,
      newCards: row.new_cards,
      learningCards: row.learning_cards,
      reviewCards: row.review_cards,
      masteredCards: row.mastered_cards,
      dueCards: row.due_cards,
      masteryPercent: row.total_cards > 0 ? Math.round((row.mastered_cards / row.total_cards) * 100) : 0,
    }));

    const startIso = startOfUtcDayIso(addUtcDays(now, -13));
    const endIso = endOfUtcDayIso(now);

    const historyRows = db
      .query<
        {
          day: string;
          reviews: number;
          again: number;
          hard: number;
          good: number;
          easy: number;
        },
        [string, string]
      >(`
        SELECT
          substr(reviewed_at, 1, 10) AS day,
          COUNT(*) AS reviews,
          COALESCE(SUM(CASE WHEN rating = 1 THEN 1 ELSE 0 END), 0) AS again,
          COALESCE(SUM(CASE WHEN rating = 2 THEN 1 ELSE 0 END), 0) AS hard,
          COALESCE(SUM(CASE WHEN rating = 3 THEN 1 ELSE 0 END), 0) AS good,
          COALESCE(SUM(CASE WHEN rating = 4 THEN 1 ELSE 0 END), 0) AS easy
        FROM review_logs
        WHERE reviewed_at >= ? AND reviewed_at <= ?
        GROUP BY day
      `)
      .all(startIso, endIso);

    const historyByDay = new Map(historyRows.map((r) => [r.day, r]));
    const history14Days = Array.from({ length: 14 }, (_, idx) => {
      const date = toUtcDay(addUtcDays(now, idx - 13));
      const match = historyByDay.get(date);
      return {
        date,
        reviews: match?.reviews ?? 0,
        again: match?.again ?? 0,
        hard: match?.hard ?? 0,
        good: match?.good ?? 0,
        easy: match?.easy ?? 0,
      };
    });

    const curationRows = db
      .query<CurationRunRow, []>(
        "SELECT id, source, summary, cards_added, cards_updated, ran_at FROM curation_runs ORDER BY ran_at DESC, id DESC LIMIT 20",
      )
      .all();

    const recentCurationRuns = curationRows.map((row) => ({
      id: row.id,
      source: row.source,
      summary: row.summary,
      cardsAdded: row.cards_added,
      cardsUpdated: row.cards_updated,
      ranAt: row.ran_at,
    }));

    return c.json({
      totalCards: totalsRow?.total_cards ?? 0,
      dueNow: dailyStats.dueNow,
      dueToday: dailyStats.dueToday,
      reviewedToday: dailyStats.reviewedToday,
      currentStreakDays: dailyStats.currentStreakDays,
      stateBreakdown: {
        new: totalsRow?.new_count ?? 0,
        learning: totalsRow?.learning_count ?? 0,
        review: totalsRow?.review_count ?? 0,
        relearning: totalsRow?.relearning_count ?? 0,
        mastered: totalsRow?.mastered_count ?? 0,
      },
      domainMastery,
      history14Days,
      recentCurationRuns,
    });
  });

  // GET /api/graph?domain=&minSimilarity=&limit=
  app.get("/graph", async (c) => {
    const originErr = checkSameOriginRead(c);
    if (originErr) return originErr;

    const domain = c.req.query("domain")?.trim() || undefined;
    const minSimilarity = parseOptionalFloat(c.req.query("minSimilarity"), "minSimilarity", 0, 1);
    const limit = parseOptionalInt(c.req.query("limit"), "limit", 80, 1, 2000);

    const graph = await getConceptGraph(
      db,
      {
        ...(domain ? { domain } : {}),
        ...(minSimilarity !== undefined ? { minSimilarity } : {}),
        limit,
      },
      embeddingOptions,
    );
    c.header("cache-control", "no-store");
    return c.json(graph);
  });

  // POST /api/graph/reindex
  app.post("/graph/reindex", guardVocaMutation, async (c) => {
    let force = true;
    const rawBody = await c.req.text();
    if (rawBody.trim().length > 0) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        throw new ValidationError("Request body must be valid JSON");
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new ValidationError("Request body must be a JSON object");
      }
      const record = parsed as Record<string, unknown>;
      if (record.force !== undefined) {
        if (typeof record.force !== "boolean") {
          throw new ValidationError("force must be a boolean");
        }
        force = record.force;
      }
    }

    const result = await reindexCardEmbeddings(db, {
      ...embeddingOptions,
      force,
    });
    c.header("cache-control", "no-store");
    return c.json(result);
  });

  // POST /api/curate/upsert
  app.post("/curate/upsert", guardVocaMutation, async (c) => {
    const body = await parseJsonObject(c);
    const result = upsertDeck(db, body, {
      recordRun: true,
      source: typeof body.source === "string" && body.source.trim() ? body.source.trim() : "api",
      summary: typeof body.summary === "string" ? body.summary.trim() : "",
      now: getNow(),
    });
    return c.json(result);
  });

  return app;
}
