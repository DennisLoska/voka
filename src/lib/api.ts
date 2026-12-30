export type Rating = 1 | 2 | 3 | 4;
export type CardState = "new" | "learning" | "review" | "relearning";
export type DiagramType = "none" | "svg" | "ascii" | "image";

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

export interface IntervalPreview {
  rating: Rating;
  label: string;
  scheduledDays: number;
  dueAt: string;
  nextState: CardState;
}

export type IntervalPreviews = Record<Rating, IntervalPreview>;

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

export interface DueResponse {
  cards: CardWithPreviewsDTO[];
  totalDue: number;
  counts: {
    overdue: number;
    learning: number;
    newCards: number;
  };
}

export interface AnswerResponse {
  card: CardWithPreviewsDTO;
  reviewLog: ReviewLogDTO;
  intervalPreviews: IntervalPreviews;
  dailyStats: DailyStatsDTO;
}

export interface CardsListResponse {
  cards: CardDTO[];
  total: number;
  limit: number;
  offset: number;
}

export interface DomainMasteryDTO {
  id: number;
  slug: string;
  name: string;
  color: string;
  icon: string;
  totalCards: number;
  newCards: number;
  learningCards: number;
  reviewCards: number;
  masteredCards: number;
  dueCards: number;
  masteryPercent: number;
}

export interface HistoryDayDTO {
  date: string;
  reviews: number;
  again: number;
  hard: number;
  good: number;
  easy: number;
}

export interface ActivityRangeDTO {
  from: string;
  to: string;
  days: number;
}

export interface CurationRunDTO {
  id: number;
  source: string;
  summary: string;
  cardsAdded: number;
  cardsUpdated: number;
  ranAt: string;
}

export interface CurationRunsPaginationDTO {
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}

export interface StatsResponse {
  totalCards: number;
  dueNow: number;
  dueToday: number;
  reviewedToday: number;
  currentStreakDays: number;
  stateBreakdown: {
    new: number;
    learning: number;
    review: number;
    relearning: number;
    mastered: number;
  };
  domainMastery: DomainMasteryDTO[];
  history14Days: HistoryDayDTO[];
  activityHistory: HistoryDayDTO[];
  activityRange: ActivityRangeDTO;
  recentCurationRuns: CurationRunDTO[];
  curationRunsPagination: CurationRunsPaginationDTO;
}

export interface FetchStatsParams {
  days?: number;
  from?: string;
  to?: string;
  runsPage?: number;
  runsPageSize?: number;
}

export interface CreateCardInput {
  domainSlug: string;
  term: string;
  shortDefinition: string;
  paraphraseTrigger?: string;
  example?: string;
  diagramType?: DiagramType;
  diagramContent?: string;
  sourceSignal?: string;
  tags?: string[];
}

export type UpdateCardInput = Partial<CreateCardInput>;

export class ApiError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }

  if (!response.ok) {
    const message =
      payload &&
      typeof payload === "object" &&
      "error" in payload &&
      typeof (payload as { error: unknown }).error === "string"
        ? (payload as { error: string }).error
        : `Request failed with status ${response.status}`;
    throw new ApiError(message, response.status);
  }

  return payload as T;
}

export async function fetchDomains(signal?: AbortSignal): Promise<DomainDTO[]> {
  const data = await requestJson<{ domains: DomainDTO[] }>("/api/domains", { signal });
  return data.domains;
}

export async function fetchDueCards(
  params?: { domain?: string; limit?: number },
  signal?: AbortSignal,
): Promise<DueResponse> {
  const query = new URLSearchParams();
  if (params?.domain) query.set("domain", params.domain);
  if (params?.limit) query.set("limit", String(params.limit));
  const suffix = query.toString() ? `?${query.toString()}` : "";
  return requestJson<DueResponse>(`/api/review/due${suffix}`, { signal });
}

export type RecallDirection = "term-first" | "paraphrase-first";
export type RecallVerdict = "correct" | "partial" | "incorrect";

