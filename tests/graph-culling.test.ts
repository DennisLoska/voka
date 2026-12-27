import { describe, expect, test } from "bun:test";
import type { GraphEdgeDTO, GraphNodeDTO } from "../src/lib/api.ts";
import {
  buildBatchedEdgePaths,
  computeCameraDeltaTransform,
  computeVisibleWorldRect,
  cullEdgesToViewport,
  cullNodesToViewport,
  segmentIntersectsWorldRect,
} from "../src/lib/graph-culling.ts";
import {
  computeFitCamera,
  computeGraphWorldLayout,
  zoomCameraAtPoint,
  type CameraTransform,
  type WorldNodePosition,
} from "../src/lib/graph-layout.ts";
import { computeGraphLod } from "../src/lib/graph-lod.ts";

function makeDenseTestGraph(count: number): {
  nodes: GraphNodeDTO[];
  edges: GraphEdgeDTO[];
} {
  const domains = [
    { slug: "systems", name: "Distributed Systems", color: "blue" },
    { slug: "web", name: "Web Engineering", color: "emerald" },
    { slug: "models", name: "Mental Models", color: "violet" },
    { slug: "storage", name: "Storage Engines", color: "cyan" },
  ];
  const nodes: GraphNodeDTO[] = [];
  const edges: GraphEdgeDTO[] = [];

  for (let i = 0; i < count; i += 1) {
    const d = domains[i % domains.length]!;
    nodes.push({
      id: i + 1,
      term: `Concept ${i + 1}`,
      termSlug: `concept-${i + 1}`,
      shortDefinition: `Definition ${i + 1}`,
      paraphraseTrigger: "",
      tags: [d.slug],
      domainId: (i % domains.length) + 1,
      domainSlug: d.slug,
      domainName: d.name,
      domainColor: d.color,
      domainIcon: "server",
      state: i % 4 === 0 ? "review" : "new",
      stability: i % 4 === 0 ? 30 : 0,
      reps: i % 4 === 0 ? 4 : 0,
      lapses: 0,
      dueAt: "2026-07-01T00:00:00.000Z",
      mastered: i % 4 === 0,
      degree: 2,
      crossDomainDegree: 1,
      clusterIndex: i % domains.length,
      x: 0.5,
      y: 0.5,
    });
  }

  for (let i = 0; i < count; i += 1) {
    const next = (i + 1) % count;
    const src = Math.min(i + 1, next + 1);
    const dst = Math.max(i + 1, next + 1);
    edges.push({
      id: `${src}-${dst}`,
      source: src,
      target: dst,
      similarity: 0.45,
      crossDomain: nodes[src - 1]!.domainSlug !== nodes[dst - 1]!.domainSlug,
    });
    if (i + 4 < count) {
      edges.push({
        id: `${i + 1}-${i + 5}`,
        source: i + 1,
        target: i + 5,
        similarity: 0.32,
        crossDomain: false,
      });
    }
  }

  return { nodes, edges };
}

