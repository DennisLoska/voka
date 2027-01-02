import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onCleanup,
  onMount,
  Show,
  untrack,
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
  cn,
  Dialog,
  DialogContent,
  DialogTitle,
  EmptyState,
  IconAlert,
  IconArrowRight,
  IconButton,
  IconChevronDown,
  IconChevronUp,
  IconEye,
  IconMaximize,
  IconRefresh,
  IconSearch,
  IconSparkles,
  IconX,
  IconZoomIn,
  IconZoomOut,
  Input,
  Kbd,
  Sheet,
  SheetContent,
  SheetTitle,
  Skeleton,
  Slider,
  Switch,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  toast,
} from "@pelen/kit/ui";
import type { TutorCardContext } from "../components/CardTutorDrawer.tsx";
import { DiagramView } from "../components/DiagramView.tsx";
import { DomainFilterBar } from "../components/DomainFilterBar.tsx";
import { RelatedCardsSection } from "../components/RelatedCardsSection.tsx";
import {
  fetchCardById,
  fetchConceptGraph,
  fetchGraphStatus,
  embeddingBackendLabel,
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
  IconMinimize,
  IconNetwork,
  IconRotateCcw,
  shortenDomainName,
  stateBadgeVariant,
  stateLabel,
} from "../lib/domain-style.tsx";
import {
  buildBatchedEdgePaths,
  computeCameraDeltaTransform,
  computeVisibleWorldRect,
  cullEdgesToViewport,
  cullNodesToViewport,
} from "../lib/graph-culling.ts";
import {
  clamp,
  clampCameraPan,
  computeFitCamera,
  computeGraphWorldLayout,
  computeScreenNodeRadius,
  DOUBLE_CLICK_ZOOM_FACTOR,
  findNearestNodeAtScreenPoint,
  interpolateZoomAtPoint,
  reconcileCameraForResize,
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
  tutorOpen?: boolean;
}

const DEFAULT_CANVAS_W = 860;
const DEFAULT_CANVAS_H = 520;
const FIT_PADDING = { top: 48, right: 28, bottom: 32, left: 28 };
const MOBILE_FIT_TOP_PADDING = 78;
const WHEEL_COMMIT_DELAY_MS = 85;
const DOUBLE_CLICK_ZOOM_DURATION_MS = 200;
const FOCUS_TAP_DEFER_MS = 240;
const DOUBLE_CLICK_MAX_SLOP_PX = 8;
const DOUBLE_CLICK_WINDOW_MS = 500;
const MD_OVERLAY_INSET = 304;
const LG_OVERLAY_INSET = 336;
const INITIAL_BRIDGES_LIMIT = 24;
const BRIDGES_PAGE_SIZE = 24;

interface SelectedNodeInspectorProps {
  node: GraphNodeDTO;
  focusNeighborhood: boolean;
  inspectLoading: boolean;
  minSimPercent: number;
  related: Array<{ node: GraphNodeDTO; edge: GraphEdgeDTO }>;
  onClearSelection: () => void;
  onToggleFocus: () => void;
  onInspectCard: (cardId: number) => void;
  onStudyDomain: (domainSlug: string) => void;
  onOpenTutor: (cardId: number) => void;
  onSelectNeighbor: (nodeId: number) => void;
  compactHeader?: boolean;
}

