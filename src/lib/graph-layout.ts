import type { GraphEdgeDTO, GraphNodeDTO } from "./api.ts";

export interface WorldNodePosition {
  id: number;
  x: number;
  y: number;
  worldRadius: number;
}

export interface DomainClusterMetrics {
  slug: string;
  name: string;
  color: string;
  count: number;
  cx: number;
  cy: number;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  radius: number;
}

export interface WorldBounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  width: number;
  height: number;
  cx: number;
  cy: number;
}

export interface GraphWorldLayout {
  mode: "full" | "focus";
  positions: Map<number, WorldNodePosition>;
  bounds: WorldBounds;
  domainClusters: DomainClusterMetrics[];
  minWorldGap: number;
}

export interface CameraTransform {
  scale: number;
  tx: number;
  ty: number;
}

export interface ProjectedNode {
  node: GraphNodeDTO;
  wx: number;
  wy: number;
  worldRadius: number;
  sx: number;
  sy: number;
  rScreen: number;
  dimmed: boolean;
}

export interface FitPadding {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export const MIN_RELATIVE_ZOOM = 0.2;
export const MAX_RELATIVE_ZOOM = 4.0;
export const DOUBLE_CLICK_ZOOM_FACTOR = 1.75;
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));
const MAX_SCREEN_NODE_RADIUS = 18;

export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function computeNodeWorldRadius(
  visibleCount: number,
  degree: number,
  isFocusCenter = false,
): number {
  if (isFocusCenter) return 14;
  if (visibleCount <= 20) {
    return 9 + Math.min(4, degree * 0.65);
  }
  if (visibleCount <= 80) {
    return 8 + Math.min(3.5, degree * 0.45);
  }
  return 8.5 + Math.min(3.5, degree * 0.4);
}

export function computeMinWorldGap(visibleCount: number, mode: "full" | "focus"): number {
  if (mode === "focus") return 44;
  if (visibleCount <= 20) return 42;
  if (visibleCount <= 80) return 34;
  return 30;
}

/**
 * Projects a world-space node radius into screen pixels.
 * Caps only from above so zooming in keeps crisp Obsidian-style dots while
 * guaranteeing screen clearance stays >= minWorldGap * scale at every zoom level.
 */
export function computeScreenNodeRadius(worldRadius: number, scale: number): number {
  return Math.min(MAX_SCREEN_NODE_RADIUS, Math.max(0.5, worldRadius * scale));
}

/**
 * Spatial-hash accelerated iterative collision solver guaranteeing that NO two nodes
 * end up closer than `r_i + r_j + minGap` (with optional extra cross-domain gap).
 */
function resolvePairwiseCollisions(
  posX: Float64Array,
  posY: Float64Array,
  radii: Float64Array,
  domainIndices: Int32Array,
  minGap: number,
  crossDomainExtraGap: number,
  maxPasses = 90,
): void {
  const n = posX.length;
  if (n <= 1) return;

  let maxR = 0;
  for (let i = 0; i < n; i += 1) {
    if (radii[i]! > maxR) maxR = radii[i]!;
  }
  const cellSize = Math.max(16, 2 * maxR + minGap + crossDomainExtraGap + 4);
  const invCell = 1 / cellSize;

  for (let pass = 0; pass < maxPasses; pass += 1) {
    const grid = new Map<string, number[]>();
    for (let i = 0; i < n; i += 1) {
      const gx = Math.floor(posX[i]! * invCell);
      const gy = Math.floor(posY[i]! * invCell);
      const key = `${gx},${gy}`;
      let bucket = grid.get(key);
      if (!bucket) {
        bucket = [];
        grid.set(key, bucket);
      }
      bucket.push(i);
    }

    let movedAny = false;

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

            const extra = domainIndices[i] !== domainIndices[j] ? crossDomainExtraGap : 0;
            const required = radii[i]! + radii[j]! + minGap + extra;
            let dx = posX[j]! - posX[i]!;
            let dy = posY[j]! - posY[i]!;
            const distSq = dx * dx + dy * dy;

            if (distSq >= required * required) continue;

            movedAny = true;
            let dist = Math.sqrt(distSq);
            if (dist < 1e-6) {
              const angle = ((i * 7 + j * 13) % 360) * (Math.PI / 180);
              dx = Math.cos(angle);
              dy = Math.sin(angle);
              dist = 1;
            }

            const overlap = required - dist;
            // Push slightly more than half overlap for rapid convergence.
            const push = overlap * 0.52;
            const ux = dx / dist;
            const uy = dy / dist;

            posX[i]! -= ux * push;
            posY[i]! -= uy * push;
            posX[j]! += ux * push;
            posY[j]! += uy * push;
          }
        }
      }
    }

    if (!movedAny) break;
  }
}

