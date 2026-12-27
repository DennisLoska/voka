import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onCleanup,
  onMount,
  Show,
  type JSX,
} from "solid-js";
import { Dynamic } from "solid-js/web";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  cn,
  EmptyState,
  IconAlert,
  IconArrowRight,
  IconButton,
  IconEye,
  IconMinus,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconSparkles,
  IconX,
  Input,
  MetricCard,
  Sheet,
  SheetContent,
  SheetTitle,
  Skeleton,
  Slider,
  Switch,
  toast,
} from "@pelen/kit/ui";
import { CardTutorDrawer } from "../components/CardTutorDrawer.tsx";
import { DiagramView } from "../components/DiagramView.tsx";
import { RelatedCardsSection } from "../components/RelatedCardsSection.tsx";
import {
  fetchCardById,
  fetchConceptGraph,
  reindexEmbeddings,
  type CardWithPreviewsDTO,
  type GraphEdgeDTO,
  type GraphNodeDTO,
  type GraphResponseDTO,
} from "../lib/api.ts";
import {
  formatRelativeDue,
  formatShortDate,
  getDomainAccentColor,
  getDomainIcon,
  IconBookOpen,
  IconLayers,
  IconNetwork,
  shortenDomainName,
  stateBadgeVariant,
  stateLabel,
} from "../lib/domain-style.tsx";

export interface GraphViewProps {
  initialFocusCardId?: number | null;
  onClearInitialFocus?: () => void;
  onOpenGlossary: () => void;
  onStudyDomain: (domainSlug: string) => void;
}

