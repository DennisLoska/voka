import type { GraphEdgeDTO } from "./api.ts";
import type {
  CameraTransform,
  DomainClusterMetrics,
  ProjectedNode,
} from "./graph-layout.ts";

export interface ScreenRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PlacedNodeLabel {
  nodeId: number;
  text: string;
  x: number;
  y: number;
  anchor: "middle" | "start" | "end";
  fontSize: number;
  fontWeight: number;
  priority: number;
  rect: ScreenRect;
  kind: "selected" | "hovered" | "neighbor" | "search" | "hub" | "node";
}

export interface PlacedClusterLabel {
  slug: string;
  text: string;
  color: string;
  x: number;
  y: number;
  fontSize: number;
  rect: ScreenRect;
}

export interface PlacedEdgeBadge {
  edgeId: string;
  text: string;
  x: number;
  y: number;
  crossDomain: boolean;
  rect: ScreenRect;
}

export interface GraphLodInput {
  projectedNodes: readonly ProjectedNode[];
  /** Full (pre-culling) visible node count so LOD thresholds stay stable when projectedNodes is viewport-culled. */
  totalNodeCount?: number;
  visibleEdges: readonly GraphEdgeDTO[];
  domainClusters: readonly DomainClusterMetrics[];
  camera: CameraTransform;
  fitScale: number;
  viewportW: number;
  viewportH: number;
  mode: "full" | "focus";
  selectedNodeId: number | null;
  hoveredNodeId: number | null;
  focusedNodeId?: number | null;
  selectedNeighborIds: ReadonlySet<number>;
  hoveredNeighborIds: ReadonlySet<number>;
  searchActive: boolean;
  searchMatchIds: ReadonlySet<number>;
  bridgesOnly: boolean;
  degreeById: ReadonlyMap<number, number>;
  crossDegreeById: ReadonlyMap<number, number>;
  compactToolbar?: boolean;
  reservedLeftInset?: number;
  reservedRightInset?: number;
  formatClusterName?: (name: string) => string;
  measureTextWidth?: (text: string, fontSize: number, fontWeight: number) => number;
}

export interface GraphLodResult {
  nodeLabels: PlacedNodeLabel[];
  clusterLabels: PlacedClusterLabel[];
  edgeBadges: PlacedEdgeBadge[];
}

const FONT_FAMILY =
  'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
const MAX_LABEL_WIDTH_CACHE = 2000;

let cachedMeasureCtx: CanvasRenderingContext2D | null | undefined;
const labelWidthCache = new Map<string, number>();

function getMeasureContext(): CanvasRenderingContext2D | null {
  if (cachedMeasureCtx !== undefined) return cachedMeasureCtx;
  if (typeof document === "undefined") {
    cachedMeasureCtx = null;
    return null;
  }
  try {
    const canvas = document.createElement("canvas");
    cachedMeasureCtx = canvas.getContext("2d");
  } catch {
    cachedMeasureCtx = null;
  }
  return cachedMeasureCtx;
}

/**
 * Conservatively estimates rendered SVG label width (including stroke halo safety margin)
 * so greedy screen-space collision culling guarantees zero overlapping DOM bounding boxes.
 */
export function estimateLabelWidth(
  text: string,
  fontSize: number,
  fontWeight: number,
): number {
  const cacheKey = `${fontWeight}:${fontSize}:${text}`;
  const cached = labelWidthCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const ctx = getMeasureContext();
  let width: number;
  if (ctx) {
    ctx.font = `${fontWeight} ${fontSize}px ${FONT_FAMILY}`;
    const measured = ctx.measureText(text).width;
    // Multiply by 1.14 + 12px to absorb webfont/SVG stroke-halo variance across engines.
    width = Math.ceil(measured * 1.14 + 12);
  } else {
    width = Math.ceil(text.length * fontSize * 0.7 + 14);
  }

  if (labelWidthCache.size >= MAX_LABEL_WIDTH_CACHE) {
    labelWidthCache.clear();
  }
  labelWidthCache.set(cacheKey, width);
  return width;
}