export interface GradeRecallInput {
  cardId: number;
  explanation: string;
  direction?: RecallDirection;
}

export interface GradeRecallResponse {
  attemptId?: number;
  cardId: number;
  correct: boolean;
  verdict: RecallVerdict;
  feedback: string;
  matchedPoints: string[];
  missingPoints: string[];
  mode: "live" | "offline";
  route: {
    provider: string;
    model: string;
  };
}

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
  mode: "live" | "offline";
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

export async function submitReviewAnswer(
  cardId: number,
  rating: Rating,
): Promise<AnswerResponse> {
  return requestJson<AnswerResponse>("/api/review/answer", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ cardId, rating }),
  });
}

export async function gradeActiveRecall(
  input: GradeRecallInput,
  signal?: AbortSignal,
): Promise<GradeRecallResponse> {
  return requestJson<GradeRecallResponse>("/api/review/grade", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
    signal,
  });
}

export async function fetchCardRecallHistory(
  cardId: number,
  options?: { limit?: number; offset?: number },
  signal?: AbortSignal,
): Promise<CardRecallHistoryResponse> {
  const query = new URLSearchParams();
  if (options?.limit !== undefined) query.set("limit", String(options.limit));
  if (options?.offset !== undefined) query.set("offset", String(options.offset));
  const suffix = query.toString() ? `?${query.toString()}` : "";
  return requestJson<CardRecallHistoryResponse>(
    `/api/cards/${cardId}/recall-history${suffix}`,
    { signal },
  );
}

export async function fetchCards(
  params?: {
    domain?: string;
    q?: string;
    state?: CardState | "";
    limit?: number;
    offset?: number;
  },
  signal?: AbortSignal,
): Promise<CardsListResponse> {
  const query = new URLSearchParams();
  if (params?.domain) query.set("domain", params.domain);
  if (params?.q?.trim()) query.set("q", params.q.trim());
  if (params?.state) query.set("state", params.state);
  if (params?.limit !== undefined) query.set("limit", String(params.limit));
  if (params?.offset !== undefined) query.set("offset", String(params.offset));
  const suffix = query.toString() ? `?${query.toString()}` : "";
  return requestJson<CardsListResponse>(`/api/cards${suffix}`, { signal });
}

export async function fetchCardById(
  id: number,
  signal?: AbortSignal,
): Promise<CardWithPreviewsDTO> {
  const data = await requestJson<{ card: CardWithPreviewsDTO }>(`/api/cards/${id}`, { signal });
  return data.card;
}