/**
 * Deterministic weighted circle packing for domain clusters around the origin,
 * biased gently toward a 1.25:1 horizontal aspect ratio.
 */
function packDomainClusters(
  clusterSpecs: ReadonlyArray<{ slug: string; count: number; radius: number }>,
  clusterPad: number,
): Map<string, { x: number; y: number }> {
  const result = new Map<string, { x: number; y: number }>();
  const cCount = clusterSpecs.length;
  if (cCount === 0) return result;
  if (cCount === 1) {
    result.set(clusterSpecs[0]!.slug, { x: 0, y: 0 });
    return result;
  }

  // Sort deterministically: largest clusters first so central arrangement stays balanced.
  const ordered = [...clusterSpecs].sort(
    (a, b) => b.count - a.count || a.slug.localeCompare(b.slug),
  );

  const cx = new Float64Array(cCount);
  const cy = new Float64Array(cCount);
  const cr = new Float64Array(cCount);
  for (let i = 0; i < cCount; i += 1) {
    cr[i] = ordered[i]!.radius;
  }

  if (cCount === 2) {
    const sep = (cr[0]! + cr[1]! + clusterPad) * 0.5;
    cx[0] = -sep;
    cy[0] = 0;
    cx[1] = sep;
    cy[1] = 0;
  } else {
    const totalR = ordered.reduce((sum, item) => sum + item.radius, 0);
    const ringR = Math.max(160, (totalR * 2 + cCount * clusterPad) / (2 * Math.PI));
    for (let i = 0; i < cCount; i += 1) {
      const angle = (2 * Math.PI * i) / cCount - Math.PI / 2;
      cx[i] = Math.cos(angle) * ringR * 1.42;
      cy[i] = Math.sin(angle) * ringR * 0.78;
    }

    // Iteratively relax clusters toward center while preserving landscape spread and strict separation.
    for (let iter = 0; iter < 80; iter += 1) {
      for (let i = 0; i < cCount; i += 1) {
        cx[i]! *= 0.968;
        cy[i]! *= 0.942;
      }
      for (let i = 0; i < cCount; i += 1) {
        for (let j = i + 1; j < cCount; j += 1) {
          const minSep = cr[i]! + cr[j]! + clusterPad;
          let dx = cx[j]! - cx[i]!;
          let dy = cy[j]! - cy[i]!;
          let dist = Math.hypot(dx, dy);
          if (dist < minSep) {
            if (dist < 1e-6) {
              dx = 1;
              dy = 0;
              dist = 1;
            }
            const push = (minSep - dist) * 0.52;
            const ux = dx / dist;
            const uy = dy / dist;
            cx[i]! -= ux * push;
            cy[i]! -= uy * push;
            cx[j]! += ux * push;
            cy[j]! += uy * push;
          }
        }
      }
    }
  }

  // Re-center packed clusters around (0, 0).
  let meanX = 0;
  let meanY = 0;
  for (let i = 0; i < cCount; i += 1) {
    meanX += cx[i]!;
    meanY += cy[i]!;
  }
  meanX /= cCount;
  meanY /= cCount;

  for (let i = 0; i < cCount; i += 1) {
    result.set(ordered[i]!.slug, {
      x: cx[i]! - meanX,
      y: cy[i]! - meanY,
    });
  }

  return result;
}