function SelectedNodeInspector(props: SelectedNodeInspectorProps): JSX.Element {
  return (
    <div class="flex min-h-0 flex-1 flex-col">
      <div
        class={cn(
          "shrink-0 border-b border-border/70 px-4 pt-3 pb-2.5",
          props.compactHeader && "py-2",
        )}
      >
        <div class="flex items-center justify-between gap-2">
          <span class="inline-flex min-w-0 items-center gap-1.5 rounded-full border border-border bg-muted/60 px-2.5 py-0.5 text-[11px] font-medium text-foreground">
            <span
              class="size-2 shrink-0 rounded-full"
              style={{
                "background-color": getDomainAccentColor(props.node.domainColor),
              }}
              aria-hidden="true"
            />
            <Dynamic component={getDomainIcon(props.node.domainIcon)} size={12} />
            <span class="truncate">{shortenDomainName(props.node.domainName)}</span>
          </span>
          <div class="flex shrink-0 items-center gap-1">
            <Badge variant={stateBadgeVariant(props.node.state)} class="text-[11px]">
              {props.node.mastered ? "Mastered" : stateLabel(props.node.state)}
            </Badge>
            <IconButton
              label="Clear selection"
              variant="ghost"
              size="sm"
              onClick={props.onClearSelection}
              class="md:size-7"
            >
              <IconX size={14} />
            </IconButton>
          </div>
        </div>
        <Show when={!props.compactHeader}>
          <h2 class="mt-1.5 text-base leading-snug font-semibold tracking-tight text-foreground">
            {props.node.term}
          </h2>
          <p class="mt-1 line-clamp-3 text-xs leading-relaxed text-muted-foreground">
            {props.node.shortDefinition}
          </p>
        </Show>
      </div>

      <div class="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain px-4 py-3">
        <Show when={props.compactHeader}>
          <div class="shrink-0">
            <h2 class="text-base leading-snug font-semibold tracking-tight text-foreground">
              {props.node.term}
            </h2>
            <p class="mt-1 line-clamp-2 text-xs leading-relaxed text-muted-foreground">
              {props.node.shortDefinition}
            </p>
          </div>
        </Show>

        {/* Quick Action Row */}
        <div class="grid shrink-0 grid-cols-2 gap-1.5">
          <Button
            size="sm"
            variant={props.focusNeighborhood ? "default" : "outline"}
            onClick={props.onToggleFocus}
            class="gap-1 text-xs"
            data-testid="graph-focus-toggle-btn"
          >
            <IconEye size={13} />
            <span>{props.focusNeighborhood ? "Show All" : "Focus"}</span>
          </Button>
          <Button
            size="sm"
            variant="outline"
            loading={props.inspectLoading}
            onClick={() => props.onInspectCard(props.node.id)}
            class="gap-1 text-xs"
          >
            <IconBookOpen size={13} />
            <span>Inspect Card</span>
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => props.onStudyDomain(props.node.domainSlug)}
            class="gap-1 text-xs"
          >
            <IconLayers size={13} />
            <span>Study Domain</span>
          </Button>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => props.onOpenTutor(props.node.id)}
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
            <span class="tabular-nums">{props.related.length}</span>
          </div>

          <Show
            when={props.related.length > 0}
            fallback={
              <p class="text-xs text-muted-foreground">
                No links above {props.minSimPercent}% similarity. Lower the slider to reveal weaker
                neighbors.
              </p>
            }
          >
            <div class="flex flex-col gap-1.5">
              <For each={props.related}>
                {({ node: neighbor, edge }) => (
                  <button
                    type="button"
                    onClick={() => props.onSelectNeighbor(neighbor.id)}
                    class="flex min-h-[44px] w-full items-center justify-between gap-2 rounded-lg border border-border/75 bg-muted/20 px-2.5 py-1.5 text-left transition-colors hover:border-primary/45 hover:bg-accent/40 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring md:min-h-[38px]"
                  >
                    <div class="min-w-0 flex-1">
                      <div class="flex items-center gap-1.5">
                        <span
                          class="size-2 shrink-0 rounded-full"
                          style={{
                            "background-color": getDomainAccentColor(neighbor.domainColor),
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
      </div>
    </div>
  );
}

interface CrossDomainBridgesListProps {
  bridges: Array<{ edge: GraphEdgeDTO; source: GraphNodeDTO; target: GraphNodeDTO }>;
  totalCount: number;
  selectedNodeId: number | null;
  hasDomainFilter: boolean;
  onSelectTerm: (nodeId: number) => void;
  onClearDomainFilter: () => void;
  onShowMore: () => void;
}

function CrossDomainBridgesList(props: CrossDomainBridgesListProps): JSX.Element {
  return (
    <div data-testid="graph-bridges-sidebar" class="flex flex-col gap-2">
      <Show
        when={props.bridges.length > 0}
        fallback={
          <div class="flex flex-col gap-2.5 py-3">
            <p class="text-xs leading-relaxed text-muted-foreground">
              {props.hasDomainFilter
                ? "Cross-domain bridges connect concepts across multiple domains. Show all domains to inspect bridges."
                : "Lower the similarity threshold to reveal cross-domain bridges."}
            </p>
            <Show when={props.hasDomainFilter}>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={props.onClearDomainFilter}
                class="w-fit"
              >
                Show All Domains
              </Button>
            </Show>
          </div>
        }
      >
        <For each={props.bridges}>
          {({ edge, source, target }) => {
            const sourceActive = () => props.selectedNodeId === source.id;
            const targetActive = () => props.selectedNodeId === target.id;
            return (
              <div
                data-testid="graph-bridge-item"
                class="flex flex-col gap-1.5 rounded-lg border border-border/75 bg-muted/20 p-2.5 transition-colors hover:border-primary/45"
              >
                <div class="flex items-center justify-between gap-2">
                  <div class="flex min-w-0 items-center gap-1 text-[10px] font-medium text-muted-foreground">
                    <span
                      class="size-1.5 shrink-0 rounded-full"
                      style={{
                        "background-color": getDomainAccentColor(source.domainColor),
                      }}
                      aria-hidden="true"
                    />
                    <span class="truncate">{shortenDomainName(source.domainName)}</span>
                    <IconArrowRight size={10} class="shrink-0" aria-hidden="true" />
                    <span
                      class="size-1.5 shrink-0 rounded-full"
                      style={{
                        "background-color": getDomainAccentColor(target.domainColor),
                      }}
                      aria-hidden="true"
                    />
                    <span class="truncate">{shortenDomainName(target.domainName)}</span>
                  </div>
                  <Badge
                    variant="info"
                    class="shrink-0 px-1.5 py-0 text-[10px] tabular-nums"
                  >
                    {Math.round(edge.similarity * 100)}%
                  </Badge>
                </div>

                <div class="flex items-center gap-1.5">
                  <button
                    type="button"
                    data-testid="graph-bridge-term-btn"
                    onClick={() => props.onSelectTerm(source.id)}
                    class={cn(
                      "flex min-h-[44px] min-w-0 flex-1 items-center gap-1.5 rounded-md border px-2 py-1 text-left text-xs font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring md:min-h-[32px]",
                      sourceActive()
                        ? "border-primary bg-primary/10 text-foreground"
                        : "border-border/70 bg-card text-foreground hover:border-primary/50 hover:bg-accent/40",
                    )}
                  >
                    <span
                      class="size-1.5 shrink-0 rounded-full"
                      style={{
                        "background-color": getDomainAccentColor(source.domainColor),
                      }}
                      aria-hidden="true"
                    />
                    <span class="truncate">{source.term}</span>
                  </button>
                  <IconArrowRight
                    size={12}
                    class="shrink-0 text-primary"
                    aria-hidden="true"
                  />
                  <button
                    type="button"
                    data-testid="graph-bridge-term-btn"
                    onClick={() => props.onSelectTerm(target.id)}
                    class={cn(
                      "flex min-h-[44px] min-w-0 flex-1 items-center gap-1.5 rounded-md border px-2 py-1 text-left text-xs font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring md:min-h-[32px]",
                      targetActive()
                        ? "border-primary bg-primary/10 text-foreground"
                        : "border-border/70 bg-card text-foreground hover:border-primary/50 hover:bg-accent/40",
                    )}
                  >
                    <span
                      class="size-1.5 shrink-0 rounded-full"
                      style={{
                        "background-color": getDomainAccentColor(target.domainColor),
                      }}
                      aria-hidden="true"
                    />
                    <span class="truncate">{target.term}</span>
                  </button>
                </div>
              </div>
            );
          }}
        </For>

        <Show when={props.totalCount > props.bridges.length}>
          <div class="pt-1">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={props.onShowMore}
              class="w-full text-xs"
              data-testid="graph-bridges-show-more-btn"
            >
              Show more bridges ({props.totalCount - props.bridges.length} remaining)
            </Button>
          </div>
        </Show>
      </Show>
    </div>
  );
}

/** How often an open graph checks whether a background re-index has finished. */
const REINDEX_POLL_MS = 4_000;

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

  // Shared CSS-aligned viewport breakpoints (matching Tailwind md: 768px and lg: 1024px)
  const [isDesktopViewport, setIsDesktopViewport] = createSignal(
    typeof window !== "undefined" ? window.matchMedia("(min-width: 768px)").matches : true,
  );
  const [isLargeViewport, setIsLargeViewport] = createSignal(
    typeof window !== "undefined" ? window.matchMedia("(min-width: 1024px)").matches : true,
  );

  // Fullscreen modal dialog + fullscreen sidebar / mobile bottom drawer state
  const [isFullscreen, setIsFullscreen] = createSignal(false);
  const [fullscreenSidebarTab, setFullscreenSidebarTab] = createSignal<"selected" | "bridges">(
    "bridges",
  );
  const [mobileFullscreenSheetOpen, setMobileFullscreenSheetOpen] = createSignal(false);
  const [bridgesLimit, setBridgesLimit] = createSignal(INITIAL_BRIDGES_LIMIT);

  // Adaptive side ("right" | "left") for the normal-view desktop floating overlay so it never covers the selected node.
  const [normalOverlaySide, setNormalOverlaySide] = createSignal<"right" | "left">("right");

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
  let zoomAnimFrame: number | null = null;
  let gestureRafId: number | null = null;
  let wheelCommitTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingFocusTapTimer: ReturnType<typeof setTimeout> | null = null;
  let suppressedEscapeEvent: KeyboardEvent | null = null;
  let disposed = false;
  let svgEl: SVGSVGElement | undefined;
  let sceneGroupEl: SVGGElement | undefined;
  let liveCamera: CameraTransform | null = null;
  let normalFullscreenBtnRef: HTMLButtonElement | undefined;
  let fullscreenExitBtnRef: HTMLButtonElement | undefined;
  let mobileDrawerToggleRef: HTMLButtonElement | undefined;
  let initializedThreshold = false;

  // Track recent single-tap in viewport coordinates + resolved node identity so double-click
  // never discards nearby distinct-node taps and never mutates Focus layout before dblclick.
  let lastTap: {
    clientX: number;
    clientY: number;
    time: number;
    hitNodeId: number | null;
  } | null = null;
  let suppressNextDblClick = false;
  let prevResizeMetrics: { width: number; height: number; fitScale: number } | null = null;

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

  const clearLiveTransform = () => {
    if (gestureRafId !== null && typeof cancelAnimationFrame !== "undefined") {
      cancelAnimationFrame(gestureRafId);
      gestureRafId = null;
    }
    if (wheelCommitTimer !== null) {
      clearTimeout(wheelCommitTimer);
      wheelCommitTimer = null;
    }
    if (sceneGroupEl) {
      sceneGroupEl.removeAttribute("transform");
      sceneGroupEl.style.willChange = "";
    }
    liveCamera = null;
  };

  const commitLiveCamera = (nextCamera: CameraTransform) => {
    clearLiveTransform();
    setManualCamera(nextCamera);
  };

  const cancelZoomAnimation = (commitPending = false) => {
    if (zoomAnimFrame !== null && typeof cancelAnimationFrame !== "undefined") {
      cancelAnimationFrame(zoomAnimFrame);
      zoomAnimFrame = null;
    }
    if (commitPending && liveCamera) {
      commitLiveCamera(liveCamera);
    } else {
      clearLiveTransform();
    }
  };

  const cancelPendingFocusTap = () => {
    if (pendingFocusTapTimer !== null) {
      clearTimeout(pendingFocusTapTimer);
      pendingFocusTapTimer = null;
    }
  };

  const restoreFullscreenTriggerFocus = () => {
    queueMicrotask(() => {
      if (!disposed && !isFullscreen() && !props.tutorOpen) {
        normalFullscreenBtnRef?.focus({ preventScroll: true });
      }
    });
  };

  const toggleMobileFullscreenSheet = (next: boolean) => {
    setMobileFullscreenSheetOpen(next);
    queueMicrotask(() => {
      if (!disposed && isFullscreen() && !isDesktopViewport()) {
        mobileDrawerToggleRef?.focus({ preventScroll: true });
      }
    });
  };

  const setFullscreenMode = (next: boolean, restoreFocus = true) => {
    if (isFullscreen() === next) return;
    cancelZoomAnimation();
    cancelPendingFocusTap();
    setHoveredNodeId(null);
    activePointers.clear();
    dragGesture = null;
    pinchGesture = null;
    setDragging(false);
    lastTap = null;
    suppressNextDblClick = false;

    setIsFullscreen(next);
    setManualCamera(null);
    if (next) {
      const hasSel = selectedNode() !== null;
      setFullscreenSidebarTab(hasSel ? "selected" : "bridges");
      setMobileFullscreenSheetOpen(hasSel);
    } else {
      setMobileFullscreenSheetOpen(false);
      if (restoreFocus) {
        restoreFullscreenTriggerFocus();
      }
    }
  };

  const clearSelection = () => {
    cancelPendingFocusTap();
    setSelectedNodeId(null);
    setFocusNeighborhood(false);
    setFullscreenSidebarTab("bridges");
    if (isFullscreen() && !isDesktopViewport()) {
      setMobileFullscreenSheetOpen(false);
    }
  };

  // Fetch with low floor and generous edge budget so dense 500-card decks stay rich client-side.
  const fetchGraph = (signal: AbortSignal) =>
    fetchConceptGraph({ minSimilarity: 0.05, limit: 1200 }, signal);

  const applyGraph = (data: GraphResponseDTO, syncThreshold: boolean) => {
    setGraph(data);
    cancelZoomAnimation();
    cancelPendingFocusTap();
    // A poll can swap the graph during a drag or pinch, which would then restore the old camera.
    activePointers.clear();
    dragGesture = null;
    pinchGesture = null;
    setDragging(false);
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
      setFullscreenSidebarTab("selected");
      props.onClearInitialFocus?.();
    } else if (
      selectedNodeId() !== null &&
      !data.nodes.some((n) => n.id === selectedNodeId())
    ) {
      clearSelection();
    }
  };

  const loadGraph = async (syncThreshold = false) => {
    loadAbort?.abort();
    const controller = new AbortController();
    loadAbort = controller;

    setLoading(true);
    setError(null);
    try {
      const data = await fetchGraph(controller.signal);
      if (controller.signal.aborted) return;
      applyGraph(data, syncThreshold);
    } catch (err) {
      if (controller.signal.aborted) return;
      setError(err instanceof Error ? err.message : "Failed to load concept graph");
    } finally {
      if (!controller.signal.aborted) {
        setLoading(false);
      }
    }
  };

  const serverReindexing = createMemo(() => graph()?.status.reindexing === true);

  // While the server re-indexes, check quietly and swap the graph once, when the new index is ready,
  // so the camera and selection stay put until then.
  createEffect(() => {
    if (!serverReindexing()) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const check = async () => {
      const status = await fetchGraphStatus(controller.signal).catch(() => null);
      if (status && !status.reindexing) {
        const data = await fetchGraph(controller.signal).catch(() => null);
        if (controller.signal.aborted) return;
        if (data && !data.status.reindexing) {
          // Similarity scales differ per model; for the same model, keep the chosen threshold.
          applyGraph(data, data.status.model !== graph()?.status.model);
          return;
        }
      }
      if (controller.signal.aborted) return;
      timer = setTimeout(() => void check(), REINDEX_POLL_MS);
    };
    timer = setTimeout(() => void check(), REINDEX_POLL_MS);
    onCleanup(() => {
      clearTimeout(timer);
      controller.abort();
    });
  });

  onMount(() => {
    void loadGraph(true);

    if (typeof window !== "undefined") {
      const mdMedia = window.matchMedia("(min-width: 768px)");
      const lgMedia = window.matchMedia("(min-width: 1024px)");
      setIsDesktopViewport(mdMedia.matches);
      setIsLargeViewport(lgMedia.matches);
      const onMdChange = (event: MediaQueryListEvent) => setIsDesktopViewport(event.matches);
      const onLgChange = (event: MediaQueryListEvent) => setIsLargeViewport(event.matches);
      mdMedia.addEventListener("change", onMdChange);
      lgMedia.addEventListener("change", onLgChange);
      onCleanup(() => {
        mdMedia.removeEventListener("change", onMdChange);
        lgMedia.removeEventListener("change", onLgChange);
      });
    }

    // Capture-phase listener records Escape events while a higher-priority overlay
    // (ChatSidebar, fullscreen Dialog, or inspectCard Sheet) is open. Because ChatSidebar
    // closes synchronously on document bubble without calling preventDefault(), checking
    // props.tutorOpen only in the window bubble listener would arrive too late.
    const handleGlobalKeyDownCapture = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (props.tutorOpen || isFullscreen() || inspectCard() !== null) {
        suppressedEscapeEvent = event;
      }
    };

    // Normal-view Escape dismisses the floating inspector only when no overlay handled it.
    const handleGlobalKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (event === suppressedEscapeEvent) {
        suppressedEscapeEvent = null;
        return;
      }
      if (
        event.defaultPrevented ||
        isFullscreen() ||
        inspectCard() !== null ||
        props.tutorOpen
      ) {
        return;
      }

      if (selectedNode() !== null) {
        const active = document.activeElement;
        if (
          active instanceof HTMLInputElement ||
          active instanceof HTMLTextAreaElement ||
          active instanceof HTMLSelectElement
        ) {
          return;
        }
        event.preventDefault();
        clearSelection();
      }
    };

    window.addEventListener("keydown", handleGlobalKeyDownCapture, true);
    window.addEventListener("keydown", handleGlobalKeyDown);
    onCleanup(() => {
      window.removeEventListener("keydown", handleGlobalKeyDownCapture, true);
      window.removeEventListener("keydown", handleGlobalKeyDown);
    });
  });

  createEffect(() => {
    const focusId = props.initialFocusCardId;
    const data = graph();
    if (focusId && data?.nodes.some((n) => n.id === focusId)) {
      setSelectedNodeId(focusId);
      setSelectedDomain("");
      setFocusNeighborhood(false);
      setFullscreenSidebarTab("selected");
      cancelZoomAnimation();
      setManualCamera(null);
      props.onClearInitialFocus?.();
    }
  });

  onCleanup(() => {
    disposed = true;
    cancelZoomAnimation();
    cancelPendingFocusTap();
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
      toast({
        title: `Embeddings reindexed (${embeddingBackendLabel(res.backend)})`,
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
    // Exit fullscreen so the z-40 ChatSidebar renders cleanly above the page.
    if (isFullscreen()) {
      setFullscreenMode(false, false);
    }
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

  // Reset bridges pagination whenever domain scope or similarity threshold changes.
  createEffect(() => {
    selectedDomain();
    thresholdRatio();
    setBridgesLimit(INITIAL_BRIDGES_LIMIT);
  });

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
      (e) => e.similarity >= minSim && allowed.has(e.source) && allowed.has(e.target),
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
      const hay =
        `${node.term} ${node.shortDefinition} ${node.domainName} ${node.tags.join(" ")}`.toLowerCase();
      if (hay.includes(q)) {
        matches.add(node.id);
      }
    }
    return matches;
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

  // Baseline edges for stable full-mode world layout so dragging the similarity slider or
  // toggling Bridges only never re-runs force layout or teleports nodes on screen.
  const domainBaselineEdges = createMemo(() => {
    const allowed = domainScopedNodeIds();
    const minSim = graph()?.stats.defaultMinSimilarity ?? 0.1;
    return (graph()?.edges ?? []).filter(
      (e) => e.similarity >= minSim && allowed.has(e.source) && allowed.has(e.target),
    );
  });

  const domainBaselineDegreeById = createMemo(() => {
    const map = new Map<number, number>();
    for (const edge of domainBaselineEdges()) {
      map.set(edge.source, (map.get(edge.source) ?? 0) + 1);
      map.set(edge.target, (map.get(edge.target) ?? 0) + 1);
    }
    return map;
  });

  // Deterministic density-scaled, collision-free world layout for the active visible subgraph.
  const worldLayout = createMemo(() => {
    if (isFocusModeActive()) {
      return computeGraphWorldLayout(visibleNodes(), visibleEdges(), {
        mode: "focus",
        focusNodeId: selectedNode()?.id ?? null,
        degreeById: visibleDegreeById(),
      });
    }
    return computeGraphWorldLayout(domainScopedNodes(), domainBaselineEdges(), {
      mode: "full",
      focusNodeId: null,
      degreeById: domainBaselineDegreeById(),
    });
  });

  // Auto-fit camera whenever the visible subgraph switches mode (domain filter or focus toggle).
  createEffect(() => {
    selectedDomain();
    isFocusModeActive();
    if (isFocusModeActive()) {
      selectedNode()?.id;
    }
    cancelZoomAnimation();
    cancelPendingFocusTap();
    setManualCamera(null);
  });

  // Shared breakpoint matching CSS `md:` (768px) and `lg:` (1024px) overlay width.
  const hasDesktopNormalOverlay = createMemo(
    () => !isFullscreen() && selectedNode() !== null && isDesktopViewport(),
  );
  const overlayInsetPx = createMemo(() =>
    isLargeViewport() ? LG_OVERLAY_INSET : MD_OVERLAY_INSET,
  );

  const fitCamera = createMemo(() => {
    const basePadding = {
      ...FIT_PADDING,
      top: !isDesktopViewport() ? MOBILE_FIT_TOP_PADDING : FIT_PADDING.top,
    };
    const inset = overlayInsetPx();
    const padding =
      isFocusModeActive() && hasDesktopNormalOverlay()
        ? normalOverlaySide() === "left"
          ? { ...basePadding, left: basePadding.left + inset }
          : { ...basePadding, right: basePadding.right + inset }
        : basePadding;
    return computeFitCamera(worldLayout().bounds, canvasSize().width, canvasSize().height, padding);
  });

  // Return exact anchored manual camera directly (pan constraints are applied during pan gestures,
  // preserving 0px cursor-anchor drift during double-click and wheel zoom even near canvas edges).
  const effectiveCamera = createMemo(() => manualCamera() ?? fitCamera());

  // Reconcile manual camera scale across viewport/canvas resizes and breakpoint padding changes
  // so relative zoom stays within [MIN_RELATIVE_ZOOM, MAX_RELATIVE_ZOOM] and world center stays steady.
  createEffect(() => {
    const size = canvasSize();
    const nextFitScale = fitCamera().scale;
    const prev = prevResizeMetrics;
    prevResizeMetrics = { width: size.width, height: size.height, fitScale: nextFitScale };

    if (!prev) return;
    if (
      prev.width === size.width &&
      prev.height === size.height &&
      Math.abs(prev.fitScale - nextFitScale) < 1e-6
    ) {
      return;
    }

    const activeCamera = liveCamera ?? untrack(manualCamera);
    cancelZoomAnimation();
    activePointers.clear();
    dragGesture = null;
    pinchGesture = null;
    setDragging(false);
    if (!activeCamera) return;

    setManualCamera(
      reconcileCameraForResize(
        activeCamera,
        prev.fitScale,
        nextFitScale,
        prev.width,
        prev.height,
        size.width,
        size.height,
      ),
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

  // Adaptive overscan buffer: tight enough for aggressive mobile viewport culling when zoomed in,
  // yet generous enough so live GPU-composited pans stay smooth without blank edges.
  const viewportOverscanPx = createMemo(() =>
    Math.min(110, Math.max(48, Math.round(Math.min(canvasSize().width, canvasSize().height) * 0.18))),
  );

  // Visible world-space viewport rect (with overscan buffer so pan/pinch never reveals blank edges).
  const visibleWorldRect = createMemo(() =>
    computeVisibleWorldRect(
      effectiveCamera(),
      canvasSize().width,
      canvasSize().height,
      viewportOverscanPx(),
    ),
  );

  const activeFocusedNodeId = createMemo(() => {
    const id = focusedNodeId();
    if (id === null || !visibleNodeIdSet().has(id)) return null;
    return id;
  });

  // Keep keyboard-focused, selected, and active focal neighbors mounted even when panned outside
  // the overscan rect so accessibility state and highlighted edge % badges never drop.
  const pinnedNodeIds = createMemo(() => {
    const set = new Set<number>();
    const foc = activeFocusedNodeId();
    if (foc !== null) set.add(foc);
    const sel = selectedNode()?.id;
    if (sel != null) {
      set.add(sel);
      for (const nId of selectedNeighborIds()) set.add(nId);
    } else {
      const hov = activeHoveredNodeId();
      if (hov !== null) {
        set.add(hov);
        for (const nId of hoveredNeighborIds()) set.add(nId);
      }
    }
    return set;
  });

  // Viewport-culled nodes & edges (conditional rendering: off-screen nodes/edges are not mounted).
  const culledNodes = createMemo(() =>
    cullNodesToViewport(
      visibleNodes(),
      worldLayout().positions,
      visibleWorldRect(),
      pinnedNodeIds(),
    ),
  );

  const culledEdges = createMemo(() =>
    cullEdgesToViewport(visibleEdges(), worldLayout().positions, visibleWorldRect()),
  );

  // Project ONLY viewport-culled nodes into exact CSS-pixel screen coordinates.
  const projectedNodes = createMemo<ProjectedNode[]>(() => {
    const layout = worldLayout();
    const cam = effectiveCamera();
    const result: ProjectedNode[] = [];

    for (const node of culledNodes()) {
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

  // Batch all non-highlighted background edges in the viewport into at most 4 screen-space <path> strings.
  const batchedEdges = createMemo(() =>
    buildBatchedEdgePaths(culledEdges(), worldLayout().positions, {
      camera: effectiveCamera(),
      isHighlighted: isEdgeHighlighted,
      isDimmed: isEdgeDimmed,
    }),
  );

  // Reconcile desktop overlay side whenever selection, viewport size, or fullscreen state changes
  // (including initialFocusCardId, exiting fullscreen, or resizing across 768px/1024px).
  createEffect(() => {
    if (!hasDesktopNormalOverlay() || isFocusModeActive()) return;
    const sel = selectedNode();
    if (!sel) return;
    const width = canvasSize().width;
    const inset = overlayInsetPx();
    const pos = worldLayout().positions.get(sel.id);
    if (!pos) return;
    const cam = effectiveCamera();
    const sx = pos.x * cam.scale + cam.tx;
    const currentSide = untrack(normalOverlaySide);
    if (currentSide === "right" && sx > width - inset - 24) {
      setNormalOverlaySide("left");
    } else if (currentSide === "left" && sx < inset + 24) {
      setNormalOverlaySide("right");
    }
  });

  const highlightedVisibleEdges = createMemo(() =>
    culledEdges().filter((edge) => isEdgeHighlighted(edge)),
  );

  // Obsidian-style Zoom LOD + strict greedy screen-space label collision culling.
  const lod = createMemo(() =>
    computeGraphLod({
      projectedNodes: projectedNodes(),
      totalNodeCount: visibleNodes().length,
      visibleEdges: culledEdges(),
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
      compactToolbar: !isDesktopViewport(),
      reservedLeftInset:
        hasDesktopNormalOverlay() && normalOverlaySide() === "left" ? overlayInsetPx() : 0,
      reservedRightInset:
        hasDesktopNormalOverlay() && normalOverlaySide() === "right" ? overlayInsetPx() : 0,
      formatClusterName: shortenDomainName,
    }),
  );

  // Sorted cross-domain bridge pairs for the Fullscreen Cross-Domain Bridges sidebar.
  const allCrossDomainBridges = createMemo(() => {
    const map = nodeById();
    return thresholdEdges()
      .filter((e) => e.crossDomain)
      .sort((a, b) => b.similarity - a.similarity)
      .map((edge) => ({
        edge,
        source: map.get(edge.source)!,
        target: map.get(edge.target)!,
      }))
      .filter((item) => Boolean(item.source && item.target));
  });

  const visibleBridges = createMemo(() => allCrossDomainBridges().slice(0, bridgesLimit()));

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

  const getCurrentCamera = (): CameraTransform => liveCamera ?? effectiveCamera();

  const applyLiveCameraPreview = (nextCamera: CameraTransform, allowMidGestureCommit = true) => {
    liveCamera = nextCamera;
    if (gestureRafId !== null) return;
    if (typeof requestAnimationFrame === "undefined") {
      commitLiveCamera(nextCamera);
      return;
    }
    gestureRafId = requestAnimationFrame(() => {
      gestureRafId = null;
      if (disposed || !liveCamera) return;
      const target = liveCamera;
      const rendered = untrack(effectiveCamera);
      const size = untrack(canvasSize);
      const delta = computeCameraDeltaTransform(
        rendered,
        target,
        size.width,
        size.height,
        untrack(viewportOverscanPx),
      );
      if (allowMidGestureCommit && delta.needsCommit) {
        commitLiveCamera(target);
        return;
      }
      if (sceneGroupEl) {
        sceneGroupEl.style.willChange = "transform";
        sceneGroupEl.setAttribute(
          "transform",
          `translate(${delta.dx.toFixed(2)}, ${delta.dy.toFixed(2)}) scale(${delta.ds.toFixed(5)})`,
        );
      }
    });
  };

  // Camera zoom & fit controls
  const zoomAtPoint = (factor: number, anchorX: number, anchorY: number) => {
    const base = getCurrentCamera();
    cancelZoomAnimation();
    const next = zoomCameraAtPoint(base, factor, anchorX, anchorY, fitCamera().scale);
    setManualCamera(next);
  };

  const smoothZoomAtPoint = (factor: number, anchorX: number, anchorY: number) => {
    const startCamera = getCurrentCamera();
    cancelZoomAnimation();
    const targetCamera = zoomCameraAtPoint(
      startCamera,
      factor,
      anchorX,
      anchorY,
      fitCamera().scale,
    );
    if (Math.abs(targetCamera.scale - startCamera.scale) < 1e-4) {
      return;
    }

    const prefersReducedMotion =
      typeof window !== "undefined" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (prefersReducedMotion || typeof requestAnimationFrame === "undefined") {
      setManualCamera(targetCamera);
      return;
    }

    // Ensure rendered camera matches startCamera before driving GPU delta frames.
    if (untrack(effectiveCamera) !== startCamera) {
      setManualCamera(startCamera);
    }

    const startTime = performance.now();
    const step = (now: number) => {
      if (disposed) {
        zoomAnimFrame = null;
        return;
      }
      const progress = clamp((now - startTime) / DOUBLE_CLICK_ZOOM_DURATION_MS, 0, 1);
      if (progress >= 1) {
        zoomAnimFrame = null;
        commitLiveCamera(targetCamera);
        return;
      }
      const frameCam = interpolateZoomAtPoint(
        startCamera,
        targetCamera,
        anchorX,
        anchorY,
        progress,
      );
      liveCamera = frameCam;
      if (sceneGroupEl) {
        const rendered = untrack(effectiveCamera);
        const size = untrack(canvasSize);
        const delta = computeCameraDeltaTransform(
          rendered,
          frameCam,
          size.width,
          size.height,
          untrack(viewportOverscanPx),
        );
        sceneGroupEl.style.willChange = "transform";
        sceneGroupEl.setAttribute(
          "transform",
          `translate(${delta.dx.toFixed(2)}, ${delta.dy.toFixed(2)}) scale(${delta.ds.toFixed(5)})`,
        );
      }
      zoomAnimFrame = requestAnimationFrame(step);
    };
    zoomAnimFrame = requestAnimationFrame(step);
  };

  const handleZoomBy = (factor: number) => {
    cancelPendingFocusTap();
    const { width, height } = canvasSize();
    zoomAtPoint(factor, width * 0.5, height * 0.5);
  };

  const handleFitView = () => {
    cancelZoomAnimation();
    cancelPendingFocusTap();
    setManualCamera(null);
  };

  const selectNode = (id: number) => {
    cancelPendingFocusTap();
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
    setFullscreenSidebarTab("selected");
    if (isFullscreen() && !isDesktopViewport()) {
      setMobileFullscreenSheetOpen(true);
    }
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

    cancelZoomAnimation(true);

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
        originCamera: getCurrentCamera(),
        moved: false,
      };
      pinchGesture = null;
    } else if (activePointers.size === 2) {
      cancelPendingFocusTap();
      const [p1, p2] = [...activePointers.values()];
      if (p1 && p2) {
        setHoveredNodeId(null);
        pinchGesture = {
          initialDist: Math.max(12, Math.hypot(p2.x - p1.x, p2.y - p1.y)),
          initialMidX: (p1.x + p2.x) * 0.5,
          initialMidY: (p1.y + p2.y) * 0.5,
          originCamera: getCurrentCamera(),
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
      applyLiveCameraPreview(panned, true);
      return;
    }

    if (dragGesture && dragGesture.pointerId === event.pointerId) {
      const dx = pt.x - dragGesture.startX;
      const dy = pt.y - dragGesture.startY;
      if (Math.hypot(dx, dy) > 6) {
        if (!dragGesture.moved) {
          setHoveredNodeId(null);
          cancelPendingFocusTap();
          setDragging(true);
        }
        dragGesture.moved = true;
      }
      if (dragGesture.moved) {
        const panned = clampCameraPan(
          {
            scale: dragGesture.originCamera.scale,
            tx: dragGesture.originCamera.tx + dx,
            ty: dragGesture.originCamera.ty + dy,
          },
          worldLayout().bounds,
          canvasSize().width,
          canvasSize().height,
        );
        applyLiveCameraPreview(panned, true);
      }
    }
  };

  const cleanupPointer = (
    event: PointerEvent,
  ): {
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
      const settledCam = getCurrentCamera();
      if (liveCamera) {
        commitLiveCamera(settledCam);
      }
      pinchGesture = null;
      // Smooth 2->1 finger handoff: re-seed pan drag from the remaining finger.
      const remaining = activePointers.entries().next();
      if (!remaining.done) {
        const [remId, remPt] = remaining.value;
        dragGesture = {
          pointerId: remId,
          startX: remPt.x,
          startY: remPt.y,
          originCamera: settledCam,
          moved: true,
        };
      }
    }
    if (dragGesture?.pointerId === event.pointerId) {
      dragGesture = null;
    }
    if (activePointers.size === 0) {
      if (liveCamera) {
        commitLiveCamera(liveCamera);
      }
      setDragging(false);
    }

    return { pt, wasSingleTap };
  };

  const handlePointerUp = (event: PointerEvent) => {
    const { pt, wasSingleTap } = cleanupPointer(event);
    if (wasSingleTap && pt) {
      const now = performance.now();
      // Resolve hit identity BEFORE checking double-click so rapid taps on distinct nearby
      // nodes (e.g. 10-18px apart in dense graphs) are never swallowed as a double-click.
      const hit = findNearestNodeAtScreenPoint(pt.x, pt.y, projectedNodes(), 24);
      const hitNodeId = hit?.node.id ?? null;

      const tapDelta = lastTap
        ? Math.hypot(event.clientX - lastTap.clientX, event.clientY - lastTap.clientY)
        : Number.POSITIVE_INFINITY;
      const isWithinDoubleClickWindow = lastTap !== null && now - lastTap.time < DOUBLE_CLICK_WINDOW_MS;
      const isSameTargetDoubleClick =
        isWithinDoubleClickWindow &&
        tapDelta <= DOUBLE_CLICK_MAX_SLOP_PX &&
        hitNodeId === lastTap?.hitNodeId;

      if (isSameTargetDoubleClick) {
        // Second click of the same double-click gesture: cancel any deferred Focus-mode
        // layout shift and leave selection/camera untouched so dblclick zooms at exact anchor.
        cancelPendingFocusTap();
        suppressNextDblClick = false;
        lastTap = null;
        return;
      }

      suppressNextDblClick = isWithinDoubleClickWindow;
      lastTap = { clientX: event.clientX, clientY: event.clientY, time: now, hitNodeId };
      cancelPendingFocusTap();

      if (isFocusModeActive()) {
        // In Focus mode, clicking a different neighbor or empty space changes worldLayout() and
        // resets the camera. Defer briefly so a double-click cancels it and zooms cleanly on
        // the original layout & cursor anchor with 0px drift.
        if (hitNodeId !== null && hitNodeId === selectedNodeId()) {
          return;
        }
        pendingFocusTapTimer = setTimeout(() => {
          pendingFocusTapTimer = null;
          if (disposed) return;
          if (hitNodeId !== null) {
            selectNode(hitNodeId);
          } else {
            clearSelection();
          }
        }, FOCUS_TAP_DEFER_MS);
        return;
      }

      if (hitNodeId !== null) {
        selectNode(hitNodeId);
      } else {
        clearSelection();
      }
    } else {
      cancelPendingFocusTap();
      lastTap = null;
      suppressNextDblClick = false;
    }
  };

  const handlePointerCancel = (event: PointerEvent) => {
    cleanupPointer(event);
    cancelPendingFocusTap();
    lastTap = null;
    suppressNextDblClick = false;
  };

  const handleDblClick = (event: MouseEvent) => {
    cancelPendingFocusTap();
    if (suppressNextDblClick) {
      suppressNextDblClick = false;
      return;
    }
    const pt = getSvgLocalPoint(event.clientX, event.clientY);
    if (!pt) return;
    event.preventDefault();
    smoothZoomAtPoint(DOUBLE_CLICK_ZOOM_FACTOR, pt.x, pt.y);
  };

  const handleWheel = (event: WheelEvent) => {
    event.preventDefault();
    cancelPendingFocusTap();
    if (zoomAnimFrame !== null) {
      cancelZoomAnimation(true);
    }
    setHoveredNodeId(null);
    const pt = getSvgLocalPoint(event.clientX, event.clientY);
    const factor = event.deltaY < 0 ? 1.14 : 0.88;
    const anchorX = pt ? pt.x : canvasSize().width * 0.5;
    const anchorY = pt ? pt.y : canvasSize().height * 0.5;
    const next = zoomCameraAtPoint(getCurrentCamera(), factor, anchorX, anchorY, fitCamera().scale);
    applyLiveCameraPreview(next, true);
    if (wheelCommitTimer !== null) {
      clearTimeout(wheelCommitTimer);
    }
    wheelCommitTimer = setTimeout(() => {
      wheelCommitTimer = null;
      if (!disposed && liveCamera) {
        commitLiveCamera(liveCamera);
      }
    }, WHEEL_COMMIT_DELAY_MS);
  };

  const bindSvgElement = (el: SVGSVGElement) => {
    svgEl = el;
    canvasResizeObserver?.disconnect();
    wheelCleanup?.();
    const updateSize = () => {
      const target = el.parentElement ?? el;
      const rect = target.getBoundingClientRect();
      const nextW = Math.round(rect.width);
      const nextH = Math.round(rect.height);
      if (nextW > 0 && nextH > 0) {
        setCanvasSize((prev) =>
          prev.width === nextW && prev.height === nextH ? prev : { width: nextW, height: nextH },
        );
      }
    };
    updateSize();
    if (typeof ResizeObserver !== "undefined") {
      canvasResizeObserver = new ResizeObserver(updateSize);
      canvasResizeObserver.observe(el.parentElement ?? el);
    }
    el.addEventListener("wheel", handleWheel, { passive: false });
    wheelCleanup = () => el.removeEventListener("wheel", handleWheel);
  };

  const backendLabel = createMemo(() =>
    embeddingBackendLabel(graph()?.status.backend ?? "local-semantic"),
  );

  // Subtle edge density scaling so dense graphs stay crisp and never turn into cobwebs.
  const edgeBaseOpacity = createMemo(() => {
    const count = visibleEdges().length;
    if (count > 160) return { same: 0.1, bridge: 0.15 };
    if (count > 70) return { same: 0.16, bridge: 0.26 };
    if (count > 30) return { same: 0.25, bridge: 0.42 };
    return { same: 0.36, bridge: 0.62 };
  });

  const edgeBaseStrokeWidth = createMemo(() => {
    const count = visibleEdges().length;
    if (count > 160) return { same: 0.8, bridge: 0.9 };
    if (count > 90) return { same: 0.95, bridge: 1.05 };
    return { same: 1.15, bridge: 1.3 };
  });

  const activeFullscreenTab = createMemo<"selected" | "bridges">(() =>
    selectedNode() && fullscreenSidebarTab() === "selected" ? "selected" : "bridges",
  );

  const renderCanvasColumn = (inFullscreen: boolean): JSX.Element => (
    <div
      class={cn(
        "flex min-w-0 flex-col bg-card",
        inFullscreen && "min-h-0 flex-1 overflow-hidden",
      )}
    >
      {/* Dedicated Focus Neighborhood Banner (single-row on mobile, never overlaps toolbar) */}
      <Show when={isFocusModeActive() && selectedNode()}>
        {(sel) => (
          <div
            data-testid="graph-focus-banner"
            class="flex flex-nowrap items-center justify-between gap-2 border-b border-primary/30 bg-primary/10 px-3 py-1.5 text-xs sm:px-3.5 sm:py-2"
          >
            <span class="min-w-0 truncate font-medium text-foreground">
              Focus: {sel().term} ({selectedRelatedFromGraph().length})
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

      <div
        class={cn(
          "relative bg-card",
          inFullscreen && "flex min-h-0 flex-1 flex-col overflow-hidden",
        )}
      >
        {/* 4 Canvas Toolbar Buttons: Zoom In, Zoom Out, Reset/Fit, Fullscreen Toggle */}
        <div
          class="absolute top-3 right-3 z-10 flex items-center gap-1 rounded-lg border border-border bg-card/95 p-1 shadow-sm"
          role="group"
          aria-label="Graph zoom controls"
        >
          <IconButton
            label="Zoom in"
            variant="ghost"
            size="sm"
            onClick={() => handleZoomBy(1.28)}
            data-testid="graph-zoom-in-btn"
          >
            <IconZoomIn size={15} />
          </IconButton>
          <IconButton
            label="Zoom out"
            variant="ghost"
            size="sm"
            onClick={() => handleZoomBy(0.78)}
            data-testid="graph-zoom-out-btn"
          >
            <IconZoomOut size={15} />
          </IconButton>
          <IconButton
            label="Reset and fit graph to view"
            variant="ghost"
            size="sm"
            onClick={handleFitView}
            data-testid="graph-fit-view-btn"
          >
            <IconRotateCcw size={14} />
          </IconButton>
          <IconButton
            ref={(el: HTMLButtonElement) => {
              if (!inFullscreen) {
                normalFullscreenBtnRef = el;
              }
            }}
            label={inFullscreen ? "Exit fullscreen" : "Enter fullscreen"}
            aria-pressed={inFullscreen}
            variant="ghost"
            size="sm"
            onClick={() => setFullscreenMode(!inFullscreen)}
            data-testid="graph-fullscreen-btn"
          >
            <Show when={inFullscreen} fallback={<IconMaximize size={14} />}>
              <IconMinimize size={14} />
            </Show>
          </IconButton>
        </div>

        {/* Dedicated SVG host box with CSS containment so mobile WebKit never collapses flex-1 viewBox */}
        <div
          class={cn(
            "relative w-full overflow-hidden bg-card [contain:layout_style_paint]",
            inFullscreen ? "min-h-0 flex-1" : "h-[380px] sm:h-[490px] lg:h-[540px]",
          )}
        >
          <svg
            ref={bindSvgElement}
            data-testid="concept-graph-canvas"
            data-camera-scale={effectiveCamera().scale.toFixed(6)}
            data-camera-tx={effectiveCamera().tx.toFixed(2)}
            data-camera-ty={effectiveCamera().ty.toFixed(2)}
            data-total-nodes={visibleNodes().length}
            data-rendered-nodes={culledNodes().length}
            data-total-edges={visibleEdges().length}
            data-rendered-edges={culledEdges().length}
            viewBox={`0 0 ${canvasSize().width} ${canvasSize().height}`}
            role="img"
            aria-label={`Semantic concept graph showing ${visibleNodes().length} concepts and ${visibleEdges().length} semantic connections`}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerCancel}
            onPointerLeave={() => setHoveredNodeId(null)}
            onDblClick={handleDblClick}
            class={cn(
              "absolute inset-0 block h-full w-full touch-none select-none",
              dragging() ? "cursor-grabbing" : "cursor-grab",
            )}
          >
            <defs>
              <pattern
                id={inFullscreen ? "voka-graph-grid-fs" : "voka-graph-grid"}
                width="28"
                height="28"
                patternUnits="userSpaceOnUse"
              >
                <circle cx="14" cy="14" r="1" fill="var(--border)" opacity="0.45" />
              </pattern>
            </defs>

            <rect
              x="0"
              y="0"
              width={canvasSize().width}
              height={canvasSize().height}
              fill={inFullscreen ? "url(#voka-graph-grid-fs)" : "url(#voka-graph-grid)"}
            />

            {/* Single GPU-composited scene group driven at rAF rate during live pan/pinch/zoom */}
            <g
              ref={(el: SVGGElement) => {
                sceneGroupEl = el;
              }}
              data-testid="graph-scene-group"
            >
              {/* Layer 1: Viewport-Culled Batched Semantic Edges (2-4 screen-space <path>s + highlighted <line>s) */}
              <g data-testid="graph-edges-layer">
                <g fill="none" class="pointer-events-none">
                  <Show when={batchedEdges().sameDomainDimmedCount > 0}>
                    <path
                      data-testid="graph-edge"
                      data-cross-domain="false"
                      data-highlighted="false"
                      data-dimmed="true"
                      data-edge-count={batchedEdges().sameDomainDimmedCount}
                      d={batchedEdges().sameDomainDimmed}
                      stroke="var(--muted-foreground)"
                      stroke-width={edgeBaseStrokeWidth().same}
                      stroke-opacity="0.06"
                    />
                  </Show>
                  <Show when={batchedEdges().crossDomainDimmedCount > 0}>
                    <path
                      data-testid="graph-edge"
                      data-cross-domain="true"
                      data-highlighted="false"
                      data-dimmed="true"
                      data-edge-count={batchedEdges().crossDomainDimmedCount}
                      d={batchedEdges().crossDomainDimmed}
                      stroke="var(--primary)"
                      stroke-width={edgeBaseStrokeWidth().bridge}
                      stroke-opacity="0.06"
                      stroke-dasharray="5 4"
                    />
                  </Show>
                  <Show when={batchedEdges().sameDomainNormalCount > 0}>
                    <path
                      data-testid="graph-edge"
                      data-cross-domain="false"
                      data-highlighted="false"
                      data-edge-count={batchedEdges().sameDomainNormalCount}
                      d={batchedEdges().sameDomainNormal}
                      stroke="var(--muted-foreground)"
                      stroke-width={edgeBaseStrokeWidth().same}
                      stroke-opacity={edgeBaseOpacity().same}
                    />
                  </Show>
                  <Show when={batchedEdges().crossDomainNormalCount > 0}>
                    <path
                      data-testid="graph-edge"
                      data-cross-domain="true"
                      data-highlighted="false"
                      data-edge-count={batchedEdges().crossDomainNormalCount}
                      d={batchedEdges().crossDomainNormal}
                      stroke="var(--primary)"
                      stroke-width={edgeBaseStrokeWidth().bridge}
                      stroke-opacity={edgeBaseOpacity().bridge}
                      stroke-dasharray="5 4"
                    />
                  </Show>
                </g>

                <For each={highlightedVisibleEdges()}>
                  {(edge) => {
                    const endpoints = () => {
                      const layout = worldLayout();
                      const cam = effectiveCamera();
                      const s = layout.positions.get(edge.source);
                      const d = layout.positions.get(edge.target);
                      if (!s || !d) return null;
                      return {
                        x1: s.x * cam.scale + cam.tx,
                        y1: s.y * cam.scale + cam.ty,
                        x2: d.x * cam.scale + cam.tx,
                        y2: d.y * cam.scale + cam.ty,
                      };
                    };
                    const strokeWidth = () => 1.7 + Math.min(1.3, edge.similarity * 2.4);

                    return (
                      <Show when={endpoints()}>
                        {(pair) => (
                          <line
                            data-testid="graph-edge"
                            data-cross-domain={edge.crossDomain ? "true" : "false"}
                            data-highlighted="true"
                            class="pointer-events-none"
                            x1={pair().x1}
                            y1={pair().y1}
                            x2={pair().x2}
                            y2={pair().y2}
                            stroke={edge.crossDomain ? "var(--primary)" : "var(--foreground)"}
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

              {/* Layer 2: Viewport-Culled Concept Nodes (conditional rendering) */}
              <g data-testid="graph-nodes-layer">
                <For each={culledNodes()}>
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
                          <Show when={hasVisibleBridge() && !dimmed() && rScreen() >= 6}>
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
              <g data-testid="graph-edge-badges-layer" class="pointer-events-none">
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
                        stroke={badge.crossDomain ? "var(--primary)" : "var(--border)"}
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
              <g data-testid="graph-labels-layer" class="pointer-events-none">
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
            </g>
          </svg>
        </div>

        {/* Normal-View Dismissible Selected-Node Overlay (desktop adaptive slide-over / mobile bottom panel; never shrinks idle graph) */}
        <Show when={!inFullscreen && selectedNode()}>
          {(node) => (
            <aside
              data-testid="graph-inspector-panel"
              data-overlay-side={normalOverlaySide()}
              aria-label={`Selected concept: ${node().term}`}
              class={cn(
                "flex flex-col border-t border-border bg-card md:absolute md:bottom-3 md:z-20 md:w-72 md:overflow-hidden md:rounded-xl md:border md:bg-card/95 md:shadow-lg lg:w-80",
                normalOverlaySide() === "left"
                  ? "md:top-3 md:left-3"
                  : "md:top-16 md:right-3",
              )}
            >
              <SelectedNodeInspector
                node={node()}
                focusNeighborhood={focusNeighborhood()}
                inspectLoading={inspectLoading()}
                minSimPercent={minSimPercent()[0] ?? 12}
                related={selectedRelatedFromGraph()}
                onClearSelection={clearSelection}
                onToggleFocus={() => setFocusNeighborhood((v) => !v)}
                onInspectCard={(id) => void openFullCard(id)}
                onStudyDomain={props.onStudyDomain}
                onOpenTutor={(id) => void openTutorForNode(id)}
                onSelectNeighbor={selectNode}
              />
            </aside>
          )}
        </Show>
      </div>

      {/* Canvas Footer Legend (single-row compact on mobile, full labels on sm+) */}
      <div class="flex shrink-0 items-center justify-between gap-2 border-t border-border/70 bg-muted/20 px-3 py-1.5 text-[11px] text-muted-foreground sm:px-3.5 sm:py-2">
        <div class="flex min-w-0 items-center gap-2.5 sm:gap-3">
          <span class="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap">
            <span
              class="inline-block h-0.5 w-3.5 rounded bg-muted-foreground/70 sm:w-4"
              aria-hidden="true"
            />
            <span class="sm:hidden">Same</span>
            <span class="hidden sm:inline">Same domain</span>
          </span>
          <span class="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap">
            <span
              class="inline-block h-0.5 w-3.5 border-t-2 border-dashed border-primary sm:w-4"
              aria-hidden="true"
            />
            <span class="sm:hidden">Bridge</span>
            <span class="hidden sm:inline">Cross-domain bridge</span>
          </span>
          <span class="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap">
            <span
              class="inline-block size-2.5 rounded-full border border-dashed border-success"
              aria-hidden="true"
            />
            <span>Mastered</span>
          </span>
        </div>
        <span class="shrink-0 whitespace-nowrap tabular-nums" data-testid="graph-zoom-readout">
          {Math.round(relativeZoom() * 100)}% zoom
        </span>
      </div>
    </div>
  );

  return (
    <div class="min-h-0 flex-1 overflow-y-auto overflow-x-hidden">
      <div
        data-testid="graph-page-container"
        class="mx-auto flex w-full max-w-5xl flex-col gap-4 px-3 pt-4 pb-[calc(var(--pelen-launcher-inset,0px)+1.5rem)] sm:px-6 sm:pt-6"
      >
        {/* Header + Glossary / Concept Graph Segmented Switch */}
        <div
          data-testid="graph-header-row"
          class="flex flex-wrap items-center justify-between gap-3"
        >
          <h1 class="sr-only">Concept Graph</h1>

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

          <div
            data-testid="graph-header-actions"
            class="flex w-full min-w-0 flex-wrap items-center justify-between gap-2 sm:ml-auto sm:w-auto sm:justify-end"
          >
            <Show when={graph()}>
              {(g) => (
                <Badge
                  variant={g().status.backend === "local-semantic" ? "secondary" : "success"}
                  class="min-w-0 truncate text-[11px]"
                  data-testid="embedding-backend-badge"
                >
                  {backendLabel()}
                  {g().status.reindexing ? " (reindexing)" : ""}
                </Badge>
              )}
            </Show>

            <Button
              variant="outline"
              size="sm"
              loading={reindexing() || serverReindexing()}
              onClick={() => void handleReindex()}
              class="ml-auto shrink-0 gap-1.5 sm:ml-0"
              data-testid="reindex-embeddings-btn"
            >
              <Show when={!reindexing() && !serverReindexing()}>
                <IconRefresh size={14} />
              </Show>
              <span>Reindex</span>
            </Button>
          </div>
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

        {/* Loading Skeleton (decluttered: canvas card only, zero KPI skeleton strip) */}
        <Show when={loading() && !graph()}>
          <Card>
            <CardContent class="p-4">
              <Skeleton class="h-[380px] w-full rounded-lg sm:h-[520px]" />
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
                        class={cn(
                          "pl-9 text-base sm:text-sm",
                          search().length > 0 ? "pr-11 md:pr-9" : "pr-3",
                        )}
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
                        clearSelection();
                      }
                    }}
                    ariaLabel="Filter concept graph by domain"
                    allLabel="All Domains"
                    allCount={data().nodes.length}
                    getCount={(domain) => domain.nodeCount}
                  />
                </CardContent>
              </Card>

              {/* Normal-View Full-Width Interactive Graph Card */}
              <Show when={!isFullscreen()}>
                <div
                  data-testid="graph-canvas-card"
                  class="overflow-hidden rounded-xl border border-border bg-card shadow-sm"
                >
                  {renderCanvasColumn(false)}
                </div>
              </Show>
            </>
          )}
        </Show>
      </div>

      {/* Modal Fullscreen Overlay (@pelen/kit/ui Dialog: focus trap, inert background, Escape dismiss, trigger focus restore) */}
      <Dialog
        open={isFullscreen()}
        onOpenChange={(open) => {
          setFullscreenMode(open);
        }}
      >
        <DialogContent
          hideCloseButton
          initialFocus={() => fullscreenExitBtnRef}
          onEscapeKeyDown={(event) => {
            if (inspectCard() !== null) {
              event.preventDefault();
            }
          }}
          onCloseAutoFocus={(event) => {
            if (normalFullscreenBtnRef && !props.tutorOpen) {
              event.preventDefault();
              restoreFullscreenTriggerFocus();
            }
          }}
          data-testid="graph-fullscreen-overlay"
          class="fixed inset-0 top-0 left-0 z-50 flex h-dvh max-h-dvh w-full max-w-none translate-x-0 translate-y-0 flex-col overflow-hidden overscroll-contain rounded-none border-0 bg-background p-0 shadow-none data-[closed]:animate-none data-[expanded]:animate-none"
        >
          <DialogTitle class="sr-only">Concept Graph fullscreen view</DialogTitle>

          {/* Fullscreen Top Bar (respects mobile safe-area-inset-top) */}
          <div
            data-testid="graph-fullscreen-header"
            class="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-card px-3 pt-[max(0.5rem,env(safe-area-inset-top))] pb-2 sm:px-5"
          >
            <div class="flex min-w-0 items-center gap-2">
              <IconNetwork size={16} class="shrink-0 text-primary" />
              <span class="truncate text-sm font-semibold tracking-tight text-foreground sm:text-base">
                Concept Graph
              </span>
              <Badge
                variant="secondary"
                class="hidden text-[11px] tabular-nums sm:inline-flex"
              >
                {visibleNodes().length} concepts · {visibleEdges().length} links
              </Badge>
            </div>

            <div class="flex shrink-0 items-center gap-2">
              <span class="hidden items-center gap-1 text-xs text-muted-foreground sm:inline-flex">
                <Kbd>Esc</Kbd>
                <span>to exit</span>
              </span>
              <Button
                ref={(el: HTMLButtonElement) => {
                  fullscreenExitBtnRef = el;
                }}
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setFullscreenMode(false)}
                class="gap-1.5"
                data-testid="graph-fullscreen-exit-btn"
              >
                <IconMinimize size={14} />
                <span>Exit</span>
              </Button>
            </div>
          </div>

          {/* Fullscreen Body: Full-height Canvas + Desktop Right Sidebar / Mobile Collapsible Bottom Sheet */}
          <div class="flex min-h-0 flex-1 flex-col overflow-hidden md:flex-row">
            {renderCanvasColumn(true)}

            <aside
              data-testid="graph-fullscreen-sidebar"
              data-mobile-sheet-state={
                isDesktopViewport()
                  ? "docked"
                  : mobileFullscreenSheetOpen()
                    ? "expanded"
                    : "collapsed"
              }
              aria-label="Cross-Domain Bridges and concept inspector"
              class={cn(
                "flex min-h-0 shrink-0 flex-col overflow-hidden border-t border-border bg-card pb-[env(safe-area-inset-bottom)] md:max-h-none md:w-72 md:border-t-0 md:border-l md:pb-0 lg:w-80 xl:w-96",
                !isDesktopViewport() && mobileFullscreenSheetOpen() && "max-h-[52dvh]",
              )}
            >
              <Show
                when={isDesktopViewport() || mobileFullscreenSheetOpen()}
                fallback={
                  <button
                    ref={(el: HTMLButtonElement) => {
                      mobileDrawerToggleRef = el;
                    }}
                    type="button"
                    data-testid="graph-fullscreen-drawer-toggle"
                    aria-expanded="false"
                    onClick={() => toggleMobileFullscreenSheet(true)}
                    class="flex min-h-[48px] w-full items-center justify-between gap-2 px-3.5 py-2 text-left transition-colors hover:bg-accent/40 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring"
                  >
                    <div class="flex min-w-0 items-center gap-2">
                      <Show
                        when={selectedNode()}
                        fallback={
                          <>
                            <span class="truncate text-sm font-semibold tracking-tight text-foreground">
                              Cross-Domain Bridges
                            </span>
                            <Badge variant="info" class="shrink-0 tabular-nums">
                              {allCrossDomainBridges().length}
                            </Badge>
                          </>
                        }
                      >
                        {(sel) => (
                          <>
                            <span
                              class="size-2 shrink-0 rounded-full"
                              style={{
                                "background-color": getDomainAccentColor(sel().domainColor),
                              }}
                              aria-hidden="true"
                            />
                            <span class="truncate text-sm font-semibold tracking-tight text-foreground">
                              {sel().term}
                            </span>
                            <Badge variant="info" class="shrink-0 text-[10px] tabular-nums">
                              {allCrossDomainBridges().length} bridges
                            </Badge>
                          </>
                        )}
                      </Show>
                    </div>
                    <span class="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-muted-foreground">
                      <span>{selectedNode() ? "Inspect" : "Open"}</span>
                      <IconChevronUp size={15} />
                    </span>
                  </button>
                }
              >
                <Show
                  when={selectedNode()}
                  fallback={
                    <>
                      <div class="shrink-0 border-b border-border/70 px-3.5 py-2.5">
                        <div class="flex items-center justify-between gap-2">
                          <div class="min-w-0">
                            <h2 class="text-sm font-semibold tracking-tight text-foreground">
                              Cross-Domain Bridges
                            </h2>
                            <p class="text-[11px] text-muted-foreground">
                              Click any bridged term to inspect its neighborhood.
                            </p>
                          </div>
                          <div class="flex shrink-0 items-center gap-1.5">
                            <Badge variant="info" class="shrink-0 tabular-nums">
                              {allCrossDomainBridges().length}
                            </Badge>
                            <Show when={!isDesktopViewport()}>
                              <IconButton
                                ref={(el: HTMLButtonElement) => {
                                  mobileDrawerToggleRef = el;
                                }}
                                label="Collapse bridges panel"
                                variant="ghost"
                                size="sm"
                                aria-expanded="true"
                                data-testid="graph-fullscreen-drawer-toggle"
                                onClick={() => toggleMobileFullscreenSheet(false)}
                              >
                                <IconChevronDown size={16} />
                              </IconButton>
                            </Show>
                          </div>
                        </div>
                      </div>
                      <div class="min-h-0 flex-1 overflow-y-auto overscroll-contain p-3.5">
                        <CrossDomainBridgesList
                          bridges={visibleBridges()}
                          totalCount={allCrossDomainBridges().length}
                          selectedNodeId={selectedNodeId()}
                          hasDomainFilter={selectedDomain().length > 0}
                          onSelectTerm={selectNode}
                          onClearDomainFilter={() => {
                            setSelectedDomain("");
                            setFocusNeighborhood(false);
                          }}
                          onShowMore={() => setBridgesLimit((prev) => prev + BRIDGES_PAGE_SIZE)}
                        />
                      </div>
                    </>
                  }
                >
                  {(node) => (
                    <Tabs
                      value={activeFullscreenTab()}
                      onChange={(val) => {
                        if (val === "selected" || val === "bridges") {
                          setFullscreenSidebarTab(val);
                        }
                      }}
                      class="flex min-h-0 flex-1 flex-col gap-0"
                    >
                      <div class="flex shrink-0 items-center gap-2 border-b border-border/70 px-3 py-2 sm:px-3.5 sm:py-2.5">
                        <TabsList
                          aria-label="Fullscreen sidebar view"
                          class="grid min-w-0 flex-1 grid-cols-2"
                        >
                          <TabsTrigger
                            value="selected"
                            data-testid="fullscreen-tab-selected"
                            class="w-full text-xs sm:text-xs"
                          >
                            Selected Concept
                          </TabsTrigger>
                          <TabsTrigger
                            value="bridges"
                            data-testid="fullscreen-tab-bridges"
                            class="w-full gap-1.5 text-xs sm:text-xs"
                          >
                            <span>Bridges</span>
                            <Badge variant="info" class="px-1.5 py-0 text-[10px] tabular-nums">
                              {allCrossDomainBridges().length}
                            </Badge>
                          </TabsTrigger>
                        </TabsList>
                        <Show when={!isDesktopViewport()}>
                          <IconButton
                            ref={(el: HTMLButtonElement) => {
                              mobileDrawerToggleRef = el;
                            }}
                            label="Collapse concept panel"
                            variant="ghost"
                            size="sm"
                            aria-expanded="true"
                            data-testid="graph-fullscreen-drawer-toggle"
                            onClick={() => toggleMobileFullscreenSheet(false)}
                            class="shrink-0"
                          >
                            <IconChevronDown size={16} />
                          </IconButton>
                        </Show>
                      </div>

                      <TabsContent
                        value="selected"
                        class="mt-0 flex min-h-0 flex-1 flex-col overflow-hidden"
                      >
                        <div
                          data-testid="graph-inspector-panel"
                          class="flex min-h-0 flex-1 flex-col overflow-hidden"
                        >
                          <SelectedNodeInspector
                            node={node()}
                            focusNeighborhood={focusNeighborhood()}
                            inspectLoading={inspectLoading()}
                            minSimPercent={minSimPercent()[0] ?? 12}
                            related={selectedRelatedFromGraph()}
                            onClearSelection={clearSelection}
                            onToggleFocus={() => setFocusNeighborhood((v) => !v)}
                            onInspectCard={(id) => void openFullCard(id)}
                            onStudyDomain={props.onStudyDomain}
                            onOpenTutor={(id) => void openTutorForNode(id)}
                            onSelectNeighbor={selectNode}
                            compactHeader
                          />
                        </div>
                      </TabsContent>

                      <TabsContent
                        value="bridges"
                        class="mt-0 min-h-0 flex-1 overflow-y-auto overscroll-contain p-3.5"
                      >
                        <CrossDomainBridgesList
                          bridges={visibleBridges()}
                          totalCount={allCrossDomainBridges().length}
                          selectedNodeId={selectedNodeId()}
                          hasDomainFilter={selectedDomain().length > 0}
                          onSelectTerm={selectNode}
                          onClearDomainFilter={() => {
                            setSelectedDomain("");
                            setFocusNeighborhood(false);
                          }}
                          onShowMore={() => setBridgesLimit((prev) => prev + BRIDGES_PAGE_SIZE)}
                        />
                      </TabsContent>
                    </Tabs>
                  )}
                </Show>
              </Show>
            </aside>
          </div>
        </DialogContent>
      </Dialog>

      {/* Full Card Detail Sheet */}
      <Sheet
        open={Boolean(inspectCard())}
        onOpenChange={(open) => {
          if (!open) {
            closeInspectSheet();
          }
        }}
      >
        <SheetContent
          side="right"
          class="z-[60] flex w-[min(94vw,30rem)] flex-col gap-0 overflow-hidden p-0"
        >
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