export async function createCard(input: CreateCardInput): Promise<CardWithPreviewsDTO> {
  const data = await requestJson<{ card: CardWithPreviewsDTO }>("/api/cards", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  return data.card;
}

export async function updateCard(
  id: number,
  input: UpdateCardInput,
): Promise<CardWithPreviewsDTO> {
  const data = await requestJson<{ card: CardWithPreviewsDTO }>(`/api/cards/${id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  return data.card;
}

export async function deleteCard(id: number): Promise<{ deleted: true; id: number }> {
  return requestJson<{ deleted: true; id: number }>(`/api/cards/${id}`, {
    method: "DELETE",
  });
}

export async function fetchStats(signal?: AbortSignal): Promise<StatsResponse>;
export async function fetchStats(
  params?: FetchStatsParams,
  signal?: AbortSignal,
): Promise<StatsResponse>;
export async function fetchStats(
  paramsOrSignal?: FetchStatsParams | AbortSignal,
  maybeSignal?: AbortSignal,
): Promise<StatsResponse> {
  const isSignal = typeof AbortSignal !== "undefined" && paramsOrSignal instanceof AbortSignal;
  const params = isSignal ? undefined : (paramsOrSignal as FetchStatsParams | undefined);
  const signal = isSignal ? paramsOrSignal : maybeSignal;
  const query = new URLSearchParams();
  if (params?.days !== undefined) query.set("days", String(params.days));
  if (params?.from) query.set("from", params.from);
  if (params?.to) query.set("to", params.to);
  if (params?.runsPage !== undefined) query.set("runsPage", String(params.runsPage));
  if (params?.runsPageSize !== undefined) query.set("runsPageSize", String(params.runsPageSize));
  const suffix = query.toString() ? `?${query.toString()}` : "";
  return requestJson<StatsResponse>(`/api/stats${suffix}`, { signal });
}

export type ProviderConfigSource = "env" | "auth_file" | "saved" | "none";

export interface AiProviderRuntimeSummary {
  id: "anthropic" | "opencode-go" | "openai" | "gemini" | "lmstudio";
  label: string;
  configured: boolean;
  source: ProviderConfigSource;
  defaultModel: string;
  envVar: string;
  baseUrl?: string;
}

export interface LmStudioRuntimeDTO {
  enabled: boolean;
  baseUrl: string;
  defaultModel: string;
  source: "saved" | "env" | "default";
}

export interface AiRuntimeResponse {
  mode: "live" | "offline";
  lmstudio: LmStudioRuntimeDTO;
  providers: AiProviderRuntimeSummary[];
}

export interface UpdateLmStudioInput {
  enabled: boolean;
  baseUrl: string;
  defaultModel: string;
}

export async function fetchAiRuntime(signal?: AbortSignal): Promise<AiRuntimeResponse> {
  return requestJson<AiRuntimeResponse>("/api/ai/runtime", { signal });
}

export async function updateLmStudioRuntime(
  input: UpdateLmStudioInput,
): Promise<AiRuntimeResponse> {
  return requestJson<AiRuntimeResponse>("/api/ai/runtime", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ lmstudio: input }),
  });
}

/** Provider ID that produced the vectors, or `"local-semantic"` for the built-in fallback. */
export type EmbeddingBackend = string;

const EMBEDDING_BACKEND_LABELS: Record<string, string> = {
  "local-semantic": "Local Semantic",
  lmstudio: "LM Studio",
  openai: "OpenAI",
  gemini: "Google Gemini",
};

export function embeddingBackendLabel(backend: EmbeddingBackend): string {
  return EMBEDDING_BACKEND_LABELS[backend] ?? backend;
}

export interface EmbeddingStatusDTO {
  backend: EmbeddingBackend;
  model: string;
  dimensions: number;
  indexedCards: number;
  totalCards: number;
  embeddingConfigured: boolean;
  /** A reindex is running, so the graph still shows the previous index. */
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

export async function fetchConceptGraph(
  params?: { domain?: string; minSimilarity?: number; limit?: number },
  signal?: AbortSignal,
): Promise<GraphResponseDTO> {
  const query = new URLSearchParams();
  if (params?.domain) query.set("domain", params.domain);
  if (params?.minSimilarity !== undefined) query.set("minSimilarity", String(params.minSimilarity));
  if (params?.limit !== undefined) query.set("limit", String(params.limit));
  const suffix = query.toString() ? `?${query.toString()}` : "";
  return requestJson<GraphResponseDTO>(`/api/graph${suffix}`, { signal });
}

export async function fetchGraphStatus(signal?: AbortSignal): Promise<{ reindexing: boolean }> {
  return requestJson<{ reindexing: boolean }>("/api/graph/status", { signal });
}

export async function fetchRelatedCards(
  cardId: number,
  params?: { limit?: number; minSimilarity?: number },
  signal?: AbortSignal,
): Promise<RelatedCardsResponseDTO> {
  const query = new URLSearchParams();
  if (params?.limit !== undefined) query.set("limit", String(params.limit));
  if (params?.minSimilarity !== undefined) query.set("minSimilarity", String(params.minSimilarity));
  const suffix = query.toString() ? `?${query.toString()}` : "";
  return requestJson<RelatedCardsResponseDTO>(`/api/cards/${cardId}/related${suffix}`, { signal });
}

export async function reindexEmbeddings(force = true): Promise<ReindexResultDTO> {
  return requestJson<ReindexResultDTO>("/api/graph/reindex", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ force }),
  });
}
