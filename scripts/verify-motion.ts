import { existsSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Browser, Page, Video } from "playwright";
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

export interface MotionViewportSpec {
  name: "desktop" | "mobile";
  width: number;
  height: number;
  isMobile: boolean;
  hasTouch: boolean;
}

export interface MotionScenarioRecord {
  id: string;
  viewport: MotionViewportSpec["name"];
  reducedMotion: "no-preference" | "reduce";
  video?: {
    path: string;
    bytes: number;
  };
  screenshots: Record<string, string>;
  layoutBeforeFlip: LayoutMetrics;
  layoutAfterFlip: LayoutMetrics;
  layoutWithTutor: LayoutMetrics;
  consoleErrors: string[];
  pageErrors: string[];
  failedApiRequests: string[];
  assertions: Record<string, boolean | number | string>;
  failures: string[];
  passed: boolean;
}

export interface MotionReport {
  suite: "motion";
  generatedAt: string;
  mode: string;
  seedPath: string;
  summary: {
    totalScenarios: number;
    passedScenarios: number;
    failedScenarios: number;
    videoCount: number;
    screenshotCount: number;
  };
  passed: boolean;
  scenarios: MotionScenarioRecord[];
}

export const MOTION_VIEWPORTS: readonly MotionViewportSpec[] = [
  { name: "desktop", width: 1280, height: 800, isMobile: false, hasTouch: false },
  { name: "mobile", width: 390, height: 844, isMobile: true, hasTouch: true },
];

function printUsage(): void {
  console.log(
    [
      "Usage: bun scripts/verify-motion.ts [--out <dir>] [--build] [--timeout <ms>]",
      "",
      "Captures WebM screen recordings and keyframes of the 3D flashcard flip and Card-Aware AI Tutor",
      "drawer on desktop (1280x800) and mobile (390x844), plus prefers-reduced-motion verification.",
    ].join("\n"),
  );
}

async function waitMs(ms: number): Promise<void> {
  await new Promise((resolveTimer) => setTimeout(resolveTimer, ms));
}

async function inspectFlipState(page: Page): Promise<{
  ariaPressed: string | null;
  hasFlippedClass: boolean;
  frontAriaHidden: string | null;
  backAriaHidden: string | null;
  innerTransform: string;
  innerTransitionDuration: string;
  frontOpacity: string;
  backOpacity: string;
  cardWidth: number;
}> {
  return page.evaluate(() => {
    const inner = document.querySelector<HTMLElement>('[data-testid="review-flashcard"]');
    const front = inner?.querySelector<HTMLElement>(".voka-card-face-front") ?? null;
    const back = inner?.querySelector<HTMLElement>(".voka-card-face-back") ?? null;
    const innerStyle = inner ? window.getComputedStyle(inner) : null;
    const frontStyle = front ? window.getComputedStyle(front) : null;
    const backStyle = back ? window.getComputedStyle(back) : null;
    const rect = inner?.getBoundingClientRect();

    return {
      ariaPressed: inner?.getAttribute("aria-pressed") ?? null,
      hasFlippedClass: inner?.classList.contains("is-flipped") ?? false,
      frontAriaHidden: front?.getAttribute("aria-hidden") ?? null,
      backAriaHidden: back?.getAttribute("aria-hidden") ?? null,
      innerTransform: innerStyle?.transform ?? "none",
      innerTransitionDuration: innerStyle?.transitionDuration ?? "0s",
      frontOpacity: frontStyle?.opacity ?? "",
      backOpacity: backStyle?.opacity ?? "",
      cardWidth: rect ? Math.round(rect.width) : 0,
    };
  });
}

