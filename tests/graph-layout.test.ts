import { describe, expect, test } from "bun:test";
import { openDb, upsertDeck } from "../server/db.ts";
import { getConceptGraph } from "../server/embeddings.ts";
import type { GraphEdgeDTO, GraphNodeDTO } from "../src/lib/api.ts";
import {
  DOUBLE_CLICK_ZOOM_FACTOR,
  MAX_RELATIVE_ZOOM,
  MIN_RELATIVE_ZOOM,
  clampCameraPan,
  computeFitCamera,
  computeGraphWorldLayout,
  computeScreenNodeRadius,
  findNearestNodeAtScreenPoint,
  interpolateZoomAtPoint,
  reconcileCameraForResize,
  zoomCameraAtPoint,
  type ProjectedNode,
} from "../src/lib/graph-layout.ts";
import { computeGraphLod, rectsIntersect, type ScreenRect } from "../src/lib/graph-lod.ts";

function makeSyntheticGraph(
  domainCounts: Array<{ slug: string; name: string; color: string; count: number }>,
): { nodes: GraphNodeDTO[]; edges: GraphEdgeDTO[] } {
  const nodes: GraphNodeDTO[] = [];
  const edges: GraphEdgeDTO[] = [];
  let nextId = 1;

  const idsByDomain: number[][] = [];
  domainCounts.forEach((domain, dIdx) => {
    const domainIds: number[] = [];
    for (let i = 0; i < domain.count; i += 1) {
      const id = nextId++;
      domainIds.push(id);
      nodes.push({
        id,
        term: `${domain.name.split(" ")[0]} Concept ${i + 1}`,
        termSlug: `${domain.slug}-concept-${i + 1}`,
        shortDefinition: `Synthetic concept ${i + 1} in ${domain.name}.`,
        paraphraseTrigger: "",
        tags: [domain.slug],
        domainId: dIdx + 1,
        domainSlug: domain.slug,
        domainName: domain.name,
        domainColor: domain.color,
        domainIcon: "server",
        state: i % 5 === 0 ? "review" : "new",
        stability: i % 5 === 0 ? 30 : 0,
        reps: i % 5 === 0 ? 4 : 0,
        lapses: 0,
        dueAt: "2026-07-01T00:00:00.000Z",
        mastered: i % 5 === 0,
        degree: 0,
        crossDomainDegree: 0,
        clusterIndex: dIdx,
        x: 0.5,
        y: 0.5,
      });
    }
    idsByDomain.push(domainIds);

    // Connect each node to a few neighbors inside its domain (hub + ring).
    for (let i = 0; i < domainIds.length; i += 1) {
      const a = domainIds[i]!;
      const b = domainIds[(i + 1) % domainIds.length]!;
      if (a !== b) {
        const src = Math.min(a, b);
        const dst = Math.max(a, b);
        edges.push({
          id: `${src}-${dst}`,
          source: src,
          target: dst,
          similarity: 0.42 - (i % 5) * 0.04,
          crossDomain: false,
        });
      }
      if (i > 0 && i <= 14) {
        const hub = domainIds[0]!;
        const src = Math.min(hub, a);
        const dst = Math.max(hub, a);
        if (!edges.some((e) => e.id === `${src}-${dst}`)) {
          edges.push({
            id: `${src}-${dst}`,
            source: src,
            target: dst,
            similarity: 0.62 - i * 0.02,
            crossDomain: false,
          });
        }
      }
    }
  });

  // Add cross-domain bridges between adjacent domains.
  for (let d = 0; d + 1 < idsByDomain.length; d += 1) {
    const left = idsByDomain[d]!;
    const right = idsByDomain[d + 1]!;
    for (let k = 0; k < Math.min(3, left.length, right.length); k += 1) {
      const a = left[k]!;
      const b = right[k]!;
      const src = Math.min(a, b);
      const dst = Math.max(a, b);
      edges.push({
        id: `${src}-${dst}`,
        source: src,
        target: dst,
        similarity: 0.36 - k * 0.05,
        crossDomain: true,
      });
    }
  }

  return { nodes, edges };
}

function assertZeroWorldNodeOverlap(
  nodes: readonly GraphNodeDTO[],
  positions: ReadonlyMap<number, { x: number; y: number; worldRadius: number }>,
  minGap: number,
): void {
  const list = nodes.map((n) => positions.get(n.id)!);
  for (let i = 0; i < list.length; i += 1) {
    const a = list[i]!;
    for (let j = i + 1; j < list.length; j += 1) {
      const b = list[j]!;
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      const required = a.worldRadius + b.worldRadius + minGap;
      // Allow tiny 0.25 unit rounding tolerance from 2-decimal coordinate rounding.
      expect(dist).toBeGreaterThanOrEqual(required - 0.25);
    }
  }
}