describe("graph-culling viewport virtualization and edge batching", () => {
  test("computeVisibleWorldRect maps screen viewport + overscan into exact world bounds", () => {
    const cam: CameraTransform = { scale: 2, tx: 100, ty: 50 };
    const rect = computeVisibleWorldRect(cam, 400, 300, 40);
    // (-40 - 100) / 2 = -70, (440 - 100) / 2 = 170
    expect(rect.minX).toBeCloseTo(-70, 5);
    expect(rect.maxX).toBeCloseTo(170, 5);
    // (-40 - 50) / 2 = -45, (340 - 50) / 2 = 145
    expect(rect.minY).toBeCloseTo(-45, 5);
    expect(rect.maxY).toBeCloseTo(145, 5);
  });

  test("segmentIntersectsWorldRect keeps crossing segments and rejects off-screen segments", () => {
    const rect = { minX: 0, maxX: 100, minY: 0, maxY: 100 };
    // Completely inside
    expect(segmentIntersectsWorldRect(10, 10, 50, 50, rect)).toBe(true);
    // Diagonal crossing through viewport with both endpoints outside
    expect(segmentIntersectsWorldRect(-50, -50, 150, 150, rect)).toBe(true);
    expect(segmentIntersectsWorldRect(-20, 50, 120, 50, rect)).toBe(true);
    // Diagonal whose AABB overlaps rect but line misses corner
    expect(segmentIntersectsWorldRect(-50, 60, 40, 150, rect)).toBe(false);
    // Completely to the left
    expect(segmentIntersectsWorldRect(-100, 0, -10, 100, rect)).toBe(false);
    // Completely above
    expect(segmentIntersectsWorldRect(0, -100, 100, -1, rect)).toBe(false);
  });

  test("culls off-screen nodes and edges aggressively when zoomed in on a dense 240-node graph", () => {
    const { nodes, edges } = makeDenseTestGraph(240);
    const layout = computeGraphWorldLayout(nodes, edges, { mode: "full" });
    const viewportW = 390;
    const viewportH = 680;
    const fit = computeFitCamera(layout.bounds, viewportW, viewportH);

    // At 100% Fit View, every node is inside the viewport
    const fitRect = computeVisibleWorldRect(fit, viewportW, viewportH, 48);
    const fitNodes = cullNodesToViewport(nodes, layout.positions, fitRect);
    expect(fitNodes.length).toBe(nodes.length);

    // Zoomed in 3.5x at top-left quadrant: should cull the majority of off-screen nodes & edges
    const zoomed = zoomCameraAtPoint(fit, 3.5, 90, 140, fit.scale);
    const zoomedRect = computeVisibleWorldRect(zoomed, viewportW, viewportH, 48);
    const culledNodes = cullNodesToViewport(nodes, layout.positions, zoomedRect);
    const culledEdges = cullEdgesToViewport(edges, layout.positions, zoomedRect);

    expect(culledNodes.length).toBeGreaterThan(0);
    expect(culledNodes.length).toBeLessThan(nodes.length * 0.45);
    expect(culledEdges.length).toBeLessThan(edges.length * 0.55);

    // Pinned node (e.g. keyboard-focused node outside viewport) is always retained
    const offscreenNode = nodes.find((n) => !culledNodes.some((c) => c.id === n.id));
    expect(offscreenNode).toBeDefined();
    const withPinned = cullNodesToViewport(
      nodes,
      layout.positions,
      zoomedRect,
      new Set([offscreenNode!.id]),
    );
    expect(withPinned.some((n) => n.id === offscreenNode!.id)).toBe(true);
  });

  test("buildBatchedEdgePaths groups background edges into compact SVG path strings and excludes highlighted edges", () => {
    const positions = new Map<number, WorldNodePosition>([
      [1, { id: 1, x: 0, y: 0, worldRadius: 9 }],
      [2, { id: 2, x: 100, y: 0, worldRadius: 9 }],
      [3, { id: 3, x: 100, y: 100, worldRadius: 9 }],
      [4, { id: 4, x: 0, y: 100, worldRadius: 9 }],
    ]);
    const edges: GraphEdgeDTO[] = [
      { id: "1-2", source: 1, target: 2, similarity: 0.6, crossDomain: false },
      { id: "2-3", source: 2, target: 3, similarity: 0.5, crossDomain: true },
      { id: "3-4", source: 3, target: 4, similarity: 0.4, crossDomain: false },
      { id: "1-4", source: 1, target: 4, similarity: 0.7, crossDomain: true },
    ];

    const batched = buildBatchedEdgePaths(edges, positions, {
      isHighlighted: (e) => e.id === "1-4",
      isDimmed: (e) => e.id === "3-4",
    });

    expect(batched.sameDomainNormalCount).toBe(1);
    expect(batched.crossDomainNormalCount).toBe(1);
    expect(batched.sameDomainDimmedCount).toBe(1);
    expect(batched.crossDomainDimmedCount).toBe(0);
    expect(batched.totalCount).toBe(3);
    expect(batched.sameDomainNormal).toBe("M0 0L100 0");
    expect(batched.crossDomainNormal).toBe("M100 0L100 100");
    expect(batched.sameDomainDimmed).toBe("M100 100L0 100");
    expect(batched.crossDomainDimmed).toBe("");

    // Screen-space projection when camera is provided
    const screenBatched = buildBatchedEdgePaths(edges, positions, {
      camera: { scale: 2, tx: 10, ty: 20 },
      isHighlighted: (e) => e.id === "1-4",
      isDimmed: (e) => e.id === "3-4",
    });
    expect(screenBatched.sameDomainNormal).toBe("M10 20L210 20");
    expect(screenBatched.crossDomainNormal).toBe("M210 20L210 220");
    expect(screenBatched.sameDomainDimmed).toBe("M210 220L10 220");
  });

  test("computeCameraDeltaTransform produces exact screen-space delta and flags commit when overscan nears exhaustion", () => {
    const rendered: CameraTransform = { scale: 1.5, tx: 200, ty: 150 };
    // Small pan within 140px overscan -> no commit needed
    const smallPan: CameraTransform = { scale: 1.5, tx: 250, ty: 120 };
    const deltaSmall = computeCameraDeltaTransform(rendered, smallPan, 390, 680, 140);
    expect(deltaSmall.ds).toBeCloseTo(1, 6);
    expect(deltaSmall.dx).toBeCloseTo(50, 5);
    expect(deltaSmall.dy).toBeCloseTo(-30, 5);
    expect(deltaSmall.needsCommit).toBe(false);

    // Verify exact world->screen equivalence for an arbitrary world point
    const wx = -42.5;
    const wy = 88.25;
    const sxRendered = wx * rendered.scale + rendered.tx;
    const syRendered = wy * rendered.scale + rendered.ty;
    const liveZoomPan: CameraTransform = { scale: 1.72, tx: 185, ty: 132 };
    const deltaZoom = computeCameraDeltaTransform(rendered, liveZoomPan, 390, 680, 140);
    expect(sxRendered * deltaZoom.ds + deltaZoom.dx).toBeCloseTo(
      wx * liveZoomPan.scale + liveZoomPan.tx,
      4,
    );
    expect(syRendered * deltaZoom.ds + deltaZoom.dy).toBeCloseTo(
      wy * liveZoomPan.scale + liveZoomPan.ty,
      4,
    );

    // Large pan exceeding overscan -> must trigger commit to refresh culled nodes
    const farPan: CameraTransform = { scale: 1.5, tx: 380, ty: 150 };
    const deltaFar = computeCameraDeltaTransform(rendered, farPan, 390, 680, 140);
    expect(deltaFar.needsCommit).toBe(true);

    // Large pinch scale change -> must trigger commit to sharpen node radii & LOD
    const bigPinch: CameraTransform = { scale: 2.3, tx: 200, ty: 150 };
    const deltaPinch = computeCameraDeltaTransform(rendered, bigPinch, 390, 680, 140);
    expect(deltaPinch.needsCommit).toBe(true);
  });

  test("computeGraphLod respects explicit totalNodeCount when passed viewport-culled nodes", () => {
    const { nodes, edges } = makeDenseTestGraph(60);
    const layout = computeGraphWorldLayout(nodes, edges, { mode: "full" });
    const fit = computeFitCamera(layout.bounds, 390, 680);
    const subset = nodes.slice(0, 12).map((node) => {
      const pos = layout.positions.get(node.id)!;
      return {
        node,
        wx: pos.x,
        wy: pos.y,
        worldRadius: pos.worldRadius,
        sx: pos.x * fit.scale + fit.tx,
        sy: pos.y * fit.scale + fit.ty,
        rScreen: 6,
        dimmed: false,
      };
    });

    // Even with only 12 culled nodes passed, totalNodeCount=60 triggers dense multi-domain cluster headings
    const lod = computeGraphLod({
      projectedNodes: subset,
      totalNodeCount: nodes.length,
      visibleEdges: edges,
      domainClusters: layout.domainClusters,
      camera: fit,
      fitScale: fit.scale,
      viewportW: 390,
      viewportH: 680,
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
    });

    expect(lod.clusterLabels.length).toBeGreaterThanOrEqual(2);
    expect(lod.nodeLabels.length).toBe(0);
  });
});
