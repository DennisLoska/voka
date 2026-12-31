import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Browser, Page } from "playwright";
import {
  attachPageDiagnostics,
  getRepoRoot,
  launchVerifyBrowser,
  measureLayoutMetrics,
  parseVerifyCliArgs,
  prepareOutputDir,
  registerShutdownTeardown,
  startVerifyServer,
  toRepoRelativePath,
  waitForFiniteAnimations,
  waitForStableFrame,
  type LayoutMetrics,
} from "./lib/verify-server.ts";

export interface VisualViewportSpec {
  name: "desktop" | "mobile";
  width: number;
  height: number;
  isMobile: boolean;
  hasTouch: boolean;
}

export interface VisualThemeSpec {
  name: "light" | "dark";
  themeId: "light" | "matte-black";
  colorScheme: "light" | "dark";
  expectDarkClass: boolean;
}

export interface VisualCheckRecord {
  id: string;
  viewport: VisualViewportSpec["name"];
  theme: VisualThemeSpec["name"];
  view:
    | "review"
    | "review-progress"
    | "recall-incorrect"
    | "recall-correct"
    | "review-recall-history"
    | "tutor-drawer"
    | "glossary"
    | "glossary-recall-history"
    | "graph"
    | "graph-fullscreen"
    | "graph-dense"
    | "chat"
    | "stats"
    | "stats-custom-range"
    | "stats-curation-pagination"
    | "settings"
    | "multi-domain"
    | "setup";
  screenshot: string;
  layout: LayoutMetrics;
  consoleErrors: string[];
  pageErrors: string[];
  failedApiRequests: string[];
  assertions: Record<string, boolean | number | string>;
  failures: string[];
  passed: boolean;
}

export interface VisualReport {
  suite: "visual";
  generatedAt: string;
  mode: string;
  seedPath: string;
  summary: {
    totalChecks: number;
    passedChecks: number;
    failedChecks: number;
    screenshotCount: number;
  };
  passed: boolean;
  checks: VisualCheckRecord[];
}

export const VISUAL_VIEWPORTS: readonly VisualViewportSpec[] = [
  { name: "desktop", width: 1280, height: 800, isMobile: false, hasTouch: false },
  { name: "mobile", width: 390, height: 844, isMobile: true, hasTouch: true },
];

export const VISUAL_THEMES: readonly VisualThemeSpec[] = [
  { name: "light", themeId: "light", colorScheme: "light", expectDarkClass: false },
  { name: "dark", themeId: "matte-black", colorScheme: "dark", expectDarkClass: true },
];

const CHAT_LAUNCHER_SELECTOR = 'button[aria-label^="Ask AI Tutor"]';
const TUTOR_SIDEBAR_SELECTOR = ".voka-tutor-sidebar";

interface GraphGeometryMetrics {
  visibleNodeCount: number;
  overlappingNodePairs: Array<{ a: string; b: string; dist: number; minAllowed: number }>;
  minNodeClearancePx: number;
  visibleLabelCount: number;
  clusterLabelCount: number;
  overlappingLabelPairs: Array<{ a: string; b: string; overlapX: number; overlapY: number }>;
  dimmedLabeledNodeIds: string[];
  edgeBadgeCount: number;
  overlappingEdgeBadges: Array<{ badge: string; collidedWith: string }>;
  toolbarOverlappingLabels: string[];
}

/**
 * Generates a deterministic, purely generic 120-card synthetic deck batch across 3 new domains
 * plus expansions of the 3 sample domains (135 cards total across 6 domains, including a
 * 45-card single domain "Visual & Media Craft") for dense concept-graph stress testing.
 * Seeded strictly into an isolated temp verification SQLite DB (zero PII, zero emdashes).
 */
export function buildDenseGraphStressBatch() {
  const domains = [
    { slug: "visual-craft", name: "Visual & Media Craft", color: "amber", icon: "video" },
    { slug: "storage-engines", name: "Storage Engines", color: "cyan", icon: "database" },
    { slug: "security-patterns", name: "Security Patterns", color: "rose", icon: "shield" },
    { slug: "distributed-systems", name: "Distributed Systems", color: "blue", icon: "server" },
    { slug: "web-engineering", name: "Web Engineering", color: "emerald", icon: "layout" },
    { slug: "mental-models", name: "Mental Models", color: "violet", icon: "sparkles" },
  ];

  const cards: Array<{
    domain_slug: string;
    term: string;
    short_definition: string;
    paraphrase_trigger: string;
    tags: string[];
  }> = [];

  const visualTopics = [
    "Aspect Ratio Reframing",
    "Jump Cut Rhythm",
    "Split Edit Transition",
    "Cutaway Spine Sequencing",
    "Rack Focus Pull",
    "Shutter Angle Motion Blur",
    "Key Light Falloff",
    "Color Gamut Mapping",
    "Chroma Subsampling",
    "Dynamic Range Roll-Off",
    "Whip Pan Energy",
    "Match Cut Continuity",
    "Negative Space Framing",
    "Three-Point Lighting",
    "Depth of Field Separation",
    "Eye-Line Continuity",
    "Leading Lines Composition",
    "Shot Reverse Shot",
    "Establishing Frame Context",
    "Parallax Camera Drift",
    "Focal Length Compression",
    "Anamorphic Lens Flare",
    "Contrast Ratio Shaping",
    "Color Temperature Balance",
    "Exposure Metering Curve",
    "Waveform Luma Monitoring",
    "Vectorscope Hue Alignment",
    "Film Grain Texture",
    "Aperture Diffraction Limit",
    "Tracking Shot Pacing",
    "Steadicam Horizon Lock",
    "Over-the-Shoulder Framing",
    "Insert Shot Detail",
    "Montage Temporal Compression",
    "Diegetic Sound Bridge",
    "Ambient Room Tone",
    "Audio Ducking Envelope",
    "Frame Rate Cadence",
    "Keyframing Ease Curve",
    "Compositing Alpha Matte",
    "Bitrate Allocation Budget",
    "Intra-Frame Codec GOP",
    "Proxy Editing Workflow",
    "Look-Up Table Calibration",
    "Storyboarding Beat Sheet",
  ];

  visualTopics.forEach((term, idx) => {
    const subcluster = idx % 5;
    const sharedTags = [
      ["framing", "composition", "camera", "continuity"],
      ["editing", "rhythm", "pacing", "transition"],
      ["lighting", "exposure", "contrast", "optics"],
      ["color", "grading", "pipeline", "monitoring"],
      ["codec", "workflow", "latency", "rendering"],
    ][subcluster]!;
    cards.push({
      domain_slug: "visual-craft",
      term,
      short_definition: `Visual craft technique ${idx + 1} governing ${sharedTags[0]} and ${sharedTags[1]} for clear narrative ${sharedTags[2]} and ${sharedTags[3]}.`,
      paraphrase_trigger: `When refining ${sharedTags[0]} and ${sharedTags[1]} in a visual sequence.`,
      tags: sharedTags,
    });
  });

  const extraDomainSpecs: Array<{
    slug: string;
    count: number;
    prefix: string;
    tagPools: string[][];
  }> = [
    {
      slug: "storage-engines",
      count: 20,
      prefix: "Storage",
      tagPools: [
        ["wal", "durability", "crash", "replication"],
        ["btree", "lsm", "compaction", "indexing"],
        ["mvcc", "isolation", "snapshot", "transactions"],
        ["caching", "buffer", "latency", "throughput"],
      ],
    },
    {
      slug: "security-patterns",
      count: 15,
      prefix: "Security",
      tagPools: [
        ["auth", "tokens", "signing", "verification"],
        ["isolation", "sandbox", "boundary", "policy"],
        ["encryption", "keys", "rotation", "integrity"],
      ],
    },
    {
      slug: "distributed-systems",
      count: 15,
      prefix: "Consensus",
      tagPools: [
        ["quorum", "leader", "replication", "durability"],
        ["backpressure", "queue", "latency", "throughput"],
        ["partition", "fencing", "lease", "consistency"],
      ],
    },
    {
      slug: "web-engineering",
      count: 13,
      prefix: "Frontend",
      tagPools: [
        ["rendering", "layout", "pipeline", "caching"],
        ["hydration", "streaming", "bundle", "latency"],
        ["accessibility", "contrast", "focus", "tokens"],
      ],
    },
    {
      slug: "mental-models",
      count: 12,
      prefix: "Model",
      tagPools: [
        ["abstraction", "boundary", "leverage", "composition"],
        ["feedback", "equilibrium", "throughput", "bottleneck"],
        ["tradeoff", "incentives", "reliability", "clarity"],
      ],
    },
  ];

  for (const spec of extraDomainSpecs) {
    for (let i = 0; i < spec.count; i += 1) {
      const pool = spec.tagPools[i % spec.tagPools.length]!;
      cards.push({
        domain_slug: spec.slug,
        term: `${spec.prefix} Pattern ${i + 1}`,
        short_definition: `Engineering principle for ${pool[0]}, ${pool[1]}, and ${pool[2]} ensuring predictable ${pool[3]} under load.`,
        paraphrase_trigger: `When reasoning about ${pool[0]} and ${pool[1]} tradeoffs.`,
        tags: pool,
      });
    }
  }

  return {
    source: "verify-visual-dense-graph",
    summary: "Synthetic dense multi-domain stress deck (120 additional cards)",
    domains,
    cards,
  };
}

/**
 * Measures real rendered DOM geometry inside the Concept Graph SVG to guarantee:
 * - zero pairwise overlapping `.voka-graph-label` bounding boxes
 * - zero pairwise overlapping visible `[data-testid="graph-node-circle"]` circles
 * - zero rendered labels attached to dimmed nodes
 * - zero edge `%` badges colliding with labels, other badges, or active node circles
 */
async function measureGraphGeometry(page: Page): Promise<GraphGeometryMetrics> {
  return page.evaluate(() => {
    const circleEls = Array.from(
      document.querySelectorAll<SVGCircleElement>('[data-testid="graph-node-circle"]'),
    );
    const circles: Array<{
      id: string;
      dimmed: boolean;
      cx: number;
      cy: number;
      r: number;
    }> = [];

    for (const el of circleEls) {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      circles.push({
        id: el.getAttribute("data-node-id") ?? "?",
        dimmed: el.getAttribute("data-dimmed") === "true",
        cx: rect.left + rect.width * 0.5,
        cy: rect.top + rect.height * 0.5,
        r: Math.max(rect.width, rect.height) * 0.5,
      });
    }

    const overlappingNodePairs: Array<{
      a: string;
      b: string;
      dist: number;
      minAllowed: number;
    }> = [];
    let minNodeClearancePx = Number.POSITIVE_INFINITY;

    for (let i = 0; i < circles.length; i += 1) {
      const a = circles[i]!;
      for (let j = i + 1; j < circles.length; j += 1) {
        const b = circles[j]!;
        const dist = Math.hypot(a.cx - b.cx, a.cy - b.cy);
        const clearance = dist - (a.r + b.r);
        if (clearance < minNodeClearancePx) {
          minNodeClearancePx = clearance;
        }
        // Require strictly positive screen-space gap (> 1px) between rendered circles.
        if (clearance < 1.0) {
          overlappingNodePairs.push({
            a: a.id,
            b: b.id,
            dist: Math.round(dist * 10) / 10,
            minAllowed: Math.round((a.r + b.r + 1.0) * 10) / 10,
          });
        }
      }
    }

    const dimmedNodeIds = new Set(
      Array.from(
        document.querySelectorAll<SVGGElement>('[data-testid="graph-node"][data-dimmed="true"]'),
      )
        .map((el) => el.getAttribute("data-node-id"))
        .filter((id): id is string => Boolean(id)),
    );

    const labelEls = Array.from(document.querySelectorAll<SVGTextElement>(".voka-graph-label"));
    const labels: Array<{
      text: string;
      nodeId: string | null;
      kind: string;
      x: number;
      y: number;
      w: number;
      h: number;
    }> = [];
    const dimmedLabeledNodeIds: string[] = [];
    let clusterLabelCount = 0;

    for (const el of labelEls) {
      const style = window.getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
        continue;
      }
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      const nodeId = el.getAttribute("data-node-id");
      const kind = el.getAttribute("data-label-kind") ?? "node";
      if (kind === "cluster") clusterLabelCount += 1;
      if (nodeId && dimmedNodeIds.has(nodeId)) {
        dimmedLabeledNodeIds.push(nodeId);
      }
      labels.push({
        text: (el.textContent ?? "").trim(),
        nodeId,
        kind,
        x: rect.left,
        y: rect.top,
        w: rect.width,
        h: rect.height,
      });
    }

    const overlappingLabelPairs: Array<{
      a: string;
      b: string;
      overlapX: number;
      overlapY: number;
    }> = [];

    for (let i = 0; i < labels.length; i += 1) {
      const a = labels[i]!;
      for (let j = i + 1; j < labels.length; j += 1) {
        const b = labels[j]!;
        const overlapX = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
        const overlapY = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
        if (overlapX > 0 && overlapY > 0) {
          overlappingLabelPairs.push({
            a: a.text,
            b: b.text,
            overlapX: Math.round(overlapX * 10) / 10,
            overlapY: Math.round(overlapY * 10) / 10,
          });
        }
      }
    }

    const badgeEls = Array.from(
      document.querySelectorAll<SVGGElement>(".voka-graph-edge-badge"),
    );
    const badges: Array<{
      text: string;
      x: number;
      y: number;
      w: number;
      h: number;
    }> = [];
    for (const el of badgeEls) {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      badges.push({
        text: (el.textContent ?? "").trim(),
        x: rect.left,
        y: rect.top,
        w: rect.width,
        h: rect.height,
      });
    }

    const overlappingEdgeBadges: Array<{ badge: string; collidedWith: string }> = [];
    for (let i = 0; i < badges.length; i += 1) {
      const b = badges[i]!;
      for (let j = i + 1; j < badges.length; j += 1) {
        const other = badges[j]!;
        const ox = Math.min(b.x + b.w, other.x + other.w) - Math.max(b.x, other.x);
        const oy = Math.min(b.y + b.h, other.y + other.h) - Math.max(b.y, other.y);
        if (ox > 0 && oy > 0) {
          overlappingEdgeBadges.push({ badge: b.text, collidedWith: `badge:${other.text}` });
        }
      }
      for (const lbl of labels) {
        const ox = Math.min(b.x + b.w, lbl.x + lbl.w) - Math.max(b.x, lbl.x);
        const oy = Math.min(b.y + b.h, lbl.y + lbl.h) - Math.max(b.y, lbl.y);
        if (ox > 0 && oy > 0) {
          overlappingEdgeBadges.push({ badge: b.text, collidedWith: `label:${lbl.text}` });
        }
      }
      for (const circle of circles) {
        if (circle.dimmed) continue;
        const closestX = Math.max(b.x, Math.min(circle.cx, b.x + b.w));
        const closestY = Math.max(b.y, Math.min(circle.cy, b.y + b.h));
        const d = Math.hypot(circle.cx - closestX, circle.cy - closestY);
        if (d < circle.r) {
          overlappingEdgeBadges.push({ badge: b.text, collidedWith: `node:${circle.id}` });
        }
      }
    }

    const toolbarEl = document.querySelector<HTMLElement>('[aria-label="Graph zoom controls"]');
    const toolbarRect = toolbarEl?.getBoundingClientRect() ?? null;
    const toolbarOverlappingLabels: string[] = [];
    if (toolbarRect && toolbarRect.width > 0 && toolbarRect.height > 0) {
      for (const lbl of labels) {
        const ox =
          Math.min(lbl.x + lbl.w, toolbarRect.right) - Math.max(lbl.x, toolbarRect.left);
        const oy =
          Math.min(lbl.y + lbl.h, toolbarRect.bottom) - Math.max(lbl.y, toolbarRect.top);
        if (ox > 0 && oy > 0) {
          toolbarOverlappingLabels.push(lbl.text);
        }
      }
    }

    return {
      visibleNodeCount: circles.length,
      overlappingNodePairs: overlappingNodePairs.slice(0, 10),
      minNodeClearancePx: Number.isFinite(minNodeClearancePx)
        ? Math.round(minNodeClearancePx * 10) / 10
        : 0,
      visibleLabelCount: labels.length,
      clusterLabelCount,
      overlappingLabelPairs: overlappingLabelPairs.slice(0, 10),
      dimmedLabeledNodeIds,
      edgeBadgeCount: badges.length,
      overlappingEdgeBadges: overlappingEdgeBadges.slice(0, 10),
      toolbarOverlappingLabels,
    };
  });
}

function appendGraphGeometryFailures(
  failures: string[],
  geom: GraphGeometryMetrics,
  contextLabel: string,
): void {
  if (geom.overlappingNodePairs.length > 0) {
    failures.push(
      `[${contextLabel}] Overlapping visible graph nodes (${geom.overlappingNodePairs.length}): ${JSON.stringify(geom.overlappingNodePairs.slice(0, 3))}`,
    );
  }
  if (geom.overlappingLabelPairs.length > 0) {
    failures.push(
      `[${contextLabel}] Overlapping visible .voka-graph-label elements (${geom.overlappingLabelPairs.length}): ${JSON.stringify(geom.overlappingLabelPairs.slice(0, 3))}`,
    );
  }
  if (geom.dimmedLabeledNodeIds.length > 0) {
    failures.push(
      `[${contextLabel}] Dimmed background nodes unexpectedly rendered labels: ${JSON.stringify(geom.dimmedLabeledNodeIds.slice(0, 5))}`,
    );
  }
  if (geom.overlappingEdgeBadges.length > 0) {
    failures.push(
      `[${contextLabel}] Edge % badges collided with labels/nodes: ${JSON.stringify(geom.overlappingEdgeBadges.slice(0, 3))}`,
    );
  }
  if (geom.toolbarOverlappingLabels.length > 0) {
    failures.push(
      `[${contextLabel}] Labels overlapped Graph zoom controls toolbar: ${JSON.stringify(geom.toolbarOverlappingLabels.slice(0, 3))}`,
    );
  }
}

const EXTRA_MULTI_DOMAIN_BATCH = {
  source: "verify-visual-multi-domain",
  domains: [
    { slug: "databases", name: "Databases & Storage", color: "emerald", icon: "database" },
    { slug: "compilers", name: "Compilers & Runtimes", color: "violet", icon: "code" },
    { slug: "networking", name: "Networking & Protocols", color: "cyan", icon: "server" },
    { slug: "security", name: "Security & Cryptography", color: "rose", icon: "shield" },
    { slug: "observability", name: "Observability & SRE", color: "amber", icon: "monitor" },
    { slug: "design-systems", name: "Design Systems & UI Craft", color: "orange", icon: "layout" },
    { slug: "algorithms", name: "Algorithms & Data Structures", color: "teal", icon: "cpu" },
  ],
  cards: [
    {
      domain_slug: "databases",
      term: "Write-Ahead Log",
      short_definition: "Append-only durability log written before mutating data pages.",
    },
    {
      domain_slug: "compilers",
      term: "Static Single Assignment",
      short_definition: "IR form where every variable is assigned exactly once.",
    },
    {
      domain_slug: "networking",
      term: "Head-of-Line Blocking",
      short_definition: "One stalled packet delaying subsequent independent messages.",
    },
    {
      domain_slug: "security",
      term: "Constant-Time Comparison",
      short_definition: "Byte comparison running in fixed time to prevent timing leaks.",
    },
    {
      domain_slug: "observability",
      term: "Cardinality Explosion",
      short_definition: "Unbounded metric label combinations exhausting time-series storage.",
    },
    {
      domain_slug: "design-systems",
      term: "Semantic Design Token",
      short_definition: "Intent-named visual token decoupling components from raw palettes.",
    },
    {
      domain_slug: "algorithms",
      term: "Amortized Complexity",
      short_definition: "Average cost per operation across a worst-case sequence.",
    },
  ],
};

function printUsage(): void {
  console.log(
    [
      "Usage: bun scripts/verify-visual.ts [--out <dir>] [--build] [--timeout <ms>]",
      "",
      "Captures desktop (1280x800) and mobile (390x844) screenshots in light and dark themes",
      "across Review, AI Tutor Drawer, Glossary, Concept Graph, Chat, Stats, Settings, and multi-domain pills.",
    ].join("\n"),
  );
}

async function getBoundingBoxSummary(
  page: Page,
  selector: string,
): Promise<{ width: number; height: number; x: number; y: number } | null> {
  const box = await page.locator(selector).first().boundingBox();
  if (!box) return null;
  return {
    x: Math.round(box.x),
    y: Math.round(box.y),
    width: Math.round(box.width),
    height: Math.round(box.height),
  };
}

async function measureSrOnlyHeading(
  page: Page,
  containerSelector: string,
  expectedText: string,
): Promise<{
  count: number;
  text: string;
  hasSrOnlyClass: boolean;
  visuallyHidden: boolean;
  width: number;
  height: number;
}> {
  return page.evaluate(
    ({ containerSel, expected }) => {
      const container = document.querySelector<HTMLElement>(containerSel);
      const headings = Array.from(container?.querySelectorAll<HTMLHeadingElement>("h1") ?? []);
      const match = headings.find((el) => (el.textContent ?? "").trim() === expected) ?? headings[0];
      if (!match) {
        return {
          count: 0,
          text: "",
          hasSrOnlyClass: false,
          visuallyHidden: false,
          width: 0,
          height: 0,
        };
      }
      const rect = match.getBoundingClientRect();
      const style = window.getComputedStyle(match);
      const hasSrOnlyClass = match.classList.contains("sr-only");
      const visuallyHidden =
        hasSrOnlyClass &&
        style.display !== "none" &&
        style.visibility !== "hidden" &&
        rect.width > 0 &&
        rect.height > 0 &&
        rect.width <= 1.5 &&
        rect.height <= 1.5 &&
        style.overflow === "hidden";
      return {
        count: headings.length,
        text: (match.textContent ?? "").trim(),
        hasSrOnlyClass,
        visuallyHidden,
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      };
    },
    { containerSel: containerSelector, expected: expectedText },
  );
}

async function getMinControlHeightPx(
  page: Page,
  selector: string,
): Promise<{ count: number; minHeight: number; anyClippedRight: boolean }> {
  const locator = page.locator(selector);
  const count = await locator.count();
  const viewportWidth = await page.evaluate(() => window.innerWidth);
  let minHeight = Number.POSITIVE_INFINITY;
  let anyClippedRight = false;
  for (let i = 0; i < count; i += 1) {
    const box = await locator.nth(i).boundingBox();
    if (box) {
      minHeight = Math.min(minHeight, Math.round(box.height));
      if (box.x < -1 || box.x + box.width > viewportWidth + 1) {
        anyClippedRight = true;
      }
    }
  }
  return {
    count,
    minHeight: Number.isFinite(minHeight) ? minHeight : 0,
    anyClippedRight,
  };
}

async function measureSlimProgress(page: Page): Promise<{
  text: string;
  trackWidth: number;
  trackHeight: number;
  wrapperHeight: number;
  fillWidth: number;
  fillPercent: number;
  flushBelowHeader: boolean;
  fullWidth: boolean;
  ariaLabel: string;
  ariaValueMin: string;
  ariaValueMax: string;
  ariaValueNow: string;
  ariaValueText: string;
  fillClass: string;
  labelInsideCard: boolean;
  labelCenterDeltaX: number;
} | null> {
  return page.evaluate(() => {
    const wrapper = document.querySelector<HTMLElement>('[data-testid="review-progress-bar"]');
    const progressbar = wrapper?.querySelector<HTMLElement>('[role="progressbar"]');
    const track = wrapper?.querySelector<HTMLElement>(".voka-review-progress > div");
    const fill = wrapper?.querySelector<HTMLElement>(".voka-review-progress > div > div");
    const label = document.querySelector<HTMLElement>('[data-testid="review-progress-label"]');
    const header = document.querySelector<HTMLElement>("header");
    const card = document.querySelector<HTMLElement>('[data-testid="review-flashcard"]');
    if (!wrapper || !progressbar || !track || !fill || !label || !header) return null;

    const wRect = wrapper.getBoundingClientRect();
    const tRect = track.getBoundingClientRect();
    const fRect = fill.getBoundingClientRect();
    const hRect = header.getBoundingClientRect();
    const lRect = label.getBoundingClientRect();
    const cRect = card?.getBoundingClientRect() ?? null;

    const fillPercent =
      tRect.width > 0 ? Math.round((fRect.width / tRect.width) * 1000) / 10 : 0;
    const labelInsideCard = Boolean(card?.contains(label));
    const labelCenterDeltaX =
      labelInsideCard && cRect
        ? Math.round(
            Math.abs(cRect.left + cRect.width / 2 - (lRect.left + lRect.width / 2)) * 10,
          ) / 10
        : 0;

    return {
      text: (label.textContent ?? "").trim(),
      trackWidth: Math.round(tRect.width),
      trackHeight: Math.round(tRect.height),
      wrapperHeight: Math.round(wRect.height),
      fillWidth: Math.round(fRect.width),
      fillPercent,
      flushBelowHeader: Math.abs(wRect.top - hRect.bottom) <= 2,
      fullWidth: Math.abs(tRect.width - window.innerWidth) <= 2,
      ariaLabel: progressbar.getAttribute("aria-label") ?? "",
      ariaValueMin: progressbar.getAttribute("aria-valuemin") ?? "",
      ariaValueMax: progressbar.getAttribute("aria-valuemax") ?? "",
      ariaValueNow: progressbar.getAttribute("aria-valuenow") ?? "",
      ariaValueText: progressbar.getAttribute("aria-valuetext") ?? "",
      fillClass: fill.className,
      labelInsideCard,
      labelCenterDeltaX,
    };
  });
}

function assertSlimProgress(
  failures: string[],
  metrics: Awaited<ReturnType<typeof measureSlimProgress>>,
  expectedPercent: number,
  contextLabel: string,
): void {
  if (!metrics) {
    failures.push(`[${contextLabel}] Missing slim progress track or review-progress-label`);
    return;
  }
  if (metrics.trackHeight < 2 || metrics.trackHeight > 6 || metrics.wrapperHeight > 6) {
    failures.push(
      `[${contextLabel}] Slim top progress track must be 3px-4px with zero vertical padding: ${JSON.stringify(metrics)}`,
    );
  }
  if (!metrics.flushBelowHeader || !metrics.fullWidth) {
    failures.push(
      `[${contextLabel}] Slim top progress track must sit flush below AppHeader at full width: ${JSON.stringify(metrics)}`,
    );
  }
  if (
    metrics.ariaLabel !== "Review session progress" ||
    metrics.ariaValueMin !== "0" ||
    !metrics.ariaValueText
  ) {
    failures.push(
      `[${contextLabel}] Missing progressbar ARIA metadata: ${JSON.stringify(metrics)}`,
    );
  }
  if (Math.abs(metrics.fillPercent - expectedPercent) > 2) {
    failures.push(
      `[${contextLabel}] Expected slim progress fill ~${expectedPercent}%, got ${metrics.fillPercent}%`,
    );
  }
}

async function getComputedFontSizePx(page: Page, selector: string): Promise<number> {
  return page.locator(selector).first().evaluate((el) => {
    const raw = window.getComputedStyle(el).fontSize;
    const parsed = Number.parseFloat(raw);
    return Number.isFinite(parsed) ? parsed : 0;
  });
}

async function selectStatsPeriod(page: Page, optionLabel: string): Promise<void> {
  await page.locator('[data-testid="stats-period-select"]').click();
  const listbox = page.locator('[role="listbox"]').first();
  await listbox.waitFor({ state: "visible" });
  const option = listbox.locator('[role="option"]', { hasText: optionLabel }).first();
  await option.waitFor({ state: "visible" });
  await option.click();
  await listbox.waitFor({ state: "hidden" });
  await waitForFiniteAnimations(page, '[data-testid="stats-activity-card"]');
  await waitForStableFrame(page);
}

async function measureActivityAxisLabels(page: Page): Promise<{
  visibleCount: number;
  overlappingPairs: Array<{ a: string; b: string; overlapX: number }>;
  clippedLabels: Array<{ text: string; reason: string }>;
  chartHeightPx: number;
  chartWidthPx: number;
  minHitAreaWidthPx: number;
  minHitAreaHeightPx: number;
}> {
  return page.evaluate(() => {
    const scroller = document.querySelector<HTMLElement>('[data-testid="stats-chart-scroller"]');
    const inner = document.querySelector<HTMLElement>(".voka-activity-chart");
    const svg = document.querySelector<SVGSVGElement>(
      '[data-testid="stats-activity-card"] svg[role="img"]',
    );
    const svgRect = svg?.getBoundingClientRect();
    const scrollerRect = scroller?.getBoundingClientRect();
    const innerRect = inner?.getBoundingClientRect();

    const labelEls = Array.from(
      document.querySelectorAll<SVGTextElement>(
        '[data-testid="stats-activity-card"] svg > g > text',
      ),
    );
    const boxes: Array<{
      text: string;
      left: number;
      right: number;
      top: number;
      bottom: number;
    }> = [];
    const clippedLabels: Array<{ text: string; reason: string }> = [];

    for (const el of labelEls) {
      if (el.getAttribute("data-axis-hidden") === "true") continue;
      const style = window.getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden") continue;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      const text = (el.textContent ?? "").trim();
      boxes.push({
        text,
        left: rect.left,
        right: rect.right,
        top: rect.top,
        bottom: rect.bottom,
      });

      if (innerRect) {
        if (rect.left < innerRect.left - 1) {
          clippedLabels.push({
            text,
            reason: `left(${Math.round(rect.left)}) < innerLeft(${Math.round(innerRect.left)})`,
          });
        }
        if (rect.right > innerRect.right + 1) {
          clippedLabels.push({
            text,
            reason: `right(${Math.round(rect.right)}) > innerRight(${Math.round(innerRect.right)})`,
          });
        }
        if (rect.bottom > innerRect.bottom + 1) {
          clippedLabels.push({
            text,
            reason: `bottom(${Math.round(rect.bottom)}) > innerBottom(${Math.round(innerRect.bottom)})`,
          });
        }
      }
      if (scrollerRect && rect.bottom > scrollerRect.bottom + 1) {
        clippedLabels.push({
          text,
          reason: `bottom(${Math.round(rect.bottom)}) > scrollerBottom(${Math.round(scrollerRect.bottom)})`,
        });
      }
    }

    const overlappingPairs: Array<{ a: string; b: string; overlapX: number }> = [];
    for (let i = 0; i < boxes.length; i += 1) {
      const a = boxes[i]!;
      for (let j = i + 1; j < boxes.length; j += 1) {
        const b = boxes[j]!;
        const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        if (overlapX > 0.5) {
          overlappingPairs.push({
            a: a.text,
            b: b.text,
            overlapX: Math.round(overlapX * 10) / 10,
          });
        }
      }
    }

    const hitRects = Array.from(
      document.querySelectorAll<SVGRectElement>(
        '[data-testid="stats-activity-card"] rect[data-voka-bar-hit="true"]',
      ),
    );
    let minHitW = Number.POSITIVE_INFINITY;
    let minHitH = Number.POSITIVE_INFINITY;
    for (const r of hitRects) {
      const box = r.getBoundingClientRect();
      if (box.width > 0 && box.height > 0) {
        minHitW = Math.min(minHitW, box.width);
        minHitH = Math.min(minHitH, box.height);
      }
    }

    return {
      visibleCount: boxes.length,
      overlappingPairs,
      clippedLabels,
      chartHeightPx: Math.round(svgRect?.height ?? 0),
      chartWidthPx: Math.round(svgRect?.width ?? 0),
      minHitAreaWidthPx: Number.isFinite(minHitW) ? Math.round(minHitW * 10) / 10 : 0,
      minHitAreaHeightPx: Number.isFinite(minHitH) ? Math.round(minHitH * 10) / 10 : 0,
    };
  });
}