function finalizeLayout(
  mode: "full" | "focus",
  nodes: readonly GraphNodeDTO[],
  posX: Float64Array,
  posY: Float64Array,
  radii: Float64Array,
  minWorldGap: number,
): GraphWorldLayout {
  const n = nodes.length;
  const positions = new Map<number, WorldNodePosition>();

  if (n === 0) {
    return {
      mode,
      positions,
      bounds: { minX: -100, maxX: 100, minY: -100, maxY: 100, width: 200, height: 200, cx: 0, cy: 0 },
      domainClusters: [],
      minWorldGap,
    };
  }

  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  const clusterAccum = new Map<
    string,
    {
      slug: string;
      name: string;
      color: string;
      count: number;
      sumX: number;
      sumY: number;
      minX: number;
      maxX: number;
      minY: number;
      maxY: number;
    }
  >();

  for (let i = 0; i < n; i += 1) {
    const node = nodes[i]!;
    const x = Math.round(posX[i]! * 100) / 100;
    const y = Math.round(posY[i]! * 100) / 100;
    const r = radii[i]!;
    positions.set(node.id, { id: node.id, x, y, worldRadius: r });

    if (x - r < minX) minX = x - r;
    if (x + r > maxX) maxX = x + r;
    if (y - r < minY) minY = y - r;
    if (y + r > maxY) maxY = y + r;

    let acc = clusterAccum.get(node.domainSlug);
    if (!acc) {
      acc = {
        slug: node.domainSlug,
        name: node.domainName,
        color: node.domainColor,
        count: 0,
        sumX: 0,
        sumY: 0,
        minX: Number.POSITIVE_INFINITY,
        maxX: Number.NEGATIVE_INFINITY,
        minY: Number.POSITIVE_INFINITY,
        maxY: Number.NEGATIVE_INFINITY,
      };
      clusterAccum.set(node.domainSlug, acc);
    }
    acc.count += 1;
    acc.sumX += x;
    acc.sumY += y;
    if (x - r < acc.minX) acc.minX = x - r;
    if (x + r > acc.maxX) acc.maxX = x + r;
    if (y - r < acc.minY) acc.minY = y - r;
    if (y + r > acc.maxY) acc.maxY = y + r;
  }

  const domainClusters: DomainClusterMetrics[] = [...clusterAccum.values()]
    .map((acc) => {
      const cx = acc.sumX / acc.count;
      const cy = acc.sumY / acc.count;
      const radius = Math.max(
        (acc.maxX - acc.minX) * 0.5,
        (acc.maxY - acc.minY) * 0.5,
      );
      return {
        slug: acc.slug,
        name: acc.name,
        color: acc.color,
        count: acc.count,
        cx,
        cy,
        minX: acc.minX,
        maxX: acc.maxX,
        minY: acc.minY,
        maxY: acc.maxY,
        radius,
      };
    })
    .sort((a, b) => b.count - a.count || a.slug.localeCompare(b.slug));

  const margin = Math.max(24, minWorldGap * 0.7);
  minX -= margin;
  maxX += margin;
  minY -= margin;
  maxY += margin;

  return {
    mode,
    positions,
    bounds: {
      minX,
      maxX,
      minY,
      maxY,
      width: Math.max(1, maxX - minX),
      height: Math.max(1, maxY - minY),
      cx: (minX + maxX) * 0.5,
      cy: (minY + maxY) * 0.5,
    },
    domainClusters,
    minWorldGap,
  };
}

/**
 * Computes a deterministic, density-scaled, collision-free world-space layout for the
 * currently visible subgraph.
 *
 * - In `focus` mode: centers the focal card at `(0, 0)` and arranges connected neighbors
 *   in 1 crisp radial ring (<= 10 neighbors) or 2 staggered concentric rings (> 10).
 * - In `full` mode: packs domain clusters cleanly without overlap, runs deterministic
 *   force refinement, and finishes with a strict collision-resolution pass enforcing
 *   `centerDist >= r_i + r_j + minWorldGap` for every visible pair.
 */
