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
  IconMaximize,
  IconRefresh,
  IconSearch,
  IconSparkles,
  IconX,
  IconZoomIn,
  IconZoomOut,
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
import type { TutorCardContext } from "../components/CardTutorDrawer.tsx";
import { DiagramView } from "../components/DiagramView.tsx";
import { DomainFilterBar } from "../components/DomainFilterBar.tsx";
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
import {
  clamp,
  clampCameraPan,
  computeFitCamera,
  computeGraphWorldLayout,
  computeScreenNodeRadius,
  findNearestNodeAtScreenPoint,
  zoomCameraAtPoint,
  type CameraTransform,
  type ProjectedNode,
} from "../lib/graph-layout.ts";
import { computeGraphLod } from "../lib/graph-lod.ts";

export interface GraphViewProps {
  initialFocusCardId?: number | null;
  onClearInitialFocus?: () => void;
  onOpenGlossary: () => void;
  onStudyDomain: (domainSlug: string) => void;
  onOpenTutorForCard?: (card: TutorCardContext) => void;
}

const DEFAULT_CANVAS_W = 860;
const DEFAULT_CANVAS_H = 500;
const INITIAL_DIRECTORY_LIMIT = 48;
const DIRECTORY_PAGE_SIZE = 48;
const FIT_PADDING = { top: 44, right: 28, bottom: 32, left: 28 };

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
  const [hoveredNodeId, setHoveredNodeId] = createSignal<number | null>(null);
  const [focusedNodeId, setFocusedNodeId] = createSignal<number | null>(null);
  const [focusNeighborhood, setFocusNeighborhood] = createSignal(false);
  const [directoryLimit, setDirectoryLimit] = createSignal(INITIAL_DIRECTORY_LIMIT);

  // World-aware camera transform (null means auto-fitted to current layout)
  const [manualCamera, setManualCamera] = createSignal<CameraTransform | null>(null);
  const [dragging, setDragging] = createSignal(false);
  const [canvasSize, setCanvasSize] = createSignal({
    width: DEFAULT_CANVAS_W,
    height: DEFAULT_CANVAS_H,
  });

  // Full Card Detail Sheet
  const [inspectCard, setInspectCard] = createSignal<CardWithPreviewsDTO | null>(null);
  const [inspectLoading, setInspectLoading] = createSignal(false);

  let loadAbort: AbortController | null = null;
  let inspectAbort: AbortController | null = null;
  let tutorAbort: AbortController | null = null;
  let canvasResizeObserver: ResizeObserver | null = null;
  let wheelCleanup: (() => void) | null = null;
  let disposed = false;
  let svgEl: SVGSVGElement | undefined;
  let initializedThreshold = false;

  // Unified pointer state supporting single-pointer pan/tap AND 2-finger pinch-zoom
  const activePointers = new Map<number, { x: number; y: number }>();
  let dragGesture: {
    pointerId: number;
    startX: number;
    startY: number;
    originCamera: CameraTransform;
    moved: boolean;
  } | null = null;
  let pinchGesture: {
    initialDist: number;
    initialMidX: number;
    initialMidY: number;
    originCamera: CameraTransform;
  } | null = null;

  const loadGraph = async (syncThreshold = false) => {
    loadAbort?.abort();
    const controller = new AbortController();
    loadAbort = controller;

    setLoading(true);
    setError(null);
    try {
      // Fetch with low floor and generous edge budget so dense 500-card decks stay rich client-side.
      const data = await fetchConceptGraph(
        { minSimilarity: 0.05, limit: 1200 },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      setGraph(data);
      setManualCamera(null);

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
      setManualCamera(null);
      props.onClearInitialFocus?.();
    }
  });

  onCleanup(() => {
    disposed = true;
    loadAbort?.abort();
    inspectAbort?.abort();
    tutorAbort?.abort();
    canvasResizeObserver?.disconnect();
    wheelCleanup?.();
    wheelCleanup = null;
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
      props.onOpenTutorForCard?.(full);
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

  // Adjacency map over activeEdges (used for neighborhood selection & related list).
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

  const activeHoveredNodeId = createMemo(() => {
    const id = hoveredNodeId();
    if (id === null || !visibleNodeIdSet().has(id)) return null;
    return id;
  });

  const hoveredNeighborIds = createMemo(() => {
    const hovId = activeHoveredNodeId();
    const set = new Set<number>();
    if (hovId === null) return set;
    for (const item of adjacencyByNodeId().get(hovId) ?? []) {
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

  // Reset directory pagination when search or domain filter changes.
  createEffect(() => {
    searchQuery();
    selectedDomain();
    setDirectoryLimit(INITIAL_DIRECTORY_LIMIT);
  });

  // Visible nodes & edges accounting for optional "Focus neighborhood" mode.
  const isFocusModeActive = createMemo(() => Boolean(focusNeighborhood() && selectedNode()));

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

  const visibleDegreeById = createMemo(() => {
    const map = new Map<number, number>();
    for (const edge of visibleEdges()) {
      map.set(edge.source, (map.get(edge.source) ?? 0) + 1);
      map.set(edge.target, (map.get(edge.target) ?? 0) + 1);
    }
    return map;
  });

  const visibleCrossDegreeById = createMemo(() => {
    const map = new Map<number, number>();
    for (const edge of visibleEdges()) {
      if (edge.crossDomain) {
        map.set(edge.source, (map.get(edge.source) ?? 0) + 1);
        map.set(edge.target, (map.get(edge.target) ?? 0) + 1);
      }
    }
    return map;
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

  // Deterministic density-scaled, collision-free world layout for the active visible subgraph.
  const worldLayout = createMemo(() =>
    computeGraphWorldLayout(visibleNodes(), visibleEdges(), {
      mode: isFocusModeActive() ? "focus" : "full",
      focusNodeId: isFocusModeActive() ? selectedNode()?.id ?? null : null,
      degreeById: visibleDegreeById(),
    }),
  );

  // Auto-fit camera whenever the visible subgraph switches mode (domain filter or focus toggle).
  createEffect(() => {
    selectedDomain();
    isFocusModeActive();
    if (isFocusModeActive()) {
      selectedNode()?.id;
    }
    setManualCamera(null);
  });

  const fitCamera = createMemo(() =>
    computeFitCamera(
      worldLayout().bounds,
      canvasSize().width,
      canvasSize().height,
      FIT_PADDING,
    ),
  );

  const effectiveCamera = createMemo(() => {
    const custom = manualCamera();
    if (!custom) return fitCamera();
    return clampCameraPan(
      custom,
      worldLayout().bounds,
      canvasSize().width,
      canvasSize().height,
    );
  });

  const relativeZoom = createMemo(() => {
    const fit = fitCamera().scale;
    return fit > 0 ? effectiveCamera().scale / fit : 1;
  });

  // Determine dimming per node (selected/hovered neighborhood pops with zero dimmed labels).
  const isNodeDimmed = (node: GraphNodeDTO) => {
    const sel = selectedNode();
    const hovId = activeHoveredNodeId();
    if (sel) {
      if (node.id === sel.id || selectedNeighborIds().has(node.id)) return false;
      if (hovId !== null && node.id === hovId) return false;
      return true;
    }
    if (hovId !== null) {
      return node.id !== hovId && !hoveredNeighborIds().has(node.id);
    }
    if (searchQuery()) {
      return !searchMatchIds().has(node.id);
    }
    if (bridgesOnly()) {
      return !visibleBridgeNodeIds().has(node.id);
    }
    return false;
  };

  const isEdgeHighlighted = (edge: GraphEdgeDTO) => {
    const sel = selectedNode();
    if (sel) {
      return edge.source === sel.id || edge.target === sel.id;
    }
    const hovId = activeHoveredNodeId();
    if (hovId !== null) {
      return edge.source === hovId || edge.target === hovId;
    }
    return false;
  };

  const isEdgeDimmed = (edge: GraphEdgeDTO) => {
    const sel = selectedNode();
    if (sel) {
      return edge.source !== sel.id && edge.target !== sel.id;
    }
    const hovId = activeHoveredNodeId();
    if (hovId !== null) {
      return edge.source !== hovId && edge.target !== hovId;
    }
    if (searchQuery()) {
      return !searchMatchIds().has(edge.source) && !searchMatchIds().has(edge.target);
    }
    return false;
  };

  // Project every visible node into exact CSS-pixel screen coordinates.
  const projectedNodes = createMemo<ProjectedNode[]>(() => {
    const layout = worldLayout();
    const cam = effectiveCamera();
    const result: ProjectedNode[] = [];

    for (const node of visibleNodes()) {
      const pos = layout.positions.get(node.id);
      if (!pos) continue;
      result.push({
        node,
        wx: pos.x,
        wy: pos.y,
        worldRadius: pos.worldRadius,
        sx: pos.x * cam.scale + cam.tx,
        sy: pos.y * cam.scale + cam.ty,
        rScreen: computeScreenNodeRadius(pos.worldRadius, cam.scale),
        dimmed: isNodeDimmed(node),
      });
    }
    return result;
  });

  const projectedById = createMemo(() => {
    const map = new Map<number, ProjectedNode>();
    for (const item of projectedNodes()) {
      map.set(item.node.id, item);
    }
    return map;
  });

  const highlightedVisibleEdges = createMemo(() =>
    visibleEdges().filter((edge) => isEdgeHighlighted(edge)),
  );

  const activeFocusedNodeId = createMemo(() => {
    const id = focusedNodeId();
    if (id === null || !visibleNodeIdSet().has(id)) return null;
    return id;
  });

  // Obsidian-style Zoom LOD + strict greedy screen-space label collision culling.
  const lod = createMemo(() =>
    computeGraphLod({
      projectedNodes: projectedNodes(),
      visibleEdges: visibleEdges(),
      domainClusters: worldLayout().domainClusters,
      camera: effectiveCamera(),
      fitScale: fitCamera().scale,
      viewportW: canvasSize().width,
      viewportH: canvasSize().height,
      mode: isFocusModeActive() ? "focus" : "full",
      selectedNodeId: selectedNode()?.id ?? null,
      hoveredNodeId: activeHoveredNodeId(),
      focusedNodeId: activeFocusedNodeId(),
      selectedNeighborIds: selectedNeighborIds(),
      hoveredNeighborIds: hoveredNeighborIds(),
      searchActive: searchQuery().length > 0,
      searchMatchIds: searchMatchIds(),
      bridgesOnly: bridgesOnly(),
      degreeById: visibleDegreeById(),
      crossDegreeById: visibleCrossDegreeById(),
      formatClusterName: shortenDomainName,
    }),
  );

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

  const visibleDirectoryNodes = createMemo(() =>
    directoryNodes().slice(0, directoryLimit()),
  );

  // Camera zoom & fit controls
  const zoomAtPoint = (factor: number, anchorX: number, anchorY: number) => {
    const next = zoomCameraAtPoint(
      effectiveCamera(),
      factor,
      anchorX,
      anchorY,
      fitCamera().scale,
      worldLayout().bounds,
      canvasSize().width,
      canvasSize().height,
    );
    setManualCamera(next);
  };

  const handleZoomBy = (factor: number) => {
    const { width, height } = canvasSize();
    zoomAtPoint(factor, width * 0.5, height * 0.5);
  };

  const handleFitView = () => {
    setManualCamera(null);
  };

  const selectNode = (id: number) => {
    // Capture membership before synchronous SolidJS signal updates recompute visibleNodeIdSet.
    const inDomainScope = domainScopedNodeIds().has(id);
    const wasVisible = visibleNodeIdSet().has(id);

    if (!inDomainScope) {
      setSelectedDomain("");
      setFocusNeighborhood(false);
    } else if (focusNeighborhood() && !wasVisible) {
      setFocusNeighborhood(false);
    }
    setSelectedNodeId(id);
  };

  const getSvgLocalPoint = (clientX: number, clientY: number): { x: number; y: number } | null => {
    if (!svgEl) return null;
    const rect = svgEl.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return {
      x: clientX - rect.left,
      y: clientY - rect.top,
    };
  };

  const handlePointerDown = (event: PointerEvent) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    const pt = getSvgLocalPoint(event.clientX, event.clientY);
    if (!pt || !svgEl) return;

    try {
      svgEl.setPointerCapture(event.pointerId);
    } catch {
      // Ignore synthetic or already-cancelled pointer IDs.
    }
    activePointers.set(event.pointerId, pt);

    if (activePointers.size === 1) {
      dragGesture = {
        pointerId: event.pointerId,
        startX: pt.x,
        startY: pt.y,
        originCamera: effectiveCamera(),
        moved: false,
      };
      pinchGesture = null;
      setDragging(true);
    } else if (activePointers.size === 2) {
      const [p1, p2] = [...activePointers.values()];
      if (p1 && p2) {
        setHoveredNodeId(null);
        pinchGesture = {
          initialDist: Math.max(12, Math.hypot(p2.x - p1.x, p2.y - p1.y)),
          initialMidX: (p1.x + p2.x) * 0.5,
          initialMidY: (p1.y + p2.y) * 0.5,
          originCamera: effectiveCamera(),
        };
        dragGesture = null;
        setDragging(true);
      }
    }
  };

  const handlePointerMove = (event: PointerEvent) => {
    if (!activePointers.has(event.pointerId)) return;
    const pt = getSvgLocalPoint(event.clientX, event.clientY);
    if (!pt) return;
    activePointers.set(event.pointerId, pt);

    if (pinchGesture && activePointers.size >= 2) {
      const [p1, p2] = [...activePointers.values()];
      if (!p1 || !p2) return;
      const dist = Math.max(12, Math.hypot(p2.x - p1.x, p2.y - p1.y));
      const midX = (p1.x + p2.x) * 0.5;
      const midY = (p1.y + p2.y) * 0.5;
      const factor = dist / pinchGesture.initialDist;

      const zoomed = zoomCameraAtPoint(
        pinchGesture.originCamera,
        factor,
        pinchGesture.initialMidX,
        pinchGesture.initialMidY,
        fitCamera().scale,
        worldLayout().bounds,
        canvasSize().width,
        canvasSize().height,
      );
      const panned = clampCameraPan(
        {
          scale: zoomed.scale,
          tx: zoomed.tx + (midX - pinchGesture.initialMidX),
          ty: zoomed.ty + (midY - pinchGesture.initialMidY),
        },
        worldLayout().bounds,
        canvasSize().width,
        canvasSize().height,
      );
      setManualCamera(panned);
      return;
    }

    if (dragGesture && dragGesture.pointerId === event.pointerId) {
      const dx = pt.x - dragGesture.startX;
      const dy = pt.y - dragGesture.startY;
      if (Math.hypot(dx, dy) > 6) {
        if (!dragGesture.moved) {
          setHoveredNodeId(null);
        }
        dragGesture.moved = true;
      }
      if (dragGesture.moved) {
        setManualCamera(
          clampCameraPan(
            {
              scale: dragGesture.originCamera.scale,
              tx: dragGesture.originCamera.tx + dx,
              ty: dragGesture.originCamera.ty + dy,
            },
            worldLayout().bounds,
            canvasSize().width,
            canvasSize().height,
          ),
        );
      }
    }
  };

  const cleanupPointer = (event: PointerEvent): {
    pt: { x: number; y: number } | null;
    wasSingleTap: boolean;
  } => {
    const pt = getSvgLocalPoint(event.clientX, event.clientY);
    const wasSingleTap =
      event.type !== "pointercancel" &&
      dragGesture !== null &&
      dragGesture.pointerId === event.pointerId &&
      !dragGesture.moved &&
      pinchGesture === null;

    activePointers.delete(event.pointerId);
    if (svgEl?.hasPointerCapture(event.pointerId)) {
      try {
        svgEl.releasePointerCapture(event.pointerId);
      } catch {
        // Ignore release errors for cancelled pointers.
      }
    }

    if (activePointers.size < 2 && pinchGesture !== null) {
      pinchGesture = null;
      // Smooth 2->1 finger handoff: re-seed pan drag from the remaining finger.
      const remaining = activePointers.entries().next();
      if (!remaining.done) {
        const [remId, remPt] = remaining.value;
        dragGesture = {
          pointerId: remId,
          startX: remPt.x,
          startY: remPt.y,
          originCamera: effectiveCamera(),
          moved: true,
        };
      }
    }
    if (dragGesture?.pointerId === event.pointerId) {
      dragGesture = null;
    }
    if (activePointers.size === 0) {
      setDragging(false);
    }

    return { pt, wasSingleTap };
  };

  const handlePointerUp = (event: PointerEvent) => {
    const { pt, wasSingleTap } = cleanupPointer(event);
    if (wasSingleTap && pt) {
      // Nearest-node hit resolution gives >= 44px mobile touch targets without neighbor tap stealing.
      const hit = findNearestNodeAtScreenPoint(pt.x, pt.y, projectedNodes(), 24);
      if (hit) {
        selectNode(hit.node.id);
      } else {
        setSelectedNodeId(null);
        setFocusNeighborhood(false);
      }
    }
  };

  const handlePointerCancel = (event: PointerEvent) => {
    cleanupPointer(event);
  };

  const handleWheel = (event: WheelEvent) => {
    event.preventDefault();
    setHoveredNodeId(null);
    const pt = getSvgLocalPoint(event.clientX, event.clientY);
    const factor = event.deltaY < 0 ? 1.14 : 0.88;
    if (pt) {
      zoomAtPoint(factor, pt.x, pt.y);
    } else {
      handleZoomBy(factor);
    }
  };

  const backendLabel = createMemo(() =>
    graph()?.status.backend === "lmstudio" ? "LM Studio" : "Local Semantic",
  );

  // Subtle edge density scaling so dense graphs stay crisp and never turn into cobwebs.
  const edgeBaseOpacity = createMemo(() => {
    const count = visibleEdges().length;
    if (count > 160) return { same: 0.1, bridge: 0.16 };
    if (count > 70) return { same: 0.16, bridge: 0.28 };
    if (count > 30) return { same: 0.25, bridge: 0.44 };
    return { same: 0.36, bridge: 0.64 };
  });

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
              <Skeleton class="h-[360px] w-full rounded-lg sm:h-[480px]" />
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

                  {/* Wrapping, expandable Domain Filter Pills */}
                  <DomainFilterBar
                    domains={data().domains}
                    selectedDomain={selectedDomain()}
                    onSelectDomain={(slug) => {
                      setSelectedDomain(slug);
                      setFocusNeighborhood(false);
                      setHoveredNodeId(null);
                      if (slug && selectedNode()?.domainSlug !== slug) {
                        setSelectedNodeId(null);
                      }
                    }}
                    ariaLabel="Filter concept graph by domain"
                    allLabel="All Domains"
                    allCount={data().nodes.length}
                    getCount={(domain) => domain.nodeCount}
                  />
                </CardContent>
              </Card>

              {/* Main Split: Interactive SVG Canvas + Selected Concept Inspector */}
              <div class="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_21rem] lg:items-start">
                {/* Interactive Graph Canvas */}
                <Card class="overflow-hidden">
                  {/* Dedicated Focus Neighborhood Banner (never overlaps zoom controls on mobile) */}
                  <Show when={isFocusModeActive() && selectedNode()}>
                    {(sel) => (
                      <div
                        data-testid="graph-focus-banner"
                        class="flex flex-wrap items-center justify-between gap-2 border-b border-primary/30 bg-primary/10 px-3.5 py-2 text-xs"
                      >
                        <span class="min-w-0 truncate font-medium text-foreground">
                          Focused neighborhood: {sel().term} ({selectedRelatedFromGraph().length}{" "}
                          connected)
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
                    {/* Pan, Zoom & Fit View Controls */}
                    <div
                      class="absolute top-3 right-3 z-10 flex items-center gap-1 rounded-lg border border-border bg-card/90 p-1 shadow-sm backdrop-blur-sm"
                      role="group"
                      aria-label="Graph zoom controls"
                    >
                      <IconButton
                        label="Zoom in"
                        variant="ghost"
                        size="sm"
                        onClick={() => handleZoomBy(1.28)}
                      >
                        <IconZoomIn size={15} />
                      </IconButton>
                      <IconButton
                        label="Zoom out"
                        variant="ghost"
                        size="sm"
                        onClick={() => handleZoomBy(0.78)}
                      >
                        <IconZoomOut size={15} />
                      </IconButton>
                      <IconButton
                        label="Fit graph to view"
                        variant="ghost"
                        size="sm"
                        onClick={handleFitView}
                        data-testid="graph-fit-view-btn"
                      >
                        <IconMaximize size={14} />
                      </IconButton>
                    </div>

                    <svg
                      ref={(el) => {
                        svgEl = el;
                        canvasResizeObserver?.disconnect();
                        wheelCleanup?.();
                        const updateSize = () => {
                          const rect = el.getBoundingClientRect();
                          if (rect.width > 0 && rect.height > 0) {
                            setCanvasSize({
                              width: Math.round(rect.width),
                              height: Math.round(rect.height),
                            });
                          }
                        };
                        updateSize();
                        if (typeof ResizeObserver !== "undefined") {
                          canvasResizeObserver = new ResizeObserver(updateSize);
                          canvasResizeObserver.observe(el);
                        }
                        el.addEventListener("wheel", handleWheel, { passive: false });
                        wheelCleanup = () => el.removeEventListener("wheel", handleWheel);
                      }}
                      data-testid="concept-graph-canvas"
                      viewBox={`0 0 ${canvasSize().width} ${canvasSize().height}`}
                      role="img"
                      aria-label={`Semantic concept graph showing ${visibleNodes().length} concepts and ${visibleEdges().length} semantic connections`}
                      onPointerDown={handlePointerDown}
                      onPointerMove={handlePointerMove}
                      onPointerUp={handlePointerUp}
                      onPointerCancel={handlePointerCancel}
                      onPointerLeave={() => setHoveredNodeId(null)}
                      class={cn(
                        "block h-[360px] w-full touch-none select-none sm:h-[470px] lg:h-[510px]",
                        dragging() ? "cursor-grabbing" : "cursor-grab",
                      )}
                    >
                      <defs>
                        <pattern
                          id="voka-graph-grid"
                          width="28"
                          height="28"
                          patternUnits="userSpaceOnUse"
                        >
                          <circle
                            cx="14"
                            cy="14"
                            r="1"
                            fill="var(--border)"
                            opacity="0.45"
                          />
                        </pattern>
                      </defs>

                      <rect
                        x="0"
                        y="0"
                        width={canvasSize().width}
                        height={canvasSize().height}
                        fill="url(#voka-graph-grid)"
                      />

                      {/* Layer 1: Semantic Edges (stable keyed nodes; highlighted neighborhood overlaid on top) */}
                      <g data-testid="graph-edges-layer">
                        <For each={visibleEdges()}>
                          {(edge) => {
                            const endpoints = () => {
                              const s = projectedById().get(edge.source);
                              const d = projectedById().get(edge.target);
                              return s && d ? { src: s, dst: d } : null;
                            };
                            const highlighted = () => isEdgeHighlighted(edge);
                            const dimmed = () => isEdgeDimmed(edge);
                            const strokeWidth = () => {
                              const denseScale =
                                visibleEdges().length > 160
                                  ? 0.72
                                  : visibleEdges().length > 90
                                    ? 0.85
                                    : 1.05;
                              return denseScale + Math.min(0.65, edge.similarity * 1.1);
                            };
                            const strokeOpacity = () => {
                              if (highlighted()) return 0;
                              if (dimmed()) return 0.05;
                              const base = edgeBaseOpacity();
                              return edge.crossDomain ? base.bridge : base.same;
                            };

                            return (
                              <Show when={endpoints()}>
                                {(pair) => (
                                  <line
                                    data-testid="graph-edge"
                                    data-cross-domain={edge.crossDomain ? "true" : "false"}
                                    data-highlighted={highlighted() ? "true" : "false"}
                                    x1={pair().src.sx}
                                    y1={pair().src.sy}
                                    x2={pair().dst.sx}
                                    y2={pair().dst.sy}
                                    stroke={
                                      edge.crossDomain
                                        ? "var(--primary)"
                                        : "var(--muted-foreground)"
                                    }
                                    stroke-width={strokeWidth()}
                                    stroke-opacity={strokeOpacity()}
                                    stroke-dasharray={edge.crossDomain ? "5 4" : undefined}
                                    stroke-linecap="round"
                                  />
                                )}
                              </Show>
                            );
                          }}
                        </For>

                        <For each={highlightedVisibleEdges()}>
                          {(edge) => {
                            const endpoints = () => {
                              const s = projectedById().get(edge.source);
                              const d = projectedById().get(edge.target);
                              return s && d ? { src: s, dst: d } : null;
                            };
                            const strokeWidth = () =>
                              1.7 + Math.min(1.3, edge.similarity * 2.4);

                            return (
                              <Show when={endpoints()}>
                                {(pair) => (
                                  <line
                                    class="pointer-events-none"
                                    x1={pair().src.sx}
                                    y1={pair().src.sy}
                                    x2={pair().dst.sx}
                                    y2={pair().dst.sy}
                                    stroke={
                                      edge.crossDomain
                                        ? "var(--primary)"
                                        : "var(--foreground)"
                                    }
                                    stroke-width={strokeWidth()}
                                    stroke-opacity="0.9"
                                    stroke-dasharray={edge.crossDomain ? "5 4" : undefined}
                                    stroke-linecap="round"
                                  />
                                )}
                              </Show>
                            );
                          }}
                        </For>
                      </g>

                      {/* Layer 2: Concept Nodes (stable keyed GraphNodeDTO references so hover/click never detaches DOM) */}
                      <g data-testid="graph-nodes-layer">
                        <For each={visibleNodes()}>
                          {(node) => {
                            const projected = () => projectedById().get(node.id);
                            const sx = () => projected()?.sx ?? 0;
                            const sy = () => projected()?.sy ?? 0;
                            const rScreen = () => projected()?.rScreen ?? 6;
                            const dimmed = () => projected()?.dimmed ?? false;
                            const isSelected = () => selectedNodeId() === node.id;
                            const isHovered = () => activeHoveredNodeId() === node.id;
                            const isFocused = () => focusedNodeId() === node.id;
                            const isNeighbor = () =>
                              selectedNeighborIds().has(node.id) ||
                              (selectedNodeId() === null && hoveredNeighborIds().has(node.id));
                            const hasVisibleBridge = () => visibleBridgeNodeIds().has(node.id);
                            const accent = getDomainAccentColor(node.domainColor);
                            const hitR = () => Math.max(rScreen() + 6, 23);

                            return (
                              <Show when={projected()}>
                                <g
                                  data-testid="graph-node"
                                  data-node-id={node.id}
                                  data-dimmed={dimmed() ? "true" : "false"}
                                  role="button"
                                  tabIndex={0}
                                  aria-label={`${node.term}, ${node.domainName}, ${stateLabel(node.state)}`}
                                  aria-pressed={isSelected()}
                                  transform={`translate(${sx()}, ${sy()})`}
                                  opacity={dimmed() ? 0.17 : 1}
                                  class="cursor-pointer focus:outline-none"
                                  onFocus={() => setFocusedNodeId(node.id)}
                                  onBlur={() =>
                                    setFocusedNodeId((cur) => (cur === node.id ? null : cur))
                                  }
                                  onPointerEnter={(e) => {
                                    if (e.pointerType === "mouse") {
                                      setHoveredNodeId(node.id);
                                    }
                                  }}
                                  onPointerLeave={(e) => {
                                    if (e.pointerType === "mouse") {
                                      setHoveredNodeId((cur) => (cur === node.id ? null : cur));
                                    }
                                  }}
                                  onKeyDown={(e) => {
                                    if (e.key === "Enter" || e.code === "Space") {
                                      e.preventDefault();
                                      e.stopPropagation();
                                      selectNode(node.id);
                                    }
                                  }}
                                >
                                  {/* >= 44px mobile touch target marker (actual hit resolved via nearest-node tap) */}
                                  <circle
                                    data-testid="graph-node-hit"
                                    r={hitR()}
                                    fill="transparent"
                                    pointer-events="none"
                                  />

                                  {/* Visible keyboard focus indicator (WCAG 2.4.7) */}
                                  <Show when={isFocused()}>
                                    <circle
                                      r={rScreen() + 6}
                                      fill="none"
                                      stroke="var(--ring)"
                                      stroke-width="2"
                                      stroke-dasharray="4 3"
                                    />
                                  </Show>

                                  {/* Selection / Hover / Mastered Ring */}
                                  <Show
                                    when={
                                      isSelected() ||
                                      isHovered() ||
                                      (isNeighbor() && !dimmed()) ||
                                      (node.mastered && !dimmed() && rScreen() >= 4.5)
                                    }
                                  >
                                    <circle
                                      r={rScreen() + (isSelected() ? 4.5 : 3)}
                                      fill="none"
                                      stroke={
                                        isSelected() || isHovered()
                                          ? "var(--foreground)"
                                          : node.mastered
                                            ? "var(--success)"
                                            : accent
                                      }
                                      stroke-width={isSelected() ? 2 : 1.3}
                                      stroke-dasharray={
                                        !isSelected() && !isHovered() && node.mastered
                                          ? "3 2"
                                          : undefined
                                      }
                                      opacity={isSelected() || isHovered() ? 0.95 : 0.72}
                                    />
                                  </Show>

                                  {/* Crisp Node Circle */}
                                  <circle
                                    data-testid="graph-node-circle"
                                    data-node-id={node.id}
                                    data-dimmed={dimmed() ? "true" : "false"}
                                    r={rScreen()}
                                    fill={accent}
                                    stroke="var(--card)"
                                    stroke-width={rScreen() < 4.5 ? 0.9 : 1.6}
                                    pointer-events="all"
                                  />

                                  {/* Subtle cross-domain bridge micro-badge when dot has room */}
                                  <Show
                                    when={
                                      hasVisibleBridge() &&
                                      !dimmed() &&
                                      rScreen() >= 6
                                    }
                                  >
                                    <circle
                                      cx={rScreen() * 0.74}
                                      cy={-rScreen() * 0.74}
                                      r="2.6"
                                      fill="var(--primary)"
                                      stroke="var(--card)"
                                      stroke-width="1.1"
                                    />
                                  </Show>
                                </g>
                              </Show>
                            );
                          }}
                        </For>
                      </g>

                      {/* Layer 3: Collision-checked Edge Similarity % Pills */}
                      <g
                        data-testid="graph-edge-badges-layer"
                        class="pointer-events-none"
                      >
                        <For each={lod().edgeBadges}>
                          {(badge) => (
                            <g
                              class="voka-graph-edge-badge"
                              data-testid="graph-edge-badge"
                              data-edge-id={badge.edgeId}
                              transform={`translate(${badge.x}, ${badge.y})`}
                            >
                              <rect
                                x="-19"
                                y="-9"
                                width="38"
                                height="18"
                                rx="9"
                                fill="var(--card)"
                                fill-opacity="0.94"
                                stroke={
                                  badge.crossDomain ? "var(--primary)" : "var(--border)"
                                }
                                stroke-width="1.1"
                              />
                              <text
                                x="0"
                                y="0"
                                text-anchor="middle"
                                dominant-baseline="central"
                                font-size="10.5"
                                font-weight="700"
                                fill="var(--foreground)"
                              >
                                {badge.text}
                              </text>
                            </g>
                          )}
                        </For>
                      </g>

                      {/* Layer 4: Obsidian-Style LOD & Collision-Culled Labels (ZERO dimmed labels) */}
                      <g
                        data-testid="graph-labels-layer"
                        class="pointer-events-none"
                      >
                        <For each={lod().clusterLabels}>
                          {(cluster) => (
                            <text
                              x={cluster.x}
                              y={cluster.y}
                              text-anchor="middle"
                              dominant-baseline="central"
                              font-size={`${cluster.fontSize}`}
                              font-weight="700"
                              fill="var(--foreground)"
                              fill-opacity="0.92"
                              data-label-kind="cluster"
                              data-domain-slug={cluster.slug}
                              class="voka-graph-label voka-graph-cluster-label"
                            >
                              {cluster.text}
                            </text>
                          )}
                        </For>

                        <For each={lod().nodeLabels}>
                          {(label) => (
                            <text
                              x={label.x}
                              y={label.y}
                              text-anchor={label.anchor}
                              dominant-baseline="central"
                              font-size={`${label.fontSize}`}
                              font-weight={`${label.fontWeight}`}
                              fill="var(--foreground)"
                              fill-opacity={
                                label.kind === "selected" || label.kind === "hovered"
                                  ? 1
                                  : label.kind === "neighbor"
                                    ? 0.94
                                    : 0.88
                              }
                              data-node-id={label.nodeId}
                              data-label-kind={label.kind}
                              class="voka-graph-label"
                            >
                              {label.text}
                            </text>
                          )}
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
                      <span class="tabular-nums" data-testid="graph-zoom-readout">
                        {Math.round(relativeZoom() * 100)}% zoom
                      </span>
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
                                    <Badge
                                      variant="info"
                                      class="shrink-0 px-1.5 py-0 text-[10px] tabular-nums"
                                    >
                                      {Math.round(edge.similarity * 100)}%
                                    </Badge>
                                  </div>
                                  <div class="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                                    <span
                                      class="size-1.5 shrink-0 rounded-full"
                                      style={{
                                        "background-color": getDomainAccentColor(
                                          source.domainColor,
                                        ),
                                      }}
                                    />
                                    <span class="truncate">
                                      {shortenDomainName(source.domainName)}
                                    </span>
                                    <IconArrowRight size={10} class="shrink-0" />
                                    <span
                                      class="size-1.5 shrink-0 rounded-full"
                                      style={{
                                        "background-color": getDomainAccentColor(
                                          target.domainColor,
                                        ),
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
                              data-testid="graph-focus-toggle-btn"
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
                <CardContent class="flex flex-col gap-3">
                  <div class="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                    <For each={visibleDirectoryNodes()}>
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

                  <Show when={directoryNodes().length > visibleDirectoryNodes().length}>
                    <div class="flex justify-center pt-1">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() =>
                          setDirectoryLimit((prev) => prev + DIRECTORY_PAGE_SIZE)
                        }
                      >
                        Show more ({directoryNodes().length - visibleDirectoryNodes().length}{" "}
                        remaining)
                      </Button>
                    </div>
                  </Show>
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
                          <dt class="text-[11px] text-muted-foreground">Reviews</dt>
                          <dd class="font-semibold text-foreground">{card().reps}</dd>
                        </div>
                        <div>
                          <dt class="text-[11px] text-muted-foreground">Last review</dt>
                          <dd class="font-semibold text-foreground">
                            {formatShortDate(card().lastReviewAt)}
                          </dd>
                        </div>
                      </dl>
                    </div>
                  </div>
                </div>
              </>
            )}
          </Show>
        </SheetContent>
      </Sheet>
    </div>
  );
}