function emptyLayout(viewport: VisualViewportSpec): LayoutMetrics {
  return {
    innerWidth: viewport.width,
    scrollWidth: viewport.width,
    overflowX: 0,
    overflowContainers: [],
    themeAttr: null,
    isDarkClass: false,
  };
}

function evaluateBaseFailures(
  layout: LayoutMetrics,
  theme: VisualThemeSpec,
  diag: { consoleErrors: string[]; pageErrors: string[]; failedApiRequests: string[] },
): string[] {
  const failures: string[] = [];
  if (layout.scrollWidth > layout.innerWidth) {
    failures.push(
      `Horizontal overflow detected: scrollWidth (${layout.scrollWidth}) > innerWidth (${layout.innerWidth})`,
    );
  }
  if (layout.overflowContainers.length > 0) {
    failures.push(
      `Clipped container horizontal overflow: ${layout.overflowContainers.join(", ")}`,
    );
  }
  if (layout.themeAttr !== theme.themeId) {
    failures.push(
      `Expected data-theme="${theme.themeId}", got "${layout.themeAttr ?? "null"}"`,
    );
  }
  if (layout.isDarkClass !== theme.expectDarkClass) {
    failures.push(
      `Expected dark class=${theme.expectDarkClass}, got ${layout.isDarkClass}`,
    );
  }
  if (diag.consoleErrors.length > 0) {
    failures.push(
      `Console errors (${diag.consoleErrors.length}): ${diag.consoleErrors.join(" | ")}`,
    );
  }
  if (diag.pageErrors.length > 0) {
    failures.push(
      `Uncaught page errors (${diag.pageErrors.length}): ${diag.pageErrors.join(" | ")}`,
    );
  }
  if (diag.failedApiRequests.length > 0) {
    failures.push(
      `Failed /api/* requests (${diag.failedApiRequests.length}): ${diag.failedApiRequests.join(" | ")}`,
    );
  }
  return failures;
}

async function navigateToRoute(
  page: Page,
  viewport: VisualViewportSpec,
  label: "Review" | "Glossary" | "Chat" | "Stats" | "Settings",
): Promise<void> {
  if (viewport.isMobile) {
    await page
      .locator('nav[aria-label="Mobile navigation"] a', { hasText: label })
      .first()
      .click();
  } else {
    await page
      .locator('header nav[aria-label="Main"] a', { hasText: label })
      .first()
      .click();
  }
}

async function fetchCardDefinitionByTerm(baseUrl: string, term: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/cards?limit=100`);
  if (!res.ok) return "";
  const payload = (await res.json()) as {
    cards: Array<{ term: string; shortDefinition: string; paraphraseTrigger: string }>;
  };
  const match = payload.cards.find((c) => c.term === term);
  if (!match) return "";
  return `${match.shortDefinition} ${match.paraphraseTrigger}`.trim();
}

/**
 * Loopback stand-in for LM Studio. It lists one embedding model and answers embedding requests with
 * HTTP 400: unlike a refused connection, that never starts a cooldown, so the route stays "ready" on
 * every Bun version, and the graph keeps its local index.
 */
function startFakeLmStudio(): { baseUrl: string; stop: () => Promise<void> } {
  const model = "text-embedding-qwen3-embedding-8b";
  const { Bun: bun } = globalThis as unknown as {
    Bun: {
      serve(options: {
        hostname: string;
        port: number;
        fetch: (req: Request) => Response;
      }): { port: number; stop(closeActiveConnections?: boolean): void | Promise<void> };
    };
  };
  const instance = bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) => {
      const { pathname } = new URL(req.url);
      if (pathname === "/api/v1/models") {
        return Response.json({
          models: [{ key: model, type: "embedding", loaded_instances: [{ id: model }] }],
        });
      }
      if (pathname === "/v1/models") return Response.json({ data: [{ id: model }] });
      return Response.json({ error: { message: "not available" } }, { status: 400 });
    },
  });
  return {
    baseUrl: `http://127.0.0.1:${instance.port}/v1`,
    stop: async () => {
      await instance.stop(true);
    },
  };
}