async function finalizeVideoArtifact(
  videoHandle: Video | null,
  targetVideoPath: string,
  repoRoot: string,
): Promise<{ path: string; bytes: number } | { error: string } | undefined> {
  if (!videoHandle) return undefined;
  try {
    const rawVideoPath = await videoHandle.path();
    if (!existsSync(rawVideoPath)) {
      return { error: "Playwright did not produce a WebM recording file" };
    }
    renameSync(rawVideoPath, targetVideoPath);
    const bytes = statSync(targetVideoPath).size;
    if (bytes <= 0) {
      rmSync(targetVideoPath, { force: true });
      return { error: "Recorded WebM file was empty (0 bytes)" };
    }
    return {
      path: toRepoRelativePath(targetVideoPath, repoRoot),
      bytes,
    };
  } catch (err) {
    return {
      error: `Failed to finalize WebM video: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

async function runSingleMotionScenario(options: {
  browser: Browser;
  baseUrl: string;
  repoRoot: string;
  outDir: string;
  viewport: MotionViewportSpec;
  reducedMotion: "no-preference" | "reduce";
  recordVideo: boolean;
  timeoutMs: number;
}): Promise<MotionScenarioRecord> {
  const { browser, baseUrl, repoRoot, outDir, viewport, reducedMotion, recordVideo, timeoutMs } =
    options;
  const prefix =
    reducedMotion === "reduce" ? `reduced-motion-${viewport.name}` : `standard-${viewport.name}`;

  const context = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
    isMobile: viewport.isMobile,
    hasTouch: viewport.hasTouch,
    colorScheme: "dark",
    reducedMotion,
    ...(recordVideo
      ? {
          recordVideo: {
            dir: outDir,
            size: { width: viewport.width, height: viewport.height },
          },
        }
      : {}),
  });

  const screenshots: Record<string, string> = {};
  const failures: string[] = [];

  let layoutBeforeFlip: LayoutMetrics = {
    innerWidth: viewport.width,
    scrollWidth: viewport.width,
    overflowX: 0,
    overflowContainers: [],
    themeAttr: null,
    isDarkClass: false,
  };
  let layoutAfterFlip = layoutBeforeFlip;
  let layoutWithTutor = layoutBeforeFlip;
  let assertions: Record<string, boolean | number | string> = {};
  let videoHandle: Video | null = null;
  let diagnostics: ReturnType<typeof attachPageDiagnostics> | null = null;
  let page: Page | null = null;

  try {
    await context.addInitScript(() => {
      window.localStorage.setItem("pelen-theme", "matte-black");
    });

    page = await context.newPage();
    page.setDefaultTimeout(timeoutMs);
    diagnostics = attachPageDiagnostics(page);
    videoHandle = recordVideo ? page.video() : null;

    await page.goto(`${baseUrl}/`, { waitUntil: "networkidle" });
    await page.locator('[data-testid="review-flashcard"]').waitFor({ state: "visible" });
    await page.locator('[data-testid="ask-ai-trigger"]').waitFor({ state: "visible" });
    await waitForStableFrame(page);

    const mediaMatchesReduced = await page.evaluate(
      () => window.matchMedia("(prefers-reduced-motion: reduce)").matches,
    );
    const expectReduced = reducedMotion === "reduce";
    if (mediaMatchesReduced !== expectReduced) {
      failures.push(
        `Expected prefers-reduced-motion=${expectReduced}, got ${mediaMatchesReduced}`,
      );
    }

    const displayedTerm =
      (await page.locator('[data-testid="review-flashcard"] h1').first().textContent())?.trim() ??
      "";
    if (!displayedTerm) {
      failures.push("Displayed flashcard term heading is empty");
    }

    const beforeFlip = await inspectFlipState(page);
    layoutBeforeFlip = await measureLayoutMetrics(page);
    if (beforeFlip.ariaPressed !== "false" || beforeFlip.hasFlippedClass) {
      failures.push("Card should start unflipped (aria-pressed=false)");
    }
    if (
      layoutBeforeFlip.scrollWidth > layoutBeforeFlip.innerWidth ||
      layoutBeforeFlip.overflowContainers.length > 0
    ) {
      failures.push(
        `Pre-flip horizontal overflow: scrollWidth=${layoutBeforeFlip.scrollWidth} innerWidth=${layoutBeforeFlip.innerWidth} containers=${layoutBeforeFlip.overflowContainers.join(",")}`,
      );
    }

    const frontShot = join(outDir, `${prefix}-flip-front.png`);
    await page.screenshot({ path: frontShot });
    screenshots.flipFront = toRepoRelativePath(frontShot, repoRoot);

    // Trigger 3D card flip
    await page.locator('[data-testid="review-flashcard"]').click();

    if (!expectReduced) {
      // Capture a mid-transition keyframe during the 360ms 3D rotateY animation
      await waitMs(130);
      const midShot = join(outDir, `${prefix}-flip-mid.png`);
      await page.screenshot({ path: midShot });
      screenshots.flipMid = toRepoRelativePath(midShot, repoRoot);
    }

    // Wait deterministically for finite flip transitions/animations to settle.
    await page.locator('[aria-label="Rate your recall"]').waitFor({ state: "visible" });
    await waitForFiniteAnimations(page, '[data-testid="review-flashcard"]');

    const afterFlip = await inspectFlipState(page);
    layoutAfterFlip = await measureLayoutMetrics(page);

    if (afterFlip.ariaPressed !== "true" || !afterFlip.hasFlippedClass) {
      failures.push("Card failed to transition to flipped state (aria-pressed=true, .is-flipped)");
    }
    if (afterFlip.frontAriaHidden !== "true" || afterFlip.backAriaHidden !== "false") {
      failures.push(
        `Unexpected front/back aria-hidden after flip: front=${afterFlip.frontAriaHidden} back=${afterFlip.backAriaHidden}`,
      );
    }
    if (!expectReduced && afterFlip.innerTransform === "none") {
      failures.push("Expected 3D rotateY CSS transform matrix after flip in standard motion mode");
    }
    if (expectReduced) {
      if (afterFlip.innerTransform !== "none") {
        failures.push(
          `Expected transform="none" under prefers-reduced-motion: reduce, got "${afterFlip.innerTransform}"`,
        );
      }
      if (afterFlip.backOpacity !== "1" || afterFlip.frontOpacity !== "0") {
        failures.push(
          `Expected opacity swap under reduced motion (front=0, back=1), got front=${afterFlip.frontOpacity}, back=${afterFlip.backOpacity}`,
        );
      }
    }

    const widthDelta = Math.abs(afterFlip.cardWidth - beforeFlip.cardWidth);
    if (widthDelta > 2) {
      failures.push(
        `Card width shifted across flip: before=${beforeFlip.cardWidth}px after=${afterFlip.cardWidth}px`,
      );
    }
    if (
      layoutAfterFlip.scrollWidth > layoutAfterFlip.innerWidth ||
      layoutAfterFlip.overflowContainers.length > 0
    ) {
      failures.push(
        `Post-flip horizontal overflow: scrollWidth=${layoutAfterFlip.scrollWidth} innerWidth=${layoutAfterFlip.innerWidth} containers=${layoutAfterFlip.overflowContainers.join(",")}`,
      );
    }

    const definitionVisible = await page
      .locator(".voka-card-face-back")
      .getByText("Definition")
      .isVisible();
    if (!definitionVisible) {
      failures.push("Card back face Definition section is not visible after flip");
    }

    const ratingButtons = page.locator('[aria-label="Rate your recall"] button');
    const ratingButtonCount = await ratingButtons.count();
    let minRatingHeight = Number.POSITIVE_INFINITY;
    for (let i = 0; i < ratingButtonCount; i += 1) {
      const box = await ratingButtons.nth(i).boundingBox();
      if (box) {
        minRatingHeight = Math.min(minRatingHeight, Math.round(box.height));
      }
    }
    if (ratingButtonCount !== 4) {
      failures.push(`Expected 4 FSRS rating buttons after flip, found ${ratingButtonCount}`);
    }
    if (!Number.isFinite(minRatingHeight) || minRatingHeight < 44) {
      failures.push(`FSRS rating button height < 44px (min=${minRatingHeight}px)`);
    }

    const backShot = join(outDir, `${prefix}-flip-back.png`);
    await page.screenshot({ path: backShot });
    screenshots.flipBack = toRepoRelativePath(backShot, repoRoot);

    // 2. Card-Aware AI Tutor sidebar interaction (@pelen/kit/ui ChatSidebar + ChatPanel + ChatComposer)
    const tutorSidebarSelector = 'aside[aria-label="Ask AI Tutor"]';
    const tutorInputSelector = `${tutorSidebarSelector} textarea`;
    const tutorSendSelector = `${tutorSidebarSelector} button[aria-label="Send message"]`;
    const tutorMessagesSelector = `${tutorSidebarSelector} [role="log"]`;

    await page.locator('[data-testid="ask-ai-trigger"]').click();
    await page.locator(tutorSidebarSelector).waitFor({ state: "visible" });
    await page.locator('[data-testid="ai-tutor-card-context"]').waitFor({ state: "visible" });
    await page.locator(tutorInputSelector).waitFor({ state: "visible" });
    await waitForFiniteAnimations(page, tutorSidebarSelector);

    const cardContextText =
      (await page.locator('[data-testid="ai-tutor-card-context"]').textContent())?.trim() ?? "";
    const contextMatchesTerm = cardContextText.includes(displayedTerm);
    if (!contextMatchesTerm) {
      failures.push(
        `AI Tutor context pill "${cardContextText}" does not contain card term "${displayedTerm}"`,
      );
    }

    const composerFontPx = await page.locator(tutorInputSelector).evaluate((el) => {
      const parsed = Number.parseFloat(window.getComputedStyle(el).fontSize);
      return Number.isFinite(parsed) ? parsed : 0;
    });
    if (viewport.isMobile && composerFontPx < 16) {
      failures.push(
        `Mobile AI Tutor composer font-size (${composerFontPx}px) must be >= 16px`,
      );
    }

    const promptText = expectReduced
      ? "Give me a quick scenario"
      : "Explain with an analogy";
    await page.locator(tutorInputSelector).fill(promptText);
    await page.locator(tutorSendSelector).click();

    const messagesLocator = page.locator(tutorMessagesSelector);
    await messagesLocator.getByText("Offline Tutor Mode for", { exact: false }).waitFor({
      state: "visible",
    });
    await page
      .locator(`${tutorSidebarSelector} button[aria-label="Copy message"]`)
      .waitFor({ state: "attached" });
    await page.waitForFunction(
      (sel: string) => document.querySelector(sel)?.getAttribute("aria-busy") !== "true",
      tutorMessagesSelector,
    );
    await waitForStableFrame(page);

    const messagesText = (await messagesLocator.textContent()) ?? "";
    const replyMatchesCard =
      messagesText.includes("Offline Tutor Mode for") && messagesText.includes(displayedTerm);
    if (!replyMatchesCard) {
      failures.push(
        `AI Tutor offline response did not anchor to displayed card term "${displayedTerm}"`,
      );
    }

    layoutWithTutor = await measureLayoutMetrics(page);
    if (
      layoutWithTutor.scrollWidth > layoutWithTutor.innerWidth ||
      layoutWithTutor.overflowContainers.length > 0
    ) {
      failures.push(
        `Horizontal overflow with AI Tutor open: scrollWidth=${layoutWithTutor.scrollWidth} innerWidth=${layoutWithTutor.innerWidth} containers=${layoutWithTutor.overflowContainers.join(",")}`,
      );
    }

    const tutorShot = join(outDir, `${prefix}-tutor-streamed.png`);
    await page.screenshot({ path: tutorShot });
    screenshots.tutorStreamed = toRepoRelativePath(tutorShot, repoRoot);

    // Close drawer cleanly
    await page.keyboard.press("Escape");
    await page.locator(tutorSidebarSelector).waitFor({ state: "hidden" });
    if (recordVideo) {
      await waitMs(180);
    }

    assertions = {
      displayedTerm,
      reducedMotionMatched: mediaMatchesReduced,
      flippedClassApplied: afterFlip.hasFlippedClass,
      innerTransformAfterFlip: afterFlip.innerTransform,
      cardWidthDeltaPx: widthDelta,
      definitionVisible,
      ratingButtonCount,
      minRatingButtonHeightPx: Number.isFinite(minRatingHeight) ? minRatingHeight : 0,
      cardContextMatchesTerm: contextMatchesTerm,
      composerFontPx,
      replyMatchesCard,
    };
  } catch (err) {
    if (page) {
      const errShot = join(outDir, `${prefix}-error.png`);
      try {
        await page.screenshot({ path: errShot });
        screenshots.error = toRepoRelativePath(errShot, repoRoot);
      } catch {
        // Best-effort failure screenshot.
      }
    }
    failures.push(err instanceof Error ? err.message : String(err));
  } finally {
    try {
      await page?.close();
    } catch {
      // Ignore close error.
    }
    try {
      await context.close();
    } catch {
      // Ignore context close error.
    }
  }

  const diag = diagnostics?.snapshot() ?? {
    consoleErrors: [],
    pageErrors: [],
    failedApiRequests: [],
  };
  if (diag.consoleErrors.length > 0) {
    failures.push(`Console errors: ${diag.consoleErrors.join(" | ")}`);
  }
  if (diag.pageErrors.length > 0) {
    failures.push(`Uncaught page errors: ${diag.pageErrors.join(" | ")}`);
  }
  if (diag.failedApiRequests.length > 0) {
    failures.push(`Failed /api/* requests: ${diag.failedApiRequests.join(" | ")}`);
  }

  let videoInfo: { path: string; bytes: number } | undefined;
  const finalized = await finalizeVideoArtifact(
    videoHandle,
    join(outDir, `journey-${viewport.name}.webm`),
    repoRoot,
  );
  if (finalized) {
    if ("error" in finalized) {
      failures.push(finalized.error);
    } else {
      videoInfo = finalized;
    }
  }

  return {
    id: prefix,
    viewport: viewport.name,
    reducedMotion,
    ...(videoInfo ? { video: videoInfo } : {}),
    screenshots,
    layoutBeforeFlip,
    layoutAfterFlip,
    layoutWithTutor,
    ...diag,
    assertions,
    failures,
    passed: failures.length === 0,
  };
}

export async function runMotionVerification(options: {
  repoRoot?: string;
  outDir?: string;
  forceBuild?: boolean;
  timeoutMs?: number;
} = {}): Promise<MotionReport> {
  const repoRoot = resolve(options.repoRoot ?? getRepoRoot());
  const outDir = prepareOutputDir(repoRoot, options.outDir, ".verify/motion");
  const timeoutMs = options.timeoutMs ?? 15_000;

  const server = await startVerifyServer({
    repoRoot,
    forceBuild: options.forceBuild,
  });

  let browser: Browser | null = null;
  const scenarios: MotionScenarioRecord[] = [];

  const teardownAll = async () => {
    try {
      await browser?.close();
    } finally {
      await server.stop();
    }
  };
  const unregisterSignals = registerShutdownTeardown(teardownAll);

  try {
    browser = await launchVerifyBrowser();

    // Standard motion + WebM recordings on desktop and mobile
    for (const viewport of MOTION_VIEWPORTS) {
      scenarios.push(
        await runSingleMotionScenario({
          browser,
          baseUrl: server.baseUrl,
          repoRoot,
          outDir,
          viewport,
          reducedMotion: "no-preference",
          recordVideo: true,
          timeoutMs,
        }),
      );
    }

    // Reduced-motion functional verification on desktop and mobile
    for (const viewport of MOTION_VIEWPORTS) {
      scenarios.push(
        await runSingleMotionScenario({
          browser,
          baseUrl: server.baseUrl,
          repoRoot,
          outDir,
          viewport,
          reducedMotion: "reduce",
          recordVideo: false,
          timeoutMs,
        }),
      );
    }
  } finally {
    unregisterSignals();
    await teardownAll();
  }

  const passedScenarios = scenarios.filter((s) => s.passed).length;
  const failedScenarios = scenarios.length - passedScenarios;
  const videoCount = scenarios.filter((s) => Boolean(s.video)).length;
  const screenshotCount = scenarios.reduce(
    (sum, s) => sum + Object.keys(s.screenshots).length,
    0,
  );

  const report: MotionReport = {
    suite: "motion",
    generatedAt: new Date().toISOString(),
    mode: server.mode,
    seedPath: toRepoRelativePath(server.seedPath, repoRoot),
    summary: {
      totalScenarios: scenarios.length,
      passedScenarios,
      failedScenarios,
      videoCount,
      screenshotCount,
    },
    passed: failedScenarios === 0 && scenarios.length > 0,
    scenarios,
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

    const report = await runMotionVerification({
      outDir: cli.outDir,
      forceBuild: cli.forceBuild,
      timeoutMs: cli.timeoutMs,
    });

    for (const scenario of report.scenarios) {
      const status = scenario.passed ? "PASS" : "FAIL";
      const videoSuffix = scenario.video
        ? ` | video=${scenario.video.path} (${scenario.video.bytes} bytes)`
        : "";
      console.log(
        `[${status}] ${scenario.id} (${Object.keys(scenario.screenshots).length} shots${videoSuffix})`,
      );
      for (const failure of scenario.failures) {
        console.error(`  - ${failure}`);
      }
    }

    console.log(
      `verify:motion ${report.passed ? "PASSED" : "FAILED"} (${report.summary.passedScenarios}/${report.summary.totalScenarios} scenarios, ${report.summary.videoCount} videos, ${report.summary.screenshotCount} screenshots)`,
    );
    process.exit(report.passed ? 0 : 1);
  } catch (err) {
    console.error(`verify:motion error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