const CANVAS_W = 960;
const CANVAS_H = 600;
const MIN_ZOOM = 0.65;
const MAX_ZOOM = 2.6;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function truncateLabel(text: string, maxLen = 22): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen - 1)}...`;
}

export function GraphView(props: GraphViewProps): JSX.Element {
  const [graph, setGraph] = createSignal<GraphResponseDTO | null>(null);
  const [loading, setLoading] = createSignal(true);
  const [reindexing, setReindexing] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  const [search, setSearch] = createSignal("");
  const [selectedDomain, setSelectedDomain] = createSignal("");
  const [minSimPercent, setMinSimPercent] = createSignal<number[]>([12]);
  const [bridgesOnly, setBridgesOnly] = createSignal(false);
  const [selectedNodeId, setSelectedNodeId] = createSignal<number | null>(null);
  const [focusedNodeId, setFocusedNodeId] = createSignal<number | null>(null);
  const [focusNeighborhood, setFocusNeighborhood] = createSignal(false);

  // Pan & zoom transform state for interactive SVG canvas
  const [zoom, setZoom] = createSignal(1);
  const [pan, setPan] = createSignal({ x: 0, y: 0 });
  const [dragging, setDragging] = createSignal(false);
  const [canvasSize, setCanvasSize] = createSignal({ width: CANVAS_W, height: CANVAS_H });

  // Full Card Detail Sheet + AI Tutor
  const [inspectCard, setInspectCard] = createSignal<CardWithPreviewsDTO | null>(null);
  const [inspectLoading, setInspectLoading] = createSignal(false);
  const [tutorCard, setTutorCard] = createSignal<CardWithPreviewsDTO | null>(null);

  let loadAbort: AbortController | null = null;
  let inspectAbort: AbortController | null = null;
  let tutorAbort: AbortController | null = null;
  let canvasResizeObserver: ResizeObserver | null = null;
  let disposed = false;
  let svgEl: SVGSVGElement | undefined;
  let pointerState: {
    pointerId: number;
    startX: number;
    startY: number;
    originPanX: number;
    originPanY: number;
    moved: boolean;
  } | null = null;
  let initializedThreshold = false;

  const loadGraph = async (syncThreshold = false) => {
    loadAbort?.abort();
    const controller = new AbortController();
    loadAbort = controller;

    setLoading(true);
    setError(null);
    try {
      // Fetch with low floor and generous edge budget so client-side slider & filters stay smooth.
      const data = await fetchConceptGraph(
        { minSimilarity: 0.05, limit: 500 },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      setGraph(data);

      if (syncThreshold || !initializedThreshold) {
        const defaultPct = clamp(
          Math.round((data.stats.defaultMinSimilarity * 100) / 5) * 5,
          5,
          85,
        );
        setMinSimPercent([defaultPct]);
        initializedThreshold = true;
      }

      const initialFocus = props.initialFocusCardId;
      if (initialFocus && data.nodes.some((n) => n.id === initialFocus)) {
        setSelectedNodeId(initialFocus);
        props.onClearInitialFocus?.();
      } else if (
        selectedNodeId() !== null &&
        !data.nodes.some((n) => n.id === selectedNodeId())
      ) {
        setSelectedNodeId(null);
        setFocusNeighborhood(false);
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      setError(err instanceof Error ? err.message : "Failed to load concept graph");
    } finally {
      if (!controller.signal.aborted) {
        setLoading(false);
      }
    }
  };

  onMount(() => {
    void loadGraph(true);
  });

  createEffect(() => {
    const focusId = props.initialFocusCardId;
    const data = graph();
    if (focusId && data?.nodes.some((n) => n.id === focusId)) {
      setSelectedNodeId(focusId);
      setSelectedDomain("");
      setFocusNeighborhood(false);
      props.onClearInitialFocus?.();
    }
  });

  onCleanup(() => {
    disposed = true;
    loadAbort?.abort();
    inspectAbort?.abort();
    tutorAbort?.abort();
    canvasResizeObserver?.disconnect();
  });

  const handleReindex = async () => {
    setReindexing(true);
    try {
      const res = await reindexEmbeddings(true);
      if (disposed) return;
      const backendLabel = res.backend === "lmstudio" ? "LM Studio" : "Local Semantic";
      toast({
        title: `Embeddings reindexed (${backendLabel})`,
        description: res.fallbackReason
          ? `${res.totalCards} cards indexed. ${res.fallbackReason}.`
          : `${res.indexedCards} of ${res.totalCards} cards indexed (${res.dimensions}d).`,
        variant: "success",
      });
      await loadGraph(true);
    } catch (err) {
      if (disposed) return;
      toast({
        title: "Could not reindex embeddings",
        description: err instanceof Error ? err.message : "Please try again.",
        variant: "destructive",
      });
    } finally {
      if (!disposed) {
        setReindexing(false);
      }
    }
  };

  const closeInspectSheet = () => {
    inspectAbort?.abort();
    inspectAbort = null;
    setInspectLoading(false);
    setInspectCard(null);
  };

  const openFullCard = async (cardId: number) => {
    inspectAbort?.abort();
    const controller = new AbortController();
    inspectAbort = controller;
    setInspectLoading(true);
    try {
      const full = await fetchCardById(cardId, controller.signal);
      if (disposed || controller.signal.aborted) return;
      setInspectCard(full);
    } catch (err) {
      if (disposed || controller.signal.aborted) return;
      toast({
        title: "Could not load card details",
        description: err instanceof Error ? err.message : "Please try again.",
        variant: "destructive",
      });
    } finally {
      if (!disposed && !controller.signal.aborted) {
        setInspectLoading(false);
      }
      if (inspectAbort === controller) {
        inspectAbort = null;
      }
    }
  };

  const openTutorForNode = async (cardId: number) => {
    tutorAbort?.abort();
    const controller = new AbortController();
    tutorAbort = controller;
    const cachedCard = inspectCard()?.id === cardId ? inspectCard()! : null;
    closeInspectSheet();
    try {
      const full = cachedCard ?? (await fetchCardById(cardId, controller.signal));
      if (disposed || controller.signal.aborted) return;
      closeInspectSheet();
      setTutorCard(full);
    } catch (err) {
      if (disposed || controller.signal.aborted) return;
      toast({
        title: "Could not open AI Tutor",
        description: err instanceof Error ? err.message : "Please try again.",
        variant: "destructive",
      });
    } finally {
      if (tutorAbort === controller) {
        tutorAbort = null;
      }
    }
  };

  const thresholdRatio = createMemo(() => (minSimPercent()[0] ?? 12) / 100);

  const nodeById = createMemo(() => {
    const map = new Map<number, GraphNodeDTO>();
    for (const node of graph()?.nodes ?? []) {
      map.set(node.id, node);
    }
    return map;
  });

  // Nodes scoped by selected domain filter.
  const domainScopedNodes = createMemo(() => {
    const all = graph()?.nodes ?? [];
    const domain = selectedDomain();
    if (!domain) return all;
    return all.filter((n) => n.domainSlug === domain);
  });

  const domainScopedNodeIds = createMemo(() => new Set(domainScopedNodes().map((n) => n.id)));

  // Active edges passing similarity threshold + domain scope + bridgesOnly filter.
  const thresholdEdges = createMemo(() => {
    const allowed = domainScopedNodeIds();
    const minSim = thresholdRatio();
    return (graph()?.edges ?? []).filter(
      (e) =>
        e.similarity >= minSim &&
        allowed.has(e.source) &&
        allowed.has(e.target),
    );
  });

  const activeEdges = createMemo(() => {
    const base = thresholdEdges();
    if (bridgesOnly()) {
      return base.filter((e) => e.crossDomain);
    }
    return base;
  });

  // Adjacency map over thresholdEdges (used for neighborhood selection & related list).
  const adjacencyByNodeId = createMemo(() => {
    const adj = new Map<number, Array<{ neighborId: number; edge: GraphEdgeDTO }>>();
    for (const edge of activeEdges()) {
      const listA = adj.get(edge.source) ?? [];
      listA.push({ neighborId: edge.target, edge });
      adj.set(edge.source, listA);

      const listB = adj.get(edge.target) ?? [];
      listB.push({ neighborId: edge.source, edge });
      adj.set(edge.target, listB);
    }
    for (const list of adj.values()) {
      list.sort((a, b) => b.edge.similarity - a.edge.similarity);
    }
    return adj;
  });

  const selectedNode = createMemo<GraphNodeDTO | null>(() => {
    const id = selectedNodeId();
    if (id === null) return null;
    const node = nodeById().get(id) ?? null;
    if (!node || !domainScopedNodeIds().has(node.id)) return null;
    return node;
  });

  const selectedNeighborIds = createMemo(() => {
    const sel = selectedNode();
    const set = new Set<number>();
    if (!sel) return set;
    for (const item of adjacencyByNodeId().get(sel.id) ?? []) {
      set.add(item.neighborId);
    }
    return set;
  });

  // Search matching set (highlights matching nodes without breaking spatial positions).
  const searchQuery = createMemo(() => search().trim().toLowerCase());
  const searchMatchIds = createMemo(() => {
    const q = searchQuery();
    const matches = new Set<number>();
    if (!q) return matches;
    for (const node of domainScopedNodes()) {
      const hay = `${node.term} ${node.shortDefinition} ${node.domainName} ${node.tags.join(" ")}`.toLowerCase();
      if (hay.includes(q)) {
        matches.add(node.id);
      }
    }
    return matches;
  });

  // Visible nodes & edges accounting for optional "Focus neighborhood" mode.
  const visibleNodes = createMemo(() => {
    const scoped = domainScopedNodes();
    const sel = selectedNode();
    if (focusNeighborhood() && sel) {
      const neighbors = selectedNeighborIds();
      return scoped.filter((n) => n.id === sel.id || neighbors.has(n.id));
    }
    return scoped;
  });

  const visibleNodeIdSet = createMemo(() => new Set(visibleNodes().map((n) => n.id)));

  const visibleEdges = createMemo(() => {
    const allowed = visibleNodeIdSet();
    return activeEdges().filter((e) => allowed.has(e.source) && allowed.has(e.target));
  });

  const visibleBridgeCount = createMemo(
    () => visibleEdges().filter((e) => e.crossDomain).length,
  );

  const visibleBridgeNodeIds = createMemo(() => {
    const ids = new Set<number>();
    for (const edge of visibleEdges()) {
      if (edge.crossDomain) {
        ids.add(edge.source);
        ids.add(edge.target);
      }
    }
    return ids;
  });

  // Computes SVG-unit radius needed so every node hit target renders >= 44px at any viewport & zoom.
  const nodeHitRadius = (baseRadius: number) => {
    const { width, height } = canvasSize();
    const fitScale = Math.min(width / CANVAS_W, height / CANVAS_H);
    const effectiveScale = Math.max(0.05, fitScale * zoom());
    const minRadiusFor44Px = Math.ceil(23 / effectiveScale);
    return Math.max(baseRadius + 10, minRadiusFor44Px);
  };

  // Top cross-domain bridge pairs for discovery when no node is selected.
  const topBridges = createMemo(() => {
    const map = nodeById();
    return thresholdEdges()
      .filter((e) => e.crossDomain)
      .slice(0, 6)
      .map((edge) => ({
        edge,
        source: map.get(edge.source)!,
        target: map.get(edge.target)!,
      }))
      .filter((item) => Boolean(item.source && item.target));
  });

  const selectedRelatedFromGraph = createMemo(() => {
    const sel = selectedNode();
    if (!sel) return [];
    const map = nodeById();
    return (adjacencyByNodeId().get(sel.id) ?? [])
      .map(({ neighborId, edge }) => ({
        node: map.get(neighborId)!,
        edge,
      }))
      .filter((item) => Boolean(item.node));
  });

  // Sorted accessible concept directory list.
  const directoryNodes = createMemo(() => {
    const adj = adjacencyByNodeId();
    const q = searchQuery();
    const matches = searchMatchIds();
    const base = q ? domainScopedNodes().filter((n) => matches.has(n.id)) : domainScopedNodes();
    return [...base].sort((a, b) => {
      const degA = adj.get(a.id)?.length ?? 0;
      const degB = adj.get(b.id)?.length ?? 0;
      const bridgeA = (adj.get(a.id) ?? []).filter((x) => x.edge.crossDomain).length;
      const bridgeB = (adj.get(b.id) ?? []).filter((x) => x.edge.crossDomain).length;
      return bridgeB - bridgeA || degB - degA || a.term.localeCompare(b.term);
    });
  });

  // Pan & zoom handlers
  const handleZoomBy = (factor: number) => {
    setZoom((prev) => clamp(Number((prev * factor).toFixed(3)), MIN_ZOOM, MAX_ZOOM));
  };

  const handleResetView = () => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  };

  const handlePointerDown = (event: PointerEvent) => {
    if (event.button !== 0) return;
    const target = event.target as Element | null;
    if (target?.closest('[data-testid="graph-node"]')) return;
    svgEl?.setPointerCapture(event.pointerId);
    pointerState = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originPanX: pan().x,
      originPanY: pan().y,
      moved: false,
    };
    setDragging(true);
  };

  const handlePointerMove = (event: PointerEvent) => {
    if (!pointerState || pointerState.pointerId !== event.pointerId || !svgEl) return;
    const rect = svgEl.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const dxScreen = event.clientX - pointerState.startX;
    const dyScreen = event.clientY - pointerState.startY;
    if (Math.hypot(dxScreen, dyScreen) > 5) {
      pointerState.moved = true;
    }
    const scaleX = CANVAS_W / rect.width;
    const scaleY = CANVAS_H / rect.height;
    setPan({
      x: clamp(pointerState.originPanX + dxScreen * scaleX, -420, 420),
      y: clamp(pointerState.originPanY + dyScreen * scaleY, -280, 280),
    });
  };

  const handlePointerUp = (event: PointerEvent) => {
    if (!pointerState || pointerState.pointerId !== event.pointerId) return;
    if (!pointerState.moved) {
      // Clicking empty canvas clears node selection.
      setSelectedNodeId(null);
      setFocusNeighborhood(false);
    }
    if (svgEl?.hasPointerCapture(event.pointerId)) {
      svgEl.releasePointerCapture(event.pointerId);
    }
    pointerState = null;
    setDragging(false);
  };

  const handleWheel = (event: WheelEvent) => {
    event.preventDefault();
    const factor = event.deltaY < 0 ? 1.12 : 0.89;
    handleZoomBy(factor);
  };

  const selectNode = (id: number) => {
    setSelectedNodeId(id);
    if (focusNeighborhood() && !visibleNodeIdSet().has(id)) {
      setFocusNeighborhood(false);
    }
  };

  const nodeCoord = (node: GraphNodeDTO) => ({
    cx: node.x * CANVAS_W,
    cy: node.y * CANVAS_H,
  });

  const nodeRadius = (node: GraphNodeDTO) => {
    const deg = adjacencyByNodeId().get(node.id)?.length ?? 0;
    return 13 + Math.min(8, deg * 1.15);
  };

  const isNodeDimmed = (node: GraphNodeDTO) => {
    const sel = selectedNode();
    if (sel) {
      return node.id !== sel.id && !selectedNeighborIds().has(node.id);
    }
    if (searchQuery()) {
      return !searchMatchIds().has(node.id);
    }
    if (bridgesOnly()) {
      const hasBridge = (adjacencyByNodeId().get(node.id) ?? []).some(
        (item) => item.edge.crossDomain,
      );
      return !hasBridge;
    }
    return false;
  };

  const isEdgeHighlighted = (edge: GraphEdgeDTO) => {
    const sel = selectedNode();
    if (!sel) return false;
    return edge.source === sel.id || edge.target === sel.id;
  };

  const isEdgeDimmed = (edge: GraphEdgeDTO) => {
    const sel = selectedNode();
    if (sel) {
      return edge.source !== sel.id && edge.target !== sel.id;
    }
    if (searchQuery()) {
      return !searchMatchIds().has(edge.source) && !searchMatchIds().has(edge.target);
    }
    return false;
  };

  const backendLabel = createMemo(() =>
    graph()?.status.backend === "lmstudio" ? "LM Studio" : "Local Semantic",
  );

  return (
    <div class="min-h-0 flex-1 overflow-y-auto overflow-x-hidden">
      <div class="mx-auto flex w-full max-w-6xl flex-col gap-4 px-3 py-4 sm:px-6 sm:py-6">
        {/* Header + Glossary / Concept Graph Segmented Switch */}
        <div class="flex flex-wrap items-center justify-between gap-3">
          <div class="flex flex-wrap items-center gap-2.5">
            <div
              role="group"
              aria-label="Glossary and Concept Graph switch"
              class="inline-flex items-center rounded-lg border border-border bg-muted/50 p-0.5"
            >
              <button
                type="button"
                onClick={props.onOpenGlossary}
                class="inline-flex min-h-[44px] items-center gap-1.5 rounded-md px-3 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring md:min-h-[34px]"
              >
                <IconBookOpen size={14} />
                <span>Glossary</span>
              </button>
              <button
                type="button"
                aria-current="page"
                class="inline-flex min-h-[44px] items-center gap-1.5 rounded-md bg-card px-3 text-xs font-semibold text-foreground shadow-sm focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring md:min-h-[34px]"
              >
                <IconNetwork size={14} class="text-primary" />
                <span>Concept Graph</span>
              </button>
            </div>

            <div class="flex items-center gap-2">
              <h1 class="text-xl font-bold tracking-tight text-foreground sm:text-2xl">
                Concept Graph
              </h1>
              <Show when={graph()}>
                {(g) => (
                  <Badge
                    variant={g().status.backend === "lmstudio" ? "success" : "secondary"}
                    class="text-[11px]"
                    data-testid="embedding-backend-badge"
                  >
                    {backendLabel()}
                  </Badge>
                )}
              </Show>
            </div>
          </div>

          <Button
            variant="outline"
            size="sm"
            loading={reindexing()}
            onClick={() => void handleReindex()}
            class="gap-1.5"
            data-testid="reindex-embeddings-btn"
          >
            <Show when={!reindexing()}>
              <IconRefresh size={14} />
            </Show>
            <span>Reindex</span>
          </Button>
        </div>

        {/* Error Banner */}
        <Show when={error()}>
          {(msg) => (
            <Alert variant="destructive">
              <IconAlert size={16} />
              <AlertTitle>Could not load concept graph</AlertTitle>
              <AlertDescription class="flex flex-wrap items-center justify-between gap-2">
                <span>{msg()}</span>
                <Button variant="outline" size="sm" onClick={() => void loadGraph(false)}>
                  <IconRefresh size={14} />
                  Retry
                </Button>
              </AlertDescription>
            </Alert>
          )}
        </Show>

        {/* Loading Skeleton */}
        <Show when={loading() && !graph()}>
          <div class="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <For each={[1, 2, 3, 4]}>
              {() => (
                <Card>
                  <CardContent class="space-y-2 p-4">
                    <Skeleton class="h-4 w-24" />
                    <Skeleton class="h-8 w-16" />
                  </CardContent>
                </Card>
              )}
            </For>
          </div>
          <Card>
            <CardContent class="p-4">
              <Skeleton class="h-[360px] w-full rounded-lg sm:h-[460px]" />
            </CardContent>
          </Card>
        </Show>

        {/* Empty Deck State */}
        <Show when={!loading() && !error() && graph() && graph()!.nodes.length === 0}>
          <div class="py-8">
            <EmptyState
              icon={<IconNetwork size={24} />}
              title="No concepts to map yet"
              description="Add cards in Glossary to generate semantic embeddings and discover cross-domain bridges."
              action={
                <Button onClick={props.onOpenGlossary}>
                  <IconBookOpen size={15} />
                  Open Glossary
                </Button>
              }
            />
          </div>
        </Show>

        {/* Populated Graph Workspace */}
        <Show when={!error() && graph() && graph()!.nodes.length > 0 ? graph() : null}>
          {(data) => (
            <>
              {/* KPI Summary Strip */}
              <div class="grid grid-cols-2 gap-3 lg:grid-cols-4">
                <MetricCard
                  label="Concepts"
                  value={visibleNodes().length}
                  subtitle={
                    selectedDomain()
                      ? `of ${data().nodes.length} in deck`
                      : `across ${data().domains.length} domains`
                  }
                />
                <MetricCard
                  label="Semantic Links"
                  value={visibleEdges().length}
                  subtitle={`at >= ${minSimPercent()[0] ?? 12}% similarity`}
                />
                <MetricCard
                  label="Cross-Domain Bridges"
                  value={visibleBridgeCount()}
                  delta={visibleBridgeCount() > 0 ? "Active" : undefined}
                  deltaTone="positive"
                  subtitle="Links spanning domains"
                />
                <MetricCard
                  label="Embedding Engine"
                  value={backendLabel()}
                  subtitle={`${data().status.dimensions}d · ${data().status.indexedCards}/${data().status.totalCards} indexed`}
                />
              </div>

              {/* Filter & Threshold Controls */}
              <Card>
                <CardContent class="flex flex-col gap-3 p-3.5 sm:p-4">
                  <div class="grid grid-cols-1 gap-3 md:grid-cols-[minmax(0,1fr)_14rem_auto] md:items-center">
                    {/* Search Input (>= 16px on mobile) */}
                    <div class="relative min-w-0">
                      <IconSearch
                        size={16}
                        class="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-muted-foreground"
                      />
                      <Input
                        type="search"
                        aria-label="Highlight concepts in graph"
                        placeholder="Highlight concepts, tags, or domains..."
                        value={search()}
                        onInput={(e) => setSearch(e.currentTarget.value)}
                        class="pr-11 pl-9 text-base sm:text-sm md:pr-9"
                      />
                      <Show when={search().length > 0}>
                        <IconButton
                          label="Clear concept highlight"
                          variant="ghost"
                          size="sm"
                          onClick={() => setSearch("")}
                          class="absolute top-1/2 right-0 -translate-y-1/2 md:right-1.5 md:size-7"
                        >
                          <IconX size={14} />
                        </IconButton>
                      </Show>
                    </div>

                    {/* Similarity Threshold Slider */}
                    <div class="min-w-0">
                      <Slider
                        label="Min similarity"
                        min={5}
                        max={85}
                        step={5}
                        value={minSimPercent()}
                        onChange={setMinSimPercent}
                        showValue
                        formatValue={(vals) => `${vals[0] ?? 12}%`}
                        data-testid="similarity-threshold-slider"
                      />
                    </div>

                    {/* Cross-Domain Bridges Toggle */}
                    <div class="flex items-center justify-between gap-2 md:justify-end">
                      <Switch
                        checked={bridgesOnly()}
                        onChange={setBridgesOnly}
                        label="Bridges only"
                        data-testid="bridges-only-switch"
                      />
                    </div>
                  </div>

                  {/* Domain Filter Pills */}
                  <div
                    class="no-scrollbar -mx-3.5 flex items-center gap-1.5 overflow-x-auto px-3.5 sm:mx-0 sm:px-0"
                    role="group"
                    aria-label="Filter concept graph by domain"
                  >
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedDomain("");
                        setFocusNeighborhood(false);
                      }}
                      aria-pressed={selectedDomain() === ""}
                      class={cn(
                        "inline-flex min-h-[44px] shrink-0 items-center gap-1.5 rounded-full border px-3.5 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring md:min-h-[34px] md:px-3",
                        selectedDomain() === ""
                          ? "border-primary bg-primary text-primary-foreground"
                          : "border-border bg-card text-foreground hover:bg-accent",
                      )}
                    >
                      <span>All Domains</span>
                    </button>

                    <For each={data().domains}>
                      {(domain) => {
                        const active = () => selectedDomain() === domain.slug;
                        return (
                          <button
                            type="button"
                            onClick={() => {
                              setSelectedDomain(domain.slug);
                              setFocusNeighborhood(false);
                              if (selectedNode()?.domainSlug !== domain.slug) {
                                setSelectedNodeId(null);
                              }
                            }}
                            aria-pressed={active()}
                            class={cn(
                              "inline-flex min-h-[44px] shrink-0 items-center gap-1.5 rounded-full border px-3.5 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring md:min-h-[34px] md:px-3",
                              active()
                                ? "border-primary bg-primary text-primary-foreground"
                                : "border-border bg-card text-foreground hover:bg-accent",
                            )}
                          >
                            <span
                              class="size-2 shrink-0 rounded-full"
                              style={{
                                "background-color": active()
                                  ? "currentColor"
                                  : getDomainAccentColor(domain.color),
                              }}
                              aria-hidden="true"
                            />
                            <span class="whitespace-nowrap">
                              {shortenDomainName(domain.name)}
                            </span>
                            <span
                              class={cn(
                                "rounded-full px-1.5 py-0.5 text-[11px] leading-none tabular-nums",
                                active()
                                  ? "bg-primary-foreground/20 text-primary-foreground"
                                  : "bg-muted text-muted-foreground",
                              )}
                            >
                              {domain.nodeCount}
                            </span>
                          </button>
                        );
                      }}
                    </For>
                  </div>
                </CardContent>
              </Card>

              {/* Main Split: Interactive SVG Canvas + Selected Concept Inspector */}
              <div class="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_21rem] lg:items-start">
                {/* Interactive Graph Canvas */}
                <Card class="overflow-hidden">
                  {/* Dedicated Focus Neighborhood Banner (never overlaps zoom controls on mobile) */}
                  <Show when={focusNeighborhood() && selectedNode()}>
                    {(sel) => (
                      <div
                        data-testid="graph-focus-banner"
                        class="flex flex-wrap items-center justify-between gap-2 border-b border-primary/30 bg-primary/10 px-3.5 py-2 text-xs"
                      >
                        <span class="min-w-0 truncate font-medium text-foreground">
                          Focused neighborhood: {sel().term}
                        </span>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => setFocusNeighborhood(false)}
                          class="min-h-[44px] shrink-0 px-3 text-xs md:min-h-[30px]"
                          data-testid="graph-show-all-btn"
                        >
                          Show all
                        </Button>
                      </div>
                    )}
                  </Show>

                  <div class="relative bg-card">
                    {/* Pan & Zoom Controls */}
                    <div
                      class="absolute top-3 right-3 z-10 flex items-center gap-1 rounded-lg border border-border bg-card/90 p-1 shadow-sm backdrop-blur-sm"
                      role="group"
                      aria-label="Graph zoom controls"
                    >
                      <IconButton
                        label="Zoom in"
                        variant="ghost"
                        size="sm"
                        onClick={() => handleZoomBy(1.22)}
                      >
                        <IconPlus size={15} />
                      </IconButton>
                      <IconButton
                        label="Zoom out"
                        variant="ghost"
                        size="sm"
                        onClick={() => handleZoomBy(0.82)}
                      >
                        <IconMinus size={15} />
                      </IconButton>
                      <IconButton
                        label="Reset graph view"
                        variant="ghost"
                        size="sm"
                        onClick={handleResetView}
                      >
                        <IconRefresh size={14} />
                      </IconButton>
                    </div>

                    <svg
                      ref={(el) => {
                        svgEl = el;
                        canvasResizeObserver?.disconnect();
                        const updateSize = () => {
                          const rect = el.getBoundingClientRect();
                          if (rect.width > 0 && rect.height > 0) {
                            setCanvasSize({ width: rect.width, height: rect.height });
                          }
                        };
                        updateSize();
                        if (typeof ResizeObserver !== "undefined") {
                          canvasResizeObserver = new ResizeObserver(updateSize);
                          canvasResizeObserver.observe(el);
                        }
                      }}
                      data-testid="concept-graph-canvas"
                      viewBox={`0 0 ${CANVAS_W} ${CANVAS_H}`}
                      role="img"
                      aria-label={`Semantic concept graph showing ${visibleNodes().length} concepts and ${visibleEdges().length} semantic connections`}
                      onPointerDown={handlePointerDown}
                      onPointerMove={handlePointerMove}
                      onPointerUp={handlePointerUp}
                      onPointerCancel={handlePointerUp}
                      onWheel={handleWheel}
                      class={cn(
                        "block h-[340px] w-full touch-none select-none sm:h-[430px]",
                        dragging() ? "cursor-grabbing" : "cursor-grab",
                      )}
                    >
                      <defs>
                        <pattern
                          id="voka-graph-grid"
                          width="32"
                          height="32"
                          patternUnits="userSpaceOnUse"
                        >
                          <circle
                            cx="16"
                            cy="16"
                            r="1"
                            fill="var(--border)"
                            opacity="0.55"
                          />
                        </pattern>
                      </defs>

                      <rect
                        x="0"
                        y="0"
                        width={CANVAS_W}
                        height={CANVAS_H}
                        fill="url(#voka-graph-grid)"
                      />

                      <g
                        transform={`translate(${CANVAS_W / 2 + pan().x}, ${CANVAS_H / 2 + pan().y}) scale(${zoom()}) translate(${-CANVAS_W / 2}, ${-CANVAS_H / 2})`}
                      >
                        {/* Semantic Edges */}
                        <For each={visibleEdges()}>
                          {(edge) => {
                            const src = () => nodeById().get(edge.source);
                            const dst = () => nodeById().get(edge.target);
                            const highlighted = () => isEdgeHighlighted(edge);
                            const dimmed = () => isEdgeDimmed(edge);
                            const strokeWidth = () => {
                              const base = 1.2 + Math.min(2.2, edge.similarity * 5.2);
                              return highlighted() ? base + 1.2 : base;
                            };
                            const strokeOpacity = () => {
                              if (dimmed()) return 0.1;
                              if (highlighted()) return 0.95;
                              if (edge.crossDomain) return 0.72;
                              return 0.36 + Math.min(0.32, edge.similarity * 0.8);
                            };

                            const edgePair = () => {
                              const s = src();
                              const d = dst();
                              return s && d ? { src: s, dst: d } : null;
                            };

                            return (
                              <Show when={edgePair()}>
                                {(pair) => {
                                  const p1 = () => nodeCoord(pair().src);
                                  const p2 = () => nodeCoord(pair().dst);
                                  const midX = () => (p1().cx + p2().cx) / 2;
                                  const midY = () => (p1().cy + p2().cy) / 2;
                                  return (
                                    <g>
                                      <line
                                        data-testid="graph-edge"
                                        data-cross-domain={edge.crossDomain ? "true" : "false"}
                                        x1={p1().cx}
                                        y1={p1().cy}
                                        x2={p2().cx}
                                        y2={p2().cy}
                                        stroke={
                                          edge.crossDomain
                                            ? "var(--primary)"
                                            : "var(--muted-foreground)"
                                        }
                                        stroke-width={strokeWidth()}
                                        stroke-opacity={strokeOpacity()}
                                        stroke-dasharray={edge.crossDomain ? "6 4" : undefined}
                                        stroke-linecap="round"
                                      />
                                      <Show when={highlighted()}>
                                        <g transform={`translate(${midX()}, ${midY()})`}>
                                          <rect
                                            x="-21"
                                            y="-10"
                                            width="42"
                                            height="20"
                                            rx="10"
                                            fill="var(--card)"
                                            stroke={
                                              edge.crossDomain
                                                ? "var(--primary)"
                                                : "var(--border)"
                                            }
                                            stroke-width="1.2"
                                          />
                                          <text
                                            x="0"
                                            y="4"
                                            text-anchor="middle"
                                            font-size="11"
                                            font-weight="700"
                                            fill="var(--foreground)"
                                          >
                                            {Math.round(edge.similarity * 100)}%
                                          </text>
                                        </g>
                                      </Show>
                                    </g>
                                  );
                                }}
                              </Show>
                            );
                          }}
                        </For>

                        {/* Concept Nodes */}
                        <For each={visibleNodes()}>
                          {(node) => {
                            const pos = nodeCoord(node);
                            const r = () => nodeRadius(node);
                            const isSelected = () => selectedNodeId() === node.id;
                            const isFocused = () => focusedNodeId() === node.id;
                            const isNeighbor = () => selectedNeighborIds().has(node.id);
                            const dimmed = () => isNodeDimmed(node);
                            const hasVisibleBridge = () => visibleBridgeNodeIds().has(node.id);
                            const accent = getDomainAccentColor(node.domainColor);

                            return (
                              <g
                                data-testid="graph-node"
                                data-node-id={node.id}
                                role="button"
                                tabIndex={0}
                                aria-label={`${node.term}, ${node.domainName}, ${stateLabel(node.state)}`}
                                aria-pressed={isSelected()}
                                transform={`translate(${pos.cx}, ${pos.cy})`}
                                opacity={dimmed() ? 0.22 : 1}
                                class="cursor-pointer focus:outline-none"
                                onFocus={() => setFocusedNodeId(node.id)}
                                onBlur={() =>
                                  setFocusedNodeId((cur) => (cur === node.id ? null : cur))
                                }
                                onClick={(e) => {
                                  e.stopPropagation();
                                  selectNode(node.id);
                                }}
                                onKeyDown={(e) => {
                                  if (e.key === "Enter" || e.code === "Space") {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    selectNode(node.id);
                                  }
                                }}
                              >
                                {/* Viewport-aware transparent hit area (>= 44px on mobile & desktop) */}
                                <circle
                                  data-testid="graph-node-hit"
                                  r={nodeHitRadius(r())}
                                  fill="transparent"
                                />

                                {/* Visible keyboard focus indicator (WCAG 2.4.7) */}
                                <Show when={isFocused()}>
                                  <circle
                                    r={r() + 9}
                                    fill="none"
                                    stroke="var(--ring)"
                                    stroke-width="2.5"
                                    stroke-dasharray="4 3"
                                  />
                                </Show>

                                {/* Selection / Mastered Halo */}
                                <Show when={isSelected() || isNeighbor() || node.mastered}>
                                  <circle
                                    r={r() + (isSelected() ? 6 : 4)}
                                    fill="none"
                                    stroke={
                                      isSelected()
                                        ? "var(--foreground)"
                                        : node.mastered
                                          ? "var(--success)"
                                          : accent
                                    }
                                    stroke-width={isSelected() ? 2.2 : 1.5}
                                    stroke-dasharray={
                                      !isSelected() && node.mastered ? "3 2" : undefined
                                    }
                                    opacity={isSelected() ? 0.95 : 0.7}
                                  />
                                </Show>

                                {/* Node Circle */}
                                <circle
                                  r={r()}
                                  fill={accent}
                                  stroke="var(--card)"
                                  stroke-width="2"
                                />

                                {/* Cross-domain bridge dot indicator (derived from active visible edges) */}
                                <Show when={hasVisibleBridge()}>
                                  <circle
                                    cx={r() * 0.72}
                                    cy={-r() * 0.72}
                                    r="3.5"
                                    fill="var(--primary)"
                                    stroke="var(--card)"
                                    stroke-width="1.4"
                                  />
                                </Show>

                                {/* Term Label with theme-adaptive halo */}
                                <text
                                  y={r() + 17}
                                  text-anchor="middle"
                                  font-size={isSelected() ? "14.5" : "13.5"}
                                  font-weight={isSelected() || isNeighbor() ? "700" : "600"}
                                  fill="var(--foreground)"
                                  class="voka-graph-label pointer-events-none"
                                >
                                  {truncateLabel(node.term, isSelected() ? 26 : 19)}
                                </text>
                              </g>
                            );
                          }}
                        </For>
                      </g>
                    </svg>

                    {/* Canvas Footer Legend */}
                    <div class="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 bg-muted/20 px-3.5 py-2 text-[11px] text-muted-foreground">
                      <div class="flex flex-wrap items-center gap-3">
                        <span class="inline-flex items-center gap-1.5">
                          <span
                            class="inline-block h-0.5 w-4 rounded bg-muted-foreground/70"
                            aria-hidden="true"
                          />
                          <span>Same domain</span>
                        </span>
                        <span class="inline-flex items-center gap-1.5">
                          <span
                            class="inline-block h-0.5 w-4 border-t-2 border-dashed border-primary"
                            aria-hidden="true"
                          />
                          <span>Cross-domain bridge</span>
                        </span>
                        <span class="inline-flex items-center gap-1.5">
                          <span
                            class="inline-block size-2.5 rounded-full border border-dashed border-success"
                            aria-hidden="true"
                          />
                          <span>Mastered</span>
                        </span>
                      </div>
                      <span class="tabular-nums">{Math.round(zoom() * 100)}% zoom</span>
                    </div>
                  </div>
                </Card>

                {/* Docked Selected Concept Inspector / Bridge Discovery Panel */}
                <Card data-testid="graph-inspector-panel">
                  <Show
                    when={selectedNode()}
                    fallback={
                      <>
                        <CardHeader class="pb-3">
                          <CardTitle class="text-base">Cross-Domain Bridges</CardTitle>
                          <CardDescription>
                            Tap any node on the graph or pick a bridge below to explore connections.
                          </CardDescription>
                        </CardHeader>
                        <CardContent class="flex flex-col gap-2">
                          <Show
                            when={topBridges().length > 0}
                            fallback={
                              <p class="py-3 text-sm text-muted-foreground">
                                Lower the similarity threshold or clear the domain filter to reveal cross-domain bridges.
                              </p>
                            }
                          >
                            <For each={topBridges()}>
                              {({ edge, source, target }) => (
                                <button
                                  type="button"
                                  onClick={() => selectNode(source.id)}
                                  class="flex min-h-[44px] w-full flex-col gap-1 rounded-lg border border-border/75 bg-muted/20 p-2.5 text-left transition-colors hover:border-primary/50 hover:bg-accent/40 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
                                >
                                  <div class="flex items-center justify-between gap-2">
                                    <span class="truncate text-xs font-semibold text-foreground">
                                      {source.term}
                                    </span>
                                    <Badge variant="info" class="shrink-0 px-1.5 py-0 text-[10px] tabular-nums">
                                      {Math.round(edge.similarity * 100)}%
                                    </Badge>
                                  </div>
                                  <div class="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                                    <span
                                      class="size-1.5 shrink-0 rounded-full"
                                      style={{
                                        "background-color": getDomainAccentColor(source.domainColor),
                                      }}
                                    />
                                    <span class="truncate">
                                      {shortenDomainName(source.domainName)}
                                    </span>
                                    <IconArrowRight size={10} class="shrink-0" />
                                    <span
                                      class="size-1.5 shrink-0 rounded-full"
                                      style={{
                                        "background-color": getDomainAccentColor(target.domainColor),
                                      }}
                                    />
                                    <span class="truncate font-medium text-foreground">
                                      {target.term}
                                    </span>
                                  </div>
                                </button>
                              )}
                            </For>
                          </Show>
                        </CardContent>
                      </>
                    }
                  >
                    {(node) => (
                      <>
                        <CardHeader class="pb-3">
                          <div class="mb-1 flex flex-wrap items-center justify-between gap-2">
                            <span class="inline-flex max-w-full items-center gap-1.5 rounded-full border border-border bg-muted/60 px-2.5 py-0.5 text-[11px] font-medium text-foreground">
                              <span
                                class="size-2 shrink-0 rounded-full"
                                style={{
                                  "background-color": getDomainAccentColor(node().domainColor),
                                }}
                                aria-hidden="true"
                              />
                              <Dynamic component={getDomainIcon(node().domainIcon)} size={12} />
                              <span class="truncate">
                                {shortenDomainName(node().domainName)}
                              </span>
                            </span>
                            <div class="flex items-center gap-1.5">
                              <Badge variant={stateBadgeVariant(node().state)} class="text-[11px]">
                                {node().mastered ? "Mastered" : stateLabel(node().state)}
                              </Badge>
                              <IconButton
                                label="Clear selection"
                                variant="ghost"
                                size="sm"
                                onClick={() => {
                                  setSelectedNodeId(null);
                                  setFocusNeighborhood(false);
                                }}
                                class="md:size-7"
                              >
                                <IconX size={14} />
                              </IconButton>
                            </div>
                          </div>
                          <CardTitle class="text-lg leading-snug">{node().term}</CardTitle>
                          <CardDescription class="line-clamp-3 text-xs leading-relaxed">
                            {node().shortDefinition}
                          </CardDescription>
                        </CardHeader>

                        <CardContent class="flex flex-col gap-3">
                          {/* Quick Action Row */}
                          <div class="grid grid-cols-2 gap-1.5">
                            <Button
                              size="sm"
                              variant={focusNeighborhood() ? "default" : "outline"}
                              onClick={() => setFocusNeighborhood((v) => !v)}
                              class="gap-1 text-xs"
                            >
                              <IconEye size={13} />
                              <span>{focusNeighborhood() ? "Show All" : "Focus"}</span>
                            </Button>
                            <Button
                              size="sm"
                              variant="outline"
                              loading={inspectLoading()}
                              onClick={() => void openFullCard(node().id)}
                              class="gap-1 text-xs"
                            >
                              <IconBookOpen size={13} />
                              <span>Inspect Card</span>
                            </Button>
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() => props.onStudyDomain(node().domainSlug)}
                              class="gap-1 text-xs"
                            >
                              <IconLayers size={13} />
                              <span>Study Domain</span>
                            </Button>
                            <Button
                              size="sm"
                              variant="secondary"
                              onClick={() => void openTutorForNode(node().id)}
                              class="gap-1 text-xs"
                            >
                              <IconSparkles size={13} />
                              <span>Ask AI</span>
                            </Button>
                          </div>

                          {/* Connected Neighbors */}
                          <div class="space-y-2 border-t border-border/70 pt-3">
                            <div class="flex items-center justify-between text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                              <span>Connected Terms</span>
                              <span class="tabular-nums">{selectedRelatedFromGraph().length}</span>
                            </div>

                            <Show
                              when={selectedRelatedFromGraph().length > 0}
                              fallback={
                                <p class="text-xs text-muted-foreground">
                                  No links above {minSimPercent()[0] ?? 12}% similarity. Lower the slider to reveal weaker neighbors.
                                </p>
                              }
                            >
                              <div class="flex max-h-60 flex-col gap-1.5 overflow-y-auto pr-0.5">
                                <For each={selectedRelatedFromGraph()}>
                                  {({ node: neighbor, edge }) => (
                                    <button
                                      type="button"
                                      onClick={() => selectNode(neighbor.id)}
                                      class="flex min-h-[44px] w-full items-center justify-between gap-2 rounded-lg border border-border/75 bg-muted/20 px-2.5 py-1.5 text-left transition-colors hover:border-primary/45 hover:bg-accent/40 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
                                    >
                                      <div class="min-w-0 flex-1">
                                        <div class="flex items-center gap-1.5">
                                          <span
                                            class="size-2 shrink-0 rounded-full"
                                            style={{
                                              "background-color": getDomainAccentColor(
                                                neighbor.domainColor,
                                              ),
                                            }}
                                            aria-hidden="true"
                                          />
                                          <span class="truncate text-xs font-medium text-foreground">
                                            {neighbor.term}
                                          </span>
                                        </div>
                                        <p class="truncate text-[10px] text-muted-foreground">
                                          {shortenDomainName(neighbor.domainName)}
                                        </p>
                                      </div>
                                      <div class="flex shrink-0 items-center gap-1 tabular-nums">
                                        <Show when={edge.crossDomain}>
                                          <Badge variant="info" class="px-1.5 py-0 text-[10px]">
                                            Bridge
                                          </Badge>
                                        </Show>
                                        <Badge variant="secondary" class="px-1.5 py-0 text-[10px]">
                                          {Math.round(edge.similarity * 100)}%
                                        </Badge>
                                      </div>
                                    </button>
                                  )}
                                </For>
                              </div>
                            </Show>
                          </div>
                        </CardContent>
                      </>
                    )}
                  </Show>
                </Card>
              </div>

              {/* Accessible Keyboard-Navigable Concept Directory */}
              <Card>
                <CardHeader class="pb-3">
                  <div class="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <CardTitle class="text-base">Concept Directory</CardTitle>
                      <CardDescription>
                        Accessible list selector sorted by cross-domain bridges and semantic degree.
                      </CardDescription>
                    </div>
                    <Badge variant="secondary" class="tabular-nums">
                      {directoryNodes().length} concepts
                    </Badge>
                  </div>
                </CardHeader>
                <CardContent>
                  <div class="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                    <For each={directoryNodes()}>
                      {(node) => {
                        const isSelected = () => selectedNodeId() === node.id;
                        const links = () => adjacencyByNodeId().get(node.id) ?? [];
                        const bridges = () =>
                          links().filter((item) => item.edge.crossDomain).length;

                        return (
                          <button
                            type="button"
                            onClick={() => selectNode(node.id)}
                            aria-pressed={isSelected()}
                            class={cn(
                              "flex min-h-[44px] w-full items-center justify-between gap-2 rounded-lg border px-3 py-2 text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring",
                              isSelected()
                                ? "border-primary bg-primary/10 text-foreground"
                                : "border-border/75 bg-card text-foreground hover:border-primary/40 hover:bg-accent/40",
                            )}
                          >
                            <div class="min-w-0 flex-1">
                              <div class="flex items-center gap-1.5">
                                <span
                                  class="size-2 shrink-0 rounded-full"
                                  style={{
                                    "background-color": getDomainAccentColor(node.domainColor),
                                  }}
                                  aria-hidden="true"
                                />
                                <span class="truncate text-sm font-medium">{node.term}</span>
                              </div>
                              <p class="truncate text-[11px] text-muted-foreground">
                                {shortenDomainName(node.domainName)}
                              </p>
                            </div>
                            <div class="flex shrink-0 items-center gap-1 tabular-nums">
                              <Show when={bridges() > 0}>
                                <Badge variant="info" class="px-1.5 py-0 text-[10px]">
                                  {bridges()} bridge{bridges() === 1 ? "" : "s"}
                                </Badge>
                              </Show>
                              <Badge variant="outline" class="px-1.5 py-0 text-[10px]">
                                {links().length}
                              </Badge>
                            </div>
                          </button>
                        );
                      }}
                    </For>
                  </div>
                </CardContent>
              </Card>
            </>
          )}
        </Show>
      </div>

      {/* Full Card Detail Sheet */}
      <Sheet
        open={Boolean(inspectCard())}
        onOpenChange={(open) => {
          if (!open) {
            closeInspectSheet();
          }
        }}
      >
        <SheetContent side="right" class="flex w-[min(94vw,30rem)] flex-col overflow-hidden p-0">
          <Show when={inspectCard()}>
            {(card) => (
              <>
                <div class="shrink-0 border-b border-border px-5 pt-5 pr-12 pb-4">
                  <div class="mb-1.5 flex flex-wrap items-center gap-2">
                    <span class="inline-flex items-center gap-1.5 rounded-full border border-border bg-muted/60 px-2.5 py-0.5 text-xs font-medium text-foreground">
                      <span
                        class="size-2 shrink-0 rounded-full"
                        style={{ "background-color": getDomainAccentColor(card().domainColor) }}
                        aria-hidden="true"
                      />
                      <Dynamic component={getDomainIcon(card().domainIcon)} size={12} />
                      <span>{shortenDomainName(card().domainName)}</span>
                    </span>
                    <Badge variant={stateBadgeVariant(card().state)}>
                      {stateLabel(card().state)}
                    </Badge>
                  </div>
                  <SheetTitle class="text-xl font-bold tracking-tight">
                    {card().term}
                  </SheetTitle>
                </div>

                <div class="min-h-0 flex-1 overflow-y-auto px-5 py-4">
                  <div class="flex flex-col gap-4">
                    <div>
                      <h3 class="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                        Definition
                      </h3>
                      <p class="mt-1 text-sm leading-relaxed text-foreground">
                        {card().shortDefinition}
                      </p>
                    </div>

                    <Show when={card().paraphraseTrigger}>
                      <div class="border-l-2 border-primary/60 pl-3">
                        <h3 class="text-[11px] font-semibold tracking-wider text-primary uppercase">
                          When you reach for this word
                        </h3>
                        <p class="mt-0.5 text-sm leading-relaxed text-muted-foreground">
                          {card().paraphraseTrigger}
                        </p>
                      </div>
                    </Show>

                    <Show when={card().example}>
                      <div class="rounded-lg border border-border/75 bg-muted/35 p-3">
                        <h3 class="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                          Real-world example
                        </h3>
                        <p class="mt-1 text-sm leading-relaxed text-foreground">
                          {card().example}
                        </p>
                      </div>
                    </Show>

                    <Show when={card().diagramType !== "none" && card().diagramContent.trim()}>
                      <div class="space-y-1.5">
                        <h3 class="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                          Diagram
                        </h3>
                        <DiagramView
                          type={card().diagramType}
                          content={card().diagramContent}
                          alt={card().term}
                        />
                      </div>
                    </Show>

                    <RelatedCardsSection
                      cardId={card().id}
                      variant="drawer"
                      onSelectCard={(relId) => {
                        selectNode(relId);
                        void openFullCard(relId);
                      }}
                    />

                    <div class="rounded-xl border border-border bg-muted/25 p-3.5">
                      <h3 class="mb-2.5 text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                        FSRS Memory Stats
                      </h3>
                      <dl class="grid grid-cols-2 gap-3 text-sm tabular-nums">
                        <div>
                          <dt class="text-[11px] text-muted-foreground">Stability</dt>
                          <dd class="font-semibold text-foreground">
                            {card().stability > 0 ? `${card().stability.toFixed(1)}d` : "0d"}
                          </dd>
                        </div>
                        <div>
                          <dt class="text-[11px] text-muted-foreground">Due</dt>
                          <dd class="font-semibold text-foreground">
                            {formatRelativeDue(card().dueAt, card().state)}
                          </dd>
                        </div>
                        <div>
                          <dt class="text-[11px] text-muted-foreground">Reps / Lapses</dt>
                          <dd class="font-semibold text-foreground">
                            {card().reps} / {card().lapses}
                          </dd>
                        </div>
                        <div>
                          <dt class="text-[11px] text-muted-foreground">Last reviewed</dt>
                          <dd class="font-medium text-foreground">
                            {formatShortDate(card().lastReviewAt)}
                          </dd>
                        </div>
                      </dl>
                    </div>
                  </div>
                </div>

                <div class="shrink-0 border-t border-border bg-card px-5 py-3">
                  <div class="flex flex-wrap items-center justify-between gap-2">
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => void openTutorForNode(card().id)}
                      class="gap-1.5"
                    >
                      <IconSparkles size={14} />
                      <span>Ask AI</span>
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        const domainSlug = card().domainSlug;
                        closeInspectSheet();
                        props.onStudyDomain(domainSlug);
                      }}
                      class="gap-1.5"
                    >
                      <IconLayers size={14} />
                      <span>Study Domain</span>
                    </Button>
                  </div>
                </div>
              </>
            )}
          </Show>
        </SheetContent>
      </Sheet>

      {/* Card-Aware AI Tutor Drawer */}
      <CardTutorDrawer
        open={Boolean(tutorCard())}
        onOpenChange={(open) => {
          if (!open) setTutorCard(null);
        }}
        card={tutorCard()}
      />
    </div>
  );
}