export function truncateGraphLabel(text: string, maxLen = 22): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen - 1)}...`;
}

export function rectsIntersect(a: ScreenRect, b: ScreenRect, pad = 0): boolean {
  return (
    a.x - pad < b.x + b.width + pad &&
    a.x + a.width + pad > b.x - pad &&
    a.y - pad < b.y + b.height + pad &&
    a.y + a.height + pad > b.y - pad
  );
}

function rectIntersectsCircle(
  rect: ScreenRect,
  cx: number,
  cy: number,
  radius: number,
): boolean {
  const closestX = Math.max(rect.x, Math.min(cx, rect.x + rect.width));
  const closestY = Math.max(rect.y, Math.min(cy, rect.y + rect.height));
  const dx = cx - closestX;
  const dy = cy - closestY;
  return dx * dx + dy * dy < radius * radius;
}

function isInsideViewport(
  rect: ScreenRect,
  viewportW: number,
  viewportH: number,
  margin = 4,
): boolean {
  return (
    rect.x >= margin &&
    rect.y >= margin &&
    rect.x + rect.width <= viewportW - margin &&
    rect.y + rect.height <= viewportH - margin
  );
}

function makeLabelRect(
  x: number,
  y: number,
  width: number,
  height: number,
  anchor: "middle" | "start" | "end",
): ScreenRect {
  const left =
    anchor === "middle"
      ? x - width * 0.5
      : anchor === "start"
        ? x
        : x - width;
  return {
    x: left,
    y: y - height * 0.5,
    width,
    height,
  };
}

interface LabelCandidate {
  node: ProjectedNode;
  kind: PlacedNodeLabel["kind"];
  priority: number;
  fontSize: number;
  fontWeight: number;
  maxChars: number;
}

/**
 * Computes Obsidian-style Zoom LOD + strict greedy screen-space label collision culling
 * and collision-checked similarity badge placement.
 *
 * Invariants guaranteed:
 * 1. ZERO labels are ever emitted for dimmed/non-neighborhood nodes.
 * 2. ZERO rendered labels (node labels + cluster labels) intersect each other.
 * 3. ZERO rendered edge `%` badges intersect any placed label, other badge, or active node circle.
 */
export function computeGraphLod(input: GraphLodInput): GraphLodResult {
  const {
    projectedNodes,
    visibleEdges,
    domainClusters,
    camera,
    fitScale,
    viewportW,
    viewportH,
    mode,
    selectedNodeId,
    hoveredNodeId,
    focusedNodeId = null,
    selectedNeighborIds,
    hoveredNeighborIds,
    searchActive,
    searchMatchIds,
    bridgesOnly,
    degreeById,
    crossDegreeById,
    compactToolbar = viewportW < 768,
    reservedLeftInset = 0,
    reservedRightInset = 0,
  } = input;

  const measureWidth = input.measureTextWidth ?? estimateLabelWidth;
  const formatClusterName = input.formatClusterName ?? ((name: string) => name);
  const placedRects: ScreenRect[] = [];
  const nodeLabels: PlacedNodeLabel[] = [];
  const clusterLabels: PlacedClusterLabel[] = [];
  const edgeBadges: PlacedEdgeBadge[] = [];

  if (viewportW < 40 || viewportH < 40 || projectedNodes.length === 0) {
    return { nodeLabels, clusterLabels, edgeBadges };
  }

  // Reserve top-right 4-button toolbar box (zoom in, zoom out, reset/fit, fullscreen)
  // matching Tailwind md (768px) touch-target sizing so labels never hide underneath controls.
  const toolbarWidth = compactToolbar ? 228 : 192;
  const toolbarHeight = compactToolbar ? 70 : 54;
  const reservedUiRects: ScreenRect[] = [
    {
      x: Math.max(0, viewportW - toolbarWidth),
      y: 0,
      width: toolbarWidth,
      height: toolbarHeight,
    },
  ];
  if (reservedLeftInset > 0 && reservedLeftInset < viewportW - 120) {
    reservedUiRects.push({
      x: 0,
      y: 0,
      width: reservedLeftInset,
      height: viewportH,
    });
  }
  if (reservedRightInset > 0 && reservedRightInset < viewportW - 120) {
    reservedUiRects.push({
      x: Math.max(0, viewportW - reservedRightInset),
      y: toolbarHeight,
      width: reservedRightInset,
      height: Math.max(0, viewportH - toolbarHeight),
    });
  }

  const projectedById = new Map<number, ProjectedNode>();
  const activeNodes: ProjectedNode[] = [];
  for (const item of projectedNodes) {
    projectedById.set(item.node.id, item);
    if (!item.dimmed) {
      activeNodes.push(item);
    }
  }

  const relZoom = fitScale > 0 ? camera.scale / fitScale : 1;
  const totalVisible = input.totalNodeCount ?? projectedNodes.length;
  const hasInteractiveFocus = selectedNodeId !== null || hoveredNodeId !== null;
  const isCompactViewport = viewportW < 520;
  const labelPad = isCompactViewport ? 4 : 5;

  // Compute similarity lookup for neighbor priority ordering.
  // Selected node takes precedence over hovered node, matching GraphView dimming/edge highlighting.
  const focalId = selectedNodeId ?? hoveredNodeId;
  const simToFocal = new Map<number, number>();
  if (focalId !== null) {
    for (const edge of visibleEdges) {
      if (edge.source === focalId) {
        simToFocal.set(edge.target, edge.similarity);
      } else if (edge.target === focalId) {
        simToFocal.set(edge.source, edge.similarity);
      }
    }
  }

  const collidesWithAny = (rect: ScreenRect, pad: number): boolean => {
    for (const reserved of reservedUiRects) {
      if (rectsIntersect(rect, reserved, 2)) return true;
    }
    for (const placed of placedRects) {
      if (rectsIntersect(rect, placed, pad)) return true;
    }
    return false;
  };

  const collidesWithActiveNodeCircle = (
    rect: ScreenRect,
    ownerNodeId: number | null,
    circlePad = 3,
  ): boolean => {
    for (const item of activeNodes) {
      if (ownerNodeId !== null && item.node.id === ownerNodeId) continue;
      if (rectIntersectsCircle(rect, item.sx, item.sy, item.rScreen + circlePad)) {
        return true;
      }
    }
    return false;
  };

  // 1. Dense multi-domain overview cluster headings (only when zoomed out with no active selection/hover/search)
  const showClusterHeadings =
    mode === "full" &&
    !hasInteractiveFocus &&
    !searchActive &&
    !bridgesOnly &&
    totalVisible > 25 &&
    domainClusters.length > 1 &&
    relZoom < 1.35;

  if (showClusterHeadings) {
    const clusterFontSize = isCompactViewport ? 11 : 12;
    const clusterFontWeight = 700;
    const clusterBoxH = Math.ceil(clusterFontSize * 1.55 + 6);

    for (const cluster of domainClusters) {
      const text = `${truncateGraphLabel(formatClusterName(cluster.name), isCompactViewport ? 18 : 24)} (${cluster.count})`;
      const width = measureWidth(text, clusterFontSize, clusterFontWeight);

      const screenCx = cluster.cx * camera.scale + camera.tx;
      const screenCy = cluster.cy * camera.scale + camera.ty;
      const screenMinY = cluster.minY * camera.scale + camera.ty;
      const screenMaxY = cluster.maxY * camera.scale + camera.ty;

      // Skip clusters completely outside the visible canvas.
      if (
        screenCx + width * 0.5 < 0 ||
        screenCx - width * 0.5 > viewportW ||
        screenMaxY < 0 ||
        screenMinY > viewportH
      ) {
        continue;
      }

      const clampedX = Math.max(
        width * 0.5 + 8,
        Math.min(viewportW - width * 0.5 - 8, screenCx),
      );
      const topY = screenMinY - clusterBoxH * 0.5 - 6;
      const toolbarSafeX = Math.min(
        clampedX,
        Math.max(width * 0.5 + 8, viewportW - toolbarWidth - width * 0.5 - 6),
      );

      const candidatePlacements: Array<{ x: number; y: number }> = [
        { x: clampedX, y: topY },
        // If the top-right zoom toolbar overlaps the top placement, nudge left while staying above cluster.
        ...(toolbarSafeX < clampedX ? [{ x: toolbarSafeX, y: topY }] : []),
        { x: clampedX, y: screenMaxY + clusterBoxH * 0.5 + 6 },
        { x: clampedX, y: screenCy },
      ];

      for (const placement of candidatePlacements) {
        const rect = makeLabelRect(placement.x, placement.y, width, clusterBoxH, "middle");
        if (!isInsideViewport(rect, viewportW, viewportH, 4)) continue;
        if (collidesWithAny(rect, 6)) continue;

        placedRects.push(rect);
        clusterLabels.push({
          slug: cluster.slug,
          text,
          color: cluster.color,
          x: Math.round(placement.x * 10) / 10,
          y: Math.round(placement.y * 10) / 10,
          fontSize: clusterFontSize,
          rect,
        });
        break;
      }
    }
  }

  // 2. Build prioritized node label candidates (STRICTLY excluding dimmed nodes!)
  const candidates: LabelCandidate[] = [];

  if (hasInteractiveFocus) {
    // Priority 1: Selected node
    if (selectedNodeId !== null) {
      const sel = projectedById.get(selectedNodeId);
      if (sel && !sel.dimmed) {
        candidates.push({
          node: sel,
          kind: "selected",
          priority: 1000,
          fontSize: isCompactViewport ? 12.5 : 13.5,
          fontWeight: 700,
          maxChars: isCompactViewport ? 22 : 28,
        });
      }
    }

    // Priority 2: Hovered node (if distinct from selected)
    if (hoveredNodeId !== null && hoveredNodeId !== selectedNodeId) {
      const hov = projectedById.get(hoveredNodeId);
      if (hov && !hov.dimmed) {
        candidates.push({
          node: hov,
          kind: "hovered",
          priority: 900,
          fontSize: isCompactViewport ? 12 : 13,
          fontWeight: 700,
          maxChars: isCompactViewport ? 20 : 26,
        });
      }
    }

    // Keyboard-focused node (if distinct from selected & hovered and not dimmed)
    if (
      focusedNodeId !== null &&
      focusedNodeId !== selectedNodeId &&
      focusedNodeId !== hoveredNodeId
    ) {
      const foc = projectedById.get(focusedNodeId);
      if (foc && !foc.dimmed) {
        candidates.push({
          node: foc,
          kind: "hovered",
          priority: 880,
          fontSize: isCompactViewport ? 12 : 13,
          fontWeight: 700,
          maxChars: isCompactViewport ? 20 : 26,
        });
      }
    }

    // Priority 3: Direct neighbors of active focal node (ZERO dimmed background labels!)
    const activeNeighborSet =
      selectedNodeId !== null ? selectedNeighborIds : hoveredNeighborIds;
    const neighborCandidates: ProjectedNode[] = [];
    for (const item of activeNodes) {
      if (
        item.node.id === selectedNodeId ||
        item.node.id === hoveredNodeId ||
        item.node.id === focusedNodeId
      ) {
        continue;
      }
      if (activeNeighborSet.has(item.node.id)) {
        neighborCandidates.push(item);
      }
    }
    neighborCandidates.sort((a, b) => {
      const simDiff = (simToFocal.get(b.node.id) ?? 0) - (simToFocal.get(a.node.id) ?? 0);
      if (Math.abs(simDiff) > 1e-6) return simDiff;
      return a.node.id - b.node.id;
    });

    neighborCandidates.forEach((item, idx) => {
      candidates.push({
        node: item,
        kind: "neighbor",
        priority: 799 - idx * 0.1,
        fontSize: isCompactViewport ? 11 : 12,
        fontWeight: 600,
        maxChars: isCompactViewport ? 18 : 22,
      });
    });
  } else if (searchActive) {
    // Search mode: only matching (non-dimmed) nodes get labels.
    const matching = activeNodes
      .filter((item) => searchMatchIds.has(item.node.id))
      .sort((a, b) => {
        const degDiff = (degreeById.get(b.node.id) ?? 0) - (degreeById.get(a.node.id) ?? 0);
        return degDiff || a.node.id - b.node.id;
      });
    matching.forEach((item, idx) => {
      candidates.push({
        node: item,
        kind: "search",
        priority: 699 - idx * 0.1,
        fontSize: isCompactViewport ? 11 : 12,
        fontWeight: 600,
        maxChars: isCompactViewport ? 18 : 22,
      });
    });
  } else {
    // Overview / Zoom LOD mode (no node selected or hovered)
    // Always include keyboard-focused node at top priority so Tab traversal reveals its term.
    if (focusedNodeId !== null) {
      const foc = projectedById.get(focusedNodeId);
      if (foc && !foc.dimmed) {
        candidates.push({
          node: foc,
          kind: "hovered",
          priority: 880,
          fontSize: isCompactViewport ? 12 : 13,
          fontWeight: 700,
          maxChars: isCompactViewport ? 20 : 26,
        });
      }
    }

    const eligible = activeNodes.filter(
      (item) =>
        item.node.id !== focusedNodeId &&
        item.sx >= -20 &&
        item.sx <= viewportW + 20 &&
        item.sy >= -20 &&
        item.sy <= viewportH + 20,
    );

    eligible.sort((a, b) => {
      const crossDiff =
        (crossDegreeById.get(b.node.id) ?? 0) - (crossDegreeById.get(a.node.id) ?? 0);
      if (crossDiff !== 0) return crossDiff;
      const degDiff = (degreeById.get(b.node.id) ?? 0) - (degreeById.get(a.node.id) ?? 0);
      if (degDiff !== 0) return degDiff;
      return a.node.id - b.node.id;
    });

    let maxHubLabels = eligible.length;
    if (totalVisible > 25) {
      if (showClusterHeadings) {
        // Multi-domain zoomed-out overview: keep canvas super airy; cluster headings carry the overview.
        // Only reveal a few top hub labels once user starts zooming in slightly (relZoom >= 1.15).
        maxHubLabels = relZoom >= 1.15 ? (isCompactViewport ? 4 : 8) : 0;
      } else if (relZoom < 1.35) {
        // Dense single-domain overview (e.g. 45-60 cards): crisp top-hub landmarks only.
        maxHubLabels = isCompactViewport ? 8 : 14;
      } else if (relZoom < 2.0) {
        maxHubLabels = isCompactViewport ? 18 : 30;
      } else {
        maxHubLabels = eligible.length;
      }
    }

    const subset = eligible.slice(0, maxHubLabels);
    subset.forEach((item, idx) => {
      candidates.push({
        node: item,
        kind: totalVisible > 25 && relZoom < 2.0 ? "hub" : "node",
        priority: 500 - idx * 0.1,
        fontSize: isCompactViewport ? 11 : 12,
        fontWeight: 600,
        maxChars: isCompactViewport ? 16 : 21,
      });
    });
  }

  // 3. Greedy multi-anchor screen-space collision culling
  for (const cand of candidates) {
    const { node, fontSize, fontWeight, maxChars, kind, priority } = cand;

    // Skip nodes well outside viewport.
    if (
      node.sx < -16 ||
      node.sx > viewportW + 16 ||
      node.sy < -16 ||
      node.sy > viewportH + 16
    ) {
      continue;
    }

    const text = truncateGraphLabel(node.node.term, maxChars);
    const width = measureWidth(text, fontSize, fontWeight);
    const height = Math.ceil(fontSize * 1.48 + 6);
    const gap = Math.max(6, node.rScreen + 5);

    // 4 candidate anchors: below, above, right, left.
    // In Focus Neighborhood mode, prefer outward radial anchors for ring neighbors so labels
    // radiate cleanly outside the ring without crowding spokes or edge % pills.
    const belowAnchor = { x: node.sx, y: node.sy + gap + height * 0.5, anchor: "middle" as const };
    const aboveAnchor = { x: node.sx, y: node.sy - gap - height * 0.5, anchor: "middle" as const };
    const rightAnchor = { x: node.sx + gap, y: node.sy, anchor: "start" as const };
    const leftAnchor = { x: node.sx - gap, y: node.sy, anchor: "end" as const };

    let anchors: Array<{ x: number; y: number; anchor: "middle" | "start" | "end" }> = [
      belowAnchor,
      aboveAnchor,
      rightAnchor,
      leftAnchor,
    ];

    if (mode === "focus" && kind === "neighbor" && selectedNodeId !== null) {
      const center = projectedById.get(selectedNodeId);
      if (center) {
        const dx = node.sx - center.sx;
        const dy = node.sy - center.sy;
        if (Math.abs(dy) >= Math.abs(dx) * 1.15) {
          anchors =
            dy < 0
              ? [aboveAnchor, rightAnchor, leftAnchor, belowAnchor]
              : [belowAnchor, rightAnchor, leftAnchor, aboveAnchor];
        } else if (dx >= 0) {
          anchors =
            dy < 0
              ? [rightAnchor, aboveAnchor, belowAnchor, leftAnchor]
              : [rightAnchor, belowAnchor, aboveAnchor, leftAnchor];
        } else {
          anchors =
            dy < 0
              ? [leftAnchor, aboveAnchor, belowAnchor, rightAnchor]
              : [leftAnchor, belowAnchor, aboveAnchor, rightAnchor];
        }
      }
    }

    const isPrimaryFocal = kind === "selected" || kind === "hovered";
    const effectivePad = kind === "hub" ? labelPad + 4 : labelPad;

    let placed = false;

    // Pass A: try anchors that avoid BOTH placed labels AND active node circles.
    for (const option of anchors) {
      const rect = makeLabelRect(option.x, option.y, width, height, option.anchor);
      if (!isInsideViewport(rect, viewportW, viewportH, 4)) continue;
      if (collidesWithAny(rect, effectivePad)) continue;
      if (collidesWithActiveNodeCircle(rect, node.node.id, 3)) continue;

      placedRects.push(rect);
      nodeLabels.push({
        nodeId: node.node.id,
        text,
        x: Math.round(option.x * 10) / 10,
        y: Math.round(option.y * 10) / 10,
        anchor: option.anchor,
        fontSize,
        fontWeight,
        priority,
        rect,
        kind,
      });
      placed = true;
      break;
    }

    // Pass B (selected/hovered/neighbor only): if tight neighborhood circles blocked Pass A,
    // still enforce ZERO label-to-label overlap while allowing label near distant circles.
    if (!placed && (isPrimaryFocal || kind === "neighbor")) {
      for (const option of anchors) {
        const rect = makeLabelRect(option.x, option.y, width, height, option.anchor);
        if (!isInsideViewport(rect, viewportW, viewportH, 4)) continue;
        if (collidesWithAny(rect, labelPad)) continue;

        placedRects.push(rect);
        nodeLabels.push({
          nodeId: node.node.id,
          text,
          x: Math.round(option.x * 10) / 10,
          y: Math.round(option.y * 10) / 10,
          anchor: option.anchor,
          fontSize,
          fontWeight,
          priority,
          rect,
          kind,
        });
        break;
      }
    }
  }

  // 4. Collision-checked edge similarity `%` pills (ONLY on highlighted edges with room!)
  if (focalId !== null) {
    const highlightedEdges = visibleEdges
      .filter((e) => e.source === focalId || e.target === focalId)
      .sort((a, b) => b.similarity - a.similarity || a.id.localeCompare(b.id));

    const badgeW = 42;
    const badgeH = 20;

    for (const edge of highlightedEdges) {
      const src = projectedById.get(edge.source);
      const dst = projectedById.get(edge.target);
      if (!src || !dst) continue;

      const edgeLen = Math.hypot(dst.sx - src.sx, dst.sy - src.sy);
      // Require generous visual room between endpoints so pill never crowds circles.
      if (edgeLen < 86) continue;

      const mx = (src.sx + dst.sx) * 0.5;
      const my = (src.sy + dst.sy) * 0.5;
      const rect: ScreenRect = {
        x: mx - badgeW * 0.5,
        y: my - badgeH * 0.5,
        width: badgeW,
        height: badgeH,
      };

      if (!isInsideViewport(rect, viewportW, viewportH, 6)) continue;
      if (collidesWithAny(rect, 4)) continue;
      if (collidesWithActiveNodeCircle(rect, null, 5)) continue;

      placedRects.push(rect);
      edgeBadges.push({
        edgeId: edge.id,
        text: `${Math.round(edge.similarity * 100)}%`,
        x: Math.round(mx * 10) / 10,
        y: Math.round(my * 10) / 10,
        crossDomain: edge.crossDomain,
        rect,
      });
    }
  }

  return { nodeLabels, clusterLabels, edgeBadges };
}