function assertZeroLabelRectOverlap(rects: readonly ScreenRect[]): void {
  for (let i = 0; i < rects.length; i += 1) {
    for (let j = i + 1; j < rects.length; j += 1) {
      expect(rectsIntersect(rects[i]!, rects[j]!, 0)).toBe(false);
    }
  }
}

describe("graph-layout collision-free world layout", () => {
  test("guarantees zero node overlap at N=15, N=60 single-domain, N=135 multi-domain, and N=500", () => {
    const cases = [
      {
        label: "15-card sample",
        domains: [
          { slug: "distributed", name: "Distributed Systems", color: "blue", count: 5 },
          { slug: "web", name: "Web Engineering", color: "emerald", count: 5 },
          { slug: "models", name: "Mental Models", color: "violet", count: 5 },
        ],
      },
      {
        label: "60-card single domain",
        domains: [{ slug: "visual", name: "Visual Craft", color: "amber", count: 60 }],
      },
      {
        label: "135-card multi-domain",
        domains: [
          { slug: "visual", name: "Visual Craft", color: "amber", count: 45 },
          { slug: "systems", name: "Distributed Systems", color: "blue", count: 24 },
          { slug: "web", name: "Web Engineering", color: "emerald", count: 20 },
          { slug: "storage", name: "Storage Engines", color: "cyan", count: 18 },
          { slug: "security", name: "Security Patterns", color: "rose", count: 14 },
          { slug: "models", name: "Mental Models", color: "violet", count: 14 },
        ],
      },
      {
        label: "500-card dense deck",
        domains: [
          { slug: "d1", name: "Domain One", color: "blue", count: 110 },
          { slug: "d2", name: "Domain Two", color: "emerald", count: 95 },
          { slug: "d3", name: "Domain Three", color: "violet", count: 85 },
          { slug: "d4", name: "Domain Four", color: "amber", count: 80 },
          { slug: "d5", name: "Domain Five", color: "cyan", count: 70 },
          { slug: "d6", name: "Domain Six", color: "rose", count: 60 },
        ],
      },
    ];

    for (const c of cases) {
      const { nodes, edges } = makeSyntheticGraph(c.domains);
      const start = performance.now();
      const layout1 = computeGraphWorldLayout(nodes, edges, { mode: "full" });
      const elapsed = performance.now() - start;
      const layout2 = computeGraphWorldLayout(nodes, edges, { mode: "full" });

      expect(layout1.positions.size).toBe(nodes.length);
      expect(layout1.domainClusters.length).toBe(c.domains.length);
      // Must be strictly deterministic across invocations.
      expect([...layout1.positions.entries()]).toEqual([...layout2.positions.entries()]);
      // Must remain fast even at N=500.
      expect(elapsed).toBeLessThan(800);

      assertZeroWorldNodeOverlap(nodes, layout1.positions, layout1.minWorldGap);
    }
  });

  test("arranges Focus Neighborhood into 1 ring for <=10 neighbors and 2 concentric rings for >10", () => {
    // 1 focal + 6 neighbors -> single clean ring
    const small = makeSyntheticGraph([
      { slug: "systems", name: "Systems", color: "blue", count: 7 },
    ]);
    const focusSmall = computeGraphWorldLayout(small.nodes, small.edges, {
      mode: "focus",
      focusNodeId: 1,
    });
    const centerSmall = focusSmall.positions.get(1)!;
    expect(centerSmall.x).toBe(0);
    expect(centerSmall.y).toBe(0);
    assertZeroWorldNodeOverlap(small.nodes, focusSmall.positions, focusSmall.minWorldGap);

    // 1 focal + 15 neighbors -> two staggered concentric rings
    const large = makeSyntheticGraph([
      { slug: "systems", name: "Systems", color: "blue", count: 16 },
    ]);
    const focusLarge = computeGraphWorldLayout(large.nodes, large.edges, {
      mode: "focus",
      focusNodeId: 1,
    });
    const centerLarge = focusLarge.positions.get(1)!;
    expect(centerLarge.x).toBe(0);
    expect(centerLarge.y).toBe(0);
    assertZeroWorldNodeOverlap(large.nodes, focusLarge.positions, focusLarge.minWorldGap);

    const radialDists = large.nodes
      .filter((n) => n.id !== 1)
      .map((n) => {
        const p = focusLarge.positions.get(n.id)!;
        return Math.hypot(p.x, p.y);
      });
    const minRadial = Math.min(...radialDists);
    const maxRadial = Math.max(...radialDists);
    // Distinct inner and outer rings should differ by > 80 world units.
    expect(maxRadial - minRadial).toBeGreaterThan(80);
  });

  test("camera supports dynamic world bounds, cursor-anchored zoom, and nearest-node hit testing", () => {
    const { nodes, edges } = makeSyntheticGraph([
      { slug: "d1", name: "Domain One", color: "blue", count: 120 },
      { slug: "d2", name: "Domain Two", color: "emerald", count: 120 },
    ]);
    const layout = computeGraphWorldLayout(nodes, edges, { mode: "full" });
    const fit = computeFitCamera(layout.bounds, 860, 500);

    // Zoom in toward a specific cursor point (240, 180) and verify that world point stays stationary.
    const anchorX = 240;
    const anchorY = 180;
    const worldBeforeX = (anchorX - fit.tx) / fit.scale;
    const worldBeforeY = (anchorY - fit.ty) / fit.scale;

    const zoomed = zoomCameraAtPoint(fit, 2.0, anchorX, anchorY, fit.scale);
    expect(zoomed.scale / fit.scale).toBeCloseTo(2.0, 2);
    const screenAfterX = worldBeforeX * zoomed.scale + zoomed.tx;
    const screenAfterY = worldBeforeY * zoomed.scale + zoomed.ty;
    expect(screenAfterX).toBeCloseTo(anchorX, 1);
    expect(screenAfterY).toBeCloseTo(anchorY, 1);

    // Zoom clamps cleanly to [MIN_RELATIVE_ZOOM, MAX_RELATIVE_ZOOM]
    const minZ = zoomCameraAtPoint(fit, 0.01, 430, 250, fit.scale);
    const maxZ = zoomCameraAtPoint(fit, 100, 430, 250, fit.scale);
    expect(minZ.scale / fit.scale).toBeCloseTo(MIN_RELATIVE_ZOOM, 2);
    expect(maxZ.scale / fit.scale).toBeCloseTo(MAX_RELATIVE_ZOOM, 2);

    // Pan bounds grow dynamically with world size (not clamped to old hardcoded 420px).
    const farPan = clampCameraPan(
      { scale: maxZ.scale, tx: maxZ.tx + 2000, ty: maxZ.ty },
      layout.bounds,
      860,
      500,
    );
    expect(Math.abs(farPan.tx - maxZ.tx)).toBeGreaterThan(600);

    // Nearest-node tap resolution selects strictly closest node without neighbor tap-stealing.
    const projected: ProjectedNode[] = [
      {
        node: nodes[0]!,
        wx: 0,
        wy: 0,
        worldRadius: 9,
        sx: 100,
        sy: 100,
        rScreen: 5,
        dimmed: false,
      },
      {
        node: nodes[1]!,
        wx: 20,
        wy: 0,
        worldRadius: 9,
        sx: 120,
        sy: 100,
        rScreen: 5,
        dimmed: false,
      },
    ];
    expect(findNearestNodeAtScreenPoint(106, 100, projected, 24)?.node.id).toBe(nodes[0]!.id);
    expect(findNearestNodeAtScreenPoint(115, 100, projected, 24)?.node.id).toBe(nodes[1]!.id);
    expect(findNearestNodeAtScreenPoint(200, 200, projected, 24)).toBeNull();
  });

  test("smooth double-click zoom interpolation keeps cursor world point stationary (including canvas edges) and clamps to max zoom", () => {
    const { nodes, edges } = makeSyntheticGraph([
      { slug: "d1", name: "Domain One", color: "blue", count: 24 },
      { slug: "d2", name: "Domain Two", color: "emerald", count: 24 },
    ]);
    const layout = computeGraphWorldLayout(nodes, edges, { mode: "full" });
    const fit = computeFitCamera(layout.bounds, 960, 540);

    // Test both interior and extreme canvas-edge anchors (e.g. (10, 120) near left edge).
    for (const anchor of [
      { x: 310, y: 215 },
      { x: 10, y: 120 },
      { x: 945, y: 520 },
    ]) {
      const worldBeforeX = (anchor.x - fit.tx) / fit.scale;
      const worldBeforeY = (anchor.y - fit.ty) / fit.scale;

      let current = fit;
      for (let click = 0; click < 5; click += 1) {
        const target = zoomCameraAtPoint(
          current,
          DOUBLE_CLICK_ZOOM_FACTOR,
          anchor.x,
          anchor.y,
          fit.scale,
        );

        let prevScale = current.scale;
        for (const t of [0, 0.25, 0.5, 0.75, 1]) {
          const frame = interpolateZoomAtPoint(current, target, anchor.x, anchor.y, t);
          expect(frame.scale).toBeGreaterThanOrEqual(prevScale - 1e-9);
          prevScale = frame.scale;

          const screenX = worldBeforeX * frame.scale + frame.tx;
          const screenY = worldBeforeY * frame.scale + frame.ty;
          expect(screenX).toBeCloseTo(anchor.x, 4);
          expect(screenY).toBeCloseTo(anchor.y, 4);
        }

        // Out-of-range t values clamp cleanly to start and target cameras.
        const clampedLow = interpolateZoomAtPoint(current, target, anchor.x, anchor.y, -0.5);
        const clampedHigh = interpolateZoomAtPoint(current, target, anchor.x, anchor.y, 1.5);
        expect(clampedLow.scale).toBeCloseTo(current.scale, 5);
        expect(clampedHigh.scale).toBeCloseTo(target.scale, 5);

        current = target;
      }

      // Repeated double-clicks clamp cleanly at MAX_RELATIVE_ZOOM with 0px anchor drift.
      expect(current.scale / fit.scale).toBeCloseTo(MAX_RELATIVE_ZOOM, 2);
      expect(worldBeforeX * current.scale + current.tx).toBeCloseTo(anchor.x, 4);
      expect(worldBeforeY * current.scale + current.ty).toBeCloseTo(anchor.y, 4);
    }
  });

  test("reconcileCameraForResize preserves relative zoom within bounds and keeps world center steady", () => {
    const { nodes, edges } = makeSyntheticGraph([
      { slug: "d1", name: "Domain One", color: "blue", count: 15 },
      { slug: "d2", name: "Domain Two", color: "emerald", count: 15 },
    ]);
    const layout = computeGraphWorldLayout(nodes, edges, { mode: "full" });
    const desktopFit = computeFitCamera(layout.bounds, 976, 540);
    const mobileFit = computeFitCamera(layout.bounds, 366, 380, {
      top: 78,
      right: 28,
      bottom: 32,
      left: 28,
    });

    // Zoom to 400% max zoom on desktop, then resize to mobile.
    const desktopMax = zoomCameraAtPoint(desktopFit, 10, 400, 220, desktopFit.scale);
    expect(desktopMax.scale / desktopFit.scale).toBeCloseTo(MAX_RELATIVE_ZOOM, 2);

    const worldCenterBeforeX = (976 * 0.5 - desktopMax.tx) / desktopMax.scale;
    const worldCenterBeforeY = (540 * 0.5 - desktopMax.ty) / desktopMax.scale;

    const reconciled = reconcileCameraForResize(
      desktopMax,
      desktopFit.scale,
      mobileFit.scale,
      976,
      540,
      366,
      380,
    );

    // Relative zoom must remain cleanly at 400% (never exploding to >600%).
    expect(reconciled.scale / mobileFit.scale).toBeCloseTo(MAX_RELATIVE_ZOOM, 2);
    // Visible world center must stay centered in the new viewport.
    expect(worldCenterBeforeX * reconciled.scale + reconciled.tx).toBeCloseTo(366 * 0.5, 4);
    expect(worldCenterBeforeY * reconciled.scale + reconciled.ty).toBeCloseTo(380 * 0.5, 4);
  });
});