export async function runVisualVerification(
  options: {
    repoRoot?: string;
    outDir?: string;
    forceBuild?: boolean;
    timeoutMs?: number;
  } = {},
): Promise<VisualReport> {
  const repoRoot = resolve(options.repoRoot ?? getRepoRoot());
  const outDir = prepareOutputDir(repoRoot, options.outDir, ".verify/visual");
  const timeoutMs = options.timeoutMs ?? 15_000;

  const server = await startVerifyServer({
    repoRoot,
    forceBuild: options.forceBuild,
  });

  const fakeLmStudio = startFakeLmStudio();
  let denseServer: Awaited<ReturnType<typeof startVerifyServer>> | null = null;
  let browser: Browser | null = null;
  const checks: VisualCheckRecord[] = [];

  const teardownAll = async () => {
    try {
      await browser?.close();
    } finally {
      try {
        await denseServer?.stop();
      } finally {
        await fakeLmStudio.stop();
        await server.stop();
      }
    }
  };
  const unregisterSignals = registerShutdownTeardown(teardownAll);

  try {
    browser = await launchVerifyBrowser();

    for (const viewport of VISUAL_VIEWPORTS) {
      for (const theme of VISUAL_THEMES) {
        const context = await browser.newContext({
          viewport: { width: viewport.width, height: viewport.height },
          isMobile: viewport.isMobile,
          hasTouch: viewport.hasTouch,
          colorScheme: theme.colorScheme,
        });

        let page: Page | null = null;
        let currentView: VisualCheckRecord["view"] = "setup";
        let diagnostics: ReturnType<typeof attachPageDiagnostics> | null = null;

        try {
          await context.addInitScript((themeId: string) => {
            window.localStorage.setItem("pelen-theme", themeId);
          }, theme.themeId);

          page = await context.newPage();
          page.setDefaultTimeout(timeoutMs);
          diagnostics = attachPageDiagnostics(page);

          // 1. Review view + centered Chat nav + floating ChatLauncher
          currentView = "review";
          diagnostics.reset();
          await page.goto(`${server.baseUrl}/`, { waitUntil: "networkidle" });
          await page.locator('[data-testid="review-flashcard"]').waitFor({ state: "visible" });
          await page.locator(CHAT_LAUNCHER_SELECTOR).waitFor({ state: "visible" });
          await waitForStableFrame(page);

          const reviewCardTerm =
            (
              await page.locator('[data-testid="review-flashcard"] h1').first().textContent()
            )?.trim() ?? "";
          const reviewCardBox = await getBoundingBoxSummary(
            page,
            '[data-testid="review-flashcard"]',
          );
          const showAnswerCount = await page
            .locator('button:has-text("Show Answer")')
            .count();
          const bottomBarBox = await getBoundingBoxSummary(
            page,
            '[data-testid="review-bottom-bar"]',
          );
          const launcherBox = await getBoundingBoxSummary(page, CHAT_LAUNCHER_SELECTOR);
          const inlineAskAiCount = await page.locator('[data-testid="ask-ai-trigger"]').count();
          const recallComposerBox = await getBoundingBoxSummary(
            page,
            '[data-testid="active-recall-composer"]',
          );
          const recallInputBox = await getBoundingBoxSummary(
            page,
            '[data-testid="active-recall-input"]',
          );
          const recallSubmitBox = await getBoundingBoxSummary(
            page,
            '[data-testid="active-recall-submit"]',
          );
          const recallInputFontPx = await getComputedFontSizePx(
            page,
            '[data-testid="active-recall-input"]',
          );
          const reviewDomainBarCount = await page
            .locator('[data-testid="domain-filter-bar"], [aria-label="Filter review queue by domain"]')
            .count();
          const activeDomainChipCount = await page
            .locator('[data-testid="review-active-domain-chip"]')
            .count();
          const flipDirectionMetrics = await page
            .locator('[data-testid="review-flip-direction-toggle"]')
            .first()
            .evaluate((el) => {
              const rect = el.getBoundingClientRect();
              const style = window.getComputedStyle(el);
              const header = el.closest("header");
              const themeBtns = header
                ? Array.from(
                    header.querySelectorAll<HTMLElement>(
                      'button[aria-label*="theme" i], button[aria-label*="Theme" i]',
                    ),
                  ).filter((btn) => {
                    const r = btn.getBoundingClientRect();
                    return r.width > 0 && r.height > 0;
                  })
                : [];
              const themeRect = themeBtns[0]?.getBoundingClientRect() ?? null;
              return {
                width: Math.round(rect.width),
                height: Math.round(rect.height),
                text: (el.textContent ?? "").trim(),
                ariaLabel: el.getAttribute("aria-label") ?? "",
                title: el.getAttribute("title") ?? "",
                ariaPressed: el.getAttribute("aria-pressed") ?? "",
                bgColor: style.backgroundColor,
                borderWidth: style.borderTopWidth,
                insideHeader: Boolean(header),
                leftOfThemeSwitcher: Boolean(
                  themeRect &&
                    rect.right <= themeRect.left + 2 &&
                    Math.abs(
                      rect.top + rect.height / 2 - (themeRect.top + themeRect.height / 2),
                    ) <= 4,
                ),
              };
            });
          const progressMetrics = await measureSlimProgress(page);
          const recallChromeMetrics = await page.evaluate(() => {
            const section = document.querySelector<HTMLElement>(
              '[data-testid="active-recall-section"]',
            );
            const card = document.querySelector<HTMLElement>('[data-testid="review-flashcard"]');
            const bottomBar = document.querySelector<HTMLElement>(
              '[data-testid="review-bottom-bar"]',
            );
            const frontFace = card?.querySelector<HTMLElement>(".voka-card-face-front") ?? null;
            const input = document.querySelector<HTMLTextAreaElement>(
              '[data-testid="active-recall-input"]',
            );
            const stage = document.querySelector<HTMLElement>(".voka-stage-scroll");
            return {
              labelCount: section ? section.querySelectorAll("label").length : -1,
              sectionText: (section?.textContent ?? "").trim(),
              ariaLabel: input?.getAttribute("aria-label") ?? "",
              placeholder: input?.getAttribute("placeholder") ?? "",
              inputScrollHeight: input?.scrollHeight ?? 0,
              inputClientHeight: input?.clientHeight ?? 0,
              stageNeedsScroll: stage ? stage.scrollHeight > stage.clientHeight + 2 : false,
              outsideFlashcard: Boolean(section && card && !card.contains(section)),
              insideBottomBar: Boolean(section && bottomBar?.contains(section)),
              frontText: (frontFace?.textContent ?? "").trim(),
              frontKbdCount: frontFace ? frontFace.querySelectorAll("kbd").length : -1,
            };
          });
          const navLabels = viewport.isMobile
            ? await page
                .locator('nav[aria-label="Mobile navigation"] a > span:last-of-type')
                .evaluateAll((els) => els.map((el) => (el.textContent ?? "").trim()))
            : await page
                .locator('header nav[aria-label="Main"] a > span:first-of-type')
                .evaluateAll((els) => els.map((el) => (el.textContent ?? "").trim()));
          const mobileNav = viewport.isMobile
            ? await getMinControlHeightPx(page, 'nav[aria-label="Mobile navigation"] a')
            : { count: 0, minHeight: 0, anyClippedRight: false };
          const mobileNavBox = viewport.isMobile
            ? await getBoundingBoxSummary(page, 'nav[aria-label="Mobile navigation"]')
            : null;

          const reviewLayout = await measureLayoutMetrics(page);
          const reviewDiag = diagnostics.snapshot();
          const reviewFailures = evaluateBaseFailures(reviewLayout, theme, reviewDiag);

          const expectedNav = ["Review", "Glossary", "Chat", "Stats", "Settings"];
          const navOrderValid =
            navLabels.length === expectedNav.length &&
            expectedNav.every((label, idx) => navLabels[idx] === label);
          if (!navOrderValid) {
            reviewFailures.push(
              `Expected centered Chat nav order ${JSON.stringify(expectedNav)}, got ${JSON.stringify(navLabels)}`,
            );
          }
          if (inlineAskAiCount !== 0) {
            reviewFailures.push(
              `Expected inline Ask AI button to be replaced by floating ChatLauncher, found ${inlineAskAiCount}`,
            );
          }
          if (reviewDomainBarCount !== 0) {
            reviewFailures.push(
              `Expected zero DomainFilterBar pills on Review page, found ${reviewDomainBarCount}`,
            );
          }
          if (activeDomainChipCount !== 0) {
            reviewFailures.push(
              `Expected zero domain filter chips when viewing All Cards, found ${activeDomainChipCount}`,
            );
          }
          if (!flipDirectionMetrics.insideHeader || !flipDirectionMetrics.leftOfThemeSwitcher) {
            reviewFailures.push(
              `Flip direction toggle must be in AppHeader directly left of ThemeSwitcher: ${JSON.stringify(flipDirectionMetrics)}`,
            );
          }
          if (
            flipDirectionMetrics.text !== "" ||
            !flipDirectionMetrics.ariaLabel ||
            !flipDirectionMetrics.title
          ) {
            reviewFailures.push(
              `Ghost flip direction button must be icon-only with aria-label and title: ${JSON.stringify(flipDirectionMetrics)}`,
            );
          }
          if (
            flipDirectionMetrics.bgColor !== "rgba(0, 0, 0, 0)" ||
            flipDirectionMetrics.borderWidth !== "0px"
          ) {
            reviewFailures.push(
              `Flip direction toggle must be a ghost icon button (no solid bg/border): ${JSON.stringify(flipDirectionMetrics)}`,
            );
          }
          assertSlimProgress(
            reviewFailures,
            progressMetrics,
            0,
            `review-${viewport.name}-${theme.name}`,
          );
          if (
            !progressMetrics ||
            !/^\d+\s*\/\s*\d+$/.test(progressMetrics.text) ||
            !progressMetrics.labelInsideCard ||
            progressMetrics.labelCenterDeltaX > 4
          ) {
            reviewFailures.push(
              `Centered card progress counter invalid: ${JSON.stringify(progressMetrics)}`,
            );
          }
          if (showAnswerCount !== 0) {
            reviewFailures.push(
              `Expected Show Answer button to be removed completely, found ${showAnswerCount}`,
            );
          }
          if (
            recallChromeMetrics.frontKbdCount !== 0 ||
            /Tap card to flip/i.test(recallChromeMetrics.frontText)
          ) {
            reviewFailures.push(
              `Visual "Tap card to flip" / Space kbd hint must be removed from front face: kbd=${recallChromeMetrics.frontKbdCount}`,
            );
          }
          if (!recallChromeMetrics.outsideFlashcard || !recallChromeMetrics.insideBottomBar) {
            reviewFailures.push(
              `Active Recall composer must live outside flashcard inside bottom bar: ${JSON.stringify(recallChromeMetrics)}`,
            );
          }
          if (recallChromeMetrics.inputScrollHeight > recallChromeMetrics.inputClientHeight + 1) {
            reviewFailures.push(
              `Active Recall placeholder clipped in term-first mode (scrollHeight=${recallChromeMetrics.inputScrollHeight} > clientHeight=${recallChromeMetrics.inputClientHeight})`,
            );
          }
          if (recallChromeMetrics.labelCount !== 0) {
            reviewFailures.push(
              `Expected zero <label> elements in Active Recall section, found ${recallChromeMetrics.labelCount}`,
            );
          }
          if (
            /Explain in your own words|Name this term|Name the concept|Enter to check/i.test(
              recallChromeMetrics.sectionText,
            )
          ) {
            reviewFailures.push(
              `Superfluous label/helper text still rendered in Active Recall section: "${recallChromeMetrics.sectionText}"`,
            );
          }
          if (!recallChromeMetrics.ariaLabel || !recallChromeMetrics.placeholder) {
            reviewFailures.push(
              `Active Recall input must preserve accessible aria-label and placeholder: ${JSON.stringify(recallChromeMetrics)}`,
            );
          }
          if (recallChromeMetrics.stageNeedsScroll) {
            reviewFailures.push(
              "Review front flashcard required vertical scrolling instead of fitting cleanly above the fold",
            );
          }
          if (!launcherBox || launcherBox.width < 44 || launcherBox.height < 44) {
            reviewFailures.push(
              `Floating ChatLauncher touch target < 44px: ${JSON.stringify(launcherBox)}`,
            );
          }
          if (!reviewCardTerm) {
            reviewFailures.push("Active review card term heading was empty");
          }
          if (!reviewCardBox || reviewCardBox.width < 200 || reviewCardBox.height < 200) {
            reviewFailures.push(
              `Invalid review flashcard bounding box: ${JSON.stringify(reviewCardBox)}`,
            );
          }
          if (!bottomBarBox || bottomBarBox.height < 48) {
            reviewFailures.push(
              `Invalid Review bottom composer bar bounding box: ${JSON.stringify(bottomBarBox)}`,
            );
          }
          if (
            reviewCardBox &&
            bottomBarBox &&
            (reviewCardBox.y < 0 || reviewCardBox.y + reviewCardBox.height > bottomBarBox.y + 1)
          ) {
            reviewFailures.push(
              `Flashcard does not fit cleanly above bottom recall composer bar (card=${JSON.stringify(reviewCardBox)}, bottomBar=${JSON.stringify(bottomBarBox)})`,
            );
          }
          if (!recallComposerBox || !recallInputBox || recallInputBox.width < 140 || recallInputBox.height < 44) {
            reviewFailures.push(
              `Invalid active recall composer/input bounding box: composer=${JSON.stringify(recallComposerBox)} input=${JSON.stringify(recallInputBox)}`,
            );
          }
          if (!recallSubmitBox || recallSubmitBox.width < 44 || recallSubmitBox.height < 44) {
            reviewFailures.push(
              `Active recall submit icon button hit target < 44px: ${JSON.stringify(recallSubmitBox)}`,
            );
          }
          if (
            recallComposerBox &&
            recallSubmitBox &&
            (recallSubmitBox.x < recallComposerBox.x ||
              recallSubmitBox.x + recallSubmitBox.width > recallComposerBox.x + recallComposerBox.width + 1 ||
              recallSubmitBox.y < recallComposerBox.y ||
              recallSubmitBox.y + recallSubmitBox.height > recallComposerBox.y + recallComposerBox.height + 1)
          ) {
            reviewFailures.push(
              `Active recall submit button is not cleanly embedded inside composer container: composer=${JSON.stringify(recallComposerBox)} submit=${JSON.stringify(recallSubmitBox)}`,
            );
          }
          if (launcherBox && recallComposerBox) {
            const overlapX =
              Math.min(launcherBox.x + launcherBox.width, recallComposerBox.x + recallComposerBox.width) -
              Math.max(launcherBox.x, recallComposerBox.x);
            const overlapY =
              Math.min(launcherBox.y + launcherBox.height, recallComposerBox.y + recallComposerBox.height) -
              Math.max(launcherBox.y, recallComposerBox.y);
            if (overlapX > 0 && overlapY > 0) {
              reviewFailures.push(
                `ChatLauncher overlaps bottom active recall composer: launcher=${JSON.stringify(launcherBox)}, composer=${JSON.stringify(recallComposerBox)}`,
              );
            }
          }
          if (viewport.isMobile) {
            if (recallInputFontPx < 16) {
              reviewFailures.push(
                `Mobile active recall input font-size (${recallInputFontPx}px) must be >= 16px`,
              );
            }
            if (flipDirectionMetrics.width < 44 || flipDirectionMetrics.height < 44) {
              reviewFailures.push(
                `Mobile ghost flip icon button hit target < 44px: ${JSON.stringify(flipDirectionMetrics)}`,
              );
            }
            if (mobileNav.count !== 5 || mobileNav.minHeight < 44) {
              reviewFailures.push(
                `Mobile bottom nav 5 tabs height < 44px (count=${mobileNav.count}, minHeight=${mobileNav.minHeight}px)`,
              );
            }
            if (
              launcherBox &&
              mobileNavBox &&
              launcherBox.y + launcherBox.height > mobileNavBox.y
            ) {
              reviewFailures.push(
                `Mobile ChatLauncher overlaps bottom nav: launcher=${JSON.stringify(launcherBox)}, nav=${JSON.stringify(mobileNavBox)}`,
              );
            }
            if (
              launcherBox &&
              bottomBarBox &&
              launcherBox.y + launcherBox.height > bottomBarBox.y + 2
            ) {
              reviewFailures.push(
                `Mobile ChatLauncher overlaps Review bottom composer bar: launcher=${JSON.stringify(launcherBox)}, bottomBar=${JSON.stringify(bottomBarBox)}`,
              );
            }
          }

          const reviewShotPath = join(outDir, `review-${viewport.name}-${theme.name}.png`);
          await page.screenshot({ path: reviewShotPath });

          // Exercise multiline active recall input (Shift+Enter) and verify textarea auto-growth,
          // clamping <= 120px, zero horizontal overflow, and dynamic ChatLauncher clearance above the expanded bottom bar.
          const recallTextarea = page.locator('[data-testid="active-recall-input"]');
          await recallTextarea.click();
          const multilineLines = [
            "First line of active recall explanation",
            "Second line adding concrete context",
            "Third line describing failure modes",
            "Fourth line checking vertical growth",
            "Fifth line verifying max-height clamp",
            "Sixth line confirming scroll behavior",
          ];
          for (let lineIdx = 0; lineIdx < multilineLines.length; lineIdx += 1) {
            if (lineIdx > 0) {
              await page.keyboard.press("Shift+Enter");
            }
            await page.keyboard.type(multilineLines[lineIdx]!);
          }
          await waitForStableFrame(page);

          const multilineInputBox = await getBoundingBoxSummary(
            page,
            '[data-testid="active-recall-input"]',
          );
          const multilineComposerBox = await getBoundingBoxSummary(
            page,
            '[data-testid="active-recall-composer"]',
          );
          const multilineBottomBarBox = await getBoundingBoxSummary(
            page,
            '[data-testid="review-bottom-bar"]',
          );
          const multilineLauncherBox = await getBoundingBoxSummary(page, CHAT_LAUNCHER_SELECTOR);
          const multilineLayout = await measureLayoutMetrics(page);
          const multilineGrew = Boolean(
            multilineInputBox &&
              multilineInputBox.height > 44 &&
              multilineInputBox.height <= 122,
          );
          if (!multilineGrew) {
            reviewFailures.push(
              `Multiline active recall textarea did not auto-grow within (44px, 122px]: ${JSON.stringify(multilineInputBox)}`,
            );
          }
          if (
            multilineLayout.scrollWidth > multilineLayout.innerWidth ||
            multilineLayout.overflowContainers.length > 0
          ) {
            reviewFailures.push(
              `Multiline active recall caused horizontal overflow: scrollWidth=${multilineLayout.scrollWidth} innerWidth=${multilineLayout.innerWidth} containers=${multilineLayout.overflowContainers.join(",")}`,
            );
          }
          if (multilineLauncherBox && multilineComposerBox) {
            const mOverlapX =
              Math.min(
                multilineLauncherBox.x + multilineLauncherBox.width,
                multilineComposerBox.x + multilineComposerBox.width,
              ) - Math.max(multilineLauncherBox.x, multilineComposerBox.x);
            const mOverlapY =
              Math.min(
                multilineLauncherBox.y + multilineLauncherBox.height,
                multilineComposerBox.y + multilineComposerBox.height,
              ) - Math.max(multilineLauncherBox.y, multilineComposerBox.y);
            if (mOverlapX > 0 && mOverlapY > 0) {
              reviewFailures.push(
                `ChatLauncher overlapped expanded multiline composer: launcher=${JSON.stringify(multilineLauncherBox)}, composer=${JSON.stringify(multilineComposerBox)}`,
              );
            }
          }
          if (
            viewport.isMobile &&
            multilineLauncherBox &&
            multilineBottomBarBox &&
            multilineLauncherBox.y + multilineLauncherBox.height > multilineBottomBarBox.y + 2
          ) {
            reviewFailures.push(
              `Mobile ChatLauncher did not rise dynamically above expanded multiline bottom bar: launcher=${JSON.stringify(multilineLauncherBox)}, bottomBar=${JSON.stringify(multilineBottomBarBox)}`,
            );
          }
          if (viewport.isMobile && theme.name === "dark") {
            await page.screenshot({
              path: join(outDir, "review-multiline-mobile-dark.png"),
            });
          }
          await recallTextarea.fill("");
          await waitForStableFrame(page);

          // Verify header flip direction toggle switches mode, clears in-flight recall draft,
          // updates title/aria-pressed, and does not clip placeholder, then restore.
          await page.locator('[data-testid="active-recall-input"]').fill("temporary draft");
          await page.locator('[data-testid="review-flip-direction-toggle"]').click();
          await waitForStableFrame(page);
          const draftClearedOnFlipToggle =
            (await page.locator('[data-testid="active-recall-input"]').inputValue()) === "";
          const toggledPressed = await page
            .locator('[data-testid="review-flip-direction-toggle"]')
            .getAttribute("aria-pressed");
          const toggledTitle =
            (await page
              .locator('[data-testid="review-flip-direction-toggle"]')
              .getAttribute("title")) ?? "";
          const triggerInputMetrics = await page.evaluate(() => {
            const input = document.querySelector<HTMLTextAreaElement>(
              '[data-testid="active-recall-input"]',
            );
            const stage = document.querySelector<HTMLElement>(".voka-stage-scroll");
            return {
              scrollHeight: input?.scrollHeight ?? 0,
              clientHeight: input?.clientHeight ?? 0,
              stageNeedsScroll: stage ? stage.scrollHeight > stage.clientHeight + 2 : false,
            };
          });
          if (!draftClearedOnFlipToggle) {
            reviewFailures.push(
              "Toggling flip direction from AppHeader did not reset in-flight active recall input",
            );
          }
          if (toggledPressed !== "true" || !toggledTitle.includes("Trigger -> Term")) {
            reviewFailures.push(
              `Header flip icon failed to toggle to Trigger -> Term (aria-pressed=${toggledPressed}, title="${toggledTitle}")`,
            );
          }
          if (triggerInputMetrics.scrollHeight > triggerInputMetrics.clientHeight + 1) {
            reviewFailures.push(
              `Active Recall placeholder clipped in Trigger -> Term mode (scrollHeight=${triggerInputMetrics.scrollHeight} > clientHeight=${triggerInputMetrics.clientHeight})`,
            );
          }
          if (triggerInputMetrics.stageNeedsScroll) {
            reviewFailures.push(
              "Review front flashcard required vertical scrolling in Trigger -> Term mode",
            );
          }
          await page.locator('[data-testid="review-flip-direction-toggle"]').click();
          await waitForStableFrame(page);

          checks.push({
            id: `review-${viewport.name}-${theme.name}`,
            viewport: viewport.name,
            theme: theme.name,
            view: "review",
            screenshot: toRepoRelativePath(reviewShotPath, repoRoot),
            layout: reviewLayout,
            ...reviewDiag,
            assertions: {
              activeTerm: reviewCardTerm,
              navOrderCenteredChat: navOrderValid,
              inlineAskAiRemoved: inlineAskAiCount === 0,
              zeroReviewDomainPills: reviewDomainBarCount === 0 && activeDomainChipCount === 0,
              flipToggleInHeaderLeftOfTheme:
                flipDirectionMetrics.insideHeader && flipDirectionMetrics.leftOfThemeSwitcher,
              ghostFlipIconSize: `${flipDirectionMetrics.width}x${flipDirectionMetrics.height}`,
              progressTrackHeightPx: progressMetrics?.trackHeight ?? -1,
              progressTextCenteredInCard: progressMetrics?.text ?? "missing",
              showAnswerRemoved: showAnswerCount === 0,
              recallOutsideCardInBottomBar:
                recallChromeMetrics.outsideFlashcard && recallChromeMetrics.insideBottomBar,
              recallLabelsRemoved: recallChromeMetrics.labelCount === 0,
              stageFitsAboveFold: !recallChromeMetrics.stageNeedsScroll,
              launcherSize: launcherBox ? `${launcherBox.width}x${launcherBox.height}` : "none",
              cardWidth: reviewCardBox?.width ?? 0,
              cardHeight: reviewCardBox?.height ?? 0,
              bottomBarHeight: bottomBarBox?.height ?? 0,
              recallInputFontPx,
              multilineInputHeightPx: multilineInputBox?.height ?? 0,
              multilineGrewAndClamped: multilineGrew,
              recallSubmitSize: recallSubmitBox
                ? `${recallSubmitBox.width}x${recallSubmitBox.height}`
                : "none",
              ...(viewport.isMobile
                ? { mobileNavCount: mobileNav.count, minMobileNavHeight: mobileNav.minHeight }
                : {}),
            },
            failures: reviewFailures,
            passed: reviewFailures.length === 0,
          });

          // 2. Card-Aware AI Tutor Sidebar opened from floating ChatLauncher
          currentView = "tutor-drawer";
          diagnostics.reset();
          const tutorInputSelector = `${TUTOR_SIDEBAR_SELECTOR} textarea`;
          const tutorSendSelector = `${TUTOR_SIDEBAR_SELECTOR} button[aria-label="Send message"]`;
          const tutorSuggestionsSelector = `${TUTOR_SIDEBAR_SELECTOR} ul[aria-label="Suggestions"] button`;
          const tutorExpandSelector = `${TUTOR_SIDEBAR_SELECTOR} a[href="/chat"]`;

          await page.locator(CHAT_LAUNCHER_SELECTOR).click();
          await page.locator(TUTOR_SIDEBAR_SELECTOR).waitFor({ state: "visible" });
          await page.locator('[data-testid="ai-tutor-card-context"]').waitFor({ state: "visible" });
          await page.locator(tutorInputSelector).waitFor({ state: "visible" });
          await waitForFiniteAnimations(page, TUTOR_SIDEBAR_SELECTOR);

          const drawerBox = await getBoundingBoxSummary(page, TUTOR_SIDEBAR_SELECTOR);
          const sendBox = await getBoundingBoxSummary(page, tutorSendSelector);
          const tutorVoiceMicSelector = `${TUTOR_SIDEBAR_SELECTOR} button[aria-label="Start voice input"]`;
          const tutorVoiceMicBox = await getBoundingBoxSummary(page, tutorVoiceMicSelector);
          const starterPrompts = await getMinControlHeightPx(page, tutorSuggestionsSelector);
          const composerFontPx = await getComputedFontSizePx(page, tutorInputSelector);
          const expandLinkVisible = await page.locator(tutorExpandSelector).isVisible();
          const resizeHandleVisible = await page
            .locator(`${TUTOR_SIDEBAR_SELECTOR} [role="separator"]`)
            .isVisible();
          const cardContextText =
            (await page.locator('[data-testid="ai-tutor-card-context"]').textContent())?.trim() ??
            "";
          const tutorLayout = await measureLayoutMetrics(page);
          const tutorDiag = diagnostics.snapshot();
          const tutorFailures = evaluateBaseFailures(tutorLayout, theme, tutorDiag);

          if (!drawerBox || drawerBox.width < 280 || drawerBox.height < 300) {
            tutorFailures.push(
              `Invalid AI tutor sidebar bounding box: ${JSON.stringify(drawerBox)}`,
            );
          }
          if (!expandLinkVisible) {
            tutorFailures.push('ChatSidebar expandHref="/chat" link was not visible');
          }
          if (!cardContextText.includes(reviewCardTerm)) {
            tutorFailures.push(
              `AI tutor card context pill missing displayed term "${reviewCardTerm}"`,
            );
          }
          if (!tutorVoiceMicBox || tutorVoiceMicBox.width <= 0 || tutorVoiceMicBox.height <= 0) {
            tutorFailures.push("AI tutor drawer voice microphone button was not rendered");
          }
          if (viewport.isMobile) {
            if (composerFontPx < 16) {
              tutorFailures.push(
                `Mobile AI tutor composer font-size (${composerFontPx}px) must be >= 16px`,
              );
            }
            if (!sendBox || sendBox.height < 44 || sendBox.width < 44) {
              tutorFailures.push(
                `Mobile AI tutor send button touch target < 44px: ${JSON.stringify(sendBox)}`,
              );
            }
            if (!tutorVoiceMicBox || tutorVoiceMicBox.height < 44 || tutorVoiceMicBox.width < 44) {
              tutorFailures.push(
                `Mobile AI tutor voice mic button touch target < 44px: ${JSON.stringify(tutorVoiceMicBox)}`,
              );
            }
            if (starterPrompts.count < 1 || starterPrompts.minHeight < 44) {
              tutorFailures.push(
                `Mobile AI tutor starter prompts height < 44px (count=${starterPrompts.count}, minHeight=${starterPrompts.minHeight}px)`,
              );
            }
          } else {
            if (!resizeHandleVisible) {
              tutorFailures.push(
                "Desktop ChatSidebar resize handle ([role='separator']) was not visible",
              );
            }
            if (!sendBox || sendBox.height < 32 || sendBox.width < 32) {
              tutorFailures.push(
                `Desktop AI tutor send button bounding box too small: ${JSON.stringify(sendBox)}`,
              );
            }
            if (starterPrompts.count < 1 || starterPrompts.minHeight < 28) {
              tutorFailures.push(
                `Desktop AI tutor starter prompts invalid (count=${starterPrompts.count}, minHeight=${starterPrompts.minHeight}px)`,
              );
            }
          }

          const tutorShotPath = join(outDir, `tutor-drawer-${viewport.name}-${theme.name}.png`);
          await page.screenshot({ path: tutorShotPath });

          checks.push({
            id: `tutor-drawer-${viewport.name}-${theme.name}`,
            viewport: viewport.name,
            theme: theme.name,
            view: "tutor-drawer",
            screenshot: toRepoRelativePath(tutorShotPath, repoRoot),
            layout: tutorLayout,
            ...tutorDiag,
            assertions: {
              drawerWidth: drawerBox?.width ?? 0,
              drawerHeight: drawerBox?.height ?? 0,
              composerFontPx,
              sendButtonHeight: sendBox?.height ?? 0,
              voiceMicButtonHeight: tutorVoiceMicBox?.height ?? 0,
              minStarterPromptHeight: starterPrompts.minHeight,
              expandLinkVisible,
              resizeHandleVisible,
              cardContextMatchesTerm: cardContextText.includes(reviewCardTerm),
            },
            failures: tutorFailures,
            passed: tutorFailures.length === 0,
          });

          // Close drawer cleanly before Active Recall checks.
          await page.keyboard.press("Escape");
          await page.locator(TUTOR_SIDEBAR_SELECTOR).waitFor({ state: "hidden" });

          // 2b. Active Recall: incorrect explanation feedback flip
          currentView = "recall-incorrect";
          diagnostics.reset();
          const recallInputLocator = page.locator('[data-testid="active-recall-input"]');
          await recallInputLocator.click();
          await recallInputLocator.type("unrelated kitchen recipe 1234", { delay: 5 });

          const stillHiddenWhileTyping =
            (await page
              .locator('[data-testid="review-flashcard"]')
              .getAttribute("data-flipped")) === "false";
          await page.locator('[data-testid="active-recall-submit"]').click();
          await page.locator('[data-testid="active-recall-feedback"]').waitFor({ state: "visible" });
          await waitForFiniteAnimations(page, '[data-testid="review-flashcard"]');

          const incorrectVerdict =
            (await page
              .locator('[data-testid="active-recall-feedback"]')
              .getAttribute("data-verdict")) ?? "";
          const feedbackRole =
            (await page.locator('[data-testid="active-recall-feedback"]').getAttribute("role")) ??
            "";
          const hasAutoEasyOnIncorrect = await page
            .locator('[data-testid="auto-easy-banner"]')
            .isVisible();
          const flipBackBox = await getBoundingBoxSummary(
            page,
            '[data-testid="flashcard-flip-back"]',
          );
          const recallIncorrectLayout = await measureLayoutMetrics(page);
          const recallIncorrectDiag = diagnostics.snapshot();
          const recallIncorrectFailures = evaluateBaseFailures(
            recallIncorrectLayout,
            theme,
            recallIncorrectDiag,
          );

          if (viewport.isMobile && (!flipBackBox || flipBackBox.height < 44)) {
            recallIncorrectFailures.push(
              `Mobile flip-back button height < 44px: ${JSON.stringify(flipBackBox)}`,
            );
          }

          if (!stillHiddenWhileTyping) {
            recallIncorrectFailures.push(
              "Typing spaces/digits into active recall input prematurely flipped the flashcard",
            );
          }
          if (incorrectVerdict !== "incorrect") {
            recallIncorrectFailures.push(
              `Expected verdict="incorrect" for wrong explanation, got "${incorrectVerdict}"`,
            );
          }
          if (feedbackRole !== "status") {
            recallIncorrectFailures.push(
              `Expected role="status" live region on active recall feedback, got "${feedbackRole}"`,
            );
          }
          if (hasAutoEasyOnIncorrect) {
            recallIncorrectFailures.push(
              "Auto-Easy banner unexpectedly appeared for an incorrect explanation",
            );
          }

          const recallIncorrectShotPath = join(
            outDir,
            `recall-incorrect-${viewport.name}-${theme.name}.png`,
          );
          await page.screenshot({ path: recallIncorrectShotPath });

          checks.push({
            id: `recall-incorrect-${viewport.name}-${theme.name}`,
            viewport: viewport.name,
            theme: theme.name,
            view: "recall-incorrect",
            screenshot: toRepoRelativePath(recallIncorrectShotPath, repoRoot),
            layout: recallIncorrectLayout,
            ...recallIncorrectDiag,
            assertions: {
              stillHiddenWhileTyping,
              verdict: incorrectVerdict,
              feedbackLiveRegionRole: feedbackRole,
              autoEasyAbsent: !hasAutoEasyOnIncorrect,
            },
            failures: recallIncorrectFailures,
            passed: recallIncorrectFailures.length === 0,
          });

          // 2c. Review card-back History sidebar trigger (pauses active Auto-Easy & displays both saved attempts)
          currentView = "review-recall-history";
          diagnostics.reset();
          // Flip back to front face via the semantic flip-back header button
          await page.locator('[data-testid="flashcard-flip-back"]').click();
          await waitForFiniteAnimations(page, '[data-testid="review-flashcard"]');

          const authoritativeExplanation =
            (await fetchCardDefinitionByTerm(server.baseUrl, reviewCardTerm)) ||
            "Single-object consistency guarantee where every subsequent read observes a completed write value.";
          const expectedCorrectSnippet = authoritativeExplanation.trim().slice(0, 40);

          await recallInputLocator.fill(authoritativeExplanation);
          await page.locator('[data-testid="active-recall-submit"]').click();
          await page
            .locator('[data-testid="active-recall-feedback"][data-verdict="correct"]')
            .waitFor({ state: "visible" });
          await page.locator('[data-testid="auto-easy-banner"]').waitFor({ state: "visible" });

          // Click History immediately while Auto-Easy is pending (no slow screenshot inside the 1800ms countdown).
          const reviewHistoryBtn = page.locator('[data-testid="review-recall-history-btn"]');
          await reviewHistoryBtn.waitFor({ state: "visible" });
          const reviewHistoryBtnBox = await getBoundingBoxSummary(
            page,
            '[data-testid="review-recall-history-btn"]',
          );
          const autoEasyWasPendingBeforeHistory = await page
            .locator('[data-testid="auto-easy-banner"]')
            .isVisible();
          await reviewHistoryBtn.click();

          const reviewHistorySidebar = page.locator('[data-testid="recall-history-sidebar"]');
          await reviewHistorySidebar.waitFor({ state: "visible" });
          await reviewHistorySidebar
            .locator('[data-testid="recall-history-item"]')
            .first()
            .waitFor({ state: "visible" });
          await waitForFiniteAnimations(page, '[data-testid="recall-history-sidebar"]');

          const reviewHistoryItemCount = await reviewHistorySidebar
            .locator('[data-testid="recall-history-item"]')
            .count();
          const reviewHistoryInputs = await reviewHistorySidebar
            .locator('[data-testid="recall-history-user-input"]')
            .allTextContents();
          const reviewHistoryFeedbacks = await reviewHistorySidebar
            .locator('[data-testid="recall-history-feedback"]')
            .allTextContents();
          const reviewHistorySummaryVisible = await reviewHistorySidebar
            .locator('[data-testid="recall-history-summary"]')
            .isVisible();
          const autoEasyPausedByHistory = await page
            .locator('[data-testid="auto-easy-paused"]')
            .isVisible();
          const reviewHistoryLayout = await measureLayoutMetrics(page);
          const reviewHistoryDiag = diagnostics.snapshot();
          const reviewHistoryFailures = evaluateBaseFailures(
            reviewHistoryLayout,
            theme,
            reviewHistoryDiag,
          );

          if (viewport.isMobile && (!reviewHistoryBtnBox || reviewHistoryBtnBox.height < 44)) {
            reviewHistoryFailures.push(
              `Mobile Review History link button height < 44px: ${JSON.stringify(reviewHistoryBtnBox)}`,
            );
          }
          if (!autoEasyWasPendingBeforeHistory) {
            reviewHistoryFailures.push(
              "Expected Auto-Easy banner to be actively pending immediately before clicking Review History",
            );
          }
          if (!autoEasyPausedByHistory) {
            reviewHistoryFailures.push(
              "Opening Review Recall History sidebar did not pause active Auto-Easy countdown",
            );
          }
          if (reviewHistoryItemCount < 2) {
            reviewHistoryFailures.push(
              `Expected >= 2 recall attempts in Review History sidebar, found ${reviewHistoryItemCount}`,
            );
          }
          if (!reviewHistoryInputs.some((t) => t.includes("unrelated kitchen recipe 1234"))) {
            reviewHistoryFailures.push(
              "Review Recall History sidebar missing learner's saved incorrect typed explanation",
            );
          }
          if (!reviewHistoryInputs.some((t) => t.includes(expectedCorrectSnippet))) {
            reviewHistoryFailures.push(
              `Review Recall History sidebar missing learner's saved correct explanation snippet ("${expectedCorrectSnippet}")`,
            );
          }
          if (!reviewHistoryFeedbacks.some((t) => t.trim().length > 10)) {
            reviewHistoryFailures.push(
              "Review Recall History sidebar missing AI grading feedback",
            );
          }
          if (!reviewHistorySummaryVisible) {
            reviewHistoryFailures.push(
              "Review Recall History sidebar missing strengths/weaknesses summary strip",
            );
          }

          const reviewHistoryShotPath = join(
            outDir,
            `review-recall-history-${viewport.name}-${theme.name}.png`,
          );
          await page.screenshot({ path: reviewHistoryShotPath });

          checks.push({
            id: `review-recall-history-${viewport.name}-${theme.name}`,
            viewport: viewport.name,
            theme: theme.name,
            view: "review-recall-history",
            screenshot: toRepoRelativePath(reviewHistoryShotPath, repoRoot),
            layout: reviewHistoryLayout,
            ...reviewHistoryDiag,
            assertions: {
              attemptCount: reviewHistoryItemCount,
              summaryVisible: reviewHistorySummaryVisible,
              autoEasyWasPendingBeforeHistory,
              autoEasyPaused: autoEasyPausedByHistory,
              buttonHeight: reviewHistoryBtnBox?.height ?? 0,
            },
            failures: reviewHistoryFailures,
            passed: reviewHistoryFailures.length === 0,
          });

          // Close Review Recall History sidebar cleanly before capturing the celebratory recall-correct view.
          await page.keyboard.press("Escape");
          await reviewHistorySidebar.waitFor({ state: "hidden" });

          // 2d. Active Recall: celebratory correct explanation flip + cancellable Auto-Easy
          currentView = "recall-correct";
          diagnostics.reset();
          await page.locator('[data-testid="flashcard-flip-back"]').click();
          await waitForFiniteAnimations(page, '[data-testid="review-flashcard"]');

          await recallInputLocator.fill(authoritativeExplanation);
          await page.locator('[data-testid="active-recall-submit"]').click();
          await page
            .locator('[data-testid="active-recall-feedback"][data-verdict="correct"]')
            .waitFor({ state: "visible" });
          await page.locator('[data-testid="auto-easy-banner"]').waitFor({ state: "visible" });

          // Measure banner & touch target immediately before screenshot to avoid timer race under load.
          const correctVerdict =
            (await page
              .locator('[data-testid="active-recall-feedback"]')
              .getAttribute("data-verdict")) ?? "";
          const autoEasyVisible = await page
            .locator('[data-testid="auto-easy-banner"]')
            .isVisible();
          const cancelAutoEasyBox = await getBoundingBoxSummary(
            page,
            '[data-testid="cancel-auto-easy"]',
          );
          // Let the 360ms 3D flip settle while the 1800ms Auto-Easy countdown is still active.
          await page.waitForTimeout(380);
          const recallCorrectLayout = await measureLayoutMetrics(page);
          const recallCorrectDiag = diagnostics.snapshot();
          const recallCorrectFailures = evaluateBaseFailures(
            recallCorrectLayout,
            theme,
            recallCorrectDiag,
          );

          if (correctVerdict !== "correct") {
            recallCorrectFailures.push(
              `Expected verdict="correct" for accurate explanation, got "${correctVerdict}"`,
            );
          }
          if (!autoEasyVisible) {
            recallCorrectFailures.push("Expected Auto-Easy banner to be visible after correct recall");
          }
          if (viewport.isMobile && (!cancelAutoEasyBox || cancelAutoEasyBox.height < 44)) {
            recallCorrectFailures.push(
              `Mobile Stay & inspect button height < 44px: ${JSON.stringify(cancelAutoEasyBox)}`,
            );
          }

          const recallCorrectShotPath = join(
            outDir,
            `recall-correct-${viewport.name}-${theme.name}.png`,
          );
          await page.screenshot({ path: recallCorrectShotPath });

          // Cancel pending Auto-Easy countdown after screenshot so subsequent views keep a consistent due queue.
          const cancelAutoEasyBtn = page.locator('[data-testid="cancel-auto-easy"]');
          if (await cancelAutoEasyBtn.isVisible().catch(() => false)) {
            await cancelAutoEasyBtn.click().catch(() => {});
          }

          checks.push({
            id: `recall-correct-${viewport.name}-${theme.name}`,
            viewport: viewport.name,
            theme: theme.name,
            view: "recall-correct",
            screenshot: toRepoRelativePath(recallCorrectShotPath, repoRoot),
            layout: recallCorrectLayout,
            ...recallCorrectDiag,
            assertions: {
              verdict: correctVerdict,
              autoEasyVisible,
              cancelAutoEasyHeight: cancelAutoEasyBox?.height ?? 0,
            },
            failures: recallCorrectFailures,
            passed: recallCorrectFailures.length === 0,
          });

          // 3. Glossary view
          currentView = "glossary";
          diagnostics.reset();
          await navigateToRoute(page, viewport, "Glossary");
          await page.locator('[data-testid="glossary-page-container"]').waitFor({ state: "visible" });
          await page
            .locator('[aria-label="Glossary and Concept Graph switch"]')
            .waitFor({ state: "visible" });
          await page.locator("article").first().waitFor({ state: "visible" });
          await waitForStableFrame(page);

          const glossaryCardCount = await page.locator("article").count();
          const glossaryContainerBox = await getBoundingBoxSummary(
            page,
            '[data-testid="glossary-page-container"]',
          );
          const glossaryHeading = await measureSrOnlyHeading(
            page,
            '[data-testid="glossary-page-container"]',
            "Glossary",
          );
          const glossarySwitchBox = await getBoundingBoxSummary(
            page,
            '[aria-label="Glossary and Concept Graph switch"]',
          );
          const glossarySwitchButtons = await getMinControlHeightPx(
            page,
            '[aria-label="Glossary and Concept Graph switch"] button',
          );
          const glossaryAddCardBox = await getBoundingBoxSummary(
            page,
            '[data-testid="glossary-add-card-btn"]',
          );
          const glossarySearchBox = await getBoundingBoxSummary(
            page,
            '[data-testid="glossary-search-input"]',
          );
          const glossaryStateFilterBox = await getBoundingBoxSummary(
            page,
            '[data-testid="glossary-state-filter"]',
          );
          const glossaryStateSelectTriggerBox = await getBoundingBoxSummary(
            page,
            '[data-testid="glossary-state-filter"] button',
          );
          const glossaryCountPillBox = await getBoundingBoxSummary(
            page,
            '[data-testid="glossary-card-count"]',
          );
          const glossaryCountPillText =
            (await page.locator('[data-testid="glossary-card-count"]').textContent())?.trim() ?? "";
          const glossaryFirstCardBox = await getBoundingBoxSummary(page, "article");
          const glossarySearchFontPx = await getComputedFontSizePx(page, 'input[type="search"]');
          const glossaryLauncherVisible = await page.locator(CHAT_LAUNCHER_SELECTOR).isVisible();
          const glossaryInlineAskAi = await page.locator('[data-testid="ask-ai-trigger"]').count();
          const glossaryFlipToggleCount = await page
            .locator('[data-testid="review-flip-direction-toggle"]')
            .count();
          const glossaryLayout = await measureLayoutMetrics(page);
          const glossaryDiag = diagnostics.snapshot();
          const glossaryFailures = evaluateBaseFailures(glossaryLayout, theme, glossaryDiag);

          if (glossaryCardCount < 1) {
            glossaryFailures.push("Expected at least 1 card in Glossary");
          }
          if (glossaryFlipToggleCount !== 0) {
            glossaryFailures.push(
              `Review flip-direction toggle must be hidden on Glossary route, found ${glossaryFlipToggleCount}`,
            );
          }
          if (
            glossaryHeading.count !== 1 ||
            glossaryHeading.text !== "Glossary" ||
            !glossaryHeading.visuallyHidden
          ) {
            glossaryFailures.push(
              `Expected exactly one sr-only "Glossary" h1 without visible headline, got ${JSON.stringify(glossaryHeading)}`,
            );
          }
          if (!glossaryContainerBox || !glossarySwitchBox || !glossaryAddCardBox) {
            glossaryFailures.push(
              `Missing Glossary header controls (container=${JSON.stringify(glossaryContainerBox)}, switch=${JSON.stringify(glossarySwitchBox)}, addCard=${JSON.stringify(glossaryAddCardBox)})`,
            );
          } else {
            const switchMidY = glossarySwitchBox.y + glossarySwitchBox.height / 2;
            const addCardMidY = glossaryAddCardBox.y + glossaryAddCardBox.height / 2;
            const switchRight = glossarySwitchBox.x + glossarySwitchBox.width;
            const addCardRight = glossaryAddCardBox.x + glossaryAddCardBox.width;
            if (!viewport.isMobile) {
              const containerInnerRight = glossaryContainerBox.x + glossaryContainerBox.width - 24;
              if (
                glossaryAddCardBox.x <= switchRight ||
                Math.abs(addCardMidY - switchMidY) > 8 ||
                Math.abs(containerInnerRight - addCardRight) > 16
              ) {
                glossaryFailures.push(
                  `Desktop Glossary top header misaligned (switch=${JSON.stringify(glossarySwitchBox)}, addCard=${JSON.stringify(glossaryAddCardBox)}, containerInnerRight=${containerInnerRight})`,
                );
              }
            } else {
              const mobileInnerRight = glossaryContainerBox.x + glossaryContainerBox.width - 12;
              const sameRowNonOverlapping =
                glossaryAddCardBox.x >= switchRight - 1 && Math.abs(addCardMidY - switchMidY) <= 8;
              const stackedNonOverlapping =
                glossaryAddCardBox.y >= glossarySwitchBox.y + glossarySwitchBox.height - 1;
              if (
                glossarySwitchBox.x < 0 ||
                switchRight > viewport.width + 1 ||
                glossaryAddCardBox.x < 0 ||
                addCardRight > viewport.width + 1 ||
                (!sameRowNonOverlapping && !stackedNonOverlapping) ||
                Math.abs(mobileInnerRight - addCardRight) > 16
              ) {
                glossaryFailures.push(
                  `Mobile Glossary top header misaligned or out of bounds (switch=${JSON.stringify(glossarySwitchBox)}, addCard=${JSON.stringify(glossaryAddCardBox)}, mobileInnerRight=${mobileInnerRight})`,
                );
              }
            }
          }
          if (!/^\d+\s+cards?$/.test(glossaryCountPillText)) {
            glossaryFailures.push(
              `Unexpected Glossary card count pill text: "${glossaryCountPillText}"`,
            );
          }
          if (
            !glossaryContainerBox ||
            !glossarySearchBox ||
            !glossaryStateFilterBox ||
            !glossaryCountPillBox
          ) {
            glossaryFailures.push(
              `Missing Glossary filter toolbar elements (search=${JSON.stringify(glossarySearchBox)}, select=${JSON.stringify(glossaryStateFilterBox)}, pill=${JSON.stringify(glossaryCountPillBox)})`,
            );
          } else if (!viewport.isMobile) {
            const searchMidY = glossarySearchBox.y + glossarySearchBox.height / 2;
            const selectMidY = glossaryStateFilterBox.y + glossaryStateFilterBox.height / 2;
            const pillMidY = glossaryCountPillBox.y + glossaryCountPillBox.height / 2;
            const searchRight = glossarySearchBox.x + glossarySearchBox.width;
            const selectRight = glossaryStateFilterBox.x + glossaryStateFilterBox.width;
            const pillRight = glossaryCountPillBox.x + glossaryCountPillBox.width;
            const containerInnerRight = glossaryContainerBox.x + glossaryContainerBox.width - 24;

            if (
              glossarySearchBox.width > 360 ||
              glossarySearchBox.width >= glossaryContainerBox.width * 0.45
            ) {
              glossaryFailures.push(
                `Desktop Glossary search input must be bounded/compact, got ${glossarySearchBox.width}px inside ${glossaryContainerBox.width}px container`,
              );
            }
            if (
              glossaryStateFilterBox.x < searchRight - 1 ||
              glossaryStateFilterBox.x - searchRight > 24 ||
              Math.abs(selectMidY - searchMidY) > 8
            ) {
              glossaryFailures.push(
                `Desktop Glossary All states select must sit immediately to the right of search on the same row (search=${JSON.stringify(glossarySearchBox)}, select=${JSON.stringify(glossaryStateFilterBox)})`,
              );
            }
            if (
              glossaryCountPillBox.x <= selectRight ||
              Math.abs(pillMidY - searchMidY) > 8 ||
              Math.abs(containerInnerRight - pillRight) > 16
            ) {
              glossaryFailures.push(
                `Desktop Glossary card count pill must sit right-aligned on the same row as search and state select (select=${JSON.stringify(glossaryStateFilterBox)}, pill=${JSON.stringify(glossaryCountPillBox)}, containerInnerRight=${containerInnerRight})`,
              );
            }
          } else {
            const searchBottom = glossarySearchBox.y + glossarySearchBox.height;
            const selectMidY = glossaryStateFilterBox.y + glossaryStateFilterBox.height / 2;
            const pillMidY = glossaryCountPillBox.y + glossaryCountPillBox.height / 2;
            if (
              glossaryStateFilterBox.y < searchBottom - 1 ||
              glossaryCountPillBox.y < searchBottom - 1 ||
              glossaryCountPillBox.x < glossaryStateFilterBox.x + glossaryStateFilterBox.width - 1 ||
              Math.abs(pillMidY - selectMidY) > 8 ||
              glossaryCountPillBox.x + glossaryCountPillBox.width > viewport.width + 1
            ) {
              glossaryFailures.push(
                `Mobile Glossary search, state select, and card count pill misaligned or overlapping (search=${JSON.stringify(glossarySearchBox)}, select=${JSON.stringify(glossaryStateFilterBox)}, pill=${JSON.stringify(glossaryCountPillBox)})`,
              );
            }
          }
          if (!glossaryLauncherVisible) {
            glossaryFailures.push("Floating ChatLauncher should be visible on Glossary");
          }
          if (glossaryInlineAskAi !== 0) {
            glossaryFailures.push(
              `Expected inline Glossary card Ask AI buttons removed, found ${glossaryInlineAskAi}`,
            );
          }
          if (
            !glossaryFirstCardBox ||
            glossaryFirstCardBox.width < 200 ||
            glossaryFirstCardBox.height < 60
          ) {
            glossaryFailures.push(
              `Invalid Glossary card bounding box: ${JSON.stringify(glossaryFirstCardBox)}`,
            );
          }
          if (viewport.isMobile) {
            if (glossarySearchFontPx < 16) {
              glossaryFailures.push(
                `Mobile Glossary search input font-size (${glossarySearchFontPx}px) must be >= 16px`,
              );
            }
            if (!glossarySearchBox || glossarySearchBox.height < 44) {
              glossaryFailures.push(
                `Mobile Glossary search input height < 44px: ${JSON.stringify(glossarySearchBox)}`,
              );
            }
            if (glossarySwitchButtons.count < 2 || glossarySwitchButtons.minHeight < 44) {
              glossaryFailures.push(
                `Mobile Glossary switch buttons height < 44px (count=${glossarySwitchButtons.count}, minHeight=${glossarySwitchButtons.minHeight}px)`,
              );
            }
            if (!glossaryAddCardBox || glossaryAddCardBox.height < 44) {
              glossaryFailures.push(
                `Mobile Glossary Add Card button height < 44px: ${JSON.stringify(glossaryAddCardBox)}`,
              );
            }
            if (!glossaryStateSelectTriggerBox || glossaryStateSelectTriggerBox.height < 44) {
              glossaryFailures.push(
                `Mobile Glossary state filter height < 44px: ${JSON.stringify(glossaryStateSelectTriggerBox)}`,
              );
            }
          }

          const glossaryShotPath = join(outDir, `glossary-${viewport.name}-${theme.name}.png`);
          await page.screenshot({ path: glossaryShotPath });

          // Verify Glossary card detail Sheet uses floating ChatLauncher (no inline Ask AI button)
          // and opens ChatSidebar anchored to that inspected card.
          const firstGlossaryTerm =
            (await page.locator("article h2").first().textContent())?.trim() ?? "";
          await page.locator("article button").first().click();
          const detailDialog = page.locator('[role="dialog"]').first();
          await detailDialog.waitFor({ state: "visible" });
          const sheetInlineAskAi = await detailDialog
            .locator('button:has-text("Ask AI")')
            .count();
          const sheetLauncher = detailDialog.locator(CHAT_LAUNCHER_SELECTOR);
          const sheetLauncherVisible = await sheetLauncher.isVisible();
          if (sheetInlineAskAi !== 0) {
            glossaryFailures.push(
              `Expected no inline Ask AI button inside Glossary detail Sheet, found ${sheetInlineAskAi}`,
            );
          }
          if (!sheetLauncherVisible) {
            glossaryFailures.push(
              "Expected floating ChatLauncher inside Glossary card detail Sheet",
            );
          } else {
            await sheetLauncher.click();
            await detailDialog.waitFor({ state: "hidden" });
            await page.locator(TUTOR_SIDEBAR_SELECTOR).waitFor({ state: "visible" });
            const sheetTutorContext =
              (
                await page.locator('[data-testid="ai-tutor-card-context"]').textContent()
              )?.trim() ?? "";
            if (firstGlossaryTerm && !sheetTutorContext.includes(firstGlossaryTerm)) {
              glossaryFailures.push(
                `Glossary Sheet ChatLauncher did not anchor tutor to "${firstGlossaryTerm}"`,
              );
            }
            await page.keyboard.press("Escape");
            await page.locator(TUTOR_SIDEBAR_SELECTOR).waitFor({ state: "hidden" });
          }

          checks.push({
            id: `glossary-${viewport.name}-${theme.name}`,
            viewport: viewport.name,
            theme: theme.name,
            view: "glossary",
            screenshot: toRepoRelativePath(glossaryShotPath, repoRoot),
            layout: glossaryLayout,
            ...glossaryDiag,
            assertions: {
              cardCount: glossaryCardCount,
              srOnlyHeadingHidden: glossaryHeading.visuallyHidden,
              searchWidthPx: glossarySearchBox?.width ?? 0,
              countPillText: glossaryCountPillText,
              countPillX: glossaryCountPillBox?.x ?? 0,
              selectFilterX: glossaryStateFilterBox?.x ?? 0,
              firstCardWidth: glossaryFirstCardBox?.width ?? 0,
              searchInputFontPx: glossarySearchFontPx,
              launcherVisible: glossaryLauncherVisible,
            },
            failures: glossaryFailures,
            passed: glossaryFailures.length === 0,
          });

          // 3a. Glossary card detail Sheet -> Recall History sidebar for the exact card graded on Review
          currentView = "glossary-recall-history";
          diagnostics.reset();
          const gradedGlossaryCardBtn = reviewCardTerm
            ? page
                .locator("article")
                .filter({ has: page.locator("h2", { hasText: reviewCardTerm }) })
                .first()
                .locator("button")
                .first()
            : page.locator("article button").first();
          await gradedGlossaryCardBtn.click();
          const gradedDetailDialog = page.locator('[role="dialog"]').first();
          await gradedDetailDialog.waitFor({ state: "visible" });

          const glossaryHistoryBtn = page.locator('[data-testid="glossary-recall-history-btn"]');
          await glossaryHistoryBtn.waitFor({ state: "visible" });
          // Wait for attempt count badge to hydrate on the trigger button
          await page
            .locator('[data-testid="glossary-recall-history-btn"]', { hasText: "(" })
            .waitFor({ state: "visible" });
          const glossaryHistoryBtnText = (await glossaryHistoryBtn.textContent())?.trim() ?? "";
          const glossaryHistoryBtnBox = await getBoundingBoxSummary(
            page,
            '[data-testid="glossary-recall-history-btn"]',
          );

          await glossaryHistoryBtn.click();
          const glossaryHistorySidebar = page.locator('[data-testid="recall-history-sidebar"]');
          await glossaryHistorySidebar.waitFor({ state: "visible" });
          await glossaryHistorySidebar
            .locator('[data-testid="recall-history-item"]')
            .first()
            .waitFor({ state: "visible" });
          await waitForFiniteAnimations(page, '[data-testid="recall-history-sidebar"]');

          const glossaryHistoryItemCount = await glossaryHistorySidebar
            .locator('[data-testid="recall-history-item"]')
            .count();
          const glossaryHistoryInputs = await glossaryHistorySidebar
            .locator('[data-testid="recall-history-user-input"]')
            .allTextContents();
          const glossaryHistoryFeedbacks = await glossaryHistorySidebar
            .locator('[data-testid="recall-history-feedback"]')
            .allTextContents();
          const glossaryHistorySummaryVisible = await glossaryHistorySidebar
            .locator('[data-testid="recall-history-summary"]')
            .isVisible();
          const glossaryHistoryLayout = await measureLayoutMetrics(page);
          const glossaryHistoryDiag = diagnostics.snapshot();
          const glossaryHistoryFailures = evaluateBaseFailures(
            glossaryHistoryLayout,
            theme,
            glossaryHistoryDiag,
          );

          if (viewport.isMobile && (!glossaryHistoryBtnBox || glossaryHistoryBtnBox.height < 44)) {
            glossaryHistoryFailures.push(
              `Mobile Glossary Recall History button height < 44px: ${JSON.stringify(glossaryHistoryBtnBox)}`,
            );
          }
          if (!/\([1-9]\d*\)/.test(glossaryHistoryBtnText)) {
            glossaryHistoryFailures.push(
              `Expected positive attempt count badge on Glossary Recall History button, got "${glossaryHistoryBtnText}"`,
            );
          }
          if (glossaryHistoryItemCount < 2) {
            glossaryHistoryFailures.push(
              `Expected >= 2 recall attempts in Glossary Recall History sidebar, found ${glossaryHistoryItemCount}`,
            );
          }
          if (!glossaryHistoryInputs.some((t) => t.includes("unrelated kitchen recipe 1234"))) {
            glossaryHistoryFailures.push(
              "Glossary Recall History sidebar missing learner's incorrect typed input from Review",
            );
          }
          if (!glossaryHistoryInputs.some((t) => t.includes(expectedCorrectSnippet))) {
            glossaryHistoryFailures.push(
              `Glossary Recall History sidebar missing learner's correct explanation snippet ("${expectedCorrectSnippet}")`,
            );
          }
          if (!glossaryHistoryFeedbacks.some((t) => t.trim().length > 10)) {
            glossaryHistoryFailures.push(
              "Glossary Recall History sidebar missing AI grading feedback from Review",
            );
          }
          if (!glossaryHistorySummaryVisible) {
            glossaryHistoryFailures.push(
              "Glossary Recall History sidebar missing strengths/weaknesses summary strip",
            );
          }

          const glossaryHistoryShotPath = join(
            outDir,
            `glossary-recall-history-${viewport.name}-${theme.name}.png`,
          );
          await page.screenshot({ path: glossaryHistoryShotPath });

          // Dismiss Recall History sidebar first (should leave detail Sheet open), then close detail Sheet.
          await page.keyboard.press("Escape");
          await glossaryHistorySidebar.waitFor({ state: "hidden" });
          const detailStillOpenAfterHistoryEsc = await gradedDetailDialog.isVisible();
          if (!detailStillOpenAfterHistoryEsc) {
            glossaryHistoryFailures.push(
              "Closing Recall History sidebar via Escape unexpectedly closed the Glossary detail Sheet underneath",
            );
          } else {
            await page.keyboard.press("Escape");
            await gradedDetailDialog.waitFor({ state: "hidden" });
          }

          checks.push({
            id: `glossary-recall-history-${viewport.name}-${theme.name}`,
            viewport: viewport.name,
            theme: theme.name,
            view: "glossary-recall-history",
            screenshot: toRepoRelativePath(glossaryHistoryShotPath, repoRoot),
            layout: glossaryHistoryLayout,
            ...glossaryHistoryDiag,
            assertions: {
              buttonText: glossaryHistoryBtnText,
              buttonHeight: glossaryHistoryBtnBox?.height ?? 0,
              attemptCount: glossaryHistoryItemCount,
              summaryVisible: glossaryHistorySummaryVisible,
              detailStillOpenAfterEsc: detailStillOpenAfterHistoryEsc,
            },
            failures: glossaryHistoryFailures,
            passed: glossaryHistoryFailures.length === 0,
          });

          // 3b. Concept Graph view (/graph reached from Glossary switch)
          currentView = "graph";
          diagnostics.reset();
          await page.locator('[data-testid="open-concept-graph-btn"]').click();
          await page.locator('[data-testid="graph-page-container"]').waitFor({ state: "visible" });
          await page.locator('[data-testid="concept-graph-canvas"]').waitFor({ state: "visible" });
          await page.locator('[data-testid="graph-node"]').first().waitFor({ state: "visible" });
          await waitForStableFrame(page);

          const graphContainerBox = await getBoundingBoxSummary(
            page,
            '[data-testid="graph-page-container"]',
          );
          const graphHeading = await measureSrOnlyHeading(
            page,
            '[data-testid="graph-page-container"]',
            "Concept Graph",
          );
          const graphSwitchBox = await getBoundingBoxSummary(
            page,
            '[aria-label="Glossary and Concept Graph switch"]',
          );
          const graphBackendBadgeBox = await getBoundingBoxSummary(
            page,
            '[data-testid="embedding-backend-badge"]',
          );
          const graphPageText =
            (await page.locator('[data-testid="graph-page-container"]').textContent()) ?? "";
          const graphNodeCount = await page.locator('[data-testid="graph-node"]').count();
          const graphEdgeCount = await page.locator('[data-testid="graph-edge"]').count();
          const graphBridgeCount = await page
            .locator('[data-testid="graph-edge"][data-cross-domain="true"]')
            .count();
          const graphCanvasBox = await getBoundingBoxSummary(
            page,
            '[data-testid="concept-graph-canvas"]',
          );
          const graphSearchFontPx = await getComputedFontSizePx(page, 'input[type="search"]');
          const graphBackendBadgeText =
            (await page.locator('[data-testid="embedding-backend-badge"]').textContent())?.trim() ??
            "";
          const graphSwitchButtons = await getMinControlHeightPx(
            page,
            '[aria-label="Glossary and Concept Graph switch"] button',
          );
          const graphDomainPills = await getMinControlHeightPx(
            page,
            '[aria-label="Filter concept graph by domain"] button',
          );
          const graphReindexBox = await getBoundingBoxSummary(
            page,
            '[data-testid="reindex-embeddings-btn"]',
          );
          const graphZoomButtons = await getMinControlHeightPx(
            page,
            '[aria-label="Graph zoom controls"] button',
          );
          const idleInspectorCount = await page
            .locator('[data-testid="graph-inspector-panel"]')
            .count();
          const normalFullscreenSidebarCount = await page
            .locator('[data-testid="graph-fullscreen-sidebar"]')
            .count();
          const hasKpiCardText =
            graphPageText.includes("Embedding Engine") ||
            graphPageText.includes("Semantic Links") ||
            graphPageText.includes("Cross-Domain Bridges");
          const hasConceptDirectory = graphPageText.includes("Concept Directory");
          const hasAllFourToolbarButtons =
            (await page.locator('[data-testid="graph-zoom-in-btn"]').isVisible()) &&
            (await page.locator('[data-testid="graph-zoom-out-btn"]').isVisible()) &&
            (await page.locator('[data-testid="graph-fit-view-btn"]').isVisible()) &&
            (await page.locator('[data-testid="graph-fullscreen-btn"]').isVisible());

          // Scroll canvas into view before measuring/double-clicking so mobile never clips near bottom nav.
          await page.locator('[data-testid="concept-graph-canvas"]').scrollIntoViewIfNeeded();
          await waitForStableFrame(page);
          const dblCanvasBox = await getBoundingBoxSummary(
            page,
            '[data-testid="concept-graph-canvas"]',
          );

          // Verify smooth double-click zoom anchored at cursor (including near canvas edge on desktop),
          // then reset via Fit View button.
          const readCamera = async () => {
            const svg = page!.locator('[data-testid="concept-graph-canvas"]');
            const scale = Number.parseFloat((await svg.getAttribute("data-camera-scale")) ?? "0");
            const tx = Number.parseFloat((await svg.getAttribute("data-camera-tx")) ?? "0");
            const ty = Number.parseFloat((await svg.getAttribute("data-camera-ty")) ?? "0");
            return { scale, tx, ty };
          };
          const camBeforeDbl = await readCamera();
          const dblLocalX = dblCanvasBox
            ? viewport.isMobile
              ? Math.round(dblCanvasBox.width * 0.36)
              : 14
            : 120;
          const dblLocalY = dblCanvasBox ? Math.round(dblCanvasBox.height * 0.32) : 140;
          const worldAtCursorX =
            camBeforeDbl.scale > 0 ? (dblLocalX - camBeforeDbl.tx) / camBeforeDbl.scale : 0;
          const worldAtCursorY =
            camBeforeDbl.scale > 0 ? (dblLocalY - camBeforeDbl.ty) / camBeforeDbl.scale : 0;
          if (dblCanvasBox) {
            await page.mouse.dblclick(
              dblCanvasBox.x + dblLocalX,
              dblCanvasBox.y + dblLocalY,
            );
            await page.waitForTimeout(260);
            if (!viewport.isMobile) {
              // Repeated edge double-clicks all the way to 400% max zoom must stay anchored with zero drift.
              await page.mouse.dblclick(
                dblCanvasBox.x + dblLocalX,
                dblCanvasBox.y + dblLocalY,
              );
              await page.waitForTimeout(260);
              await page.mouse.dblclick(
                dblCanvasBox.x + dblLocalX,
                dblCanvasBox.y + dblLocalY,
              );
              await page.waitForTimeout(260);
            }
            await waitForStableFrame(page);
          }
          const camAfterDbl = await readCamera();
          const dblZoomRatio =
            camBeforeDbl.scale > 0 ? camAfterDbl.scale / camBeforeDbl.scale : 0;
          const screenAfterX = worldAtCursorX * camAfterDbl.scale + camAfterDbl.tx;
          const screenAfterY = worldAtCursorY * camAfterDbl.scale + camAfterDbl.ty;
          const dblAnchorDriftPx = Math.hypot(
            screenAfterX - dblLocalX,
            screenAfterY - dblLocalY,
          );

          await page.locator('[data-testid="graph-fit-view-btn"]').click();
          await waitForStableFrame(page);
          const resetZoomReadout =
            (await page.locator('[data-testid="graph-zoom-readout"]').textContent())?.trim() ?? "";

          // Rapid clicks on two distinct nodes must select the second node cleanly without zooming.
          const graphNodes = page.locator('[data-testid="graph-node"]');
          let rapidSecondNodeSelected = true;
          if ((await graphNodes.count()) >= 2) {
            await graphNodes.nth(1).click();
            await graphNodes.first().click();
            await waitForStableFrame(page);
            rapidSecondNodeSelected =
              (await graphNodes.first().getAttribute("aria-pressed")) === "true";
          } else {
            await graphNodes.first().click();
            await waitForStableFrame(page);
          }
          const zoomAfterRapidNodeClicks =
            (await page.locator('[data-testid="graph-zoom-readout"]').textContent())?.trim() ?? "";

          // Verify Escape closing AI Tutor drawer does NOT clear the selected graph node.
          let tutorEscapeKeptSelection = true;
          await page
            .locator('[data-testid="graph-inspector-panel"] button:has-text("Ask AI")')
            .click();
          await page.locator(TUTOR_SIDEBAR_SELECTOR).waitFor({ state: "visible" });
          await page.keyboard.press("Escape");
          await page.locator(TUTOR_SIDEBAR_SELECTOR).waitFor({ state: "hidden" });
          await waitForStableFrame(page);
          tutorEscapeKeptSelection = await page
            .locator('[data-testid="graph-inspector-panel"]')
            .isVisible();

          // Verify double-clicking a neighbor in Focus mode (BOTH desktop and mobile)
          // preserves Focus mode, keeps the original focal node identity, and zooms anchored at cursor.
          const focusFocalTermBefore =
            (
              await page.locator('[data-testid="graph-inspector-panel"] h2').first().textContent()
            )?.trim() ?? "";
          await page.locator('[data-testid="graph-focus-toggle-btn"]').click();
          await page.locator('[data-testid="graph-focus-banner"]').waitFor({ state: "visible" });
          await page.locator('[data-testid="concept-graph-canvas"]').scrollIntoViewIfNeeded();
          await waitForStableFrame(page);
          const focusCanvasBox = await getBoundingBoxSummary(
            page,
            '[data-testid="concept-graph-canvas"]',
          );
          const focusNeighborBox = await page
            .locator('[data-testid="graph-node-circle"]')
            .nth(1)
            .boundingBox();
          const camBeforeFocusDbl = await readCamera();
          const focusLocalX =
            focusCanvasBox && focusNeighborBox
              ? focusNeighborBox.x + focusNeighborBox.width * 0.5 - focusCanvasBox.x
              : 0;
          const focusLocalY =
            focusCanvasBox && focusNeighborBox
              ? focusNeighborBox.y + focusNeighborBox.height * 0.5 - focusCanvasBox.y
              : 0;
          const focusWorldX =
            camBeforeFocusDbl.scale > 0
              ? (focusLocalX - camBeforeFocusDbl.tx) / camBeforeFocusDbl.scale
              : 0;
          const focusWorldY =
            camBeforeFocusDbl.scale > 0
              ? (focusLocalY - camBeforeFocusDbl.ty) / camBeforeFocusDbl.scale
              : 0;
          if (focusNeighborBox) {
            await page.mouse.dblclick(
              focusNeighborBox.x + focusNeighborBox.width * 0.5,
              focusNeighborBox.y + focusNeighborBox.height * 0.5,
            );
            await page.waitForTimeout(260);
            await waitForStableFrame(page);
          }
          const camAfterFocusDbl = await readCamera();
          const focusFocalTermAfter =
            (
              await page.locator('[data-testid="graph-inspector-panel"] h2').first().textContent()
            )?.trim() ?? "";
          const focusDblAnchorDriftPx = Math.hypot(
            focusWorldX * camAfterFocusDbl.scale + camAfterFocusDbl.tx - focusLocalX,
            focusWorldY * camAfterFocusDbl.scale + camAfterFocusDbl.ty - focusLocalY,
          );
          const focusDblClickKeptFocus =
            (await page.locator('[data-testid="graph-focus-banner"]').isVisible()) &&
            (await page.locator('[data-testid="graph-inspector-panel"]').isVisible()) &&
            focusFocalTermBefore.length > 0 &&
            focusFocalTermAfter === focusFocalTermBefore;
          const focusDblClickZoomed =
            camAfterFocusDbl.scale > camBeforeFocusDbl.scale * 1.4 && focusDblAnchorDriftPx <= 4;
          await page.locator('[data-testid="graph-show-all-btn"]').click();
          await waitForStableFrame(page);
          await graphNodes.first().click();
          await waitForStableFrame(page);

          // Scroll back to top before taking the normal view screenshot.
          await page.locator('[data-testid="graph-header-row"]').scrollIntoViewIfNeeded();
          await waitForStableFrame(page);

          const graphClearSelectionBox = await getBoundingBoxSummary(
            page,
            '[data-testid="graph-inspector-panel"] button[aria-label="Clear selection"]',
          );
          const graphNodeHitBox = await getBoundingBoxSummary(
            page,
            '[data-testid="graph-node-hit"]',
          );

          const graphGlossaryNavActive = viewport.isMobile
            ? ((await page
                .locator('nav[aria-label="Mobile navigation"] a[aria-current="page"]')
                .textContent())?.includes("Glossary") ?? false)
            : ((await page
                .locator('header nav[aria-label="Main"] a[aria-current="page"]')
                .textContent())?.includes("Glossary") ?? false);

          const graphInspectorText =
            (await page.locator('[data-testid="graph-inspector-panel"]').textContent())?.trim() ??
            "";
          const graphGeometry = await measureGraphGeometry(page);
          const graphLayout = await measureLayoutMetrics(page);
          const graphDiag = diagnostics.snapshot();
          const graphFailures = evaluateBaseFailures(graphLayout, theme, graphDiag);
          appendGraphGeometryFailures(
            graphFailures,
            graphGeometry,
            `sample-graph-${viewport.name}-${theme.name}`,
          );

          if (
            !glossaryContainerBox ||
            !graphContainerBox ||
            Math.abs(graphContainerBox.width - glossaryContainerBox.width) > 1 ||
            Math.abs(graphContainerBox.x - glossaryContainerBox.x) > 1
          ) {
            graphFailures.push(
              `Concept Graph container width/x did not match Glossary (glossary=${JSON.stringify(glossaryContainerBox)}, graph=${JSON.stringify(graphContainerBox)})`,
            );
          }
          if (
            graphHeading.count !== 1 ||
            graphHeading.text !== "Concept Graph" ||
            !graphHeading.visuallyHidden
          ) {
            graphFailures.push(
              `Expected exactly one sr-only "Concept Graph" h1 without visible headline, got ${JSON.stringify(graphHeading)}`,
            );
          }
          if (!graphContainerBox || !graphSwitchBox || !graphBackendBadgeBox || !graphReindexBox) {
            graphFailures.push(
              `Missing Concept Graph header controls (container=${JSON.stringify(graphContainerBox)}, switch=${JSON.stringify(graphSwitchBox)}, badge=${JSON.stringify(graphBackendBadgeBox)}, reindex=${JSON.stringify(graphReindexBox)})`,
            );
          } else {
            if (
              glossarySwitchBox &&
              (Math.abs(graphSwitchBox.x - glossarySwitchBox.x) > 2 ||
                Math.abs(graphSwitchBox.y - glossarySwitchBox.y) > 2)
            ) {
              graphFailures.push(
                `Concept Graph segmented switch position did not match Glossary header rhythm (glossary=${JSON.stringify(glossarySwitchBox)}, graph=${JSON.stringify(graphSwitchBox)})`,
              );
            }
            const badgeMidY = graphBackendBadgeBox.y + graphBackendBadgeBox.height / 2;
            const reindexMidY = graphReindexBox.y + graphReindexBox.height / 2;
            const reindexRight = graphReindexBox.x + graphReindexBox.width;
            if (!viewport.isMobile) {
              const switchMidY = graphSwitchBox.y + graphSwitchBox.height / 2;
              const badgeRight = graphBackendBadgeBox.x + graphBackendBadgeBox.width;
              const graphContainerInnerRight = graphContainerBox.x + graphContainerBox.width - 24;
              if (
                graphBackendBadgeBox.x <= graphSwitchBox.x + graphSwitchBox.width + 20 ||
                graphReindexBox.x < badgeRight - 1 ||
                graphReindexBox.x - badgeRight > 20 ||
                Math.abs(badgeMidY - switchMidY) > 8 ||
                Math.abs(reindexMidY - switchMidY) > 8 ||
                Math.abs(graphContainerInnerRight - reindexRight) > 16
              ) {
                graphFailures.push(
                  `Desktop Concept Graph embedding badge must sit beside Reindex in the right action cluster on the top header row (switch=${JSON.stringify(graphSwitchBox)}, badge=${JSON.stringify(graphBackendBadgeBox)}, reindex=${JSON.stringify(graphReindexBox)}, containerInnerRight=${graphContainerInnerRight})`,
                );
              }
            } else {
              const switchBottom = graphSwitchBox.y + graphSwitchBox.height;
              if (
                graphBackendBadgeBox.y < switchBottom - 1 ||
                graphReindexBox.y < switchBottom - 1 ||
                graphBackendBadgeBox.x < 0 ||
                reindexRight > viewport.width + 1 ||
                graphReindexBox.x < graphBackendBadgeBox.x + graphBackendBadgeBox.width - 1 ||
                Math.abs(badgeMidY - reindexMidY) > 8
              ) {
                graphFailures.push(
                  `Mobile Concept Graph header controls misaligned or overlapping (switch=${JSON.stringify(graphSwitchBox)}, badge=${JSON.stringify(graphBackendBadgeBox)}, reindex=${JSON.stringify(graphReindexBox)})`,
                );
              }
            }
          }
          if (hasKpiCardText) {
            graphFailures.push(
              "Concept Graph normal view unexpectedly rendered removed KPI MetricCard or Bridges sidebar copy",
            );
          }
          if (hasConceptDirectory) {
            graphFailures.push("Concept Graph unexpectedly rendered removed Concept Directory");
          }
          if (idleInspectorCount !== 0) {
            graphFailures.push(
              `Expected zero idle inspector panel before node selection, found ${idleInspectorCount}`,
            );
          }
          if (normalFullscreenSidebarCount !== 0) {
            graphFailures.push(
              `Expected Cross-Domain Bridges sidebar hidden in normal view, found ${normalFullscreenSidebarCount}`,
            );
          }
          if (
            graphContainerBox &&
            graphCanvasBox &&
            graphCanvasBox.width < graphContainerBox.width - 64
          ) {
            graphFailures.push(
              `Concept Graph canvas did not span full container width (canvas=${graphCanvasBox.width}px, container=${graphContainerBox.width}px)`,
            );
          }
          if (graphZoomButtons.count !== 4 || !hasAllFourToolbarButtons) {
            graphFailures.push(
              `Expected exactly 4 canvas toolbar buttons (zoom in, zoom out, reset/fit, fullscreen), got count=${graphZoomButtons.count}`,
            );
          }
          if (dblZoomRatio < 1.4) {
            graphFailures.push(
              `Double-click did not zoom in smoothly (scale ratio=${dblZoomRatio.toFixed(2)})`,
            );
          }
          if (dblAnchorDriftPx > 4) {
            graphFailures.push(
              `Double-click zoom drifted away from cursor anchor by ${dblAnchorDriftPx.toFixed(1)}px`,
            );
          }
          if (!resetZoomReadout.includes("100%")) {
            graphFailures.push(
              `Reset/Fit button did not restore 100% zoom after double-click (got "${resetZoomReadout}")`,
            );
          }
          if (!zoomAfterRapidNodeClicks.includes("100%") || !rapidSecondNodeSelected) {
            graphFailures.push(
              `Rapid clicks on two distinct nodes failed (zoom="${zoomAfterRapidNodeClicks}", secondSelected=${rapidSecondNodeSelected})`,
            );
          }
          if (!tutorEscapeKeptSelection) {
            graphFailures.push(
              "Pressing Escape to close AI Tutor unexpectedly cleared the selected Concept Graph node",
            );
          }
          if (!focusDblClickKeptFocus || !focusDblClickZoomed) {
            graphFailures.push(
              `Double-clicking neighbor in Focus mode broke focus, identity, or anchor (keptFocus=${focusDblClickKeptFocus}, zoomed=${focusDblClickZoomed}, driftPx=${focusDblAnchorDriftPx.toFixed(1)}, before="${focusFocalTermBefore}", after="${focusFocalTermAfter}")`,
            );
          }
          if (!graphGlossaryNavActive) {
            graphFailures.push("Glossary navigation item must remain active on /graph");
          }
          if (graphNodeCount < 15) {
            graphFailures.push(`Expected >= 15 concept graph nodes, got ${graphNodeCount}`);
          }
          if (graphEdgeCount < 1) {
            graphFailures.push(`Expected >= 1 semantic edge in concept graph, got ${graphEdgeCount}`);
          }
          if (graphBridgeCount < 1) {
            graphFailures.push(
              `Expected >= 1 cross-domain bridge edge in concept graph, got ${graphBridgeCount}`,
            );
          }
          if (!graphCanvasBox || graphCanvasBox.width < 260 || graphCanvasBox.height < 260) {
            graphFailures.push(
              `Invalid concept graph canvas bounding box: ${JSON.stringify(graphCanvasBox)}`,
            );
          }
          if (!graphBackendBadgeText.includes("Local Semantic")) {
            graphFailures.push(
              `Expected Local Semantic embedding badge in Offline Mode, got "${graphBackendBadgeText}"`,
            );
          }
          if (!graphInspectorText.includes("Connected Terms")) {
            graphFailures.push("Concept graph inspector did not display selected node neighborhood");
          }
          if (viewport.isMobile) {
            if (graphSearchFontPx < 16) {
              graphFailures.push(
                `Mobile Concept Graph search input font-size (${graphSearchFontPx}px) must be >= 16px`,
              );
            }
            if (graphSwitchButtons.count < 2 || graphSwitchButtons.minHeight < 44) {
              graphFailures.push(
                `Mobile Concept Graph view switch height < 44px (count=${graphSwitchButtons.count}, minHeight=${graphSwitchButtons.minHeight}px)`,
              );
            }
            if (graphDomainPills.count < 2 || graphDomainPills.minHeight < 44) {
              graphFailures.push(
                `Mobile Concept Graph domain pills height < 44px (count=${graphDomainPills.count}, minHeight=${graphDomainPills.minHeight}px)`,
              );
            }
            if (!graphReindexBox || graphReindexBox.height < 44) {
              graphFailures.push(
                `Mobile Concept Graph Reindex button height < 44px: ${JSON.stringify(graphReindexBox)}`,
              );
            }
            if (
              graphZoomButtons.count !== 4 ||
              graphZoomButtons.minHeight < 44 ||
              graphZoomButtons.anyClippedRight
            ) {
              graphFailures.push(
                `Mobile Concept Graph 4 toolbar buttons invalid (count=${graphZoomButtons.count}, minHeight=${graphZoomButtons.minHeight}px, clipped=${graphZoomButtons.anyClippedRight})`,
              );
            }
            if (
              !graphClearSelectionBox ||
              graphClearSelectionBox.height < 44 ||
              graphClearSelectionBox.width < 44
            ) {
              graphFailures.push(
                `Mobile Concept Graph Clear selection button < 44px: ${JSON.stringify(graphClearSelectionBox)}`,
              );
            }
            if (
              !graphNodeHitBox ||
              graphNodeHitBox.height < 44 ||
              graphNodeHitBox.width < 44
            ) {
              graphFailures.push(
                `Mobile Concept Graph SVG node hit area < 44px: ${JSON.stringify(graphNodeHitBox)}`,
              );
            }
          }

          const graphShotPath = join(outDir, `graph-${viewport.name}-${theme.name}.png`);
          await page.screenshot({ path: graphShotPath });

          // Verify clicking the active Glossary nav link from /graph returns cleanly to /glossary.
          await navigateToRoute(page, viewport, "Glossary");
          await page.locator("article button").first().waitFor({ state: "visible" });
          await waitForStableFrame(page);
          const graphReturnPath = new URL(page.url()).pathname;
          const graphReturnNavActive = viewport.isMobile
            ? ((await page
                .locator('nav[aria-label="Mobile navigation"] a[aria-current="page"]')
                .textContent())?.includes("Glossary") ?? false)
            : ((await page
                .locator('header nav[aria-label="Main"] a[aria-current="page"]')
                .textContent())?.includes("Glossary") ?? false);
          const glossaryReturnNavOk = graphReturnPath === "/glossary" && graphReturnNavActive;
          if (!glossaryReturnNavOk) {
            graphFailures.push(
              `Clicking active Glossary nav item from /graph did not return to /glossary (path="${graphReturnPath}", active=${graphReturnNavActive})`,
            );
          }

          // Re-enter Concept Graph, select a node, and verify "Study Domain" enters Review with ONLY a dismissible domain chip.
          await page
            .locator('[aria-label="Glossary and Concept Graph switch"] button', {
              hasText: "Concept Graph",
            })
            .click();
          await page.locator('[data-testid="graph-node"]').first().waitFor({ state: "visible" });
          await page.locator('[data-testid="graph-node"]').first().click();
          await waitForStableFrame(page);

          const graphStudyBtn = page
            .locator('[data-testid="graph-inspector-panel"] button:has-text("Study Domain")')
            .first();
          let graphStudyChipVerified = false;
          if ((await graphStudyBtn.count()) === 0) {
            graphFailures.push('Graph inspector missing "Study Domain" action button');
          } else {
            await graphStudyBtn.click();
            const graphDomainChip = page.locator('[data-testid="review-active-domain-chip"]');
            await graphDomainChip.waitFor({ state: "visible" });
            await page.locator('[data-testid="review-flashcard"]').waitFor({ state: "visible" });
            await waitForStableFrame(page);
            const chipText = (await graphDomainChip.textContent())?.trim() ?? "";
            const filteredBarCount = await page.locator('[data-testid="domain-filter-bar"]').count();
            const filteredProgress =
              (await page.locator('[data-testid="review-progress-label"]').textContent())?.trim() ??
              "";
            const filteredTotal = Number(filteredProgress.split("/")[1]?.trim() ?? "0");
            if (!chipText) {
              graphFailures.push("Review domain chip from Graph had empty domain name");
            }
            if (filteredBarCount !== 0) {
              graphFailures.push(
                `Review entered from Graph unexpectedly rendered DomainFilterBar (${filteredBarCount})`,
              );
            }
            if (!Number.isFinite(filteredTotal) || filteredTotal <= 0 || filteredTotal >= 14) {
              graphFailures.push(
                `Review entered from Graph did not filter queue (progress remained "${filteredProgress}")`,
              );
            }
            await graphDomainChip.click();
            await graphDomainChip.waitFor({ state: "hidden" });
            await page.waitForFunction(
              (minTotal: number) => {
                const text =
                  document
                    .querySelector('[data-testid="review-progress-label"]')
                    ?.textContent?.trim() ?? "";
                const match = text.match(/^0\s*\/\s*(\d+)$/);
                return Boolean(match && Number(match[1]) > minTotal);
              },
              filteredTotal,
            );
            graphStudyChipVerified = true;
          }

          checks.push({
            id: `graph-${viewport.name}-${theme.name}`,
            viewport: viewport.name,
            theme: theme.name,
            view: "graph",
            screenshot: toRepoRelativePath(graphShotPath, repoRoot),
            layout: graphLayout,
            ...graphDiag,
            assertions: {
              widthMatchesGlossary: Boolean(
                glossaryContainerBox &&
                  graphContainerBox &&
                  Math.abs(graphContainerBox.width - glossaryContainerBox.width) <= 1,
              ),
              srOnlyHeadingHidden: graphHeading.visuallyHidden,
              zeroKpiCards: !hasKpiCardText,
              zeroConceptDirectory: !hasConceptDirectory,
              toolbarButtonCount: graphZoomButtons.count,
              dblClickZoomRatio: Math.round(dblZoomRatio * 100) / 100,
              dblClickAnchorDriftPx: Math.round(dblAnchorDriftPx * 10) / 10,
              glossaryNavHighlighted: graphGlossaryNavActive,
              glossaryReturnNavOk,
              nodeCount: graphNodeCount,
              edgeCount: graphEdgeCount,
              crossDomainBridgeCount: graphBridgeCount,
              canvasWidth: graphCanvasBox?.width ?? 0,
              canvasHeight: graphCanvasBox?.height ?? 0,
              searchInputFontPx: graphSearchFontPx,
              backendBadge: graphBackendBadgeText,
              minNodeClearancePx: graphGeometry.minNodeClearancePx,
              visibleLabelCount: graphGeometry.visibleLabelCount,
              overlappingNodes: graphGeometry.overlappingNodePairs.length,
              overlappingLabels: graphGeometry.overlappingLabelPairs.length,
              dimmedLabeledNodes: graphGeometry.dimmedLabeledNodeIds.length,
              graphStudyChipVerified,
            },
            failures: graphFailures,
            passed: graphFailures.length === 0,
          });

          // 3c. Concept Graph Fullscreen Mode + Cross-Domain Bridges Right Sidebar
          currentView = "graph-fullscreen";
          diagnostics.reset();
          // Return to /graph after the Study Domain review-chip check above so fullscreen opens
          // cleanly with no selection straight onto the Cross-Domain Bridges sidebar.
          await navigateToRoute(page, viewport, "Glossary");
          await page.locator('[data-testid="open-concept-graph-btn"]').click();
          await page.locator('[data-testid="concept-graph-canvas"]').waitFor({ state: "visible" });
          await page.locator('[data-testid="graph-node"]').first().waitFor({ state: "visible" });
          await waitForStableFrame(page);

          await page.locator('[data-testid="graph-fullscreen-btn"]').click();
          await page
            .locator('[data-testid="graph-fullscreen-overlay"]')
            .waitFor({ state: "visible" });
          await page
            .locator('[data-testid="graph-fullscreen-sidebar"]')
            .waitFor({ state: "visible" });
          await waitForStableFrame(page);

          const fsOverlayBox = await getBoundingBoxSummary(
            page,
            '[data-testid="graph-fullscreen-overlay"]',
          );
          const fsCanvasBox = await getBoundingBoxSummary(
            page,
            '[data-testid="concept-graph-canvas"]',
          );
          const fsSidebarBox = await getBoundingBoxSummary(
            page,
            '[data-testid="graph-fullscreen-sidebar"]',
          );
          const fsSidebarText =
            (
              await page.locator('[data-testid="graph-fullscreen-sidebar"]').textContent()
            )?.trim() ?? "";
          const fsSheetStateIdle =
            (await page
              .locator('[data-testid="graph-fullscreen-sidebar"]')
              .getAttribute("data-mobile-sheet-state")) ?? "";
          const fsGeometry = await measureGraphGeometry(page);
          const fsLayout = await measureLayoutMetrics(page);
          const fsDiag = diagnostics.snapshot();
          const fsFailures = evaluateBaseFailures(fsLayout, theme, fsDiag);
          appendGraphGeometryFailures(
            fsFailures,
            fsGeometry,
            `graph-fullscreen-${viewport.name}-${theme.name}`,
          );

          const coversFullViewport =
            fsOverlayBox?.x === 0 &&
            fsOverlayBox.y === 0 &&
            fsOverlayBox.width === viewport.width &&
            fsOverlayBox.height === viewport.height;
          if (!coversFullViewport) {
            fsFailures.push(
              `Fullscreen overlay did not cover full viewport (${viewport.width}x${viewport.height}): ${JSON.stringify(fsOverlayBox)}`,
            );
          }
          if (!fsSidebarText.includes("Cross-Domain Bridges")) {
            fsFailures.push("Fullscreen sidebar did not display Cross-Domain Bridges heading");
          }
          if (viewport.isMobile) {
            if (fsSheetStateIdle !== "collapsed") {
              fsFailures.push(
                `Expected mobile fullscreen drawer to start collapsed so graph gets full height, got "${fsSheetStateIdle}"`,
              );
            }
            if (!fsCanvasBox || fsCanvasBox.height < Math.round(viewport.height * 0.65)) {
              fsFailures.push(
                `Mobile fullscreen canvas height too small (${fsCanvasBox?.height ?? 0}px < ${Math.round(viewport.height * 0.65)}px)`,
              );
            }
            const drawerToggleBox = await getBoundingBoxSummary(
              page,
              '[data-testid="graph-fullscreen-drawer-toggle"]',
            );
            if (!drawerToggleBox || drawerToggleBox.height < 44) {
              fsFailures.push(
                `Mobile fullscreen drawer toggle height < 44px: ${JSON.stringify(drawerToggleBox)}`,
              );
            }
          } else if (
            fsCanvasBox &&
            fsSidebarBox &&
            fsSidebarBox.x < fsCanvasBox.x + fsCanvasBox.width - 2
          ) {
            fsFailures.push(
              `Desktop fullscreen sidebar was not positioned to the right of canvas (canvas=${JSON.stringify(fsCanvasBox)}, sidebar=${JSON.stringify(fsSidebarBox)})`,
            );
          }

          const fsShotPath = join(
            outDir,
            `graph-fullscreen-${viewport.name}-${theme.name}.png`,
          );
          await page.screenshot({ path: fsShotPath });

          // Keyboard focus containment: Shift+Tab from initial Exit button must stay inside fullscreen Dialog.
          await page.keyboard.press("Shift+Tab");
          const focusInsideFullscreenAfterShiftTab = await page.evaluate(() => {
            const overlay = document.querySelector('[data-testid="graph-fullscreen-overlay"]');
            return Boolean(overlay && document.activeElement && overlay.contains(document.activeElement));
          });
          if (!focusInsideFullscreenAfterShiftTab) {
            fsFailures.push(
              "Shift+Tab inside fullscreen Dialog escaped to obscured background controls",
            );
          }

          // On mobile fullscreen, expand the collapsible Bridges bottom sheet before inspecting bridge rows.
          if (viewport.isMobile) {
            const fsExitBox = await getBoundingBoxSummary(
              page,
              '[data-testid="graph-fullscreen-exit-btn"]',
            );
            if (!fsExitBox || fsExitBox.height < 44) {
              fsFailures.push(
                `Mobile fullscreen Exit button height < 44px: ${JSON.stringify(fsExitBox)}`,
              );
            }
            await page.locator('[data-testid="graph-fullscreen-drawer-toggle"]').click();
            await page
              .locator('[data-testid="graph-bridge-item"]')
              .first()
              .waitFor({ state: "visible" });
            await waitForStableFrame(page);
            const fsBridgeBtns = await getMinControlHeightPx(
              page,
              '[data-testid="graph-bridge-term-btn"]',
            );
            if (fsBridgeBtns.count < 2 || fsBridgeBtns.minHeight < 44) {
              fsFailures.push(
                `Mobile fullscreen bridge term buttons height < 44px (minHeight=${fsBridgeBtns.minHeight}px)`,
              );
            }
          }

          const fsBridgeItemCount = await page
            .locator('[data-testid="graph-bridge-item"]')
            .count();
          if (fsBridgeItemCount < 1) {
            fsFailures.push(
              `Expected >= 1 clickable bridge item in fullscreen sidebar, got ${fsBridgeItemCount}`,
            );
          }

          // Clicking a bridged term selects it cleanly in the fullscreen Pelen Tabs inspector,
          // and ArrowRight keyboard navigation switches to the Bridges tabpanel cleanly.
          await page.locator('[data-testid="graph-bridge-term-btn"]').first().click();
          await page
            .locator('[data-testid="graph-inspector-panel"]')
            .waitFor({ state: "visible" });
          await waitForStableFrame(page);
          const fsInspectorVisible = await page
            .locator('[data-testid="graph-inspector-panel"]')
            .isVisible();
          if (!fsInspectorVisible) {
            fsFailures.push(
              "Clicking a bridged term in fullscreen sidebar did not open Selected Concept panel",
            );
          }
          if (viewport.isMobile) {
            const fsTabs = await getMinControlHeightPx(
              page,
              '[aria-label="Fullscreen sidebar view"] [role="tab"]',
            );
            if (fsTabs.count !== 2 || fsTabs.minHeight < 44) {
              fsFailures.push(
                `Mobile fullscreen sidebar tabs height < 44px (count=${fsTabs.count}, minHeight=${fsTabs.minHeight}px)`,
              );
            }
            const mobileActionButtonsInView = await page.evaluate(() => {
              const panel = document.querySelector('[data-testid="graph-inspector-panel"]');
              if (!panel) return false;
              const labels = ["Focus", "Inspect Card", "Study Domain", "Ask AI"];
              const buttons = Array.from(panel.querySelectorAll<HTMLButtonElement>("button"));
              return labels.every((label) => {
                const btn = buttons.find((b) => (b.textContent ?? "").includes(label));
                if (!btn) return false;
                const r = btn.getBoundingClientRect();
                return r.top >= 0 && r.bottom <= window.innerHeight + 1;
              });
            });
            if (!mobileActionButtonsInView) {
              fsFailures.push(
                "Mobile fullscreen Selected Concept quick-action buttons were clipped outside the viewport",
              );
            }
          }
          await page.locator('[data-testid="fullscreen-tab-selected"]').focus();
          await page.keyboard.press("ArrowRight");
          await page
            .locator('[data-testid="graph-bridges-sidebar"]')
            .waitFor({ state: "visible" });
          const bridgesTabSelectedAfterArrow = await page
            .locator('[data-testid="fullscreen-tab-bridges"]')
            .getAttribute("aria-selected");
          if (bridgesTabSelectedAfterArrow !== "true") {
            fsFailures.push(
              `ArrowRight on fullscreen sidebar Tabs did not select Bridges tab (aria-selected="${bridgesTabSelectedAfterArrow}")`,
            );
          }

          // Escape cleanly exits fullscreen Dialog AND restores focus to the fullscreen trigger button.
          await page.keyboard.press("Escape");
          await page
            .locator('[data-testid="graph-fullscreen-overlay"]')
            .waitFor({ state: "hidden" });
          await waitForStableFrame(page);
          const focusRestoredToFullscreenBtn = await page.evaluate(() => {
            const active = document.activeElement;
            return active?.getAttribute("data-testid") === "graph-fullscreen-btn";
          });
          if (!focusRestoredToFullscreenBtn) {
            fsFailures.push(
              "Exiting fullscreen via Escape did not restore keyboard focus to graph-fullscreen-btn",
            );
          }

          checks.push({
            id: `graph-fullscreen-${viewport.name}-${theme.name}`,
            viewport: viewport.name,
            theme: theme.name,
            view: "graph-fullscreen",
            screenshot: toRepoRelativePath(fsShotPath, repoRoot),
            layout: fsLayout,
            ...fsDiag,
            assertions: {
              coversFullViewport: Boolean(coversFullViewport),
              bridgeItemCount: fsBridgeItemCount,
              focusInsideFullscreenAfterShiftTab,
              bridgesTabSelectedAfterArrow: bridgesTabSelectedAfterArrow === "true",
              focusRestoredToFullscreenBtn,
              overlappingNodes: fsGeometry.overlappingNodePairs.length,
              overlappingLabels: fsGeometry.overlappingLabelPairs.length,
              dimmedLabeledNodes: fsGeometry.dimmedLabeledNodeIds.length,
            },
            failures: fsFailures,
            passed: fsFailures.length === 0,
          });

          // 4. Dedicated Full-Page Chat view (/chat) + ChatLauncher hidden
          currentView = "chat";
          diagnostics.reset();
          await navigateToRoute(page, viewport, "Chat");
          await page.locator('[data-testid="chat-page-view"]').waitFor({ state: "visible" });
          const chatInputSelector = ".voka-chat-panel textarea";
          const chatSendSelector = '.voka-chat-panel button[aria-label="Send message"]';
          const chatSuggestionsSelector = '.voka-chat-panel ul[aria-label="Suggestions"] button';
          await page.locator(chatInputSelector).waitFor({ state: "visible" });
          await waitForFiniteAnimations(
            page,
            viewport.isMobile ? 'nav[aria-label="Mobile navigation"]' : "header",
          );
          await waitForStableFrame(page);

          const chatNavActive = viewport.isMobile
            ? ((await page
                .locator('nav[aria-label="Mobile navigation"] a[aria-current="page"]')
                .textContent())?.includes("Chat") ?? false)
            : ((await page
                .locator('header nav[aria-label="Main"] a[aria-current="page"]')
                .textContent())?.includes("Chat") ?? false);

          const chatPageBox = await getBoundingBoxSummary(page, '[data-testid="chat-page-view"]');
          const chatHeaderBox = await getBoundingBoxSummary(page, "header");
          const chatBottomNavBox = viewport.isMobile
            ? await getBoundingBoxSummary(page, 'nav[aria-label="Mobile navigation"]')
            : null;
          const expectedChatTop = chatHeaderBox ? chatHeaderBox.y + chatHeaderBox.height : -1;
          const expectedChatBottom = viewport.isMobile
            ? (chatBottomNavBox?.y ?? -1)
            : viewport.height;
          const expectedChatHeight =
            expectedChatTop >= 0 && expectedChatBottom >= 0
              ? expectedChatBottom - expectedChatTop
              : -1;
          const chatFillsViewport =
            Boolean(chatPageBox) &&
            Boolean(chatHeaderBox) &&
            (!viewport.isMobile || Boolean(chatBottomNavBox)) &&
            Math.abs((chatPageBox?.y ?? -999) - expectedChatTop) <= 2 &&
            Math.abs(
              (chatPageBox ? chatPageBox.y + chatPageBox.height : -999) - expectedChatBottom,
            ) <= 2 &&
            Math.abs((chatPageBox?.height ?? 0) - expectedChatHeight) <= 2;

          const launcherHiddenOnChat =
            (await page.locator(CHAT_LAUNCHER_SELECTOR).count()) === 0;
          const chatComposerFontPx = await getComputedFontSizePx(page, chatInputSelector);
          const chatSendBox = await getBoundingBoxSummary(page, chatSendSelector);
          const chatVoiceMicSelector = '.voka-chat-composer button[aria-label="Start voice input"]';
          const chatVoiceMicBox = await getBoundingBoxSummary(page, chatVoiceMicSelector);
          const chatSuggestions = await getMinControlHeightPx(page, chatSuggestionsSelector);
          const desktopSessionsVisible = !viewport.isMobile
            ? await page.locator('aside[aria-label="Recent chats"]').isVisible()
            : false;
          const mobileActionsVisible = await page
            .locator('[data-testid="chat-mobile-actions"]')
            .isVisible();
          const mobileChatsBtnBox = viewport.isMobile
            ? await getBoundingBoxSummary(page, 'button[aria-label="Open recent chats"]')
            : null;
          const mobileNewChatBtnBox = viewport.isMobile
            ? await getBoundingBoxSummary(
                page,
                '[data-testid="chat-mobile-actions"] button[aria-label="New chat"]',
              )
            : null;

          const chatHeaderAudit = await page.evaluate(() => {
            const view = document.querySelector<HTMLElement>('[data-testid="chat-page-view"]');
            const panel = view?.querySelector<HTMLElement>(".voka-chat-panel");
            const mobileActions = view?.querySelector<HTMLElement>(
              '[data-testid="chat-mobile-actions"]',
            );
            const h1Headings = Array.from(view?.querySelectorAll("h1") ?? []).map((el) =>
              (el.textContent ?? "").trim(),
            );
            const panelChildrenBeforeLog: Array<{
              tag: string;
              borderBottomPx: number;
              text: string;
            }> = [];
            if (panel) {
              for (const child of Array.from(panel.children)) {
                if (child.getAttribute("role") === "log" || child.querySelector('[role="log"]')) {
                  break;
                }
                const borderBottomPx =
                  Number.parseFloat(window.getComputedStyle(child).borderBottomWidth) || 0;
                panelChildrenBeforeLog.push({
                  tag: child.tagName,
                  borderBottomPx,
                  text: (child.textContent ?? "").trim(),
                });
              }
            }
            const mobileActionsBorderBottomPx = mobileActions
              ? Number.parseFloat(window.getComputedStyle(mobileActions).borderBottomWidth) || 0
              : 0;
            return {
              h1Headings,
              panelChildrenBeforeLog,
              mobileActionsBorderBottomPx,
            };
          });

          const chatLayout = await measureLayoutMetrics(page);
          const chatDiag = diagnostics.snapshot();
          const chatFailures = evaluateBaseFailures(chatLayout, theme, chatDiag);

          if (!chatNavActive) {
            chatFailures.push("Chat navigation tab did not reflect active state on /chat");
          }
          if (!chatFillsViewport) {
            chatFailures.push(
              `/chat view did not fill viewport cleanly between header and bottom nav (box=${JSON.stringify(chatPageBox)}, expectedTop=${expectedChatTop}px, expectedBottom=${expectedChatBottom}px, expectedHeight=${expectedChatHeight}px)`,
            );
          }
          if (!launcherHiddenOnChat) {
            chatFailures.push("Floating ChatLauncher must be hidden on /chat route");
          }
          if (chatHeaderAudit.h1Headings.length > 0) {
            chatFailures.push(
              `Expected zero inner h1 headers inside /chat, found: ${JSON.stringify(chatHeaderAudit.h1Headings)}`,
            );
          }
          if (chatHeaderAudit.panelChildrenBeforeLog.length > 0) {
            chatFailures.push(
              `Expected zero inner header/divider elements before ChatThread on /chat, found: ${JSON.stringify(chatHeaderAudit.panelChildrenBeforeLog)}`,
            );
          }
          if (chatHeaderAudit.mobileActionsBorderBottomPx > 0) {
            chatFailures.push(
              `Expected zero horizontal divider on mobile chat actions strip, got borderBottom=${chatHeaderAudit.mobileActionsBorderBottomPx}px`,
            );
          }

          let desktopInitialWidth = 0;
          let desktopDraggedWidth = 0;
          let desktopReloadedWidth = 0;
          let desktopResetWidth = 0;
          let desktopCollapsedWidth = 0;
          let desktopExpandedWidth = 0;
          let desktopKeyboardResizedOk = false;

          if (!chatVoiceMicBox || chatVoiceMicBox.width <= 0 || chatVoiceMicBox.height <= 0) {
            chatFailures.push("Chat composer voice microphone button was not rendered");
          }

          if (viewport.isMobile) {
            if (!mobileActionsVisible) {
              chatFailures.push("Mobile /chat compact action triggers must be visible");
            }
            if (chatComposerFontPx < 16) {
              chatFailures.push(
                `Mobile /chat composer font-size (${chatComposerFontPx}px) must be >= 16px`,
              );
            }
            if (!chatSendBox || chatSendBox.height < 44 || chatSendBox.width < 44) {
              chatFailures.push(
                `Mobile /chat send button touch target < 44px: ${JSON.stringify(chatSendBox)}`,
              );
            }
            if (!chatVoiceMicBox || chatVoiceMicBox.height < 44 || chatVoiceMicBox.width < 44) {
              chatFailures.push(
                `Mobile /chat voice mic button touch target < 44px: ${JSON.stringify(chatVoiceMicBox)}`,
              );
            }
            if (chatSuggestions.count < 1 || chatSuggestions.minHeight < 44) {
              chatFailures.push(
                `Mobile /chat starter prompts height < 44px (count=${chatSuggestions.count}, minHeight=${chatSuggestions.minHeight}px)`,
              );
            }
            if (!mobileChatsBtnBox || mobileChatsBtnBox.height < 44 || mobileChatsBtnBox.width < 44) {
              chatFailures.push(
                `Mobile /chat recent chats trigger < 44px: ${JSON.stringify(mobileChatsBtnBox)}`,
              );
            }
            if (
              !mobileNewChatBtnBox ||
              mobileNewChatBtnBox.height < 44 ||
              mobileNewChatBtnBox.width < 44
            ) {
              chatFailures.push(
                `Mobile /chat new chat trigger < 44px: ${JSON.stringify(mobileNewChatBtnBox)}`,
              );
            }
          } else {
            if (!desktopSessionsVisible) {
              chatFailures.push("Desktop /chat ChatSessionList rail was not visible");
            }
            if (mobileActionsVisible) {
              chatFailures.push("Mobile /chat action triggers must stay hidden on desktop");
            }
          }

          const chatShotPath = join(outDir, `chat-${viewport.name}-${theme.name}.png`);
          await page.screenshot({ path: chatShotPath });

          if (viewport.isMobile) {
            // Verify mobile Recent chats Sheet header clears ChatSessionList's New chat button.
            await page.locator('button[aria-label="Open recent chats"]').click();
            const sessionsDialog = page.locator('[role="dialog"]').first();
            await sessionsDialog.waitFor({ state: "visible" });
            await waitForFiniteAnimations(page, '[role="dialog"]');
            const newChatBtn = sessionsDialog.locator('button[aria-label="New chat"]').first();
            await newChatBtn.waitFor({ state: "visible" });
            const newChatHitOk = await newChatBtn.evaluate((el) => {
              const rect = el.getBoundingClientRect();
              const hit = document.elementFromPoint(
                rect.left + rect.width / 2,
                rect.top + rect.height / 2,
              );
              return Boolean(hit && (hit === el || el.contains(hit)));
            });
            if (!newChatHitOk) {
              chatFailures.push(
                "Mobile Recent chats Sheet close button overlaps ChatSessionList New chat button",
              );
            }
            await page.keyboard.press("Escape");
            await sessionsDialog.waitFor({ state: "hidden" });
            await waitForStableFrame(page);
          } else {
            const sidebarLocator = page.locator('aside[aria-label="Recent chats"]');
            const handleLocator = page.locator('[data-testid="chat-sidebar-resize-handle"]');
            await handleLocator.waitFor({ state: "visible" });

            const handleMeta = await handleLocator.evaluate((el) => ({
              role: el.getAttribute("role"),
              orientation: el.getAttribute("aria-orientation"),
              min: Number(el.getAttribute("aria-valuemin")),
              max: Number(el.getAttribute("aria-valuemax")),
              now: Number(el.getAttribute("aria-valuenow")),
              cursor: window.getComputedStyle(el).cursor,
            }));
            const initialSidebarBox = await sidebarLocator.boundingBox();
            desktopInitialWidth = Math.round(initialSidebarBox?.width ?? 0);

            if (
              handleMeta.role !== "separator" ||
              handleMeta.orientation !== "vertical" ||
              handleMeta.min !== 200 ||
              handleMeta.max !== 460 ||
              handleMeta.now !== desktopInitialWidth ||
              handleMeta.cursor !== "col-resize"
            ) {
              chatFailures.push(
                `Invalid desktop sidebar resize handle attributes/cursor: ${JSON.stringify(handleMeta)} (initialWidth=${desktopInitialWidth})`,
              );
            }

            // Drag handle +110px to the right and verify active drag state, focus transfer, width + localStorage + zero overflow
            const handleBox = await handleLocator.boundingBox();
            if (!handleBox) {
              chatFailures.push("Desktop sidebar resize handle had no bounding box");
            } else {
              const startX = handleBox.x + handleBox.width / 2;
              const startY = handleBox.y + handleBox.height / 2;
              await page.locator(chatInputSelector).focus();
              await page.mouse.move(startX, startY);
              await page.mouse.down();
              await page.mouse.move(startX + 110, startY, { steps: 8 });
              const midDragState = await page.evaluate(() => ({
                resizingAttr: document.documentElement.dataset.vokaSidebarResizing ?? null,
                handleFocused:
                  document.activeElement?.getAttribute("data-testid") ===
                  "chat-sidebar-resize-handle",
              }));
              await page.mouse.up();
              await waitForStableFrame(page);

              if (midDragState.resizingAttr !== "true") {
                chatFailures.push(
                  `Expected data-voka-sidebar-resizing="true" during active drag, got "${midDragState.resizingAttr}"`,
                );
              }
              if (!midDragState.handleFocused) {
                chatFailures.push(
                  "Clicking desktop sidebar resize handle did not focus the separator for keyboard resizing",
                );
              }

              desktopDraggedWidth = Math.round(
                (await sidebarLocator.boundingBox())?.width ?? 0,
              );
              const expectedDraggedWidth = Math.min(460, desktopInitialWidth + 110);
              const draggedAriaNow = Number(await handleLocator.getAttribute("aria-valuenow"));
              const persistedRaw = await page.evaluate(() =>
                window.localStorage.getItem("voka-chat-sidebar-width"),
              );
              const resizingAttrCleared = await page.evaluate(
                () => document.documentElement.dataset.vokaSidebarResizing === undefined,
              );
              const resizedLayout = await measureLayoutMetrics(page);
              if (Math.abs(desktopDraggedWidth - expectedDraggedWidth) > 4) {
                chatFailures.push(
                  `Desktop sidebar drag width mismatch: expected ~${expectedDraggedWidth}px, got ${desktopDraggedWidth}px`,
                );
              }
              if (draggedAriaNow !== desktopDraggedWidth) {
                chatFailures.push(
                  `Desktop sidebar aria-valuenow (${draggedAriaNow}) did not match dragged width (${desktopDraggedWidth})`,
                );
              }
              if (Number(persistedRaw) !== desktopDraggedWidth) {
                chatFailures.push(
                  `Desktop sidebar width was not persisted to localStorage (got "${persistedRaw}", expected "${desktopDraggedWidth}")`,
                );
              }
              if (!resizingAttrCleared) {
                chatFailures.push(
                  "data-voka-sidebar-resizing attribute remained set after pointerup",
                );
              }
              if (resizedLayout.scrollWidth > resizedLayout.innerWidth) {
                chatFailures.push(
                  `Horizontal overflow after desktop sidebar resize: scrollWidth=${resizedLayout.scrollWidth} innerWidth=${resizedLayout.innerWidth}`,
                );
              }

              if (theme.name === "dark") {
                const resizedShotPath = join(outDir, `chat-desktop-resized-${theme.name}.png`);
                await page.screenshot({ path: resizedShotPath });
                checks.push({
                  id: `chat-desktop-resized-${theme.name}`,
                  viewport: viewport.name,
                  theme: theme.name,
                  view: "chat",
                  screenshot: toRepoRelativePath(resizedShotPath, repoRoot),
                  layout: resizedLayout,
                  ...diagnostics.snapshot(),
                  assertions: {
                    desktopDraggedWidth,
                    persistedWidth: Number(persistedRaw),
                  },
                  failures:
                    resizedLayout.scrollWidth > resizedLayout.innerWidth
                      ? [
                          `Horizontal overflow in resized desktop chat: scrollWidth=${resizedLayout.scrollWidth}`,
                        ]
                      : [],
                  passed: resizedLayout.scrollWidth <= resizedLayout.innerWidth,
                });
              }

              // Reload /chat and verify persisted width survives full reload
              await page.reload({ waitUntil: "networkidle" });
              await page.locator('[data-testid="chat-page-view"]').waitFor({ state: "visible" });
              await waitForStableFrame(page);
              desktopReloadedWidth = Math.round(
                (await sidebarLocator.boundingBox())?.width ?? 0,
              );
              if (Math.abs(desktopReloadedWidth - desktopDraggedWidth) > 4) {
                chatFailures.push(
                  `Desktop sidebar width did not persist across reload: before=${desktopDraggedWidth}px after=${desktopReloadedWidth}px`,
                );
              }

              // Verify collapse/expand while at custom non-default width preserves that custom width
              await sidebarLocator.locator('button[aria-label="Collapse sessions"]').click();
              await waitForStableFrame(page);
              desktopCollapsedWidth = Math.round(
                (await sidebarLocator.boundingBox())?.width ?? 0,
              );
              const handleHiddenCollapsed = (await handleLocator.count()) === 0;
              const expandBtnVisible = await sidebarLocator
                .locator('button[aria-label="Expand sessions"]')
                .isVisible();
              const collapsedLayout = await measureLayoutMetrics(page);
              if (desktopCollapsedWidth > 56 || !handleHiddenCollapsed || !expandBtnVisible) {
                chatFailures.push(
                  `Collapsed desktop sidebar state invalid: width=${desktopCollapsedWidth}px handleHidden=${handleHiddenCollapsed} expandBtnVisible=${expandBtnVisible}`,
                );
              }
              if (collapsedLayout.scrollWidth > collapsedLayout.innerWidth) {
                chatFailures.push(
                  `Horizontal overflow with collapsed desktop sidebar: scrollWidth=${collapsedLayout.scrollWidth}`,
                );
              }

              if (theme.name === "dark") {
                const collapsedShotPath = join(
                  outDir,
                  `chat-desktop-collapsed-${theme.name}.png`,
                );
                await page.screenshot({ path: collapsedShotPath });
                checks.push({
                  id: `chat-desktop-collapsed-${theme.name}`,
                  viewport: viewport.name,
                  theme: theme.name,
                  view: "chat",
                  screenshot: toRepoRelativePath(collapsedShotPath, repoRoot),
                  layout: collapsedLayout,
                  ...diagnostics.snapshot(),
                  assertions: {
                    desktopCollapsedWidth,
                    handleHiddenCollapsed,
                    expandBtnVisible,
                  },
                  failures:
                    collapsedLayout.scrollWidth > collapsedLayout.innerWidth
                      ? [
                          `Horizontal overflow in collapsed desktop chat: scrollWidth=${collapsedLayout.scrollWidth}`,
                        ]
                      : [],
                  passed: collapsedLayout.scrollWidth <= collapsedLayout.innerWidth,
                });
              }

              await sidebarLocator.locator('button[aria-label="Expand sessions"]').click();
              await handleLocator.waitFor({ state: "visible" });
              await waitForStableFrame(page);
              desktopExpandedWidth = Math.round(
                (await sidebarLocator.boundingBox())?.width ?? 0,
              );
              if (Math.abs(desktopExpandedWidth - desktopReloadedWidth) > 4) {
                chatFailures.push(
                  `Re-expanded desktop sidebar did not restore custom width: expected ~${desktopReloadedWidth}px, got ${desktopExpandedWidth}px`,
                );
              }

              // Verify keyboard resizing (ArrowLeft / Shift+ArrowRight / Home / End + modifier ignore) & persistence
              await handleLocator.focus();
              await page.keyboard.press("ArrowLeft");
              await waitForStableFrame(page);
              const afterArrowLeft = Math.round(
                (await sidebarLocator.boundingBox())?.width ?? 0,
              );
              await page.keyboard.press("Alt+ArrowLeft");
              await waitForStableFrame(page);
              const afterAltArrowLeft = Math.round(
                (await sidebarLocator.boundingBox())?.width ?? 0,
              );
              await page.keyboard.press("Shift+ArrowRight");
              await waitForStableFrame(page);
              const afterShiftArrowRight = Math.round(
                (await sidebarLocator.boundingBox())?.width ?? 0,
              );
              await page.keyboard.press("Home");
              await waitForStableFrame(page);
              const afterHome = Math.round((await sidebarLocator.boundingBox())?.width ?? 0);
              const storedAfterHome = await page.evaluate(() =>
                window.localStorage.getItem("voka-chat-sidebar-width"),
              );

              // Verify bulk-delete confirmation text stays completely unclipped at 200px minimum width
              if (theme.name === "dark") {
                await page.locator(chatInputSelector).fill("Narrow sidebar bulk delete test");
                await page.locator(chatSendSelector).click();
                await page
                  .locator('.voka-chat-panel [role="log"]')
                  .getByText('You said: "Narrow sidebar bulk delete test"', { exact: false })
                  .waitFor({ state: "visible" });
                await page.waitForFunction(
                  () =>
                    document
                      .querySelector('.voka-chat-panel [role="log"]')
                      ?.getAttribute("aria-busy") !== "true",
                );
                const selectBtn = sidebarLocator.locator('button[data-slot="selection-enter"]');
                await selectBtn.waitFor({ state: "visible" });
                await selectBtn.click();
                await sidebarLocator.getByRole("checkbox", { name: "Select all" }).check();
                await sidebarLocator.locator('button[data-slot="bulk-delete-trigger"]').click();
                const bulkBarText = sidebarLocator.locator('[data-slot="bulk-delete-bar"] span');
                await bulkBarText.waitFor({ state: "visible" });
                const bulkTextMetrics = await bulkBarText.evaluate((el) => ({
                  text: (el.textContent ?? "").trim(),
                  scrollWidth: el.scrollWidth,
                  clientWidth: el.clientWidth,
                }));
                if (
                  !bulkTextMetrics.text.includes("Delete 1 chat") ||
                  bulkTextMetrics.scrollWidth > bulkTextMetrics.clientWidth + 1
                ) {
                  chatFailures.push(
                    `Narrow 200px bulk-delete confirmation clipped or malformed: ${JSON.stringify(bulkTextMetrics)}`,
                  );
                }
                // Confirm deletion to keep verify DB clean (0 sessions) for subsequent checks
                await sidebarLocator
                  .locator('[data-slot="bulk-delete-bar"] button[aria-label^="Confirm"]')
                  .click();
                await sidebarLocator.locator('[data-slot="empty-state"]').waitFor({
                  state: "visible",
                });
                await handleLocator.focus();
              }

              await page.keyboard.press("End");
              await waitForStableFrame(page);
              const afterEnd = Math.round((await sidebarLocator.boundingBox())?.width ?? 0);
              const endAriaNow = Number(await handleLocator.getAttribute("aria-valuenow"));
              const storedAfterEnd = await page.evaluate(() =>
                window.localStorage.getItem("voka-chat-sidebar-width"),
              );

              desktopKeyboardResizedOk =
                afterArrowLeft < desktopExpandedWidth &&
                afterAltArrowLeft === afterArrowLeft &&
                afterShiftArrowRight > afterArrowLeft &&
                afterHome === 200 &&
                storedAfterHome === "200" &&
                afterEnd === 460 &&
                endAriaNow === 460 &&
                storedAfterEnd === "460";
              if (!desktopKeyboardResizedOk) {
                chatFailures.push(
                  `Keyboard resize checks failed: start=${desktopExpandedWidth} left=${afterArrowLeft} altLeft=${afterAltArrowLeft} shiftRight=${afterShiftArrowRight} home=${afterHome}(${storedAfterHome}) end=${afterEnd}(${endAriaNow}/${storedAfterEnd})`,
                );
              }

              // Regression: at 768px (clamped to 408px), vertical no-op drag, outward capped drag,
              // and capped ArrowRight/End must NOT overwrite the preferred 460px desktop width.
              await page.setViewportSize({ width: 768, height: 800 });
              await waitForStableFrame(page);
              const narrowHandleBox = await handleLocator.boundingBox();
              if (narrowHandleBox) {
                const nx = narrowHandleBox.x + narrowHandleBox.width / 2;
                const ny = narrowHandleBox.y + narrowHandleBox.height / 2;
                // Vertical no-op drag
                await page.mouse.move(nx, ny);
                await page.mouse.down();
                await page.mouse.move(nx, ny + 40, { steps: 3 });
                await page.mouse.up();
                // Outward drag against cap
                await page.mouse.move(nx, ny);
                await page.mouse.down();
                await page.mouse.move(nx + 40, ny, { steps: 3 });
                await page.mouse.up();
                // Keyboard press against cap
                await handleLocator.focus();
                await page.keyboard.press("ArrowRight");
                await page.keyboard.press("End");
              }
              await page.setViewportSize({ width: viewport.width, height: viewport.height });
              await waitForStableFrame(page);
              const widthAfterCappedNoop = Math.round(
                (await sidebarLocator.boundingBox())?.width ?? 0,
              );
              const storageAfterCappedNoop = await page.evaluate(() =>
                window.localStorage.getItem("voka-chat-sidebar-width"),
              );
              if (
                Math.abs(widthAfterCappedNoop - 460) > 4 ||
                storageAfterCappedNoop !== "460"
              ) {
                chatFailures.push(
                  `No-op or capped drag/keyboard at 768px discarded preferred 460px width: width=${widthAfterCappedNoop}px storage="${storageAfterCappedNoop}"`,
                );
              }

              // Mobile-to-desktop regression: persisted 460px survives reload at 390px and restores on widening to 1280px
              await page.setViewportSize({ width: 390, height: 844 });
              await page.reload({ waitUntil: "networkidle" });
              await page.locator('[data-testid="chat-page-view"]').waitFor({ state: "visible" });
              await page.setViewportSize({ width: viewport.width, height: viewport.height });
              await handleLocator.waitFor({ state: "visible" });
              await waitForStableFrame(page);
              const widthAfterMobileReload = Math.round(
                (await sidebarLocator.boundingBox())?.width ?? 0,
              );
              if (Math.abs(widthAfterMobileReload - 460) > 4) {
                chatFailures.push(
                  `Persisted 460px sidebar width was lost across mobile reload -> desktop widen: got ${widthAfterMobileReload}px`,
                );
              }

              // Double-click reset + mid-drag cancellation tests:
              // (a) pointercancel, (b) lostpointercapture, (c) keyboard ignored during drag + mobile crossing
              await handleLocator.dblclick();
              await waitForStableFrame(page);
              desktopResetWidth = Math.round(
                (await sidebarLocator.boundingBox())?.width ?? 0,
              );
              const storedAfterReset = await page.evaluate(() =>
                window.localStorage.getItem("voka-chat-sidebar-width"),
              );
              if (Math.abs(desktopResetWidth - 272) > 4 || storedAfterReset !== "272") {
                chatFailures.push(
                  `Double-click reset failed to restore default 272px width: got ${desktopResetWidth}px (storage="${storedAfterReset}")`,
                );
              }

              const resetHandleBox = await handleLocator.boundingBox();
              if (resetHandleBox) {
                const hx = resetHandleBox.x + resetHandleBox.width / 2;
                const hy = resetHandleBox.y + resetHandleBox.height / 2;
                await page.mouse.move(hx, hy);
                await page.mouse.down();
                await page.mouse.move(hx + 80, hy, { steps: 4 });
                await handleLocator.evaluate((el) => {
                  el.dispatchEvent(
                    new PointerEvent("pointercancel", {
                      pointerId: 1,
                      bubbles: true,
                    }),
                  );
                });
                await page.mouse.up();
                await waitForStableFrame(page);
                const widthAfterCancel = Math.round(
                  (await sidebarLocator.boundingBox())?.width ?? 0,
                );
                const storageAfterCancel = await page.evaluate(() =>
                  window.localStorage.getItem("voka-chat-sidebar-width"),
                );
                if (Math.abs(widthAfterCancel - 272) > 4 || storageAfterCancel !== "272") {
                  chatFailures.push(
                    `pointercancel did not revert uncommitted drag width: width=${widthAfterCancel}px storage="${storageAfterCancel}"`,
                  );
                }

                // Forced lostpointercapture mid-drag must also revert uncommitted width
                const lcBox = await handleLocator.boundingBox();
                if (lcBox) {
                  const lcx = lcBox.x + lcBox.width / 2;
                  const lcy = lcBox.y + lcBox.height / 2;
                  await page.mouse.move(lcx, lcy);
                  await page.mouse.down();
                  await page.mouse.move(lcx + 90, lcy, { steps: 4 });
                  await handleLocator.evaluate((el) => {
                    el.dispatchEvent(
                      new PointerEvent("lostpointercapture", {
                        pointerId: 1,
                        bubbles: true,
                      }),
                    );
                  });
                  await page.mouse.up();
                  await waitForStableFrame(page);
                  const widthAfterLostCapture = Math.round(
                    (await sidebarLocator.boundingBox())?.width ?? 0,
                  );
                  const storageAfterLostCapture = await page.evaluate(() =>
                    window.localStorage.getItem("voka-chat-sidebar-width"),
                  );
                  if (
                    Math.abs(widthAfterLostCapture - 272) > 4 ||
                    storageAfterLostCapture !== "272"
                  ) {
                    chatFailures.push(
                      `lostpointercapture did not revert uncommitted drag width: width=${widthAfterLostCapture}px storage="${storageAfterLostCapture}"`,
                    );
                  }
                }

                // Keyboard resize during active drag must be ignored, and crossing to mobile must cancel cleanly
                const hx2Box = await handleLocator.boundingBox();
                if (hx2Box) {
                  const hx2 = hx2Box.x + hx2Box.width / 2;
                  const hy2 = hx2Box.y + hx2Box.height / 2;
                  await page.mouse.move(hx2, hy2);
                  await page.mouse.down();
                  await page.mouse.move(hx2 + 80, hy2, { steps: 4 });
                  await page.keyboard.press("ArrowRight");
                  await page.setViewportSize({ width: 390, height: 844 });
                  await waitForStableFrame(page);
                  const resizingClearedOnMobile = await page.evaluate(
                    () => document.documentElement.dataset.vokaSidebarResizing === undefined,
                  );
                  await page.mouse.up();
                  await page.setViewportSize({ width: viewport.width, height: viewport.height });
                  await handleLocator.waitFor({ state: "visible" });
                  await waitForStableFrame(page);
                  const widthAfterMobileDrag = Math.round(
                    (await sidebarLocator.boundingBox())?.width ?? 0,
                  );
                  const storageAfterMobileDrag = await page.evaluate(() =>
                    window.localStorage.getItem("voka-chat-sidebar-width"),
                  );
                  if (
                    !resizingClearedOnMobile ||
                    Math.abs(widthAfterMobileDrag - 272) > 4 ||
                    storageAfterMobileDrag !== "272"
                  ) {
                    chatFailures.push(
                      `Active-drag ArrowRight + mobile crossing leaked state: cleared=${resizingClearedOnMobile} width=${widthAfterMobileDrag}px storage="${storageAfterMobileDrag}"`,
                    );
                  }
                }
              }
            }
          }

          const finalChatDiag = diagnostics.snapshot();
          if (finalChatDiag.consoleErrors.length > chatDiag.consoleErrors.length) {
            chatFailures.push(
              `Console errors during /chat interactions: ${finalChatDiag.consoleErrors.join(" | ")}`,
            );
          }
          if (finalChatDiag.pageErrors.length > chatDiag.pageErrors.length) {
            chatFailures.push(
              `Page errors during /chat interactions: ${finalChatDiag.pageErrors.join(" | ")}`,
            );
          }
          if (finalChatDiag.failedApiRequests.length > chatDiag.failedApiRequests.length) {
            chatFailures.push(
              `Failed /api/* requests during /chat interactions: ${finalChatDiag.failedApiRequests.join(" | ")}`,
            );
          }

          checks.push({
            id: `chat-${viewport.name}-${theme.name}`,
            viewport: viewport.name,
            theme: theme.name,
            view: "chat",
            screenshot: toRepoRelativePath(chatShotPath, repoRoot),
            layout: chatLayout,
            ...finalChatDiag,
            assertions: {
              launcherHiddenOnChat,
              innerHeaderRemoved:
                chatHeaderAudit.h1Headings.length === 0 &&
                chatHeaderAudit.panelChildrenBeforeLog.length === 0,
              chatFillsViewport,
              chatPageHeight: chatPageBox?.height ?? 0,
              expectedChatHeight,
              composerFontPx: chatComposerFontPx,
              sendButtonHeight: chatSendBox?.height ?? 0,
              voiceMicButtonHeight: chatVoiceMicBox?.height ?? 0,
              minSuggestionHeight: chatSuggestions.minHeight,
              ...(viewport.isMobile
                ? {
                    mobileChatsButtonHeight: mobileChatsBtnBox?.height ?? 0,
                    mobileNewChatButtonHeight: mobileNewChatBtnBox?.height ?? 0,
                  }
                : {
                    desktopSessionsVisible,
                    desktopInitialWidth,
                    desktopDraggedWidth,
                    desktopReloadedWidth,
                    desktopResetWidth,
                    desktopCollapsedWidth,
                    desktopExpandedWidth,
                    desktopKeyboardResizedOk,
                  }),
            },
            failures: chatFailures,
            passed: chatFailures.length === 0,
          });

          // 5. Stats view (+ period selector, custom date picker, bar click, and general chat fallback)
          currentView = "stats";
          diagnostics.reset();
          await navigateToRoute(page, viewport, "Stats");
          await page.locator('h1:has-text("Stats")').waitFor({ state: "visible" });
          await page.getByText("Deck Maturity").waitFor({ state: "visible" });
          await page.getByText("Mastery by Domain").waitFor({ state: "visible" });
          await page.locator('[data-testid="stats-period-select"]').waitFor({ state: "visible" });
          await waitForStableFrame(page);

          const statsLauncherVisible = await page.locator(CHAT_LAUNCHER_SELECTOR).isVisible();
          const prevDayStepperCount = await page.locator('button[aria-label="Previous day"]').count();
          const nextDayStepperCount = await page.locator('button[aria-label="Next day"]').count();
          const periodSelectBox = await getBoundingBoxSummary(
            page,
            '[data-testid="stats-period-select"]',
          );
          const chartBox = await getBoundingBoxSummary(
            page,
            '[role="img"][aria-label*="Review activity bar chart"]',
          );
          const defaultAxisMetrics = await measureActivityAxisLabels(page);
          const statsLayout = await measureLayoutMetrics(page);
          const statsDiag = diagnostics.snapshot();
          const statsFailures = evaluateBaseFailures(statsLayout, theme, statsDiag);

          if (!statsLauncherVisible) {
            statsFailures.push("Floating ChatLauncher should reappear on Stats view");
          }
          if (prevDayStepperCount > 0 || nextDayStepperCount > 0) {
            statsFailures.push(
              `Expected zero day-arrow stepper buttons on Stats view, found prev=${prevDayStepperCount} next=${nextDayStepperCount}`,
            );
          }
          if (!periodSelectBox || (viewport.isMobile && periodSelectBox.height < 44)) {
            statsFailures.push(
              `Invalid Stats period dropdown bounding box: ${JSON.stringify(periodSelectBox)}`,
            );
          }
          if (!chartBox || chartBox.width < 200 || chartBox.height < 100 || chartBox.height > 340) {
            statsFailures.push(
              `Invalid default activity chart bounding box: ${JSON.stringify(chartBox)}`,
            );
          }
          if (defaultAxisMetrics.overlappingPairs.length > 0) {
            statsFailures.push(
              `Overlapping x-axis labels on default 14d chart: ${JSON.stringify(defaultAxisMetrics.overlappingPairs.slice(0, 3))}`,
            );
          }
          if (defaultAxisMetrics.clippedLabels.length > 0) {
            statsFailures.push(
              `Clipped x-axis labels on default 14d chart: ${JSON.stringify(defaultAxisMetrics.clippedLabels.slice(0, 3))}`,
            );
          }

          // Click first bar and verify the exact selected date CHANGES (not just any ISO date)
          const initialDateBeforeClick =
            (
              await page
                .locator('[data-testid="stats-selected-day-breakdown"] span')
                .first()
                .textContent()
            )?.trim() ?? "";
          const firstBar = page
            .locator('[data-testid="stats-activity-card"] svg rect[role="button"]')
            .first();
          const firstBarDate = (await firstBar.getAttribute("data-bar-date")) ?? "";
          await firstBar.scrollIntoViewIfNeeded();
          await firstBar.click();
          await waitForStableFrame(page);
          const breakdownTextAfterClick =
            (await page.locator('[data-testid="stats-selected-day-breakdown"]').textContent()) ?? "";
          if (!firstBarDate || !breakdownTextAfterClick.includes(firstBarDate)) {
            statsFailures.push(
              `Selected day breakdown did not switch to clicked bar date "${firstBarDate}" (before="${initialDateBeforeClick}", after="${breakdownTextAfterClick}")`,
            );
          }

          // Verify keyboard accessibility: active SVG bar has tabIndex === 0 and responds to ArrowRight
          const secondBarDate =
            (await page
              .locator('[data-testid="stats-activity-card"] svg rect[role="button"]')
              .nth(1)
              .getAttribute("data-bar-date")) ?? "";
          const activeBarTabIndex = await firstBar.evaluate((el) => (el as unknown as HTMLElement).tabIndex);
          if (activeBarTabIndex !== 0) {
            statsFailures.push(
              `Expected active bar SVG rect to have tabIndex === 0, got ${activeBarTabIndex}`,
            );
          }
          await firstBar.focus();
          await page.keyboard.press("ArrowRight");
          await waitForStableFrame(page);
          const breakdownAfterArrow =
            (await page.locator('[data-testid="stats-selected-day-breakdown"]').textContent()) ?? "";
          if (!secondBarDate || !breakdownAfterArrow.includes(secondBarDate)) {
            statsFailures.push(
              `Keyboard ArrowRight did not advance selected day to "${secondBarDate}" (got "${breakdownAfterArrow}")`,
            );
          }

          // Verify general chat fallback (no card context banner) when opening ChatLauncher on Stats.
          await page.locator(CHAT_LAUNCHER_SELECTOR).click();
          await page.locator(TUTOR_SIDEBAR_SELECTOR).waitFor({ state: "visible" });
          const generalSidebarLabel =
            (await page.locator(TUTOR_SIDEBAR_SELECTOR).getAttribute("aria-label")) ?? "";
          const hasUnexpectedCardContext =
            (await page.locator('[data-testid="ai-tutor-card-context"]').count()) > 0;
          if (generalSidebarLabel !== "Voka AI Chat" || hasUnexpectedCardContext) {
            statsFailures.push(
              `Expected general Voka chat fallback on Stats (label="Voka AI Chat", no card notice), got label="${generalSidebarLabel}" cardNotice=${hasUnexpectedCardContext}`,
            );
          }
          await page.keyboard.press("Escape");
          await page.locator(TUTOR_SIDEBAR_SELECTOR).waitFor({ state: "hidden" });
          await waitForStableFrame(page);

          // Exercise period presets (1d, 7d, 30d, 90d, and 90d -> 1d transition)
          for (const preset of [
            { label: "Last 24 hours", expectedDays: "1 day" },
            { label: "Last 7 days", expectedDays: "7 days" },
            { label: "Last 30 days", expectedDays: "30 days" },
            { label: "Last 90 days", expectedDays: "90 days" },
            { label: "Last 24 hours", expectedDays: "1 day" },
          ]) {
            await selectStatsPeriod(page, preset.label);
            await page
              .locator(`[role="img"][aria-label*="(${preset.expectedDays},"]`)
              .waitFor({ state: "visible" });
            await waitForStableFrame(page);
            const presetAxis = await measureActivityAxisLabels(page);
            const presetLayout = await measureLayoutMetrics(page);
            const barsWithinSvg = await page.evaluate(() => {
              const svg = document.querySelector<SVGSVGElement>(
                '[data-testid="stats-activity-card"] svg[role="img"]',
              );
              const bar = document.querySelector<SVGRectElement>(
                '[data-testid="stats-activity-card"] svg rect[role="button"]',
              );
              if (!svg || !bar) return false;
              const svgRect = svg.getBoundingClientRect();
              const barRect = bar.getBoundingClientRect();
              return barRect.top >= svgRect.top - 2 && barRect.bottom <= svgRect.bottom + 2;
            });
            if (!barsWithinSvg) {
              statsFailures.push(
                `Bar rendered outside SVG bounds after switching Stats period to "${preset.label}"`,
              );
            }
            if (presetLayout.scrollWidth > presetLayout.innerWidth) {
              statsFailures.push(
                `Horizontal overflow after switching Stats period to "${preset.label}": ${presetLayout.scrollWidth} > ${presetLayout.innerWidth}`,
              );
            }
            if (presetAxis.chartHeightPx < 100 || presetAxis.chartHeightPx > 340) {
              statsFailures.push(
                `Chart height out of bounds for "${preset.label}": ${presetAxis.chartHeightPx}px`,
              );
            }
            if (presetAxis.overlappingPairs.length > 0) {
              statsFailures.push(
                `Overlapping x-axis labels for "${preset.label}": ${JSON.stringify(presetAxis.overlappingPairs.slice(0, 3))}`,
              );
            }
            if (presetAxis.clippedLabels.length > 0) {
              statsFailures.push(
                `Clipped x-axis labels for "${preset.label}": ${JSON.stringify(presetAxis.clippedLabels.slice(0, 3))}`,
              );
            }

            // Regression test: clicking a bar on 90d MUST preserve axis tick thinning
            if (preset.label === "Last 90 days") {
              const targetHit = page
                .locator('[data-testid="stats-activity-card"] rect[data-voka-bar-hit="true"]')
                .nth(80);
              const targetDate90 =
                (await page
                  .locator('[data-testid="stats-activity-card"] svg rect[role="button"]')
                  .nth(80)
                  .getAttribute("data-bar-date")) ?? "";
              await targetHit.scrollIntoViewIfNeeded();
              await targetHit.click();
              await waitForStableFrame(page);
              const afterClick90Axis = await measureActivityAxisLabels(page);
              const breakdown90 =
                (await page
                  .locator('[data-testid="stats-selected-day-breakdown"]')
                  .textContent()) ?? "";
              if (!targetDate90 || !breakdown90.includes(targetDate90)) {
                statsFailures.push(
                  `90d bar hit-area click did not select "${targetDate90}" (got "${breakdown90}")`,
                );
              }
              if (afterClick90Axis.visibleCount > 24 || afterClick90Axis.overlappingPairs.length > 0) {
                statsFailures.push(
                  `90d axis thinning regressed after bar selection (visible=${afterClick90Axis.visibleCount}, overlaps=${afterClick90Axis.overlappingPairs.length})`,
                );
              }
            }
          }

          // Return to 14d default for primary Stats overview screenshot
          await selectStatsPeriod(page, "Last 14 days");
          await page
            .locator('[role="img"][aria-label*="(14 days,"]')
            .waitFor({ state: "visible" });
          await page
            .locator('[data-testid="stats-activity-card"]')
            .evaluate((el) => el.scrollIntoView({ block: "start" }));
          await waitForStableFrame(page);

          const statsShotPath = join(outDir, `stats-${viewport.name}-${theme.name}.png`);
          await page.screenshot({ path: statsShotPath });

          // Verify jumping from Stats "Study (N)" into Review shows ONLY a minimal dismissible chip (zero DomainFilterBar),
          // filters the queue to that domain, and restores the full queue on dismissal.
          const studyDomainBtn = page.locator('button:has-text("Study (")').first();
          let filteredChipVerified = false;
          if ((await studyDomainBtn.count()) === 0) {
            statsFailures.push('Stats view missing seeded "Study (N)" domain action button');
          } else {
            await studyDomainBtn.click();
            const domainChip = page.locator('[data-testid="review-active-domain-chip"]');
            await domainChip.waitFor({ state: "visible" });
            await page.locator('[data-testid="review-flashcard"]').waitFor({ state: "visible" });
            await waitForStableFrame(page);
            const chipBox = await getBoundingBoxSummary(
              page,
              '[data-testid="review-active-domain-chip"]',
            );
            const chipLabel = (await domainChip.textContent())?.trim() ?? "";
            const filteredDomainBarCount = await page
              .locator('[data-testid="domain-filter-bar"]')
              .count();
            const filteredProgressText =
              (await page.locator('[data-testid="review-progress-label"]').textContent())?.trim() ??
              "";
            const filteredTotal = Number(filteredProgressText.split("/")[1]?.trim() ?? "0");
            const filteredLayout = await measureLayoutMetrics(page);
            const metadataRowCheck = await page.evaluate(() => {
              const card = document.querySelector<HTMLElement>('[data-testid="review-flashcard"]');
              const chip = document.querySelector<HTMLElement>(
                '[data-testid="review-active-domain-chip"]',
              );
              const label = document.querySelector<HTMLElement>(
                '[data-testid="review-progress-label"]',
              );
              if (!card || !chip || !label) return { ok: false, reason: "missing elements" };
              const row = label.parentElement;
              const rightCell = row?.children[2] as HTMLElement | undefined;
              const chipRect = chip.getBoundingClientRect();
              const labelRect = label.getBoundingClientRect();
              const rightRect = rightCell?.getBoundingClientRect();
              const cardRect = card.getBoundingClientRect();
              const chipHitsLabel = chipRect.right > labelRect.left + 1;
              const labelHitsRight = Boolean(rightRect && labelRect.right > rightRect.left + 1);
              const insideCard =
                chipRect.left >= cardRect.left - 1 &&
                (!rightRect || rightRect.right <= cardRect.right + 1);
              return {
                ok: !chipHitsLabel && !labelHitsRight && insideCard,
                chipHitsLabel,
                labelHitsRight,
                insideCard,
              };
            });
            if (!chipLabel) {
              statsFailures.push("Stats filtered Review domain chip rendered empty text");
            }
            if (!metadataRowCheck.ok) {
              statsFailures.push(
                `Filtered Review card metadata row overlapped or overflowed: ${JSON.stringify(metadataRowCheck)}`,
              );
            }
            if (filteredDomainBarCount !== 0) {
              statsFailures.push(
                `Filtered Review unexpectedly rendered DomainFilterBar (${filteredDomainBarCount})`,
              );
            }
            if (!Number.isFinite(filteredTotal) || filteredTotal <= 0 || filteredTotal >= 14) {
              statsFailures.push(
                `Stats filtered Review did not narrow due queue (progress remained "${filteredProgressText}")`,
              );
            }
            if (viewport.isMobile && (!chipBox || chipBox.height < 44)) {
              statsFailures.push(
                `Mobile Review filtered domain chip height < 44px: ${JSON.stringify(chipBox)}`,
              );
            }
            if (filteredLayout.scrollWidth > filteredLayout.innerWidth) {
              statsFailures.push(
                `Filtered Review horizontal overflow: ${filteredLayout.scrollWidth} > ${filteredLayout.innerWidth}`,
              );
            }
            await domainChip.click();
            await domainChip.waitFor({ state: "hidden" });
            await page.waitForFunction(
              (minTotal: number) => {
                const text =
                  document
                    .querySelector('[data-testid="review-progress-label"]')
                    ?.textContent?.trim() ?? "";
                const match = text.match(/^0\s*\/\s*(\d+)$/);
                return Boolean(match && Number(match[1]) > minTotal);
              },
              filteredTotal,
            );
            filteredChipVerified = true;
          }

          checks.push({
            id: `stats-${viewport.name}-${theme.name}`,
            viewport: viewport.name,
            theme: theme.name,
            view: "stats",
            screenshot: toRepoRelativePath(statsShotPath, repoRoot),
            layout: statsLayout,
            ...statsDiag,
            assertions: {
              chartWidth: chartBox?.width ?? 0,
              chartHeight: chartBox?.height ?? 0,
              dayStepperButtonsAbsent: prevDayStepperCount === 0 && nextDayStepperCount === 0,
              periodSelectHeight: periodSelectBox?.height ?? 0,
              defaultAxisLabels: defaultAxisMetrics.visibleCount,
              overlappingAxisLabels: defaultAxisMetrics.overlappingPairs.length,
              launcherVisible: statsLauncherVisible,
              generalChatFallbackVerified:
                generalSidebarLabel === "Voka AI Chat" && !hasUnexpectedCardContext,
              filteredReviewChipVerified: filteredChipVerified,
            },
            failures: statsFailures,
            passed: statsFailures.length === 0,
          });

          // 5b. Stats Custom Date Range Picker check
          currentView = "stats-custom-range";
          diagnostics.reset();
          await navigateToRoute(page, viewport, "Stats");
          await page.locator('[data-testid="stats-period-select"]').waitFor({ state: "visible" });
          await selectStatsPeriod(page, "Custom range");
          await page.locator('[data-testid="stats-custom-range"]').waitFor({ state: "visible" });
          await page.locator('[data-testid="stats-activity-card"]').scrollIntoViewIfNeeded();
          await waitForStableFrame(page);

          const customFromBox = await getBoundingBoxSummary(page, '[data-testid="stats-custom-from"]');
          const customToBox = await getBoundingBoxSummary(page, '[data-testid="stats-custom-to"]');
          const customApplyBox = await getBoundingBoxSummary(
            page,
            '[data-testid="stats-custom-apply"]',
          );
          const customFromFontPx = await getComputedFontSizePx(
            page,
            '[data-testid="stats-custom-from"]',
          );
          const customToFontPx = await getComputedFontSizePx(
            page,
            '[data-testid="stats-custom-to"]',
          );

          const customRangeFailures: string[] = [];

          // Verify client-side validation blocks reversed range (from > to)
          await page.locator('[data-testid="stats-custom-from"]').fill("2026-06-20");
          await page.locator('[data-testid="stats-custom-to"]').fill("2026-06-10");
          await waitForStableFrame(page);
          const invalidErrVisible = await page
            .locator('[data-testid="stats-custom-range-error"]')
            .isVisible();
          const applyDisabledOnInvalid = await page
            .locator('[data-testid="stats-custom-apply"]')
            .isDisabled();
          if (!invalidErrVisible || !applyDisabledOnInvalid) {
            customRangeFailures.push(
              `Expected custom range validation error + disabled Apply for reversed dates (errVisible=${invalidErrVisible}, disabled=${applyDisabledOnInvalid})`,
            );
          }

          // Verify client-side validation blocks >365-day span
          await page.locator('[data-testid="stats-custom-from"]').fill("2025-06-15");
          await page.locator('[data-testid="stats-custom-to"]').fill("2026-06-15");
          await waitForStableFrame(page);
          const spanErrVisible = await page
            .locator('[data-testid="stats-custom-range-error"]')
            .isVisible();
          const applyDisabledOnTooWide = await page
            .locator('[data-testid="stats-custom-apply"]')
            .isDisabled();
          if (!spanErrVisible || !applyDisabledOnTooWide) {
            customRangeFailures.push(
              `Expected custom range validation error + disabled Apply for 366-day span (errVisible=${spanErrVisible}, disabled=${applyDisabledOnTooWide})`,
            );
          }

          // Verify maximum 365-day custom range renders cleanly with zero clipped/overlapping labels
          await page.locator('[data-testid="stats-custom-from"]').fill("2025-06-16");
          await page.locator('[data-testid="stats-custom-to"]').fill("2026-06-15");
          await waitForStableFrame(page);
          await page.locator('[data-testid="stats-custom-apply"]').click();
          await page
            .locator('[role="img"][aria-label*="2025-06-16 to 2026-06-15 (365 days,"]')
            .waitFor({ state: "visible" });
          await waitForStableFrame(page);
          const axis365 = await measureActivityAxisLabels(page);
          if (axis365.overlappingPairs.length > 0) {
            customRangeFailures.push(
              `Overlapping x-axis labels on 365d custom range: ${JSON.stringify(axis365.overlappingPairs.slice(0, 3))}`,
            );
          }
          if (axis365.clippedLabels.length > 0) {
            customRangeFailures.push(
              `Clipped x-axis labels on 365d custom range: ${JSON.stringify(axis365.clippedLabels.slice(0, 3))}`,
            );
          }
          if (axis365.minHitAreaWidthPx < 10 || axis365.minHitAreaHeightPx < 100) {
            customRangeFailures.push(
              `365d column hit targets too small: ${axis365.minHitAreaWidthPx}x${axis365.minHitAreaHeightPx}px`,
            );
          }

          // Apply a valid 21-day custom range for clean visual screenshot
          await page.locator('[data-testid="stats-custom-from"]').fill("2026-06-01");
          await page.locator('[data-testid="stats-custom-to"]').fill("2026-06-21");
          await waitForStableFrame(page);
          await page.locator('[data-testid="stats-custom-apply"]').click();
          await page
            .locator('[role="img"][aria-label*="2026-06-01 to 2026-06-21 (21 days,"]')
            .waitFor({ state: "visible" });
          await waitForStableFrame(page);

          const customAxisMetrics = await measureActivityAxisLabels(page);
          const customLayout = await measureLayoutMetrics(page);
          const customDiag = diagnostics.snapshot();
          customRangeFailures.push(...evaluateBaseFailures(customLayout, theme, customDiag));

          if (viewport.isMobile) {
            if (customFromFontPx < 16 || customToFontPx < 16) {
              customRangeFailures.push(
                `Mobile custom date inputs font-size must be >= 16px (from=${customFromFontPx}px, to=${customToFontPx}px)`,
              );
            }
            if (!customFromBox || customFromBox.height < 44 || !customToBox || customToBox.height < 44) {
              customRangeFailures.push(
                `Mobile custom date inputs height must be >= 44px (from=${customFromBox?.height ?? 0}px, to=${customToBox?.height ?? 0}px)`,
              );
            }
            if (!customApplyBox || customApplyBox.height < 44) {
              customRangeFailures.push(
                `Mobile Apply range button height must be >= 44px (got ${customApplyBox?.height ?? 0}px)`,
              );
            }
          }
          if (customAxisMetrics.overlappingPairs.length > 0) {
            customRangeFailures.push(
              `Overlapping x-axis labels on custom 21d range: ${JSON.stringify(customAxisMetrics.overlappingPairs.slice(0, 3))}`,
            );
          }
          if (customAxisMetrics.clippedLabels.length > 0) {
            customRangeFailures.push(
              `Clipped x-axis labels on custom 21d range: ${JSON.stringify(customAxisMetrics.clippedLabels.slice(0, 3))}`,
            );
          }

          const customShotPath = join(
            outDir,
            `stats-custom-range-${viewport.name}-${theme.name}.png`,
          );
          await page.screenshot({ path: customShotPath });

          checks.push({
            id: `stats-custom-range-${viewport.name}-${theme.name}`,
            viewport: viewport.name,
            theme: theme.name,
            view: "stats-custom-range",
            screenshot: toRepoRelativePath(customShotPath, repoRoot),
            layout: customLayout,
            ...customDiag,
            assertions: {
              customFromFontPx,
              customToFontPx,
              customFromHeight: customFromBox?.height ?? 0,
              customToHeight: customToBox?.height ?? 0,
              customApplyHeight: customApplyBox?.height ?? 0,
              reversedRangeRejected: invalidErrVisible && applyDisabledOnInvalid,
              customChartHeight: customAxisMetrics.chartHeightPx,
              customVisibleLabels: customAxisMetrics.visibleCount,
              customOverlappingLabels: customAxisMetrics.overlappingPairs.length,
            },
            failures: customRangeFailures,
            passed: customRangeFailures.length === 0,
          });

          // 6. Settings view
          currentView = "settings";
          diagnostics.reset();
          let settingsGetRequests = 0;
          const trackSettingsRequest = (req: { method(): string; url(): string }) => {
            if (req.method() === "GET" && new URL(req.url()).pathname === "/api/ai/settings") {
              settingsGetRequests += 1;
            }
          };
          page.on("request", trackSettingsRequest);
          try {
            await navigateToRoute(page, viewport, "Settings");
            await page.locator('h1:has-text("Settings")').waitFor({ state: "visible" });
            await page.getByText("Total Cards").waitFor({ state: "visible" });
            await page
              .getByRole("heading", { name: "AI Providers & Local Endpoint", level: 3 })
              .waitFor({ state: "visible" });
            for (const name of ["Chat model", "Embedding model", "Models", "Chat"]) {
              await page.getByRole("heading", { name, level: 3, exact: true }).waitFor({
                state: "visible",
              });
            }
            await page.getByRole("heading", { name: "Voice & Speech-to-Text", level: 3 }).waitFor({
              state: "visible",
            });
            await page.getByText("Offline Mode").waitFor({ state: "visible" });
            await waitForStableFrame(page);
          } finally {
            page.off("request", trackSettingsRequest);
          }

          const expectedCardOrder = [
            "Study Preferences",
            "Deck & Database Summary",
            "AI Providers & Local Endpoint",
            "Chat model",
            "Embedding model",
            "Models",
            "Chat",
            "Voice & Speech-to-Text",
          ];
          const settingsCardHeadingInfo = await page.evaluate(() => {
            const headings = Array.from(document.querySelectorAll<HTMLElement>("main h3"));
            return headings.map((el) => ({
              text: (el.textContent ?? "").trim(),
              top: Math.round(el.getBoundingClientRect().top),
            }));
          });
          const actualCardTitles = settingsCardHeadingInfo.map((h) => h.text);
          const cardOrderMatches =
            actualCardTitles.length === expectedCardOrder.length &&
            expectedCardOrder.every((title, idx) => actualCardTitles[idx] === title);
          const cardTopsMonotonic = settingsCardHeadingInfo.every(
            (item, idx) => idx === 0 || item.top > settingsCardHeadingInfo[idx - 1]!.top,
          );

          const settingsText = (await page.locator("main").textContent()) ?? "";
          const hasAppearanceThemeCard = /Appearance\s*Theme|Appearance/i.test(settingsText);
          const hasRedundantProvidersCard =
            actualCardTitles.includes("Providers") ||
            settingsText.includes("Provider availability in fallback ladder order.");
          const hasAllProviders =
            settingsText.includes("Anthropic") &&
            settingsText.includes("OpenCode Go") &&
            settingsText.includes("OpenAI") &&
            settingsText.includes("LM Studio");
          const lmUrlFontPx = await getComputedFontSizePx(page, "#lmstudio-base-url");
          const lmModelFontPx = await getComputedFontSizePx(page, "#lmstudio-default-model");
          const aiSectionBox = await getBoundingBoxSummary(page, "form:has(#lmstudio-base-url)");
          const settingsLayout = await measureLayoutMetrics(page);

          const settingsShotPath = join(outDir, `settings-${viewport.name}-${theme.name}.png`);
          await page.screenshot({ path: settingsShotPath });

          // End-to-end 3-mode Voice & Speech-to-Text tabs verification (Browser / Provider API / Local WebGPU)
          let voiceModesVerified = false;
          let voiceTabsOverflow = false;
          let minVoiceTabHeight = 0;
          const voiceHeading = page
            .getByRole("heading", { name: "Voice & Speech-to-Text", level: 3 })
            .first();
          await voiceHeading.scrollIntoViewIfNeeded();
          const voiceTabBrowser = page.getByRole("tab", { name: /Browser \(Web Speech API\)/i });
          const voiceTabProvider = page.getByRole("tab", { name: /Provider API \(Server\)/i });
          const voiceTabLocal = page.getByRole("tab", { name: /Local in Browser \(WebGPU\)/i });
          await voiceTabBrowser.waitFor({ state: "visible" });
          await voiceTabProvider.waitFor({ state: "visible" });
          await voiceTabLocal.waitFor({ state: "visible" });

          const tabHeights = await Promise.all([
            voiceTabBrowser.boundingBox().then((b) => Math.round(b?.height ?? 0)),
            voiceTabProvider.boundingBox().then((b) => Math.round(b?.height ?? 0)),
            voiceTabLocal.boundingBox().then((b) => Math.round(b?.height ?? 0)),
          ]);
          minVoiceTabHeight = Math.min(...tabHeights);
          const browserTabMetrics = await measureLayoutMetrics(page);
          if (
            browserTabMetrics.scrollWidth > browserTabMetrics.innerWidth ||
            browserTabMetrics.overflowContainers.length > 0
          ) {
            voiceTabsOverflow = true;
          }

          await voiceTabProvider.click();
          await waitForStableFrame(page);
          const providerTabMetrics = await measureLayoutMetrics(page);
          if (
            providerTabMetrics.scrollWidth > providerTabMetrics.innerWidth ||
            providerTabMetrics.overflowContainers.length > 0
          ) {
            voiceTabsOverflow = true;
          }
          const voiceProviderShotPath = join(
            outDir,
            `settings-voice-${viewport.name}-${theme.name}.png`,
          );
          await voiceHeading.scrollIntoViewIfNeeded();
          await page.screenshot({ path: voiceProviderShotPath });

          await voiceTabLocal.click();
          await waitForStableFrame(page);
          const localTabMetrics = await measureLayoutMetrics(page);
          if (
            localTabMetrics.scrollWidth > localTabMetrics.innerWidth ||
            localTabMetrics.overflowContainers.length > 0
          ) {
            voiceTabsOverflow = true;
          }
          const hasLocalParakeet = ((await page.locator("main").textContent()) ?? "").includes(
            "Parakeet",
          );

          await voiceTabBrowser.click();
          await waitForStableFrame(page);
          const mobileVoiceTabsHitOk = !viewport.isMobile || minVoiceTabHeight >= 44;
          voiceModesVerified = !voiceTabsOverflow && hasLocalParakeet && mobileVoiceTabsHitOk;

          // End-to-end mouse interaction on Fallback Ladder model dropdown
          // (verifies upstream @pelen/kit@0.11.0 drag-capture fix for portaled Kobalte Select).
          const settingsMain = page.locator("main");
          const settingsCard = (title: string) =>
            settingsMain
              .getByRole("heading", { name: title, level: 3, exact: true })
              .locator("xpath=ancestor::div[contains(@class,'rounded-')][1]");
          const chatCard = settingsCard("Chat model");
          const embeddingCard = settingsCard("Embedding model");

          // The cards are taller than the viewport, so grow it to capture a whole card.
          const settingsPage = page;
          const screenshotCard = async (card: typeof chatCard, name: string) => {
            await settingsPage.setViewportSize({ width: viewport.width, height: 2600 });
            await waitForStableFrame(settingsPage);
            await card.screenshot({ path: join(outDir, `${name}-${viewport.name}-${theme.name}.png`) });
            await settingsPage.setViewportSize({ width: viewport.width, height: viewport.height });
            await waitForStableFrame(settingsPage);
          };

          // Embedding capability card with its own ladder expanded.
          await embeddingCard.getByRole("button", { name: "Embedding fallback ladder" }).click();
          await waitForStableFrame(page);
          const embeddingLayout = await measureLayoutMetrics(page);
          const embeddingCardOverflow =
            embeddingLayout.scrollWidth > embeddingLayout.innerWidth ||
            embeddingLayout.overflowContainers.length > 0;
          await screenshotCard(embeddingCard, "settings-embedding");
          await chatCard.getByRole("button", { name: "Fallback ladder" }).click();
          await waitForStableFrame(page);
          await screenshotCard(chatCard, "settings-chat");

          const ladderCombobox = chatCard
            .locator('button[role="combobox"][aria-label="Model for openai"]')
            .first();
          await ladderCombobox.scrollIntoViewIfNeeded();
          await ladderCombobox.waitFor({ state: "visible" });
          const initialLadderModel = ((await ladderCombobox.textContent()) ?? "").trim();
          await ladderCombobox.click();
          const ladderListbox = page.locator('[role="listbox"]').first();
          await ladderListbox.waitFor({ state: "visible" });
          const ladderOptions = ladderListbox.locator('[role="option"]');
          await ladderOptions.nth(1).waitFor({ state: "visible" });
          const ladderOptionCount = await ladderOptions.count();
          let clickedOptionText = "";
          for (let i = 0; i < ladderOptionCount; i += 1) {
            const option = ladderOptions.nth(i);
            const rawText = ((await option.textContent()) ?? "").trim();
            if (rawText && !rawText.includes(initialLadderModel)) {
              clickedOptionText = rawText;
              await option.click();
              break;
            }
          }
          await ladderListbox.waitFor({ state: "hidden" });
          await waitForStableFrame(page);
          const updatedLadderModel = ((await ladderCombobox.textContent()) ?? "").trim();
          const ladderDropdownUpdated =
            clickedOptionText.length > 0 &&
            updatedLadderModel.length > 0 &&
            updatedLadderModel !== initialLadderModel;

          const discardLadderBtn = chatCard.getByRole("button", { name: "Discard changes" }).first();
          if (await discardLadderBtn.isEnabled()) {
            await discardLadderBtn.click();
            await waitForStableFrame(page);
          }

          // End-to-end check that the chat card's active route follows its own override
          // and the LM Studio form (no reload required).
          let activeModelSyncedOnOverride = false;
          let activeModelSyncedOnReset = false;
          try {
            const overrideOptionBtn = chatCard
              .locator("ul button[aria-pressed]")
              .filter({ hasText: "gpt-6.2-sol" })
              .first();
            await overrideOptionBtn.scrollIntoViewIfNeeded();
            await overrideOptionBtn.click();
            const saveOverrideBtn = chatCard.getByRole("button", { name: "Save Override" }).first();
            await saveOverrideBtn.click();
            await chatCard.getByText("Model Override", { exact: true }).first().waitFor({ state: "visible" });
            await chatCard.getByText("No ready chat route").waitFor({ state: "visible" });
            activeModelSyncedOnOverride = true;

            const resetOverrideBtn = chatCard.getByRole("button", { name: "Reset to Defaults" }).first();
            await resetOverrideBtn.click();
            await chatCard.getByText("Deployment Defaults", { exact: true }).first().waitFor({ state: "visible" });
            await chatCard.getByText("offline / offline").first().waitFor({ state: "visible" });
            activeModelSyncedOnReset = true;
          } finally {
            if (!activeModelSyncedOnReset) {
              await page.request.delete(`${server.baseUrl}/api/ai/settings`).catch(() => {});
            }
          }

          // End-to-end LM Studio toggle/save -> capability cards refresh -> disable/restore
          // (confirms zero stale HTTP 400 /api/ai/settings/models?provider=offline requests).
          let lmStudioSyncedOnEnable = false;
          let lmStudioSyncedOnDisable = false;
          try {
            const lmToggle = page.getByRole("switch", { name: "Enable LM Studio endpoint" });
            const saveLmBtn = page.getByRole("button", { name: "Save LM Studio Settings" });
            // Enabling the endpoint starts a background reindex, so never use a real LM Studio server.
            await page.locator("#lmstudio-base-url").fill(fakeLmStudio.baseUrl);
            await lmToggle.scrollIntoViewIfNeeded();
            await lmToggle.click();
            await saveLmBtn.click();
            await chatCard.getByText("lmstudio / local-model").first().waitFor({ state: "visible" });
            // The chat default model must never become the embedding model.
            await embeddingCard
              .getByText("lmstudio / text-embedding-qwen3-embedding-8b")
              .first()
              .waitFor({ state: "visible" });
            await page.getByText("Live Mode").waitFor({ state: "visible" });
            await waitForStableFrame(page);
            await screenshotCard(embeddingCard, "settings-embedding-lmstudio");
            lmStudioSyncedOnEnable = true;

            await lmToggle.scrollIntoViewIfNeeded();
            await lmToggle.click();
            await saveLmBtn.click();
            await chatCard.getByText("offline / offline").first().waitFor({ state: "visible" });
            await page.getByText("Offline Mode").waitFor({ state: "visible" });
            await waitForStableFrame(page);
            lmStudioSyncedOnDisable = true;
          } finally {
            if (!lmStudioSyncedOnDisable) {
              await page.request
                .put(`${server.baseUrl}/api/ai/runtime`, {
                  headers: { "content-type": "application/json" },
                  data: {
                    enabled: false,
                    baseUrl: "http://127.0.0.1:1234/v1",
                    defaultModel: "local-model",
                  },
                })
                .catch(() => {});
            }
          }

          const settingsDiag = diagnostics.snapshot();
          const settingsFailures = evaluateBaseFailures(settingsLayout, theme, settingsDiag);

          if (!cardOrderMatches) {
            settingsFailures.push(
              `Settings card order mismatch: expected ${JSON.stringify(expectedCardOrder)}, got ${JSON.stringify(actualCardTitles)}`,
            );
          }
          if (!cardTopsMonotonic) {
            settingsFailures.push(
              `Settings cards are not vertically ordered top-to-bottom: ${JSON.stringify(settingsCardHeadingInfo)}`,
            );
          }
          if (hasRedundantProvidersCard) {
            settingsFailures.push("Settings view unexpectedly rendered the bottom Providers card");
          }
          if (settingsGetRequests !== 1) {
            settingsFailures.push(
              `Expected exactly 1 GET /api/ai/settings request on Settings load, got ${settingsGetRequests}`,
            );
          }
          if (embeddingCardOverflow) {
            settingsFailures.push("Embedding model card overflows with its ladder expanded");
          }
          if (!ladderDropdownUpdated) {
            settingsFailures.push(
              `Fallback ladder model dropdown click did not update combobox (initial="${initialLadderModel}", clicked="${clickedOptionText}", updated="${updatedLadderModel}", options=${ladderOptionCount})`,
            );
          }
          if (!activeModelSyncedOnOverride || !activeModelSyncedOnReset) {
            settingsFailures.push(
              `Chat model card did not sync live across override save/reset (save=${activeModelSyncedOnOverride}, reset=${activeModelSyncedOnReset})`,
            );
          }
          if (!lmStudioSyncedOnEnable || !lmStudioSyncedOnDisable) {
            settingsFailures.push(
              `Chat model card did not sync live across LM Studio enable/disable (enable=${lmStudioSyncedOnEnable}, disable=${lmStudioSyncedOnDisable})`,
            );
          }
          if (!voiceModesVerified) {
            settingsFailures.push(
              `Voice & Speech-to-Text 3-mode card check failed (overflow=${voiceTabsOverflow}, hasLocalParakeet=${hasLocalParakeet}, minTabHeight=${minVoiceTabHeight}px)`,
            );
          }
          if (hasAppearanceThemeCard) {
            settingsFailures.push("Settings view unexpectedly rendered an Appearance Theme card");
          }
          if (!hasAllProviders) {
            settingsFailures.push(
              "Settings AI Providers section is missing one or more supported providers",
            );
          }
          if (!aiSectionBox || aiSectionBox.width < 200 || aiSectionBox.height < 120) {
            settingsFailures.push(
              `Invalid LM Studio config form bounding box: ${JSON.stringify(aiSectionBox)}`,
            );
          }
          if (viewport.isMobile && (lmUrlFontPx < 16 || lmModelFontPx < 16)) {
            settingsFailures.push(
              `Mobile LM Studio inputs font-size must be >= 16px (got url=${lmUrlFontPx}px, model=${lmModelFontPx}px)`,
            );
          }

          checks.push({
            id: `settings-${viewport.name}-${theme.name}`,
            viewport: viewport.name,
            theme: theme.name,
            view: "settings",
            screenshot: toRepoRelativePath(settingsShotPath, repoRoot),
            layout: settingsLayout,
            ...settingsDiag,
            assertions: {
              appearanceThemeCardAbsent: !hasAppearanceThemeCard,
              redundantProvidersCardAbsent: !hasRedundantProvidersCard,
              cardOrderMatches,
              cardTopsMonotonic,
              settingsGetRequests,
              embeddingCardOverflow,
              ladderDropdownUpdated,
              activeModelSyncedOnOverride,
              activeModelSyncedOnReset,
              lmStudioSyncedOnEnable,
              lmStudioSyncedOnDisable,
              voiceModesVerified,
              allProvidersRendered: hasAllProviders,
              lmUrlFontPx,
              lmModelFontPx,
              aiFormHeight: aiSectionBox?.height ?? 0,
            },
            failures: settingsFailures,
            passed: settingsFailures.length === 0,
          });
        } catch (err) {
          let screenshotRel = "";
          if (page) {
            const failShotPath = join(
              outDir,
              `error-${currentView}-${viewport.name}-${theme.name}.png`,
            );
            try {
              await page.screenshot({ path: failShotPath });
              screenshotRel = toRepoRelativePath(failShotPath, repoRoot);
            } catch {
              // Best-effort failure screenshot.
            }
          }
          const diag = diagnostics?.snapshot() ?? {
            consoleErrors: [],
            pageErrors: [],
            failedApiRequests: [],
          };
          checks.push({
            id: `${currentView}-${viewport.name}-${theme.name}`,
            viewport: viewport.name,
            theme: theme.name,
            view: currentView,
            screenshot: screenshotRel,
            layout: emptyLayout(viewport),
            ...diag,
            assertions: {},
            failures: [err instanceof Error ? err.message : String(err)],
            passed: false,
          });
        } finally {
          await context.close();
        }
      }
    }

    // 7. Multi-domain (10-domain) pill wrapping & expandable overflow checks on desktop & mobile.
    const upsertRes = await fetch(`${server.baseUrl}/api/curate/upsert`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(EXTRA_MULTI_DOMAIN_BATCH),
    });
    if (!upsertRes.ok) {
      throw new Error(`Failed to seed multi-domain verify batch (HTTP ${upsertRes.status})`);
    }

    const darkTheme = VISUAL_THEMES[1]!;
    for (const viewport of VISUAL_VIEWPORTS) {
      const context = await browser.newContext({
        viewport: { width: viewport.width, height: viewport.height },
        isMobile: viewport.isMobile,
        hasTouch: viewport.hasTouch,
        colorScheme: darkTheme.colorScheme,
      });
      let page: Page | null = null;
      let diagnostics: ReturnType<typeof attachPageDiagnostics> | null = null;

      try {
        await context.addInitScript((themeId: string) => {
          window.localStorage.setItem("pelen-theme", themeId);
        }, darkTheme.themeId);

        page = await context.newPage();
        page.setDefaultTimeout(timeoutMs);
        diagnostics = attachPageDiagnostics(page);

        // Verify GlossaryView's DomainFilterBar handles 10 domains cleanly (collapsed + expanded).
        await page.goto(`${server.baseUrl}/glossary`, { waitUntil: "networkidle" });
        await page.locator('[data-testid="glossary-page-container"]').waitFor({ state: "visible" });
        await page.locator('[data-testid="domain-filter-toggle"]').waitFor({ state: "visible" });
        await waitForStableFrame(page);

        const collapsedPills = await getMinControlHeightPx(
          page,
          '[aria-label="Filter glossary by domain"] button',
        );
        const collapsedExpandedAttr = await page
          .locator('[data-testid="domain-filter-toggle"]')
          .getAttribute("aria-expanded");
        const collapsedLayout = await measureLayoutMetrics(page);
        const collapsedDiag = diagnostics.snapshot();
        const collapsedFailures = evaluateBaseFailures(
          collapsedLayout,
          darkTheme,
          collapsedDiag,
        );

        if (collapsedExpandedAttr !== "false") {
          collapsedFailures.push(
            `Expected collapsed multi-domain toggle aria-expanded="false", got "${collapsedExpandedAttr}"`,
          );
        }
        if (collapsedPills.anyClippedRight) {
          collapsedFailures.push(
            "Multi-domain collapsed pills clipped horizontally outside viewport",
          );
        }
        if (viewport.isMobile && collapsedPills.minHeight < 44) {
          collapsedFailures.push(
            `Mobile multi-domain collapsed pills height < 44px (${collapsedPills.minHeight}px)`,
          );
        }

        const collapsedShot = join(outDir, `multi-domain-collapsed-${viewport.name}-dark.png`);
        await page.screenshot({ path: collapsedShot });

        checks.push({
          id: `multi-domain-collapsed-${viewport.name}-dark`,
          viewport: viewport.name,
          theme: darkTheme.name,
          view: "multi-domain",
          screenshot: toRepoRelativePath(collapsedShot, repoRoot),
          layout: collapsedLayout,
          ...collapsedDiag,
          assertions: {
            visibleButtons: collapsedPills.count,
            anyClippedRight: collapsedPills.anyClippedRight,
            minPillHeight: collapsedPills.minHeight,
          },
          failures: collapsedFailures,
          passed: collapsedFailures.length === 0,
        });

        // Expand all 10 domains on Glossary and verify zero clipping, bounded height, and overflow selection.
        diagnostics.reset();
        await page.locator('[data-testid="domain-filter-toggle"]').click();
        await waitForStableFrame(page);

        const expandedPills = await getMinControlHeightPx(
          page,
          '[aria-label="Filter glossary by domain"] button',
        );
        const expandedAttr = await page
          .locator('[data-testid="domain-filter-toggle"]')
          .getAttribute("aria-expanded");
        const expandedLayout = await measureLayoutMetrics(page);
        const expandedDiag = diagnostics.snapshot();
        const expandedFailures = evaluateBaseFailures(expandedLayout, darkTheme, expandedDiag);

        if (expandedAttr !== "true") {
          expandedFailures.push(
            `Expected expanded multi-domain toggle aria-expanded="true", got "${expandedAttr}"`,
          );
        }
        // 10 domains + "All Domains" + "Show less" = 12 buttons
        if (expandedPills.count !== 12) {
          expandedFailures.push(
            `Expected 12 visible domain buttons when expanded (All Domains + 10 domains + Show less), got ${expandedPills.count}`,
          );
        }
        if (expandedPills.anyClippedRight) {
          expandedFailures.push(
            "Multi-domain expanded pills clipped horizontally outside viewport",
          );
        }
        if (viewport.isMobile && expandedPills.minHeight < 44) {
          expandedFailures.push(
            `Mobile multi-domain expanded pills height < 44px (${expandedPills.minHeight}px)`,
          );
        }
        const filterBarBox = await getBoundingBoxSummary(
          page,
          '[data-testid="domain-filter-bar"]',
        );
        if (!filterBarBox || filterBarBox.height > 200) {
          expandedFailures.push(
            `Expanded domain filter bar grew too tall on Glossary: ${JSON.stringify(filterBarBox)}`,
          );
        }

        const expandedShot = join(outDir, `multi-domain-expanded-${viewport.name}-dark.png`);
        await page.screenshot({ path: expandedShot });

        // Select an overflow domain, collapse, and verify the active domain remains pinned & visible.
        const overflowBtn = page
          .locator('[aria-label="Filter glossary by domain"] button', {
            hasText: "Web Engineering",
          })
          .first();
        await overflowBtn.scrollIntoViewIfNeeded();
        await overflowBtn.click();
        const toggleBtn = page.locator('[data-testid="domain-filter-toggle"]');
        await toggleBtn.scrollIntoViewIfNeeded();
        await toggleBtn.click();
        await waitForStableFrame(page);
        const pinnedSelectedVisible = await page
          .locator('[aria-label="Filter glossary by domain"] button[aria-pressed="true"]', {
            hasText: "Web Engineering",
          })
          .isVisible();
        if (!pinnedSelectedVisible) {
          expandedFailures.push(
            "Selected overflow domain did not stay visible after collapsing Glossary DomainFilterBar",
          );
        }

        // Confirm Review view stays completely free of DomainFilterBar pills even with 10 domains seeded.
        await navigateToRoute(page, viewport, "Review");
        await page.locator('[data-testid="review-flashcard"]').waitFor({ state: "visible" });
        await waitForStableFrame(page);
        const reviewMultiDomainBarCount = await page
          .locator('[data-testid="domain-filter-bar"]')
          .count();
        if (reviewMultiDomainBarCount !== 0) {
          expandedFailures.push(
            `Expected zero DomainFilterBar pills on Review with 10 domains seeded, found ${reviewMultiDomainBarCount}`,
          );
        }

        checks.push({
          id: `multi-domain-expanded-${viewport.name}-dark`,
          viewport: viewport.name,
          theme: darkTheme.name,
          view: "multi-domain",
          screenshot: toRepoRelativePath(expandedShot, repoRoot),
          layout: expandedLayout,
          ...expandedDiag,
          assertions: {
            visibleButtons: expandedPills.count,
            anyClippedRight: expandedPills.anyClippedRight,
            minPillHeight: expandedPills.minHeight,
            filterBarHeight: filterBarBox?.height ?? 0,
            pinnedSelectedVisible,
            reviewStaysPillFreeWith10Domains: reviewMultiDomainBarCount === 0,
          },
          failures: expandedFailures,
          passed: expandedFailures.length === 0,
        });
      } catch (err) {
        checks.push({
          id: `multi-domain-${viewport.name}-dark`,
          viewport: viewport.name,
          theme: darkTheme.name,
          view: "multi-domain",
          screenshot: "",
          layout: emptyLayout(viewport),
          consoleErrors: [],
          pageErrors: [],
          failedApiRequests: [],
          assertions: {},
          failures: [err instanceof Error ? err.message : String(err)],
          passed: false,
        });
      } finally {
        await context.close();
      }
    }

    // 7b. Paginated & bounded-scrollable Recent Curation Runs on Stats (desktop + mobile)
    for (let runIdx = 1; runIdx <= 12; runIdx += 1) {
      const runRes = await fetch(`${server.baseUrl}/api/curate/upsert`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          source: `daily-curate-${String(runIdx).padStart(2, "0")}`,
          summary: `Automated curation batch #${runIdx} across core engineering domains`,
          cards: [],
        }),
      });
      if (!runRes.ok) {
        throw new Error(`Failed to seed curation run #${runIdx} (HTTP ${runRes.status})`);
      }
    }

    for (const viewport of VISUAL_VIEWPORTS) {
      const context = await browser.newContext({
        viewport: { width: viewport.width, height: viewport.height },
        isMobile: viewport.isMobile,
        hasTouch: viewport.hasTouch,
        colorScheme: darkTheme.colorScheme,
      });
      let page: Page | null = null;
      let diagnostics: ReturnType<typeof attachPageDiagnostics> | null = null;

      try {
        await context.addInitScript((themeId: string) => {
          window.localStorage.setItem("pelen-theme", themeId);
        }, darkTheme.themeId);

        page = await context.newPage();
        page.setDefaultTimeout(timeoutMs);
        diagnostics = attachPageDiagnostics(page);

        diagnostics.reset();
        await page.goto(`${server.baseUrl}/stats`, { waitUntil: "networkidle" });
        await page.locator('[data-testid="stats-curation-runs-card"]').waitFor({ state: "visible" });
        await page.locator('[data-testid="stats-curation-runs-card"]').scrollIntoViewIfNeeded();
        await waitForStableFrame(page);

        const page1RowCount = await page.locator('[data-testid="curation-run-row"]').count();
        const page1RangeText =
          (await page.locator('[data-testid="curation-runs-range"]').textContent())?.trim() ?? "";
        const scrollAreaBox = await getBoundingBoxSummary(
          page,
          '[data-testid="curation-runs-scroll-area"]',
        );
        const prevBtnBox = await getBoundingBoxSummary(page, '[data-testid="curation-runs-prev"]');
        const nextBtnBox = await getBoundingBoxSummary(page, '[data-testid="curation-runs-next"]');
        const prevDisabledP1 = await page
          .locator('[data-testid="curation-runs-prev"]')
          .isDisabled();
        const nextDisabledP1 = await page
          .locator('[data-testid="curation-runs-next"]')
          .isDisabled();

        const runsShot = join(outDir, `stats-curation-pagination-${viewport.name}-dark.png`);
        await page.screenshot({ path: runsShot });

        // Scroll page 1 list down before clicking Next, then verify page 2 resets scrollTop to 0
        await page.locator('[data-testid="curation-runs-scroll-area"]').evaluate((el) => {
          el.scrollTop = el.scrollHeight;
        });

        // Navigate to page 2 and verify pagination updates cleanly
        await page.locator('[data-testid="curation-runs-next"]').click();
        await page
          .locator('[data-testid="curation-runs-range"]', { hasText: "Page 2 of 2" })
          .waitFor({ state: "visible" });
        await waitForStableFrame(page);
        const page2ScrollTop = await page
          .locator('[data-testid="curation-runs-scroll-area"]')
          .evaluate((el) => el.scrollTop);
        const page2RowCount = await page.locator('[data-testid="curation-run-row"]').count();
        const page2RangeText =
          (await page.locator('[data-testid="curation-runs-range"]').textContent())?.trim() ?? "";
        const prevDisabledP2 = await page
          .locator('[data-testid="curation-runs-prev"]')
          .isDisabled();
        const nextDisabledP2 = await page
          .locator('[data-testid="curation-runs-next"]')
          .isDisabled();

        // Return to page 1 via Previous button
        await page.locator('[data-testid="curation-runs-prev"]').click();
        await page
          .locator('[data-testid="curation-runs-range"]', { hasText: "Page 1 of 2" })
          .waitFor({ state: "visible" });
        await waitForStableFrame(page);

        const runsLayout = await measureLayoutMetrics(page);
        const runsDiag = diagnostics.snapshot();
        const runsFailures = evaluateBaseFailures(runsLayout, darkTheme, runsDiag);

        if (page2ScrollTop !== 0) {
          runsFailures.push(
            `Expected Curation Runs scroll area to reset to top on page 2, got scrollTop=${page2ScrollTop}`,
          );
        }

        if (page1RowCount !== 10) {
          runsFailures.push(`Expected 10 curation run rows on page 1, got ${page1RowCount}`);
        }
        if (!page1RangeText.includes("Showing 1-10 of") || !page1RangeText.includes("Page 1 of 2")) {
          runsFailures.push(`Unexpected page 1 pagination indicator: "${page1RangeText}"`);
        }
        if (!prevDisabledP1 || nextDisabledP1) {
          runsFailures.push(
            `Expected Previous disabled and Next enabled on page 1 (prevDisabled=${prevDisabledP1}, nextDisabled=${nextDisabledP1})`,
          );
        }
        if (page2RowCount < 1 || !page2RangeText.includes("Showing 11-")) {
          runsFailures.push(
            `Unexpected page 2 curation runs state (rows=${page2RowCount}, range="${page2RangeText}")`,
          );
        }
        if (prevDisabledP2 || !nextDisabledP2) {
          runsFailures.push(
            `Expected Previous enabled and Next disabled on page 2 (prevDisabled=${prevDisabledP2}, nextDisabled=${nextDisabledP2})`,
          );
        }
        if (!scrollAreaBox || scrollAreaBox.height > 440) {
          runsFailures.push(
            `Curation runs scroll area exceeded bounded max height: ${JSON.stringify(scrollAreaBox)}`,
          );
        }
        if (viewport.isMobile) {
          if (!prevBtnBox || prevBtnBox.height < 44 || !nextBtnBox || nextBtnBox.height < 44) {
            runsFailures.push(
              `Mobile curation pagination buttons height < 44px (prev=${prevBtnBox?.height ?? 0}px, next=${nextBtnBox?.height ?? 0}px)`,
            );
          }
        }

        checks.push({
          id: `stats-curation-pagination-${viewport.name}-dark`,
          viewport: viewport.name,
          theme: darkTheme.name,
          view: "stats-curation-pagination",
          screenshot: toRepoRelativePath(runsShot, repoRoot),
          layout: runsLayout,
          ...runsDiag,
          assertions: {
            page1RowCount,
            page2RowCount,
            page1RangeText,
            page2RangeText,
            scrollAreaHeight: scrollAreaBox?.height ?? 0,
            prevBtnHeight: prevBtnBox?.height ?? 0,
            nextBtnHeight: nextBtnBox?.height ?? 0,
          },
          failures: runsFailures,
          passed: runsFailures.length === 0,
        });
      } catch (err) {
        checks.push({
          id: `stats-curation-pagination-${viewport.name}-dark`,
          viewport: viewport.name,
          theme: darkTheme.name,
          view: "stats-curation-pagination",
          screenshot: "",
          layout: emptyLayout(viewport),
          consoleErrors: [],
          pageErrors: [],
          failedApiRequests: [],
          assertions: {},
          failures: [err instanceof Error ? err.message : String(err)],
          passed: false,
        });
      } finally {
        await context.close();
      }
    }

    // 8. Dense-Deck Concept Graph Stress Suite (135 cards across 6 domains, 45-card single domain)
    //    Runs on a fresh isolated ephemeral temp SQLite DB (never touches data/voka.sqlite).
    denseServer = await startVerifyServer({
      repoRoot,
      skipBuild: true,
    });
    const denseSeedRes = await fetch(`${denseServer.baseUrl}/api/curate/upsert`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(buildDenseGraphStressBatch()),
    });
    if (!denseSeedRes.ok) {
      throw new Error(`Failed to seed dense graph stress batch (HTTP ${denseSeedRes.status})`);
    }

    for (const viewport of VISUAL_VIEWPORTS) {
      for (const theme of VISUAL_THEMES) {
        const context = await browser.newContext({
          viewport: { width: viewport.width, height: viewport.height },
          isMobile: viewport.isMobile,
          hasTouch: viewport.hasTouch,
          colorScheme: theme.colorScheme,
        });
        let page: Page | null = null;
        let diagnostics: ReturnType<typeof attachPageDiagnostics> | null = null;

        try {
          await context.addInitScript((themeId: string) => {
            window.localStorage.setItem("pelen-theme", themeId);
          }, theme.themeId);

          page = await context.newPage();
          page.setDefaultTimeout(timeoutMs);
          diagnostics = attachPageDiagnostics(page);

          // 8a. Dense Multi-Domain Overview (135 cards across 6 domains)
          diagnostics.reset();
          await page.goto(`${denseServer.baseUrl}/graph`, { waitUntil: "networkidle" });
          await page.locator('[data-testid="graph-page-container"]').waitFor({ state: "visible" });
          await page.locator('[data-testid="concept-graph-canvas"]').waitFor({ state: "visible" });
          await page.locator('[data-testid="graph-node"]').first().waitFor({ state: "visible" });
          await page.locator('[data-testid="concept-graph-canvas"]').scrollIntoViewIfNeeded();
          await waitForStableFrame(page);

          const overviewGeom = await measureGraphGeometry(page);
          const overviewLayout = await measureLayoutMetrics(page);
          const overviewDiag = diagnostics.snapshot();
          const overviewFailures = evaluateBaseFailures(overviewLayout, theme, overviewDiag);
          appendGraphGeometryFailures(
            overviewFailures,
            overviewGeom,
            `dense-overview-${viewport.name}-${theme.name}`,
          );

          if (overviewGeom.visibleNodeCount < 120) {
            overviewFailures.push(
              `Expected >= 120 dense graph nodes in overview, got ${overviewGeom.visibleNodeCount}`,
            );
          }
          if (overviewGeom.clusterLabelCount < 3) {
            overviewFailures.push(
              `Expected >= 3 non-overlapping domain cluster headings in dense overview, got ${overviewGeom.clusterLabelCount}`,
            );
          }

          const overviewShot = join(
            outDir,
            `dense-graph-overview-${viewport.name}-${theme.name}.png`,
          );
          await page.screenshot({ path: overviewShot });

          // Verify zoom-in LOD reveals crisp non-overlapping node labels, viewport culling drops
          // off-screen nodes from the DOM, batched edge paths keep SVG DOM tiny, and Fit View restores 100%.
          const zoomInBtn = page
            .locator('[aria-label="Graph zoom controls"] button[aria-label="Zoom in"]')
            .first();
          await zoomInBtn.click();
          await zoomInBtn.click();
          await zoomInBtn.click();
          await zoomInBtn.click();
          await waitForStableFrame(page);
          const zoomedGeom = await measureGraphGeometry(page);
          const zoomedCulling = await page.evaluate(() => {
            const svg = document.querySelector('[data-testid="concept-graph-canvas"]');
            return {
              totalNodes: Number(svg?.getAttribute("data-total-nodes") ?? "0"),
              renderedNodes: Number(svg?.getAttribute("data-rendered-nodes") ?? "0"),
              edgeDomEls: document.querySelectorAll('[data-testid="graph-edge"]').length,
            };
          });
          appendGraphGeometryFailures(
            overviewFailures,
            zoomedGeom,
            `dense-overview-zoomed-${viewport.name}-${theme.name}`,
          );
          const zoomedNodeLabels = zoomedGeom.visibleLabelCount - zoomedGeom.clusterLabelCount;
          if (zoomedNodeLabels < 1) {
            overviewFailures.push(
              `Expected zooming in on dense overview to reveal node labels, got ${zoomedNodeLabels}`,
            );
          }
          if (zoomedCulling.renderedNodes >= zoomedCulling.totalNodes) {
            overviewFailures.push(
              `Expected viewport culling when zoomed in on dense graph (rendered=${zoomedCulling.renderedNodes}, total=${zoomedCulling.totalNodes})`,
            );
          }
          if (zoomedCulling.edgeDomEls > 20) {
            overviewFailures.push(
              `Expected batched SVG edge paths (<= 20 DOM elements), got ${zoomedCulling.edgeDomEls}`,
            );
          }

          await page.locator('[data-testid="graph-fit-view-btn"]').click();
          await waitForStableFrame(page);
          const fitZoomReadout =
            (await page.locator('[data-testid="graph-zoom-readout"]').textContent())?.trim() ?? "";
          if (!fitZoomReadout.includes("100%")) {
            overviewFailures.push(
              `Fit View button did not restore 100% zoom (got "${fitZoomReadout}")`,
            );
          }

          // Rapidly tap two nearby distinct nodes (< 20px apart on dense graph) and verify the
          // second node is selected (aria-pressed="true") rather than discarded as a double-click.
          const closestPair = await page.evaluate(() => {
            const circles = Array.from(
              document.querySelectorAll<SVGCircleElement>('[data-testid="graph-node-circle"]'),
            ).map((el) => {
              const r = el.getBoundingClientRect();
              return {
                id: el.getAttribute("data-node-id") ?? "",
                cx: r.left + r.width * 0.5,
                cy: r.top + r.height * 0.5,
              };
            });
            let best: {
              aId: string;
              bId: string;
              ax: number;
              ay: number;
              bx: number;
              by: number;
              dist: number;
            } | null = null;
            for (let i = 0; i < circles.length; i += 1) {
              const a = circles[i]!;
              for (let j = i + 1; j < circles.length; j += 1) {
                const b = circles[j]!;
                const d = Math.hypot(a.cx - b.cx, a.cy - b.cy);
                if (d > 4 && (!best || d < best.dist)) {
                  best = { aId: a.id, bId: b.id, ax: a.cx, ay: a.cy, bx: b.cx, by: b.cy, dist: d };
                }
              }
            }
            return best;
          });
          if (closestPair) {
            await page.mouse.click(closestPair.ax, closestPair.ay);
            await page.mouse.click(closestPair.bx, closestPair.by);
            await waitForStableFrame(page);
            const secondPressed = await page
              .locator(`[data-testid="graph-node"][data-node-id="${closestPair.bId}"]`)
              .getAttribute("aria-pressed");
            const denseRapidZoom =
              (await page.locator('[data-testid="graph-zoom-readout"]').textContent())?.trim() ??
              "";
            if (secondPressed !== "true") {
              overviewFailures.push(
                `Rapid click on nearby dense node ${closestPair.bId} (${closestPair.dist.toFixed(1)}px from ${closestPair.aId}) was discarded (aria-pressed="${secondPressed}")`,
              );
            }
            if (!denseRapidZoom.includes("100%")) {
              overviewFailures.push(
                `Rapid click on nearby dense nodes unexpectedly zoomed (got "${denseRapidZoom}")`,
              );
            }
            // Clear selection cleanly before continuing to 8b.
            const clearBtn = page.locator(
              '[data-testid="graph-inspector-panel"] button[aria-label="Clear selection"]',
            );
            if ((await clearBtn.count()) > 0 && (await clearBtn.isVisible())) {
              await clearBtn.click();
              await waitForStableFrame(page);
            }
          }

          checks.push({
            id: `dense-graph-overview-${viewport.name}-${theme.name}`,
            viewport: viewport.name,
            theme: theme.name,
            view: "graph-dense",
            screenshot: toRepoRelativePath(overviewShot, repoRoot),
            layout: overviewLayout,
            ...overviewDiag,
            assertions: {
              visibleNodeCount: overviewGeom.visibleNodeCount,
              minNodeClearancePx: overviewGeom.minNodeClearancePx,
              clusterLabelCount: overviewGeom.clusterLabelCount,
              visibleLabelCount: overviewGeom.visibleLabelCount,
              zoomedNodeLabels,
              fitZoomReadout,
              overlappingNodes: overviewGeom.overlappingNodePairs.length,
              overlappingLabels: overviewGeom.overlappingLabelPairs.length,
            },
            failures: overviewFailures,
            passed: overviewFailures.length === 0,
          });

          // 8b. Dense Single-Domain View (45 cards in Visual & Media Craft) with a hub selected
          diagnostics.reset();
          const domainToggle = page.locator('[data-testid="domain-filter-toggle"]');
          if ((await domainToggle.count()) > 0 && (await domainToggle.isVisible())) {
            const visualPillCheck = page.locator(
              '[aria-label="Filter concept graph by domain"] button',
              { hasText: "Visual & Media Craft" },
            );
            if ((await visualPillCheck.count()) === 0) {
              await domainToggle.click();
              await waitForStableFrame(page);
            }
          }
          await page
            .locator('[aria-label="Filter concept graph by domain"] button', {
              hasText: "Visual & Media Craft",
            })
            .first()
            .click();
          await waitForStableFrame(page);

          // Select a connected concept on the visible graph so its neighborhood pops.
          await page
            .locator('[data-testid="graph-node"]')
            .first()
            .click();
          await page.locator('[data-testid="concept-graph-canvas"]').scrollIntoViewIfNeeded();
          await waitForStableFrame(page);

          const domainSelGeom = await measureGraphGeometry(page);
          const domainSelLayout = await measureLayoutMetrics(page);
          const domainSelDiag = diagnostics.snapshot();
          const domainSelFailures = evaluateBaseFailures(domainSelLayout, theme, domainSelDiag);
          appendGraphGeometryFailures(
            domainSelFailures,
            domainSelGeom,
            `dense-domain-selected-${viewport.name}-${theme.name}`,
          );

          if (domainSelGeom.visibleNodeCount !== 45) {
            domainSelFailures.push(
              `Expected 45 visible nodes in Visual & Media Craft domain, got ${domainSelGeom.visibleNodeCount}`,
            );
          }
          if (domainSelGeom.visibleLabelCount < 1) {
            domainSelFailures.push(
              "Expected at least the selected node label to render in dense single-domain view",
            );
          }

          const domainSelShot = join(
            outDir,
            `dense-graph-domain-selected-${viewport.name}-${theme.name}.png`,
          );
          await page.screenshot({ path: domainSelShot });

          checks.push({
            id: `dense-graph-domain-selected-${viewport.name}-${theme.name}`,
            viewport: viewport.name,
            theme: theme.name,
            view: "graph-dense",
            screenshot: toRepoRelativePath(domainSelShot, repoRoot),
            layout: domainSelLayout,
            ...domainSelDiag,
            assertions: {
              visibleNodeCount: domainSelGeom.visibleNodeCount,
              minNodeClearancePx: domainSelGeom.minNodeClearancePx,
              visibleLabelCount: domainSelGeom.visibleLabelCount,
              dimmedLabeledNodes: domainSelGeom.dimmedLabeledNodeIds.length,
              edgeBadgeCount: domainSelGeom.edgeBadgeCount,
              overlappingNodes: domainSelGeom.overlappingNodePairs.length,
              overlappingLabels: domainSelGeom.overlappingLabelPairs.length,
            },
            failures: domainSelFailures,
            passed: domainSelFailures.length === 0,
          });

          // 8c. Focus Neighborhood View (ego-graph radial ring layout)
          diagnostics.reset();
          await page.locator('[data-testid="graph-focus-toggle-btn"]').click();
          await page.locator('[data-testid="graph-focus-banner"]').waitFor({ state: "visible" });
          await page.locator('[data-testid="graph-focus-banner"]').scrollIntoViewIfNeeded();
          await waitForStableFrame(page);

          const focusGeom = await measureGraphGeometry(page);
          const focusLayout = await measureLayoutMetrics(page);
          const focusDiag = diagnostics.snapshot();
          const focusFailures = evaluateBaseFailures(focusLayout, theme, focusDiag);
          appendGraphGeometryFailures(
            focusFailures,
            focusGeom,
            `dense-focus-${viewport.name}-${theme.name}`,
          );

          if (focusGeom.visibleNodeCount < 2) {
            focusFailures.push(
              `Expected focal node + connected neighbors in Focus view, got ${focusGeom.visibleNodeCount}`,
            );
          }
          if (focusGeom.visibleLabelCount < 2) {
            focusFailures.push(
              `Expected crisp labels for focal + neighbors in Focus view, got ${focusGeom.visibleLabelCount}`,
            );
          }

          const focusShot = join(
            outDir,
            `dense-graph-focus-${viewport.name}-${theme.name}.png`,
          );
          await page.screenshot({ path: focusShot });

          checks.push({
            id: `dense-graph-focus-${viewport.name}-${theme.name}`,
            viewport: viewport.name,
            theme: theme.name,
            view: "graph-dense",
            screenshot: toRepoRelativePath(focusShot, repoRoot),
            layout: focusLayout,
            ...focusDiag,
            assertions: {
              visibleNodeCount: focusGeom.visibleNodeCount,
              minNodeClearancePx: focusGeom.minNodeClearancePx,
              visibleLabelCount: focusGeom.visibleLabelCount,
              edgeBadgeCount: focusGeom.edgeBadgeCount,
              overlappingNodes: focusGeom.overlappingNodePairs.length,
              overlappingLabels: focusGeom.overlappingLabelPairs.length,
            },
            failures: focusFailures,
            passed: focusFailures.length === 0,
          });
        } catch (err) {
          let screenshotRel = "";
          if (page) {
            const failShotPath = join(
              outDir,
              `error-dense-graph-${viewport.name}-${theme.name}.png`,
            );
            try {
              await page.screenshot({ path: failShotPath });
              screenshotRel = toRepoRelativePath(failShotPath, repoRoot);
            } catch {
              // Best-effort failure screenshot.
            }
          }
          const diag = diagnostics?.snapshot() ?? {
            consoleErrors: [],
            pageErrors: [],
            failedApiRequests: [],
          };
          checks.push({
            id: `dense-graph-${viewport.name}-${theme.name}`,
            viewport: viewport.name,
            theme: theme.name,
            view: "graph-dense",
            screenshot: screenshotRel,
            layout: emptyLayout(viewport),
            ...diag,
            assertions: {},
            failures: [err instanceof Error ? err.message : String(err)],
            passed: false,
          });
        } finally {
          await context.close();
        }
      }
    }
    // 9. Centered Review Progress Bar at 50% crossing fill, 100% fill, and Cram 50% in both light & dark themes.
    const progressSeedRes = await fetch(`${server.baseUrl}/api/curate/upsert`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        source: "verify-visual-progress-states",
        domains: [
          { slug: "progress-probe-light", name: "Progress Probe Light", color: "blue", icon: "layers" },
          { slug: "progress-probe-dark", name: "Progress Probe Dark", color: "amber", icon: "layers" },
        ],
        cards: [
          {
            domain_slug: "progress-probe-light",
            term: "Probe Term Alpha",
            short_definition: "First probe card for 50 percent centered progress fill verification.",
          },
          {
            domain_slug: "progress-probe-light",
            term: "Probe Term Beta",
            short_definition: "Second probe card for 100 percent centered progress fill verification.",
          },
          {
            domain_slug: "progress-probe-dark",
            term: "Probe Term Gamma",
            short_definition: "First dark probe card for 50 percent centered progress fill verification.",
          },
          {
            domain_slug: "progress-probe-dark",
            term: "Probe Term Delta",
            short_definition: "Second dark probe card for 100 percent centered progress fill verification.",
          },
        ],
      }),
    });
    if (!progressSeedRes.ok) {
      throw new Error(`Failed to seed progress probe batch (HTTP ${progressSeedRes.status})`);
    }

    const desktopViewport = VISUAL_VIEWPORTS[0]!;
    for (const theme of VISUAL_THEMES) {
      const probeDomainName =
        theme.name === "light" ? "Progress Probe Light" : "Progress Probe Dark";
      const context = await browser.newContext({
        viewport: { width: desktopViewport.width, height: desktopViewport.height },
        isMobile: false,
        hasTouch: false,
        colorScheme: theme.colorScheme,
      });
      let page: Page | null = null;
      let diagnostics: ReturnType<typeof attachPageDiagnostics> | null = null;

      try {
        await context.addInitScript((themeId: string) => {
          window.localStorage.setItem("pelen-theme", themeId);
        }, theme.themeId);

        page = await context.newPage();
        page.setDefaultTimeout(timeoutMs);
        diagnostics = attachPageDiagnostics(page);

        await page.goto(`${server.baseUrl}/stats`, { waitUntil: "networkidle" });
        await page.getByText(probeDomainName).waitFor({ state: "visible" });
        const probeCard = page
          .locator("div.rounded-xl", { hasText: probeDomainName })
          .filter({ has: page.locator('button:has-text("Study (2)")') })
          .first();
        await probeCard.locator('button:has-text("Study (2)")').click();
        await page.locator('[data-testid="review-active-domain-chip"]').waitFor({ state: "visible" });
        await page.locator('[data-testid="review-flashcard"]').waitFor({ state: "visible" });
        await waitForStableFrame(page);

        // Rate card 1 of 2 -> 50% fill on slim top track and "1 / 2" inside card metadata row
        await page.locator('[data-testid="review-flashcard"] h1').first().click();
        await page.locator('[aria-label="Rate your recall"] button', { hasText: "Good" }).click();
        await page.waitForFunction(
          () =>
            document.querySelector('[data-testid="review-progress-label"]')?.textContent?.trim() ===
            "1 / 2",
        );
        await waitForFiniteAnimations(page, '[data-testid="review-progress-bar"]');
        await waitForStableFrame(page);

        const halfMetrics = await measureSlimProgress(page);
        const halfLayout = await measureLayoutMetrics(page);
        const halfDiag = diagnostics.snapshot();
        const progressFailures = evaluateBaseFailures(halfLayout, theme, halfDiag);
        assertSlimProgress(
          progressFailures,
          halfMetrics,
          50,
          `progress-50-${theme.name}`,
        );
        if (halfMetrics && !halfMetrics.fillClass.includes("bg-primary")) {
          progressFailures.push(
            `Expected primary fill tone in standard mode, got "${halfMetrics.fillClass}"`,
          );
        }

        const halfShotPath = join(outDir, `review-progress-50-desktop-${theme.name}.png`);
        await page.screenshot({ path: halfShotPath });

        // Rate card 2 of 2 using Space key -> 100% fill ("2 / 2") + empty state with Cram button & domain chip
        await page.keyboard.press("Space");
        await page.locator('[aria-label="Rate your recall"] button', { hasText: "Good" }).click();
        await page.locator('button:has-text("Study More (Cram)")').waitFor({ state: "visible" });
        await page.locator('[data-testid="review-active-domain-chip"]').waitFor({ state: "visible" });
        await waitForFiniteAnimations(page, '[data-testid="review-progress-bar"]');
        await waitForStableFrame(page);

        const fullMetrics = await measureSlimProgress(page);
        assertSlimProgress(
          progressFailures,
          fullMetrics,
          100,
          `progress-100-${theme.name}`,
        );
        if (fullMetrics?.text !== "2 / 2") {
          progressFailures.push(
            `Expected empty-state progress label "2 / 2", got "${fullMetrics?.text ?? "missing"}"`,
          );
        }

        // Start Cram mode on the 2-card domain and advance 1 card -> 50% Cram ("info" tone)
        await page.locator('button:has-text("Study More (Cram)")').click();
        await page.locator('[data-testid="review-flashcard"]').waitFor({ state: "visible" });
        await page.locator('[data-testid="review-flashcard"] h1').first().click();
        await page.locator('button:has-text("Got It")').click();
        await page.waitForFunction(
          () =>
            document.querySelector('[data-testid="review-progress-label"]')?.textContent?.trim() ===
            "1 / 2",
        );
        await waitForFiniteAnimations(page, '[data-testid="review-progress-bar"]');
        await waitForStableFrame(page);

        const cramHalfMetrics = await measureSlimProgress(page);
        assertSlimProgress(
          progressFailures,
          cramHalfMetrics,
          50,
          `progress-cram-50-${theme.name}`,
        );
        if (cramHalfMetrics && !cramHalfMetrics.fillClass.includes("bg-info")) {
          progressFailures.push(
            `Expected info fill tone in Cram mode, got "${cramHalfMetrics.fillClass}"`,
          );
        }

        // Also stress-test the mobile 390x844 card metadata row with active domain chip + Cram badge + progress counter
        if (theme.name === "dark") {
          await page.setViewportSize({ width: 390, height: 844 });
          await waitForStableFrame(page);
          const mobileCramLayout = await measureLayoutMetrics(page);
          const mobileCramMeta = await page.evaluate(() => {
            const card = document.querySelector<HTMLElement>('[data-testid="review-flashcard"]');
            const chip = document.querySelector<HTMLElement>(
              '[data-testid="review-active-domain-chip"]',
            );
            const label = document.querySelector<HTMLElement>(
              '[data-testid="review-progress-label"]',
            );
            if (!card || !chip || !label) return { ok: false, reason: "missing elements" };
            const row = label.parentElement;
            const rightCell = row?.children[2] as HTMLElement | undefined;
            const chipRect = chip.getBoundingClientRect();
            const labelRect = label.getBoundingClientRect();
            const rightRect = rightCell?.getBoundingClientRect();
            const cardRect = card.getBoundingClientRect();
            return {
              ok:
                chipRect.right <= labelRect.left + 1 &&
                (!rightRect || labelRect.right <= rightRect.left + 1) &&
                chipRect.left >= cardRect.left - 1 &&
                (!rightRect || rightRect.right <= cardRect.right + 1),
              chipRight: Math.round(chipRect.right),
              labelLeft: Math.round(labelRect.left),
              labelRight: Math.round(labelRect.right),
              rightLeft: rightRect ? Math.round(rightRect.left) : -1,
            };
          });
          if (
            mobileCramLayout.scrollWidth > mobileCramLayout.innerWidth ||
            mobileCramLayout.overflowContainers.length > 0
          ) {
            progressFailures.push(
              `Mobile Cram + active domain chip overflowed horizontally: ${JSON.stringify(mobileCramLayout)}`,
            );
          }
          if (!mobileCramMeta.ok) {
            progressFailures.push(
              `Mobile Cram + active domain chip metadata row collided: ${JSON.stringify(mobileCramMeta)}`,
            );
          }
          await page.screenshot({
            path: join(outDir, "review-cram-domain-mobile-dark.png"),
          });
          await page.setViewportSize({
            width: desktopViewport.width,
            height: desktopViewport.height,
          });
          await waitForStableFrame(page);
        }

        checks.push({
          id: `review-progress-50-desktop-${theme.name}`,
          viewport: "desktop",
          theme: theme.name,
          view: "review-progress",
          screenshot: toRepoRelativePath(halfShotPath, repoRoot),
          layout: halfLayout,
          ...halfDiag,
          assertions: {
            halfText: halfMetrics?.text ?? "missing",
            halfFillPercent: halfMetrics?.fillPercent ?? -1,
            fullText: fullMetrics?.text ?? "missing",
            fullFillPercent: fullMetrics?.fillPercent ?? -1,
            cramHalfText: cramHalfMetrics?.text ?? "missing",
            cramInfoToneVerified: Boolean(cramHalfMetrics?.fillClass.includes("bg-info")),
          },
          failures: progressFailures,
          passed: progressFailures.length === 0,
        });
      } catch (err) {
        checks.push({
          id: `review-progress-50-desktop-${theme.name}`,
          viewport: "desktop",
          theme: theme.name,
          view: "review-progress",
          screenshot: "",
          layout: emptyLayout(desktopViewport),
          consoleErrors: [],
          pageErrors: [],
          failedApiRequests: [],
          assertions: {},
          failures: [err instanceof Error ? err.message : String(err)],
          passed: false,
        });
      } finally {
        await context.close();
      }
    }

    // Deterministic floating voice recording card & cumulative browser dictation verification
    // across desktop (1280x800) and mobile (390x844) using a stubbed SpeechRecognition API.
    const voiceDarkTheme = VISUAL_THEMES.find((t) => t.name === "dark")!;
    for (const viewport of VISUAL_VIEWPORTS) {
      const context = await browser.newContext({
        viewport: { width: viewport.width, height: viewport.height },
        colorScheme: voiceDarkTheme.colorScheme,
        reducedMotion: "no-preference",
      });
      await context.addInitScript(() => {
        window.localStorage.setItem("pelen-theme", "matte-black");
        window.localStorage.setItem("voka-voice-mode", "browser");

        type MockResult = { isFinal: boolean; 0: { transcript: string } };
        let activeInstance: MockSpeechRecognition | null = null;

        class MockSpeechRecognition {
          lang = "en-US";
          continuous = true;
          interimResults = true;
          maxAlternatives = 1;
          onresult: ((ev: { results: MockResult[] }) => void) | null = null;
          onerror: ((ev: { error: string }) => void) | null = null;
          onend: (() => void) | null = null;

          start() {
            activeInstance = this;
          }

          stop() {
            this.onend?.();
          }

          abort() {
            this.onend?.();
          }
        }

        (window as unknown as Record<string, unknown>).SpeechRecognition = MockSpeechRecognition;
        (window as unknown as Record<string, unknown>).__emitMockSpeech = (
          results: MockResult[],
        ) => {
          activeInstance?.onresult?.({ results });
        };
      });

      const page = await context.newPage();
      page.setDefaultTimeout(timeoutMs);
      const diagnostics = attachPageDiagnostics(page);
      try {
        await page.goto(`${server.baseUrl}/chat`, { waitUntil: "networkidle" });
        await page.locator('[data-testid="chat-page-view"]').waitFor({ state: "visible" });
        await waitForStableFrame(page);

        const textarea = page.locator(".voka-chat-composer textarea").first();
        await textarea.fill("Explain");
        const micBtn = page.locator('.voka-chat-composer button[aria-label="Start voice input"]');
        await micBtn.click();

        const recordingCard = page.locator("[data-voice-recording-card]");
        await recordingCard.waitFor({ state: "visible" });
        await waitForStableFrame(page);

        // Emit interim + multi-utterance cumulative final speech results to verify live preview
        // and verify continuous browser dictation does not duplicate earlier sentences.
        await page.evaluate(() => {
          const emit = (
            window as unknown as {
              __emitMockSpeech?: (
                r: Array<{ isFinal: boolean; 0: { transcript: string } }>,
              ) => void;
            }
          ).__emitMockSpeech;
          emit?.([
            { isFinal: true, 0: { transcript: "idempotency" } },
            { isFinal: false, 0: { transcript: "keys in APIs" } },
          ]);
        });
        await recordingCard.getByText("keys in APIs").waitFor({ state: "visible" });
        await waitForStableFrame(page);

        const recordingLayout = await measureLayoutMetrics(page);
        const stopBtnBox = await getBoundingBoxSummary(
          page,
          '.voka-chat-composer button[aria-label="Stop recording"]',
        );
        const recordingShotPath = join(outDir, `chat-voice-recording-${viewport.name}-dark.png`);
        await page.screenshot({ path: recordingShotPath });

        // Emit second cumulative final utterance and stop recording
        await page.evaluate(() => {
          const emit = (
            window as unknown as {
              __emitMockSpeech?: (
                r: Array<{ isFinal: boolean; 0: { transcript: string } }>,
              ) => void;
            }
          ).__emitMockSpeech;
          emit?.([
            { isFinal: true, 0: { transcript: "idempotency" } },
            { isFinal: true, 0: { transcript: "keys in APIs" } },
          ]);
        });
        await page.locator('.voka-chat-composer button[aria-label="Stop recording"]').click();
        await recordingCard.waitFor({ state: "hidden" });
        await waitForStableFrame(page);

        const finalDraft = await textarea.inputValue();
        const voiceDiag = diagnostics.snapshot();
        const voiceFailures = evaluateBaseFailures(recordingLayout, voiceDarkTheme, voiceDiag);

        if (finalDraft !== "Explain idempotency keys in APIs") {
          voiceFailures.push(
            `Expected deduplicated continuous dictation draft "Explain idempotency keys in APIs", got "${finalDraft}"`,
          );
        }
        if (viewport.isMobile) {
          if (!stopBtnBox || stopBtnBox.height < 44 || stopBtnBox.width < 44) {
            voiceFailures.push(
              `Mobile composer Stop recording button < 44px: ${JSON.stringify(stopBtnBox)}`,
            );
          }
        }

        checks.push({
          id: `chat-voice-recording-${viewport.name}-dark`,
          viewport: viewport.name,
          theme: "dark",
          view: "chat",
          screenshot: toRepoRelativePath(recordingShotPath, repoRoot),
          layout: recordingLayout,
          ...voiceDiag,
          assertions: {
            recordingCardVisible: true,
            stopButtonHeight: stopBtnBox?.height ?? 0,
            deduplicatedDraft: finalDraft,
          },
          failures: voiceFailures,
          passed: voiceFailures.length === 0,
        });
      } catch (err) {
        checks.push({
          id: `chat-voice-recording-${viewport.name}-dark`,
          viewport: viewport.name,
          theme: "dark",
          view: "chat",
          screenshot: "",
          layout: emptyLayout(viewport),
          consoleErrors: [],
          pageErrors: [],
          failedApiRequests: [],
          assertions: {},
          failures: [err instanceof Error ? err.message : String(err)],
          passed: false,
        });
      } finally {
        await context.close();
      }
    }
  } finally {
    unregisterSignals();
    await teardownAll();
  }

  const passedChecks = checks.filter((c) => c.passed).length;
  const failedChecks = checks.length - passedChecks;
  const screenshotCount = checks.filter((c) => c.screenshot.length > 0).length;
  const report: VisualReport = {
    suite: "visual",
    generatedAt: new Date().toISOString(),
    mode: server.mode,
    seedPath: toRepoRelativePath(server.seedPath, repoRoot),
    summary: {
      totalChecks: checks.length,
      passedChecks,
      failedChecks,
      screenshotCount,
    },
    passed: failedChecks === 0 && checks.length > 0,
    checks,
  };

  writeFileSync(join(outDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
  return report;
}

const isMain =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
  try {
    const cli = parseVerifyCliArgs(process.argv.slice(2));
    if (cli.help) {
      printUsage();
      process.exit(0);
    }

    const report = await runVisualVerification({
      outDir: cli.outDir,
      forceBuild: cli.forceBuild,
      timeoutMs: cli.timeoutMs,
    });

    for (const check of report.checks) {
      const status = check.passed ? "PASS" : "FAIL";
      console.log(`[${status}] ${check.id} -> ${check.screenshot || "(no screenshot)"}`);
      for (const failure of check.failures) {
        console.error(`  - ${failure}`);
      }
    }

    console.log(
      `verify:visual ${report.passed ? "PASSED" : "FAILED"} (${report.summary.passedChecks}/${report.summary.totalChecks} checks, ${report.summary.screenshotCount} screenshots)`,
    );
    process.exit(report.passed ? 0 : 1);
  } catch (err) {
    console.error(`verify:visual error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
