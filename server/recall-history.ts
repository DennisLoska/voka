import type { Database } from "bun:sqlite";
import { defineTool, type DefinedTool } from "@pelen/kit/ai";
import { slugify, type RecallAttemptRow } from "./db.ts";
import type { RecallDirection, RecallVerdict } from "./grader.ts";
import type { AppMode } from "./router.ts";

export interface RecallAttemptDTO {
  id: number;
  cardId: number;
  direction: RecallDirection;
  userInput: string;
  correct: boolean;
  verdict: RecallVerdict;
  feedback: string;
  matchedPoints: string[];
  missingPoints: string[];
  provider: string;
  model: string;
  mode: AppMode;
  createdAt: string;
}

export interface RecallHistorySummaryDTO {
  totalAttempts: number;
  correctCount: number;
  partialCount: number;
  incorrectCount: number;
  accuracyRate: number;
  recurringMissingPoints: string[];
  recentMatchedPoints: string[];
}

export interface CardRecallHistoryResponse {
  cardId: number;
  cardTerm: string;
  total: number;
  attempts: RecallAttemptDTO[];
  summary: RecallHistorySummaryDTO;
}

export interface RecordRecallAttemptInput {
  cardId: number;
  direction?: RecallDirection;
  userInput: string;
  correct: boolean;
  verdict: RecallVerdict;
  feedback: string;
  matchedPoints?: readonly string[];
  missingPoints?: readonly string[];
  provider?: string;
  model?: string;
  mode?: AppMode;
  createdAt?: string;
}

export interface GetCardRecallHistoryOptions {
  limit?: number;
  offset?: number;
}

export interface RecallHistoryToolInput {
  cardId?: number;
  term?: string;
  limit?: number;
}

export type RecallHistoryToolOutput =
  | ({
      found: true;
    } & CardRecallHistoryResponse)
  | {
      found: false;
      error: string;
      cardId?: number;
      term?: string;
      candidates?: string[];
    };

const DEFAULT_HISTORY_LIMIT = 20;
const MAX_HISTORY_LIMIT = 100;
const DEFAULT_TOOL_LIMIT = 10;
const MAX_TOOL_LIMIT = 50;
const MAX_SUMMARY_POINTS = 5;
const MAX_TOOL_ACTIVITY_TERM_CHARS = 60;
const MAX_TOOL_USER_INPUT_CHARS = 500;

function truncateToolUserInput(value: string): string {
  if (value.length <= MAX_TOOL_USER_INPUT_CHARS) return value;
  return `${value.slice(0, MAX_TOOL_USER_INPUT_CHARS - 3)}...`;
}

