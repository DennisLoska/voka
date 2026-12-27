import type { GraphEdgeDTO, GraphNodeDTO } from "./api.ts";
import type { CameraTransform, WorldNodePosition } from "./graph-layout.ts";

export interface WorldViewportRect {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

export interface BatchedEdgePaths {
  sameDomainNormal: string;
  crossDomainNormal: string;
  sameDomainDimmed: string;
  crossDomainDimmed: string;
  sameDomainNormalCount: number;
  crossDomainNormalCount: number;
  sameDomainDimmedCount: number;
  crossDomainDimmedCount: number;
  totalCount: number;
}

export interface CameraDeltaTransform {
  ds: number;
  dx: number;
  dy: number;
  needsCommit: boolean;
}

const DEFAULT_OVERSCAN_PX = 140;
const MIN_LIVE_SCALE_RATIO = 0.78;
const MAX_LIVE_SCALE_RATIO = 1.28;

/**
 * Computes the visible world-space axis-aligned bounding box corresponding to
 * screen rect `[-overscanPx, viewportW + overscanPx] x [-overscanPx, viewportH + overscanPx]`.
 */
export function computeVisibleWorldRect(
  camera: CameraTransform,
  viewportW: number,
  viewportH: number,
  overscanPx = DEFAULT_OVERSCAN_PX,
): WorldViewportRect {
  const safeScale = Math.max(1e-6, camera.scale);
  const invScale = 1 / safeScale;
  return {
    minX: (-overscanPx - camera.tx) * invScale,
    maxX: (viewportW + overscanPx - camera.tx) * invScale,
    minY: (-overscanPx - camera.ty) * invScale,
    maxY: (viewportH + overscanPx - camera.ty) * invScale,
  };
}

/**
 * Exact Liang-Barsky segment-vs-AABB intersection check with fast trivial AABB reject.
 * Keeps long edges crossing through the viewport rendered even when both endpoints are off-screen.
 */
export function segmentIntersectsWorldRect(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  rect: WorldViewportRect,
): boolean {
  if (
    Math.max(x1, x2) < rect.minX ||
    Math.min(x1, x2) > rect.maxX ||
    Math.max(y1, y2) < rect.minY ||
    Math.min(y1, y2) > rect.maxY
  ) {
    return false;
  }

  // Fast accept if either endpoint is inside the rect.
  if (
    (x1 >= rect.minX && x1 <= rect.maxX && y1 >= rect.minY && y1 <= rect.maxY) ||
    (x2 >= rect.minX && x2 <= rect.maxX && y2 >= rect.minY && y2 <= rect.maxY)
  ) {
    return true;
  }

  const dx = x2 - x1;
  const dy = y2 - y1;
  let t0 = 0;
  let t1 = 1;

  const clip = (p: number, q: number): boolean => {
    if (p === 0) {
      return q >= 0;
    }
    const r = q / p;
    if (p < 0) {
      if (r > t1) return false;
      if (r > t0) t0 = r;
    } else {
      if (r < t0) return false;
      if (r < t1) t1 = r;
    }
    return true;
  };

  return (
    clip(-dx, x1 - rect.minX) &&
    clip(dx, rect.maxX - x1) &&
    clip(-dy, y1 - rect.minY) &&
    clip(dy, rect.maxY - y1)
  );
}

/**
 * Returns only nodes intersecting the visible world viewport (plus any pinned IDs such as
 * the keyboard-focused or selected node so accessibility state never drops off-screen).
 */
export function cullNodesToViewport(
  nodes: readonly GraphNodeDTO[],
  positions: ReadonlyMap<number, WorldNodePosition>,
  rect: WorldViewportRect,
  pinnedNodeIds?: ReadonlySet<number>,
): GraphNodeDTO[] {
  const result: GraphNodeDTO[] = [];
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i]!;
    if (pinnedNodeIds?.has(node.id)) {
      result.push(node);
      continue;
    }
    const pos = positions.get(node.id);
    if (!pos) continue;
    const r = pos.worldRadius;
    if (
      pos.x + r >= rect.minX &&
      pos.x - r <= rect.maxX &&
      pos.y + r >= rect.minY &&
      pos.y - r <= rect.maxY
    ) {
      result.push(node);
    }
  }
  return result;
}

/**
 * Returns only edges whose world segment intersects the visible world viewport.
 */
export function cullEdgesToViewport(
  edges: readonly GraphEdgeDTO[],
  positions: ReadonlyMap<number, WorldNodePosition>,
  rect: WorldViewportRect,
): GraphEdgeDTO[] {
  const result: GraphEdgeDTO[] = [];
  for (let i = 0; i < edges.length; i += 1) {
    const edge = edges[i]!;
    const s = positions.get(edge.source);
    const t = positions.get(edge.target);
    if (!s || !t) continue;
    if (segmentIntersectsWorldRect(s.x, s.y, t.x, t.y, rect)) {
      result.push(edge);
    }
  }
  return result;
}