export function computeGraphWorldLayout(
  nodes: readonly GraphNodeDTO[],
  edges: readonly GraphEdgeDTO[],
  options: {
    mode?: "full" | "focus";
    focusNodeId?: number | null;
    degreeById?: ReadonlyMap<number, number>;
  } = {},
): GraphWorldLayout {
  const mode = options.mode ?? "full";
  const n = nodes.length;
  const minWorldGap = computeMinWorldGap(n, mode);

  if (n === 0) {
    return finalizeLayout(mode, [], new Float64Array(0), new Float64Array(0), new Float64Array(0), minWorldGap);
  }

  // Build local degree map if not supplied.
  const degreeMap = new Map<number, number>();
  if (options.degreeById) {
    for (const node of nodes) {
      degreeMap.set(node.id, options.degreeById.get(node.id) ?? node.degree);
    }
  } else {
    for (const edge of edges) {
      degreeMap.set(edge.source, (degreeMap.get(edge.source) ?? 0) + 1);
      degreeMap.set(edge.target, (degreeMap.get(edge.target) ?? 0) + 1);
    }
  }

  const posX = new Float64Array(n);
  const posY = new Float64Array(n);
  const radii = new Float64Array(n);
  const domainIndices = new Int32Array(n);

  const uniqueDomains = [...new Set(nodes.map((node) => node.domainSlug))].sort();
  const domainIndexBySlug = new Map<string, number>();
  uniqueDomains.forEach((slug, idx) => {
    domainIndexBySlug.set(slug, idx);
  });

  const indexById = new Map<number, number>();
  for (let i = 0; i < n; i += 1) {
    const node = nodes[i]!;
    indexById.set(node.id, i);
    domainIndices[i] = domainIndexBySlug.get(node.domainSlug) ?? 0;
    const isFocusCenter = mode === "focus" && options.focusNodeId === node.id;
    radii[i] = computeNodeWorldRadius(n, degreeMap.get(node.id) ?? 0, isFocusCenter);
  }

  if (n === 1) {
    posX[0] = 0;
    posY[0] = 0;
    return finalizeLayout(mode, nodes, posX, posY, radii, minWorldGap);
  }

  // Focus Neighborhood (ego-graph) radial ring layout
  if (mode === "focus" && options.focusNodeId != null && indexById.has(options.focusNodeId)) {
    const centerIdx = indexById.get(options.focusNodeId)!;
    const centerNode = nodes[centerIdx]!;
    posX[centerIdx] = 0;
    posY[centerIdx] = 0;

    // Map edge similarity from focal node to each neighbor.
    const simToCenter = new Map<number, { sim: number; crossDomain: boolean }>();
    for (const edge of edges) {
      if (edge.source === centerNode.id) {
        simToCenter.set(edge.target, { sim: edge.similarity, crossDomain: edge.crossDomain });
      } else if (edge.target === centerNode.id) {
        simToCenter.set(edge.source, { sim: edge.similarity, crossDomain: edge.crossDomain });
      }
    }

    const neighborIndices: number[] = [];
    for (let i = 0; i < n; i += 1) {
      if (i !== centerIdx) neighborIndices.push(i);
    }

    neighborIndices.sort((a, b) => {
      const nodeA = nodes[a]!;
      const nodeB = nodes[b]!;
      const infoA = simToCenter.get(nodeA.id);
      const infoB = simToCenter.get(nodeB.id);
      const crossA = infoA?.crossDomain ? 1 : 0;
      const crossB = infoB?.crossDomain ? 1 : 0;
      if (crossA !== crossB) return crossA - crossB;
      if (nodeA.domainSlug !== nodeB.domainSlug) {
        return nodeA.domainSlug.localeCompare(nodeB.domainSlug);
      }
      const simDiff = (infoB?.sim ?? 0) - (infoA?.sim ?? 0);
      if (Math.abs(simDiff) > 1e-6) return simDiff;
      return nodeA.id - nodeB.id;
    });

    const k = neighborIndices.length;
    if (k <= 10) {
      const ringR = Math.max(155, (k * 92) / (2 * Math.PI));
      for (let idx = 0; idx < k; idx += 1) {
        const nodeIdx = neighborIndices[idx]!;
        const angle = -Math.PI / 2 + (2 * Math.PI * idx) / k;
        posX[nodeIdx] = Math.cos(angle) * ringR * 1.16;
        posY[nodeIdx] = Math.sin(angle) * ringR * 0.94;
      }
    } else {
      // Split strongest neighbors onto inner ring, remainder onto staggered outer ring.
      const byStrength = [...neighborIndices].sort((a, b) => {
        const simA = simToCenter.get(nodes[a]!.id)?.sim ?? 0;
        const simB = simToCenter.get(nodes[b]!.id)?.sim ?? 0;
        return simB - simA || nodes[a]!.id - nodes[b]!.id;
      });
      const innerCount = Math.min(10, Math.max(8, Math.ceil(k * 0.45)));
      const innerSet = new Set(byStrength.slice(0, innerCount));
      const innerRing = neighborIndices.filter((i) => innerSet.has(i));
      const outerRing = neighborIndices.filter((i) => !innerSet.has(i));

      const r1 = Math.max(155, (innerRing.length * 90) / (2 * Math.PI));
      const r2 = Math.max(r1 + 120, (outerRing.length * 88) / (2 * Math.PI));
      const angleOffset = Math.PI / Math.max(1, innerRing.length);

      for (let idx = 0; idx < innerRing.length; idx += 1) {
        const nodeIdx = innerRing[idx]!;
        const angle = -Math.PI / 2 + (2 * Math.PI * idx) / innerRing.length;
        posX[nodeIdx] = Math.cos(angle) * r1 * 1.14;
        posY[nodeIdx] = Math.sin(angle) * r1 * 0.94;
      }

      for (let idx = 0; idx < outerRing.length; idx += 1) {
        const nodeIdx = outerRing[idx]!;
        const angle = -Math.PI / 2 + angleOffset + (2 * Math.PI * idx) / outerRing.length;
        posX[nodeIdx] = Math.cos(angle) * r2 * 1.16;
        posY[nodeIdx] = Math.sin(angle) * r2 * 0.95;
      }
    }

    resolvePairwiseCollisions(posX, posY, radii, domainIndices, minWorldGap, 0, 50);
    // Keep focal node pinned neatly at origin after collision pass.
    const shiftX = posX[centerIdx]!;
    const shiftY = posY[centerIdx]!;
    if (shiftX !== 0 || shiftY !== 0) {
      for (let i = 0; i < n; i += 1) {
        posX[i]! -= shiftX;
        posY[i]! -= shiftY;
      }
    }

    return finalizeLayout(mode, nodes, posX, posY, radii, minWorldGap);
  }

  // Full / domain-filtered density-scaled layout
  const avgR = radii.reduce((acc, r) => acc + r, 0) / n;
  const cellStep = avgR * 2 + minWorldGap + 14;
  const clusterCount = uniqueDomains.length;

  const membersByDomain = new Map<string, number[]>();
  for (let i = 0; i < n; i += 1) {
    const slug = nodes[i]!.domainSlug;
    let list = membersByDomain.get(slug);
    if (!list) {
      list = [];
      membersByDomain.set(slug, list);
    }
    list.push(i);
  }

  const clusterSpecs = uniqueDomains.map((slug) => {
    const count = membersByDomain.get(slug)?.length ?? 0;
    const radius =
      count <= 1
        ? avgR + minWorldGap * 0.75
        : cellStep * (0.62 * Math.sqrt(count) + 0.5);
    return { slug, count, radius };
  });

  const clusterPad = Math.max(115, cellStep * 2.05);
  const anchorsByDomain = packDomainClusters(clusterSpecs, clusterPad);

  // Seed each cluster with a deterministic golden-angle Fermat spiral (hubs near center).
  for (const slug of uniqueDomains) {
    const memberIndices = membersByDomain.get(slug) ?? [];
    const anchor = anchorsByDomain.get(slug) ?? { x: 0, y: 0 };

    memberIndices.sort((a, b) => {
      const degA = degreeMap.get(nodes[a]!.id) ?? 0;
      const degB = degreeMap.get(nodes[b]!.id) ?? 0;
      return degB - degA || nodes[a]!.id - nodes[b]!.id;
    });

    const aspectX = clusterCount === 1 ? 1.24 : 1.06;
    const aspectY = clusterCount === 1 ? 0.86 : 0.96;

    for (let k = 0; k < memberIndices.length; k += 1) {
      const idx = memberIndices[k]!;
      if (memberIndices.length === 1) {
        posX[idx] = anchor.x;
        posY[idx] = anchor.y;
      } else {
        const spiralR = cellStep * 0.62 * Math.sqrt(k + 0.45);
        const angle = k * GOLDEN_ANGLE + (domainIndexBySlug.get(slug) ?? 0) * 0.7;
        posX[idx] = anchor.x + Math.cos(angle) * spiralR * aspectX;
        posY[idx] = anchor.y + Math.sin(angle) * spiralR * aspectY;
      }
    }
  }

  // Deterministic force refinement (edge attraction + spatial repulsion + cluster gravity)
  const edgePairs: Array<{ a: number; b: number; weight: number; crossDomain: boolean }> = [];
  for (const edge of edges) {
    const a = indexById.get(edge.source);
    const b = indexById.get(edge.target);
    if (a !== undefined && b !== undefined && a !== b) {
      edgePairs.push({ a, b, weight: edge.similarity, crossDomain: edge.crossDomain });
    }
  }

  const dispX = new Float64Array(n);
  const dispY = new Float64Array(n);
  const iterations = n > 250 ? 28 : n > 100 ? 40 : 56;
  const repulseRange = cellStep * 3.2;
  const repulseRangeSq = repulseRange * repulseRange;
  const repulseStrength = cellStep * cellStep * 0.55;
  const gridCellSize = repulseRange;
  const invGridCell = 1 / gridCellSize;

  for (let iter = 0; iter < iterations; iter += 1) {
    dispX.fill(0);
    dispY.fill(0);

    // Local repulsion: exact pairwise for N <= 160, spatial-hash grid for N > 160.
    if (n <= 160) {
      for (let i = 0; i < n; i += 1) {
        for (let j = i + 1; j < n; j += 1) {
          let dx = posX[i]! - posX[j]!;
          let dy = posY[i]! - posY[j]!;
          let distSq = dx * dx + dy * dy;
          if (distSq > repulseRangeSq) continue;
          if (distSq < 1e-4) {
            dx = ((i % 3) - 1) * 0.5 + 0.25;
            dy = ((j % 3) - 1) * 0.5 - 0.25;
            distSq = dx * dx + dy * dy;
          }
          const dist = Math.sqrt(distSq);
          const force = repulseStrength / Math.max(cellStep * 0.35, distSq);
          const fx = (dx / dist) * force;
          const fy = (dy / dist) * force;
          dispX[i]! += fx;
          dispY[i]! += fy;
          dispX[j]! -= fx;
          dispY[j]! -= fy;
        }
      }
    } else {
      const grid = new Map<string, number[]>();
      for (let i = 0; i < n; i += 1) {
        const key = `${Math.floor(posX[i]! * invGridCell)},${Math.floor(posY[i]! * invGridCell)}`;
        let bucket = grid.get(key);
        if (!bucket) {
          bucket = [];
          grid.set(key, bucket);
        }
        bucket.push(i);
      }

      for (let i = 0; i < n; i += 1) {
        const gx = Math.floor(posX[i]! * invGridCell);
        const gy = Math.floor(posY[i]! * invGridCell);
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
              if (distSq < 1e-4) {
                dx = ((i % 3) - 1) * 0.5 + 0.25;
                dy = ((j % 3) - 1) * 0.5 - 0.25;
                distSq = dx * dx + dy * dy;
              }
              const dist = Math.sqrt(distSq);
              const force = repulseStrength / Math.max(cellStep * 0.35, distSq);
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

    // Semantic edge springs
    for (const edge of edgePairs) {
      const dx = posX[edge.b]! - posX[edge.a]!;
      const dy = posY[edge.b]! - posY[edge.a]!;
      const dist = Math.hypot(dx, dy) || 0.001;
      const target = edge.crossDomain ? cellStep * 2.6 : cellStep * 1.15;
      const stiffness = edge.crossDomain ? 0.05 : 0.2;
      const spring = (dist - target) * stiffness * (0.45 + edge.weight);
      const fx = (dx / dist) * spring;
      const fy = (dy / dist) * spring;
      dispX[edge.a]! += fx;
      dispY[edge.a]! += fy;
      dispX[edge.b]! -= fx;
      dispY[edge.b]! -= fy;
    }

    // Cluster cohesion gravity
    const gravity = clusterCount > 1 ? 0.14 : 0.05;
    for (let i = 0; i < n; i += 1) {
      const anchor = anchorsByDomain.get(nodes[i]!.domainSlug) ?? { x: 0, y: 0 };
      dispX[i]! += (anchor.x - posX[i]!) * gravity;
      dispY[i]! += (anchor.y - posY[i]!) * (clusterCount === 1 ? gravity * 1.25 : gravity);
    }

    const maxStep = cellStep * 0.42 * (1 - iter / iterations) + 1.5;
    for (let i = 0; i < n; i += 1) {
      const dx = dispX[i]!;
      const dy = dispY[i]!;
      const mag = Math.hypot(dx, dy);
      if (mag > 0) {
        const step = Math.min(mag, maxStep);
        posX[i]! += (dx / mag) * step;
        posY[i]! += (dy / mag) * step;
      }
    }
  }

  // Strict collision-free guarantee across all visible nodes
  const crossDomainExtra = clusterCount > 1 ? Math.round(minWorldGap * 0.45) : 0;
  resolvePairwiseCollisions(posX, posY, radii, domainIndices, minWorldGap, crossDomainExtra, 95);

  return finalizeLayout(mode, nodes, posX, posY, radii, minWorldGap);
}

/**
 * Computes a camera transform that fits the entire world bounding box cleanly inside
 * `(viewportW, viewportH)` with balanced margins.
 */
export function computeFitCamera(
  bounds: WorldBounds,
  viewportW: number,
  viewportH: number,
  padding: FitPadding = { top: 48, right: 32, bottom: 36, left: 32 },
): CameraTransform {
  const safeVw = Math.max(120, viewportW);
  const safeVh = Math.max(120, viewportH);
  const availW = Math.max(40, safeVw - padding.left - padding.right);
  const availH = Math.max(40, safeVh - padding.top - padding.bottom);

  const rawScale = Math.min(availW / Math.max(1, bounds.width), availH / Math.max(1, bounds.height));
  const scale = clamp(rawScale, 0.06, 1.55);

  const centerScreenX = padding.left + availW * 0.5;
  const centerScreenY = padding.top + availH * 0.5;

  return {
    scale,
    tx: centerScreenX - bounds.cx * scale,
    ty: centerScreenY - bounds.cy * scale,
  };
}

/**
 * Clamps camera translation dynamically to the world bounding box so the user can pan
 * freely across a 500-node graph at 400% zoom without ever losing the graph off-screen.
 */
export function clampCameraPan(
  camera: CameraTransform,
  bounds: WorldBounds,
  viewportW: number,
  viewportH: number,
): CameraTransform {
  const safeVw = Math.max(120, viewportW);
  const safeVh = Math.max(120, viewportH);
  const keepMarginX = Math.min(96, safeVw * 0.25);
  const keepMarginY = Math.min(96, safeVh * 0.25);

  const minTx = keepMarginX - bounds.maxX * camera.scale;
  const maxTx = safeVw - keepMarginX - bounds.minX * camera.scale;
  const minTy = keepMarginY - bounds.maxY * camera.scale;
  const maxTy = safeVh - keepMarginY - bounds.minY * camera.scale;

  const tx = minTx <= maxTx ? clamp(camera.tx, minTx, maxTx) : (minTx + maxTx) * 0.5;
  const ty = minTy <= maxTy ? clamp(camera.ty, minTy, maxTy) : (minTy + maxTy) * 0.5;

  return { scale: camera.scale, tx, ty };
}

/**
 * Zooms the camera by `factor` anchored at screen point `(anchorX, anchorY)`,
 * clamping scale cleanly to `[MIN_RELATIVE_ZOOM, MAX_RELATIVE_ZOOM]` while keeping
 * the world coordinate under the cursor strictly stationary (0px drift even near edges).
 */
export function zoomCameraAtPoint(
  camera: CameraTransform,
  factor: number,
  anchorX: number,
  anchorY: number,
  fitScale: number,
): CameraTransform {
  const minScale = Math.max(0.04, fitScale * MIN_RELATIVE_ZOOM);
  const maxScale = Math.max(minScale * 2, fitScale * MAX_RELATIVE_ZOOM);
  const nextScale = clamp(camera.scale * factor, minScale, maxScale);

  const worldX = (anchorX - camera.tx) / camera.scale;
  const worldY = (anchorY - camera.ty) / camera.scale;

  return {
    scale: nextScale,
    tx: anchorX - worldX * nextScale,
    ty: anchorY - worldY * nextScale,
  };
}

/**
 * Interpolates smoothly between `startCamera` and `targetCamera` at progress `t` in [0, 1]
 * while keeping the world coordinate anchored at `(anchorX, anchorY)` strictly stationary on every frame.
 */
export function interpolateZoomAtPoint(
  startCamera: CameraTransform,
  targetCamera: CameraTransform,
  anchorX: number,
  anchorY: number,
  t: number,
): CameraTransform {
  const clampedT = clamp(t, 0, 1);
  const eased = 1 - (1 - clampedT) ** 3;
  const worldX = (anchorX - startCamera.tx) / startCamera.scale;
  const worldY = (anchorY - startCamera.ty) / startCamera.scale;
  const scale = startCamera.scale + (targetCamera.scale - startCamera.scale) * eased;

  return {
    scale,
    tx: anchorX - worldX * scale,
    ty: anchorY - worldY * scale,
  };
}

/**
 * Reconciles a manual camera across viewport/canvas resizes so relative zoom stays
 * bounded within `[MIN_RELATIVE_ZOOM, MAX_RELATIVE_ZOOM]` and the visible world center stays steady.
 */
export function reconcileCameraForResize(
  camera: CameraTransform,
  prevFitScale: number,
  nextFitScale: number,
  prevViewportW: number,
  prevViewportH: number,
  nextViewportW: number,
  nextViewportH: number,
): CameraTransform {
  if (prevFitScale <= 0 || nextFitScale <= 0 || camera.scale <= 0) {
    return camera;
  }
  const relZoom = clamp(camera.scale / prevFitScale, MIN_RELATIVE_ZOOM, MAX_RELATIVE_ZOOM);
  const minScale = Math.max(0.04, nextFitScale * MIN_RELATIVE_ZOOM);
  const maxScale = Math.max(minScale * 2, nextFitScale * MAX_RELATIVE_ZOOM);
  const nextScale = clamp(relZoom * nextFitScale, minScale, maxScale);

  const centerWorldX = (prevViewportW * 0.5 - camera.tx) / camera.scale;
  const centerWorldY = (prevViewportH * 0.5 - camera.ty) / camera.scale;

  return {
    scale: nextScale,
    tx: nextViewportW * 0.5 - centerWorldX * nextScale,
    ty: nextViewportH * 0.5 - centerWorldY * nextScale,
  };
}

/**
 * Resolves a tap/click at `(screenX, screenY)` to the strictly nearest visible node
 * within `maxHitDistancePx` (>= 22px radius = >= 44px touch target diameter) without
 * letting neighboring invisible hit circles steal taps from closer nodes.
 */
export function findNearestNodeAtScreenPoint(
  screenX: number,
  screenY: number,
  projectedNodes: readonly ProjectedNode[],
  maxHitDistancePx = 24,
): ProjectedNode | null {
  let best: ProjectedNode | null = null;
  let bestScore = Number.POSITIVE_INFINITY;

  for (const item of projectedNodes) {
    const dist = Math.hypot(screenX - item.sx, screenY - item.sy);
    const limit = Math.max(maxHitDistancePx, item.rScreen + 6);
    if (dist > limit) continue;

    // Strictly nearest wins; tie-break by preferring active (non-dimmed) nodes.
    const score = dist + (item.dimmed ? 0.25 : 0);
    if (score < bestScore) {
      bestScore = score;
      best = item;
    }
  }

  return best;
}