function parseStringArrayJson(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

function normalizePointsList(items: readonly string[] | undefined): string[] {
  if (!items || items.length === 0) return [];
  const out: string[] = [];
  for (const item of items) {
    if (typeof item !== "string") continue;
    const cleaned = item.trim();
    if (cleaned) out.push(cleaned);
  }
  return out;
}

function toRecallAttemptDto(row: RecallAttemptRow): RecallAttemptDTO {
  return {
    id: row.id,
    cardId: row.card_id,
    direction: row.direction === "paraphrase-first" ? "paraphrase-first" : "term-first",
    userInput: row.user_input,
    correct: row.correct === 1,
    verdict:
      row.verdict === "correct" || row.verdict === "partial" || row.verdict === "incorrect"
        ? row.verdict
        : row.correct === 1
          ? "correct"
          : "incorrect",
    feedback: row.feedback,
    matchedPoints: parseStringArrayJson(row.matched_points_json),
    missingPoints: parseStringArrayJson(row.missing_points_json),
    provider: row.provider,
    model: row.model,
    mode: row.mode === "live" ? "live" : "offline",
    createdAt: row.created_at,
  };
}

function escapeLike(input: string): string {
  return input.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/**
 * Persists an active-recall attempt and its AI grading feedback into `recall_attempts`.
 */
export function recordRecallAttempt(
  db: Database,
  input: RecordRecallAttemptInput,
): RecallAttemptDTO {
  const direction: RecallDirection =
    input.direction === "paraphrase-first" ? "paraphrase-first" : "term-first";
  const matchedPoints = normalizePointsList(input.matchedPoints);
  const missingPoints = normalizePointsList(input.missingPoints);
  const provider = (input.provider ?? "").trim();
  const model = (input.model ?? "").trim();
  const mode: AppMode = input.mode === "live" ? "live" : "offline";
  const createdAt = input.createdAt ?? new Date().toISOString();

  const res = db
    .prepare<
      unknown,
      [
        number,
        RecallDirection,
        string,
        number,
        RecallVerdict,
        string,
        string,
        string,
        string,
        string,
        AppMode,
        string,
      ]
    >(`
      INSERT INTO recall_attempts (
        card_id, direction, user_input, correct, verdict, feedback,
        matched_points_json, missing_points_json, provider, model, mode, created_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    .run(
      input.cardId,
      direction,
      input.userInput,
      input.correct ? 1 : 0,
      input.verdict,
      input.feedback,
      JSON.stringify(matchedPoints),
      JSON.stringify(missingPoints),
      provider,
      model,
      mode,
      createdAt,
    );

  const inserted = db
    .query<RecallAttemptRow, [number]>("SELECT * FROM recall_attempts WHERE id = ?")
    .get(Number(res.lastInsertRowid));

  if (!inserted) {
    throw new Error("Failed to read back persisted recall attempt");
  }

  return toRecallAttemptDto(inserted);
}

function computeSummary(
  rows: readonly {
    verdict: string;
    matched_points_json: string;
    missing_points_json: string;
  }[],
): RecallHistorySummaryDTO {
  let correctCount = 0;
  let partialCount = 0;
  let incorrectCount = 0;

  const missingStats = new Map<
    string,
    { label: string; count: number; firstSeenIdx: number }
  >();
  const recentMatchedSeen = new Set<string>();
  const recentMatchedPoints: string[] = [];

  // Rows arrive newest-first so recency ordering is preserved naturally.
  for (let idx = 0; idx < rows.length; idx += 1) {
    const row = rows[idx]!;
    if (row.verdict === "correct") {
      correctCount += 1;
    } else if (row.verdict === "partial") {
      partialCount += 1;
    } else {
      incorrectCount += 1;
    }

    const missing = parseStringArrayJson(row.missing_points_json);
    const seenInRow = new Set<string>();
    for (const point of missing) {
      const key = point.toLowerCase();
      if (seenInRow.has(key)) continue;
      seenInRow.add(key);
      const prev = missingStats.get(key);
      if (prev) {
        prev.count += 1;
      } else {
        missingStats.set(key, { label: point, count: 1, firstSeenIdx: idx });
      }
    }

    if (recentMatchedPoints.length < MAX_SUMMARY_POINTS) {
      const matched = parseStringArrayJson(row.matched_points_json);
      for (const point of matched) {
        const key = point.toLowerCase();
        if (recentMatchedSeen.has(key)) continue;
        recentMatchedSeen.add(key);
        recentMatchedPoints.push(point);
        if (recentMatchedPoints.length >= MAX_SUMMARY_POINTS) break;
      }
    }
  }

  const totalAttempts = rows.length;
  const accuracyRate =
    totalAttempts > 0 ? Math.round((correctCount / totalAttempts) * 100) : 0;

  const recurringMissingPoints = [...missingStats.values()]
    .sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count;
      return a.firstSeenIdx - b.firstSeenIdx;
    })
    .slice(0, MAX_SUMMARY_POINTS)
    .map((entry) => entry.label);

  return {
    totalAttempts,
    correctCount,
    partialCount,
    incorrectCount,
    accuracyRate,
    recurringMissingPoints,
    recentMatchedPoints,
  };
}

/**
 * Loads paginated newest-first active-recall attempts plus an aggregate strengths/weaknesses
 * summary across all attempts for `cardId`. Returns `null` if the card does not exist.
 */
export function getCardRecallHistory(
  db: Database,
  cardId: number,
  options: GetCardRecallHistoryOptions = {},
): CardRecallHistoryResponse | null {
  const card = db
    .query<{ id: number; term: string }, [number]>("SELECT id, term FROM cards WHERE id = ?")
    .get(cardId);
  if (!card) return null;

  const rawLimit =
    typeof options.limit === "number" && Number.isFinite(options.limit)
      ? options.limit
      : DEFAULT_HISTORY_LIMIT;
  const limit = Math.max(1, Math.min(MAX_HISTORY_LIMIT, Math.trunc(rawLimit)));
  const rawOffset =
    typeof options.offset === "number" && Number.isFinite(options.offset)
      ? options.offset
      : 0;
  const offset = Math.max(0, Math.trunc(rawOffset));

  const allSummaryRows = db
    .query<
      { verdict: string; matched_points_json: string; missing_points_json: string },
      [number]
    >(`
      SELECT verdict, matched_points_json, missing_points_json
      FROM recall_attempts
      WHERE card_id = ?
      ORDER BY created_at DESC, id DESC
    `)
    .all(cardId);

  const pageRows = db
    .query<RecallAttemptRow, [number, number, number]>(`
      SELECT *
      FROM recall_attempts
      WHERE card_id = ?
      ORDER BY created_at DESC, id DESC
      LIMIT ? OFFSET ?
    `)
    .all(cardId, limit, offset);

  return {
    cardId: card.id,
    cardTerm: card.term,
    total: allSummaryRows.length,
    attempts: pageRows.map(toRecallAttemptDto),
    summary: computeSummary(allSummaryRows),
  };
}

interface TermLookupResolution {
  cardId: number | null;
  ambiguousTerms?: string[];
}

function resolveCardByTerm(db: Database, rawTerm: string): TermLookupResolution {
  const trimmed = rawTerm.trim();
  if (!trimmed) return { cardId: null };

  // 1. Exact case-insensitive term match.
  const exactTermRows = db
    .query<{ id: number; term: string }, [string]>(
      "SELECT id, term FROM cards WHERE LOWER(TRIM(term)) = LOWER(?) ORDER BY id ASC",
    )
    .all(trimmed);
  if (exactTermRows.length === 1) {
    return { cardId: exactTermRows[0]!.id };
  }
  if (exactTermRows.length > 1) {
    return {
      cardId: null,
      ambiguousTerms: exactTermRows.slice(0, 5).map((r) => `${r.term} (id: ${r.id})`),
    };
  }

  // 2. Exact slug match.
  const slug = slugify(trimmed);
  if (slug) {
    const exactSlugRows = db
      .query<{ id: number; term: string }, [string]>(
        "SELECT id, term FROM cards WHERE term_slug = ? ORDER BY id ASC",
      )
      .all(slug);
    if (exactSlugRows.length === 1) {
      return { cardId: exactSlugRows[0]!.id };
    }
    if (exactSlugRows.length > 1) {
      return {
        cardId: null,
        ambiguousTerms: exactSlugRows.slice(0, 5).map((r) => `${r.term} (id: ${r.id})`),
      };
    }
  }

  // 3. Unambiguous partial LIKE match on term or term_slug.
  const likePattern = `%${escapeLike(trimmed)}%`;
  const slugLikePattern = slug ? `%${escapeLike(slug)}%` : likePattern;
  const partialRows = db
    .query<{ id: number; term: string }, [string, string]>(`
      SELECT id, term
      FROM cards
      WHERE term LIKE ? ESCAPE '\\' COLLATE NOCASE
         OR term_slug LIKE ? ESCAPE '\\'
      ORDER BY id ASC
      LIMIT 6
    `)
    .all(likePattern, slugLikePattern);

  if (partialRows.length === 1) {
    return { cardId: partialRows[0]!.id };
  }
  if (partialRows.length > 1) {
    return {
      cardId: null,
      ambiguousTerms: partialRows.slice(0, 5).map((r) => `${r.term} (id: ${r.id})`),
    };
  }

  return { cardId: null };
}

/**
 * Finds a single card ID by term (exact case-insensitive term or term_slug first,
 * then partial LIKE match if unambiguous). Returns `null` when not found or ambiguous.
 */
export function findCardIdByTerm(db: Database, term: string): number | null {
  return resolveCardByTerm(db, term).cardId;
}

function parseRecallHistoryToolInput(
  raw: unknown,
):
  | { success: true; data: RecallHistoryToolInput }
  | { success: false; error: Error } {
  if (raw === undefined || raw === null) {
    return { success: true, data: {} };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { success: false, error: new Error("Tool arguments must be a JSON object") };
  }

  const record = raw as Record<string, unknown>;
  const data: RecallHistoryToolInput = {};

  if (record.cardId !== undefined && record.cardId !== null) {
    if (
      typeof record.cardId !== "number" ||
      !Number.isSafeInteger(record.cardId) ||
      record.cardId <= 0
    ) {
      return { success: false, error: new Error("cardId must be a positive integer") };
    }
    data.cardId = record.cardId;
  }

  if (record.term !== undefined && record.term !== null) {
    if (typeof record.term !== "string") {
      return { success: false, error: new Error("term must be a string") };
    }
    const trimmed = record.term.trim();
    if (trimmed) {
      data.term = trimmed;
    }
  }

  if (record.limit !== undefined && record.limit !== null) {
    if (
      typeof record.limit !== "number" ||
      !Number.isSafeInteger(record.limit) ||
      record.limit < 1 ||
      record.limit > MAX_TOOL_LIMIT
    ) {
      return {
        success: false,
        error: new Error(`limit must be an integer between 1 and ${MAX_TOOL_LIMIT}`),
      };
    }
    data.limit = record.limit;
  }

  return { success: true, data };
}

export interface CreateRecallHistoryToolOptions<TCtx> {
  getDefaultCardId?: (ctx: TCtx) => number | undefined;
}

/**
 * Native `@pelen/kit/ai` tool (`get_card_recall_history`) allowing both the Card Tutor
 * and general Voka AI Chat to inspect a learner's saved active-recall answers, accuracy,
 * strengths, and recurring weaknesses for a card.
 */
export function createGetCardRecallHistoryTool<TCtx = unknown>(
  db: Database,
  options: CreateRecallHistoryToolOptions<TCtx> = {},
): DefinedTool<RecallHistoryToolInput, RecallHistoryToolOutput, TCtx> {
  return defineTool({
    name: "get_card_recall_history",
    description:
      "Fetches a learner's saved active-recall typed answers and AI grading feedback for a specific vocabulary card (by cardId or term) along with accuracy summary, strengths (recentMatchedPoints), and recurring weaknesses (recurringMissingPoints).",
    activityLabel: (input) => {
      const rawTerm =
        input && typeof input === "object" && typeof input.term === "string"
          ? input.term.trim()
          : "";
      if (!rawTerm) return "Checking active recall history";
      const displayTerm =
        rawTerm.length > MAX_TOOL_ACTIVITY_TERM_CHARS
          ? `${rawTerm.slice(0, MAX_TOOL_ACTIVITY_TERM_CHARS - 3)}...`
          : rawTerm;
      return `Checking recall history for ${displayTerm}`;
    },
    input: {
      safeParse: parseRecallHistoryToolInput,
    },
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        cardId: {
          type: "integer",
          minimum: 1,
          description: "Optional positive integer card ID to inspect.",
        },
        term: {
          type: "string",
          minLength: 1,
          description: "Optional vocabulary term or slug to look up (case-insensitive).",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: MAX_TOOL_LIMIT,
          description: `Optional maximum number of recent attempts to return (1-${MAX_TOOL_LIMIT}, default ${DEFAULT_TOOL_LIMIT}).`,
        },
      },
    },
    execute(input, ctx): RecallHistoryToolOutput {
      const limit = input.limit ?? DEFAULT_TOOL_LIMIT;
      let resolvedCardId = input.cardId;

      if (resolvedCardId === undefined && input.term) {
        const lookup = resolveCardByTerm(db, input.term);
        if (lookup.cardId !== null) {
          resolvedCardId = lookup.cardId;
        } else if (lookup.ambiguousTerms && lookup.ambiguousTerms.length > 0) {
          return {
            found: false,
            term: input.term,
            candidates: lookup.ambiguousTerms,
            error: `Multiple cards match "${input.term}": ${lookup.ambiguousTerms.join(", ")}. Ask the learner or specify a cardId.`,
          };
        } else {
          return {
            found: false,
            term: input.term,
            error: `No vocabulary card found matching "${input.term}".`,
          };
        }
      }

      if (resolvedCardId === undefined) {
        resolvedCardId = options.getDefaultCardId?.(ctx);
      }

      if (resolvedCardId === undefined) {
        return {
          found: false,
          error: "Specify either cardId or term to fetch active recall history.",
        };
      }

      const history = getCardRecallHistory(db, resolvedCardId, { limit, offset: 0 });
      if (!history) {
        return {
          found: false,
          cardId: resolvedCardId,
          error: `Card with id ${resolvedCardId} was not found.`,
        };
      }

      return {
        found: true,
        ...history,
        attempts: history.attempts.map((attempt) => ({
          ...attempt,
          userInput: truncateToolUserInput(attempt.userInput),
        })),
      };
    },
    summarize(result) {
      if (!result.found) {
        return result.error;
      }
      if (result.total === 0) {
        return `No recall attempts yet for ${result.cardTerm}`;
      }
      return `${result.cardTerm}: ${result.total} attempt${result.total === 1 ? "" : "s"} (${result.summary.accuracyRate}% accuracy)`;
    },
  });
}