function fmtCoord(v: number): string {
  const rounded = Math.round(v * 10) / 10;
  return Number.isInteger(rounded) ? `${rounded}` : `${rounded}`;
}

/**
 * Batches non-highlighted background edges into at most 4 SVG path `d` strings.
 * When `camera` is provided, emits exact screen-space coordinates (eliminating cross-browser
 * `vector-effect="non-scaling-stroke"` dash quirks on WebKit/Safari); otherwise emits world space.
 */
export function buildBatchedEdgePaths(
  edges: readonly GraphEdgeDTO[],
  positions: ReadonlyMap<number, WorldNodePosition>,
  options: {
    camera?: CameraTransform;
    isHighlighted?: (edge: GraphEdgeDTO) => boolean;
    isDimmed?: (edge: GraphEdgeDTO) => boolean;
  } = {},
): BatchedEdgePaths {
  const sameNormal: string[] = [];
  const crossNormal: string[] = [];
  const sameDimmed: string[] = [];
  const crossDimmed: string[] = [];

  const cam = options.camera;
  const isHighlighted = options.isHighlighted;
  const isDimmed = options.isDimmed;

  for (let i = 0; i < edges.length; i += 1) {
    const edge = edges[i]!;
    if (isHighlighted?.(edge)) continue;
    const s = positions.get(edge.source);
    const t = positions.get(edge.target);
    if (!s || !t) continue;

    const x1 = cam ? s.x * cam.scale + cam.tx : s.x;
    const y1 = cam ? s.y * cam.scale + cam.ty : s.y;
    const x2 = cam ? t.x * cam.scale + cam.tx : t.x;
    const y2 = cam ? t.y * cam.scale + cam.ty : t.y;
    const seg = `M${fmtCoord(x1)} ${fmtCoord(y1)}L${fmtCoord(x2)} ${fmtCoord(y2)}`;
    const dimmed = isDimmed?.(edge) ?? false;

    if (edge.crossDomain) {
      if (dimmed) {
        crossDimmed.push(seg);
      } else {
        crossNormal.push(seg);
      }
    } else if (dimmed) {
      sameDimmed.push(seg);
    } else {
      sameNormal.push(seg);
    }
  }

  return {
    sameDomainNormal: sameNormal.join(""),
    crossDomainNormal: crossNormal.join(""),
    sameDomainDimmed: sameDimmed.join(""),
    crossDomainDimmed: crossDimmed.join(""),
    sameDomainNormalCount: sameNormal.length,
    crossDomainNormalCount: crossNormal.length,
    sameDomainDimmedCount: sameDimmed.length,
    crossDomainDimmedCount: crossDimmed.length,
    totalCount: sameNormal.length + crossNormal.length + sameDimmed.length + crossDimmed.length,
  };
}

/**
 * Computes the exact screen-space affine delta `(ds, dx, dy)` mapping rendered scene geometry
 * under `rendered` camera to `live` camera during an active pan/pinch/zoom gesture.
 *
 * Flags `needsCommit = true` as soon as any screen corner approaches the culled overscan boundary
 * or scale diverges enough that node radii/LOD should refresh cleanly.
 */
export function computeCameraDeltaTransform(
  rendered: CameraTransform,
  live: CameraTransform,
  viewportW: number,
  viewportH: number,
  overscanPx = DEFAULT_OVERSCAN_PX,
): CameraDeltaTransform {
  const safeRenderedScale = Math.max(1e-6, rendered.scale);
  const ds = live.scale / safeRenderedScale;
  const dx = live.tx - rendered.tx * ds;
  const dy = live.ty - rendered.ty * ds;

  if (ds < MIN_LIVE_SCALE_RATIO || ds > MAX_LIVE_SCALE_RATIO) {
    return { ds, dx, dy, needsCommit: true };
  }

  // Inverse-map the 4 live viewport corners back into the rendered scene's screen coordinates.
  // If every corner stays well inside [-overscanPx, W + overscanPx] x [-overscanPx, H + overscanPx],
  // zero un-culled blank regions can become visible.
  const margin = Math.max(12, overscanPx * 0.2);
  const minSafeX = -overscanPx + margin;
  const maxSafeX = viewportW + overscanPx - margin;
  const minSafeY = -overscanPx + margin;
  const maxSafeY = viewportH + overscanPx - margin;

  const invDs = 1 / Math.max(1e-6, ds);
  const leftInRendered = (0 - dx) * invDs;
  const rightInRendered = (viewportW - dx) * invDs;
  const topInRendered = (0 - dy) * invDs;
  const bottomInRendered = (viewportH - dy) * invDs;

  const needsCommit =
    leftInRendered < minSafeX ||
    rightInRendered > maxSafeX ||
    topInRendered < minSafeY ||
    bottomInRendered > maxSafeY;

  return { ds, dx, dy, needsCommit };
}