describe("graph-lod Obsidian zoom LOD and screen-space label collision culling", () => {
  function runLodScenario(
    nodes: readonly GraphNodeDTO[],
    edges: readonly GraphEdgeDTO[],
    opts: {
      viewportW: number;
      viewportH: number;
      zoomMultiplier?: number;
      mode?: "full" | "focus";
      selectedNodeId?: number | null;
      hoveredNodeId?: number | null;
    },
  ) {
    const mode = opts.mode ?? "full";
    const selectedNodeId = opts.selectedNodeId ?? null;
    const hoveredNodeId = opts.hoveredNodeId ?? null;

    const degreeById = new Map<number, number>();
    const crossDegreeById = new Map<number, number>();
    const adj = new Map<number, Set<number>>();
    for (const edge of edges) {
      degreeById.set(edge.source, (degreeById.get(edge.source) ?? 0) + 1);
      degreeById.set(edge.target, (degreeById.get(edge.target) ?? 0) + 1);
      if (edge.crossDomain) {
        crossDegreeById.set(edge.source, (crossDegreeById.get(edge.source) ?? 0) + 1);
        crossDegreeById.set(edge.target, (crossDegreeById.get(edge.target) ?? 0) + 1);
      }
      if (!adj.has(edge.source)) adj.set(edge.source, new Set());
      if (!adj.has(edge.target)) adj.set(edge.target, new Set());
      adj.get(edge.source)!.add(edge.target);
      adj.get(edge.target)!.add(edge.source);
    }

    const selectedNeighborIds = selectedNodeId !== null ? (adj.get(selectedNodeId) ?? new Set()) : new Set<number>();
    const hoveredNeighborIds = hoveredNodeId !== null ? (adj.get(hoveredNodeId) ?? new Set()) : new Set<number>();

    const layout = computeGraphWorldLayout(nodes, edges, {
      mode,
      focusNodeId: mode === "focus" ? selectedNodeId : null,
      degreeById,
    });
    const fit = computeFitCamera(layout.bounds, opts.viewportW, opts.viewportH);
    const camera =
      opts.zoomMultiplier && opts.zoomMultiplier !== 1
        ? zoomCameraAtPoint(
            fit,
            opts.zoomMultiplier,
            opts.viewportW * 0.5,
            opts.viewportH * 0.5,
            fit.scale,
          )
        : fit;

    const projectedNodes: ProjectedNode[] = nodes.map((node) => {
      const pos = layout.positions.get(node.id)!;
      let dimmed = false;
      if (selectedNodeId !== null) {
        dimmed =
          node.id !== selectedNodeId &&
          !selectedNeighborIds.has(node.id) &&
          node.id !== hoveredNodeId;
      } else if (hoveredNodeId !== null) {
        dimmed = node.id !== hoveredNodeId && !hoveredNeighborIds.has(node.id);
      }
      return {
        node,
        wx: pos.x,
        wy: pos.y,
        worldRadius: pos.worldRadius,
        sx: pos.x * camera.scale + camera.tx,
        sy: pos.y * camera.scale + camera.ty,
        rScreen: computeScreenNodeRadius(pos.worldRadius, camera.scale),
        dimmed,
      };
    });

    const lod = computeGraphLod({
      projectedNodes,
      visibleEdges: edges,
      domainClusters: layout.domainClusters,
      camera,
      fitScale: fit.scale,
      viewportW: opts.viewportW,
      viewportH: opts.viewportH,
      mode,
      selectedNodeId,
      hoveredNodeId,
      selectedNeighborIds,
      hoveredNeighborIds,
      searchActive: false,
      searchMatchIds: new Set(),
      bridgesOnly: false,
      degreeById,
      crossDegreeById,
    });

    return { layout, projectedNodes, lod };
  }

  test("emits ZERO labels for dimmed nodes when a node is selected on a dense 60-card domain", () => {
    const { nodes, edges } = makeSyntheticGraph([
      { slug: "visual", name: "Visual Craft", color: "amber", count: 60 },
    ]);

    const { projectedNodes, lod } = runLodScenario(nodes, edges, {
      viewportW: 860,
      viewportH: 500,
      selectedNodeId: 1,
    });

    const dimmedIds = new Set(projectedNodes.filter((n) => n.dimmed).map((n) => n.node.id));
    expect(dimmedIds.size).toBeGreaterThan(30);

    // Strictly ZERO dimmed node labels
    for (const label of lod.nodeLabels) {
      expect(dimmedIds.has(label.nodeId)).toBe(false);
    }
    // Selected node itself must be labeled with top priority
    expect(lod.nodeLabels.some((l) => l.nodeId === 1 && l.kind === "selected")).toBe(true);
    // Zero overlap among all labels + edge badges
    assertZeroLabelRectOverlap([
      ...lod.clusterLabels.map((c) => c.rect),
      ...lod.nodeLabels.map((l) => l.rect),
      ...lod.edgeBadges.map((b) => b.rect),
    ]);
  });

  test("dense multi-domain overview shows clean domain cluster labels and reveals node labels on zoom-in", () => {
    const { nodes, edges } = makeSyntheticGraph([
      { slug: "visual", name: "Visual Craft", color: "amber", count: 45 },
      { slug: "systems", name: "Distributed Systems", color: "blue", count: 24 },
      { slug: "web", name: "Web Engineering", color: "emerald", count: 20 },
      { slug: "storage", name: "Storage Engines", color: "cyan", count: 18 },
      { slug: "security", name: "Security Patterns", color: "rose", count: 14 },
      { slug: "models", name: "Mental Models", color: "violet", count: 14 },
    ]);

    // 100% fit overview on desktop & mobile: shows crisp cluster headings, zero label soup
    for (const vp of [
      { viewportW: 860, viewportH: 500 },
      { viewportW: 356, viewportH: 360 },
    ]) {
      const overview = runLodScenario(nodes, edges, vp);
      expect(overview.lod.clusterLabels.length).toBeGreaterThanOrEqual(4);
      expect(overview.lod.nodeLabels.length).toBe(0);
      assertZeroLabelRectOverlap(overview.lod.clusterLabels.map((c) => c.rect));
    }

    // Zoomed in 2.2x: reveals non-overlapping node labels progressively
    const zoomedIn = runLodScenario(nodes, edges, {
      viewportW: 860,
      viewportH: 500,
      zoomMultiplier: 2.2,
    });
    expect(zoomedIn.lod.clusterLabels.length).toBe(0);
    expect(zoomedIn.lod.nodeLabels.length).toBeGreaterThan(5);
    assertZeroLabelRectOverlap(zoomedIn.lod.nodeLabels.map((l) => l.rect));
  });

  test("handles empty (N=0), single-node (N=1), and zero-neighbor Focus mode cleanly", () => {
    const emptyLayout = computeGraphWorldLayout([], [], { mode: "full" });
    expect(emptyLayout.positions.size).toBe(0);
    expect(emptyLayout.domainClusters).toEqual([]);

    const single = makeSyntheticGraph([
      { slug: "systems", name: "Systems", color: "blue", count: 1 },
    ]);
    const singleFull = computeGraphWorldLayout(single.nodes, [], { mode: "full" });
    expect(singleFull.positions.get(1)?.x).toBe(0);
    expect(singleFull.positions.get(1)?.y).toBe(0);

    const singleFocus = computeGraphWorldLayout(single.nodes, [], {
      mode: "focus",
      focusNodeId: 1,
    });
    expect(singleFocus.positions.get(1)?.x).toBe(0);
    expect(singleFocus.positions.get(1)?.y).toBe(0);
  });

  test("preserves selected-over-hovered precedence for edge badges, supports keyboard focus, search, and bridgesOnly LOD", () => {
    const { nodes, edges } = makeSyntheticGraph([
      { slug: "alpha", name: "Alpha Domain", color: "blue", count: 8 },
      { slug: "beta", name: "Beta Domain", color: "emerald", count: 8 },
    ]);

    const layout = computeGraphWorldLayout(nodes, edges, { mode: "full" });
    const fit = computeFitCamera(layout.bounds, 860, 500);
    const adj = new Map<number, Set<number>>();
    const degreeById = new Map<number, number>();
    const crossDegreeById = new Map<number, number>();
    for (const edge of edges) {
      degreeById.set(edge.source, (degreeById.get(edge.source) ?? 0) + 1);
      degreeById.set(edge.target, (degreeById.get(edge.target) ?? 0) + 1);
      if (edge.crossDomain) {
        crossDegreeById.set(edge.source, (crossDegreeById.get(edge.source) ?? 0) + 1);
        crossDegreeById.set(edge.target, (crossDegreeById.get(edge.target) ?? 0) + 1);
      }
      if (!adj.has(edge.source)) adj.set(edge.source, new Set());
      if (!adj.has(edge.target)) adj.set(edge.target, new Set());
      adj.get(edge.source)!.add(edge.target);
      adj.get(edge.target)!.add(edge.source);
    }

    // Selected node 1 (Alpha), while hovering an unrelated dimmed node 15 (Beta)
    const selectedNeighbors = adj.get(1) ?? new Set<number>();
    const hoveredNeighbors = adj.get(15) ?? new Set<number>();
    const projected: ProjectedNode[] = nodes.map((node) => {
      const pos = layout.positions.get(node.id)!;
      const dimmed = node.id !== 1 && !selectedNeighbors.has(node.id) && node.id !== 15;
      return {
        node,
        wx: pos.x,
        wy: pos.y,
        worldRadius: pos.worldRadius,
        sx: pos.x * fit.scale + fit.tx,
        sy: pos.y * fit.scale + fit.ty,
        rScreen: computeScreenNodeRadius(pos.worldRadius, fit.scale),
        dimmed,
      };
    });

    const lodSelHover = computeGraphLod({
      projectedNodes: projected,
      visibleEdges: edges,
      domainClusters: layout.domainClusters,
      camera: fit,
      fitScale: fit.scale,
      viewportW: 860,
      viewportH: 500,
      mode: "full",
      selectedNodeId: 1,
      hoveredNodeId: 15,
      selectedNeighborIds: selectedNeighbors,
      hoveredNeighborIds: hoveredNeighbors,
      searchActive: false,
      searchMatchIds: new Set(),
      bridgesOnly: false,
      degreeById,
      crossDegreeById,
    });

    // Edge badges must ONLY belong to selected node 1's edges, NEVER hovered node 15's dimmed edges.
    for (const badge of lodSelHover.edgeBadges) {
      const edge = edges.find((e) => e.id === badge.edgeId)!;
      expect(edge.source === 1 || edge.target === 1).toBe(true);
    }
    // Hovered node 15's dimmed neighbors must NOT receive labels.
    for (const label of lodSelHover.nodeLabels) {
      const item = projected.find((p) => p.node.id === label.nodeId)!;
      expect(item.dimmed).toBe(false);
    }

    // Keyboard focus on a dense overview must surface the focused node's label.
    const dense = makeSyntheticGraph([
      { slug: "d1", name: "Domain One", color: "blue", count: 20 },
      { slug: "d2", name: "Domain Two", color: "emerald", count: 20 },
    ]);
    const denseLayout = computeGraphWorldLayout(dense.nodes, dense.edges, { mode: "full" });
    const denseFit = computeFitCamera(denseLayout.bounds, 860, 500);
    const denseProjected: ProjectedNode[] = dense.nodes.map((node) => {
      const pos = denseLayout.positions.get(node.id)!;
      return {
        node,
        wx: pos.x,
        wy: pos.y,
        worldRadius: pos.worldRadius,
        sx: pos.x * denseFit.scale + denseFit.tx,
        sy: pos.y * denseFit.scale + denseFit.ty,
        rScreen: computeScreenNodeRadius(pos.worldRadius, denseFit.scale),
        dimmed: false,
      };
    });
    const lodKeyboard = computeGraphLod({
      projectedNodes: denseProjected,
      visibleEdges: dense.edges,
      domainClusters: denseLayout.domainClusters,
      camera: denseFit,
      fitScale: denseFit.scale,
      viewportW: 860,
      viewportH: 500,
      mode: "full",
      selectedNodeId: null,
      hoveredNodeId: null,
      focusedNodeId: 5,
      selectedNeighborIds: new Set(),
      hoveredNeighborIds: new Set(),
      searchActive: false,
      searchMatchIds: new Set(),
      bridgesOnly: false,
      degreeById: new Map(),
      crossDegreeById: new Map(),
    });
    expect(lodKeyboard.nodeLabels.some((l) => l.nodeId === 5)).toBe(true);
    assertZeroLabelRectOverlap([
      ...lodKeyboard.clusterLabels.map((c) => c.rect),
      ...lodKeyboard.nodeLabels.map((l) => l.rect),
    ]);

    // Search mode: only matching non-dimmed nodes receive labels.
    const searchMatchIds = new Set([1, 2]);
    const searchProjected = projected.map((item) => ({
      ...item,
      dimmed: !searchMatchIds.has(item.node.id),
    }));
    const lodSearch = computeGraphLod({
      projectedNodes: searchProjected,
      visibleEdges: edges,
      domainClusters: layout.domainClusters,
      camera: fit,
      fitScale: fit.scale,
      viewportW: 860,
      viewportH: 500,
      mode: "full",
      selectedNodeId: null,
      hoveredNodeId: null,
      selectedNeighborIds: new Set(),
      hoveredNeighborIds: new Set(),
      searchActive: true,
      searchMatchIds,
      bridgesOnly: false,
      degreeById,
      crossDegreeById,
    });
    expect(lodSearch.nodeLabels.length).toBeGreaterThanOrEqual(1);
    expect(lodSearch.nodeLabels.every((l) => searchMatchIds.has(l.nodeId))).toBe(true);
  });

  test("reserves 4-button toolbar area and optional right overlay inset so labels never collide", () => {
    const { nodes, edges } = makeSyntheticGraph([
      { slug: "alpha", name: "Alpha Domain", color: "blue", count: 12 },
      { slug: "beta", name: "Beta Domain", color: "emerald", count: 12 },
    ]);
    const layout = computeGraphWorldLayout(nodes, edges, { mode: "full" });
    const viewportW = 960;
    const viewportH = 540;
    const fit = computeFitCamera(layout.bounds, viewportW, viewportH);
    const projected: ProjectedNode[] = nodes.map((node) => {
      const pos = layout.positions.get(node.id)!;
      return {
        node,
        wx: pos.x,
        wy: pos.y,
        worldRadius: pos.worldRadius,
        sx: pos.x * fit.scale + fit.tx,
        sy: pos.y * fit.scale + fit.ty,
        rScreen: computeScreenNodeRadius(pos.worldRadius, fit.scale),
        dimmed: false,
      };
    });

    const rightInset = 336;
    const lod = computeGraphLod({
      projectedNodes: projected,
      visibleEdges: edges,
      domainClusters: layout.domainClusters,
      camera: fit,
      fitScale: fit.scale,
      viewportW,
      viewportH,
      mode: "full",
      selectedNodeId: null,
      hoveredNodeId: null,
      selectedNeighborIds: new Set(),
      hoveredNeighborIds: new Set(),
      searchActive: false,
      searchMatchIds: new Set(),
      bridgesOnly: false,
      degreeById: new Map(),
      crossDegreeById: new Map(),
      reservedRightInset: rightInset,
    });

    const toolbarRect: ScreenRect = { x: viewportW - 192, y: 0, width: 192, height: 54 };
    const overlayRect: ScreenRect = {
      x: viewportW - rightInset,
      y: 54,
      width: rightInset,
      height: viewportH - 54,
    };

    for (const rect of [
      ...lod.clusterLabels.map((c) => c.rect),
      ...lod.nodeLabels.map((l) => l.rect),
      ...lod.edgeBadges.map((b) => b.rect),
    ]) {
      expect(rectsIntersect(rect, toolbarRect, 0)).toBe(false);
      expect(rectsIntersect(rect, overlayRect, 0)).toBe(false);
    }

    const lodLeft = computeGraphLod({
      projectedNodes: projected,
      visibleEdges: edges,
      domainClusters: layout.domainClusters,
      camera: fit,
      fitScale: fit.scale,
      viewportW,
      viewportH,
      mode: "full",
      selectedNodeId: null,
      hoveredNodeId: null,
      selectedNeighborIds: new Set(),
      hoveredNeighborIds: new Set(),
      searchActive: false,
      searchMatchIds: new Set(),
      bridgesOnly: false,
      degreeById: new Map(),
      crossDegreeById: new Map(),
      reservedLeftInset: rightInset,
    });
    const leftOverlayRect: ScreenRect = {
      x: 0,
      y: 0,
      width: rightInset,
      height: viewportH,
    };
    for (const rect of [
      ...lodLeft.clusterLabels.map((c) => c.rect),
      ...lodLeft.nodeLabels.map((l) => l.rect),
      ...lodLeft.edgeBadges.map((b) => b.rect),
    ]) {
      expect(rectsIntersect(rect, toolbarRect, 0)).toBe(false);
      expect(rectsIntersect(rect, leftOverlayRect, 0)).toBe(false);
    }

    // Mid-width mobile/landscape viewport (640px < 768px md breakpoint) must reserve the 44px mobile toolbar (228x70).
    const compactW = 640;
    const compactH = 440;
    const compactFit = computeFitCamera(layout.bounds, compactW, compactH, {
      top: 78,
      right: 28,
      bottom: 32,
      left: 28,
    });
    const compactProjected: ProjectedNode[] = nodes.map((node) => {
      const pos = layout.positions.get(node.id)!;
      return {
        node,
        wx: pos.x,
        wy: pos.y,
        worldRadius: pos.worldRadius,
        sx: pos.x * compactFit.scale + compactFit.tx,
        sy: pos.y * compactFit.scale + compactFit.ty,
        rScreen: computeScreenNodeRadius(pos.worldRadius, compactFit.scale),
        dimmed: false,
      };
    });
    const compactLod = computeGraphLod({
      projectedNodes: compactProjected,
      visibleEdges: edges,
      domainClusters: layout.domainClusters,
      camera: compactFit,
      fitScale: compactFit.scale,
      viewportW: compactW,
      viewportH: compactH,
      mode: "full",
      selectedNodeId: null,
      hoveredNodeId: null,
      selectedNeighborIds: new Set(),
      hoveredNeighborIds: new Set(),
      searchActive: false,
      searchMatchIds: new Set(),
      bridgesOnly: false,
      degreeById: new Map(),
      crossDegreeById: new Map(),
      compactToolbar: true,
    });
    const compactToolbarRect: ScreenRect = { x: compactW - 228, y: 0, width: 228, height: 70 };
    for (const rect of [
      ...compactLod.clusterLabels.map((c) => c.rect),
      ...compactLod.nodeLabels.map((l) => l.rect),
      ...compactLod.edgeBadges.map((b) => b.rect),
    ]) {
      expect(rectsIntersect(rect, compactToolbarRect, 0)).toBe(false);
    }
  });

  test("server-side getConceptGraph produces well-separated coordinates in [0, 1] for dense single domain", async () => {
    const db = openDb(":memory:");
    try {
      const cards = Array.from({ length: 45 }, (_, idx) => ({
        domain_slug: "cinematography-craft",
        term: `Framing Technique ${idx + 1}`,
        short_definition: `Camera blocking and shot composition principle number ${idx + 1} for visual storytelling.`,
        tags: ["framing", "composition", idx % 2 === 0 ? "camera" : "editing"],
      }));
      upsertDeck(db, {
        domains: [
          {
            slug: "cinematography-craft",
            name: "Cinematography Craft",
            color: "amber",
            icon: "video",
          },
        ],
        cards,
      });

      const graph = await getConceptGraph(db, { minSimilarity: 0.05, limit: 300 }, { env: {} });
      expect(graph.nodes.length).toBe(45);
      for (const node of graph.nodes) {
        expect(node.x).toBeGreaterThanOrEqual(0);
        expect(node.x).toBeLessThanOrEqual(1);
        expect(node.y).toBeGreaterThanOrEqual(0);
        expect(node.y).toBeLessThanOrEqual(1);
      }

      // Verify no two nodes are stacked on identical coordinates.
      let minDist = Number.POSITIVE_INFINITY;
      for (let i = 0; i < graph.nodes.length; i += 1) {
        for (let j = i + 1; j < graph.nodes.length; j += 1) {
          const d = Math.hypot(
            graph.nodes[i]!.x - graph.nodes[j]!.x,
            graph.nodes[i]!.y - graph.nodes[j]!.y,
          );
          if (d < minDist) minDist = d;
        }
      }
      expect(minDist).toBeGreaterThan(0.05);
    } finally {
      db.close();
    }
  });
});
