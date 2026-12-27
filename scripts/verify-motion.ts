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

async function fetchCardMapByTerm(
  baseUrl: string,
): Promise<Map<string, { shortDefinition: string; paraphraseTrigger: string }>> {
  const res = await fetch(`${baseUrl}/api/cards?limit=100`);
  const map = new Map<string, { shortDefinition: string; paraphraseTrigger: string }>();
  if (!res.ok) return map;
  const payload = (await res.json()) as {
    cards: Array<{ term: string; shortDefinition: string; paraphraseTrigger: string }>;
  };
  for (const card of payload.cards) {
    map.set(card.term, {
      shortDefinition: card.shortDefinition,
      paraphraseTrigger: card.paraphraseTrigger,
    });
  }
  return map;
}

async function inspectFlipState(page: Page): Promise<{
  dataFlipped: string | null;
  frontButtonAriaPressed: string | null;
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
    const frontBtn = document.querySelector<HTMLElement>('[data-testid="flashcard-flip-surface"]');
    const front = inner?.querySelector<HTMLElement>(".voka-card-face-front") ?? null;
    const back = inner?.querySelector<HTMLElement>(".voka-card-face-back") ?? null;
    const innerStyle = inner ? window.getComputedStyle(inner) : null;
    const frontStyle = front ? window.getComputedStyle(front) : null;
    const backStyle = back ? window.getComputedStyle(back) : null;
    const rect = inner?.getBoundingClientRect();

    return {
      dataFlipped: inner?.getAttribute("data-flipped") ?? null,
      frontButtonAriaPressed: frontBtn?.getAttribute("aria-pressed") ?? null,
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

    const chatLauncherSelector = 'button[aria-label^="Ask AI Tutor"]';

    await page.goto(`${baseUrl}/`, { waitUntil: "networkidle" });
    await page.locator('[data-testid="review-flashcard"]').waitFor({ state: "visible" });
    await page.locator(chatLauncherSelector).waitFor({ state: "visible" });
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

    const reviewDomainPillsCount = await page.locator('[data-testid="domain-filter-bar"]').count();
    if (reviewDomainPillsCount !== 0) {
      failures.push(`Expected zero domain pills on Review, found ${reviewDomainPillsCount}`);
    }
    const showAnswerCount = await page.locator('button:has-text("Show Answer")').count();
    if (showAnswerCount !== 0) {
      failures.push(`Expected Show Answer button to be removed, found ${showAnswerCount}`);
    }
    const ghostFlipVisible = await page
      .locator('header [data-testid="review-flip-direction-toggle"]')
      .isVisible();
    if (!ghostFlipVisible) {
      failures.push("Ghost flip direction icon button was not visible in AppHeader on Review");
    }
    const centeredProgressText =
      (await page.locator('[data-testid="review-progress-label"]').textContent())?.trim() ?? "";
    if (!/^\d+\s*\/\s*\d+$/.test(centeredProgressText)) {
      failures.push(`Card progress label invalid: "${centeredProgressText}"`);
    }
    const recallPlacement = await page.evaluate(() => {
      const section = document.querySelector<HTMLElement>('[data-testid="active-recall-section"]');
      const card = document.querySelector<HTMLElement>('[data-testid="review-flashcard"]');
      const bottomBar = document.querySelector<HTMLElement>('[data-testid="review-bottom-bar"]');
      return {
        labelCount: section ? section.querySelectorAll("label").length : -1,
        outsideCard: Boolean(section && card && !card.contains(section)),
        insideBottomBar: Boolean(section && bottomBar?.contains(section)),
      };
    });
    const recallLabelCount = recallPlacement.labelCount;
    if (recallLabelCount !== 0) {
      failures.push(`Expected zero <label> elements in Active Recall, found ${recallLabelCount}`);
    }
    if (!recallPlacement.outsideCard || !recallPlacement.insideBottomBar) {
      failures.push(
        `Active Recall composer must sit outside flashcard inside bottom bar: ${JSON.stringify(recallPlacement)}`,
      );
    }

    const unflippedLauncherBox = await page.locator(chatLauncherSelector).first().boundingBox();
    const unflippedComposerBox = await page
      .locator('[data-testid="active-recall-composer"]')
      .first()
      .boundingBox();
    if (unflippedLauncherBox && unflippedComposerBox) {
      const overlapX =
        Math.min(
          unflippedLauncherBox.x + unflippedLauncherBox.width,
          unflippedComposerBox.x + unflippedComposerBox.width,
        ) - Math.max(unflippedLauncherBox.x, unflippedComposerBox.x);
      const overlapY =
        Math.min(
          unflippedLauncherBox.y + unflippedLauncherBox.height,
          unflippedComposerBox.y + unflippedComposerBox.height,
        ) - Math.max(unflippedLauncherBox.y, unflippedComposerBox.y);
      if (overlapX > 0 && overlapY > 0) {
        failures.push(
          `ChatLauncher overlaps unflipped bottom recall composer: launcher=${JSON.stringify(unflippedLauncherBox)} composer=${JSON.stringify(unflippedComposerBox)}`,
        );
      }
    }

    const beforeFlip = await inspectFlipState(page);
    layoutBeforeFlip = await measureLayoutMetrics(page);
    if (
      beforeFlip.dataFlipped !== "false" ||
      beforeFlip.frontButtonAriaPressed !== "false" ||
      beforeFlip.hasFlippedClass
    ) {
      failures.push("Card should start unflipped (data-flipped=false, aria-pressed=false)");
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

    // Exercise multiline Shift+Enter recall composer growth and dynamic ChatLauncher clearance
    const initialRecallInput = page.locator('[data-testid="active-recall-input"]');
    await initialRecallInput.click();
    for (let i = 0; i < 5; i += 1) {
      if (i > 0) await page.keyboard.press("Shift+Enter");
      await page.keyboard.type(`Multiline recall check line ${i + 1}`);
    }
    await waitForStableFrame(page);
    const multilineBox = await initialRecallInput.boundingBox();
    const multilineComposerBox = await page
      .locator('[data-testid="active-recall-composer"]')
      .first()
      .boundingBox();
    const multilineBottomBarBox = await page
      .locator('[data-testid="review-bottom-bar"]')
      .first()
      .boundingBox();
    const multilineLauncherBox = await page.locator(chatLauncherSelector).first().boundingBox();
    const multilineLayout = await measureLayoutMetrics(page);
    const multilineClearedLauncher = Boolean(
      multilineBox &&
        multilineBox.height > 44 &&
        multilineBox.height <= 122 &&
        multilineLayout.scrollWidth <= multilineLayout.innerWidth &&
        multilineLayout.overflowContainers.length === 0 &&
        (!multilineLauncherBox ||
          !multilineComposerBox ||
          Math.min(
            multilineLauncherBox.x + multilineLauncherBox.width,
            multilineComposerBox.x + multilineComposerBox.width,
          ) <= Math.max(multilineLauncherBox.x, multilineComposerBox.x) ||
          Math.min(
            multilineLauncherBox.y + multilineLauncherBox.height,
            multilineComposerBox.y + multilineComposerBox.height,
          ) <= Math.max(multilineLauncherBox.y, multilineComposerBox.y)),
    );
    if (!multilineClearedLauncher) {
      failures.push(
        `Multiline active recall growth/clearance failed: input=${JSON.stringify(multilineBox)} composer=${JSON.stringify(multilineComposerBox)} launcher=${JSON.stringify(multilineLauncherBox)} overflowX=${multilineLayout.overflowX}`,
      );
    }
    if (
      viewport.isMobile &&
      multilineLauncherBox &&
      multilineBottomBarBox &&
      multilineLauncherBox.y + multilineLauncherBox.height > multilineBottomBarBox.y + 2
    ) {
      failures.push(
        `Mobile ChatLauncher failed to clear expanded multiline bottom bar: launcher=${JSON.stringify(multilineLauncherBox)} bottomBar=${JSON.stringify(multilineBottomBarBox)}`,
      );
    }
    await initialRecallInput.fill("");
    await waitForStableFrame(page);

    // Trigger 3D card flip by clicking/tapping the flashcard surface directly
    await page.locator('[data-testid="review-flashcard"] h1').first().click();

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

    if (afterFlip.dataFlipped !== "true" || !afterFlip.hasFlippedClass) {
      failures.push("Card failed to transition to flipped state (data-flipped=true, .is-flipped)");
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
    const launcherBoxFlipped = await page.locator(chatLauncherSelector).first().boundingBox();
    const ratingBarBox = await page
      .locator('[aria-label="Rate your recall"]')
      .first()
      .boundingBox();
    if (launcherBoxFlipped && ratingBarBox) {
      const overlapX =
        Math.min(
          launcherBoxFlipped.x + launcherBoxFlipped.width,
          ratingBarBox.x + ratingBarBox.width,
        ) - Math.max(launcherBoxFlipped.x, ratingBarBox.x);
      const overlapY =
        Math.min(
          launcherBoxFlipped.y + launcherBoxFlipped.height,
          ratingBarBox.y + ratingBarBox.height,
        ) - Math.max(launcherBoxFlipped.y, ratingBarBox.y);
      if (overlapX > 0 && overlapY > 0) {
        failures.push(
          `ChatLauncher overlaps flipped FSRS rating bar: launcher=${JSON.stringify(launcherBoxFlipped)} ratingBar=${JSON.stringify(ratingBarBox)}`,
        );
      }
    }

    const backShot = join(outDir, `${prefix}-flip-back.png`);
    await page.screenshot({ path: backShot });
    screenshots.flipBack = toRepoRelativePath(backShot, repoRoot);

    // 2. Card-Aware AI Tutor sidebar interaction opened via floating ChatLauncher
    const tutorSidebarSelector = "aside.voka-tutor-sidebar";
    const tutorInputSelector = `${tutorSidebarSelector} textarea`;
    const tutorSendSelector = `${tutorSidebarSelector} button[aria-label="Send message"]`;
    const tutorVoiceMicSelector = `${tutorSidebarSelector} button[aria-label="Start voice input"]`;
    const tutorMessagesSelector = `${tutorSidebarSelector} [role="log"]`;
    const tutorExpandSelector = `${tutorSidebarSelector} a[href="/chat"]`;

    await page.locator(chatLauncherSelector).click();
    await page.locator(tutorSidebarSelector).waitFor({ state: "visible" });
    await page.locator('[data-testid="ai-tutor-card-context"]').waitFor({ state: "visible" });
    await page.locator(tutorInputSelector).waitFor({ state: "visible" });
    await page.locator(tutorVoiceMicSelector).waitFor({ state: "visible" });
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

    // 3. Expand sidebar conversation directly into full /chat view via expandHref="/chat"
    await page.locator(tutorExpandSelector).click();
    await page.locator('[data-testid="chat-page-view"]').waitFor({ state: "visible" });
    await page.locator(tutorSidebarSelector).waitFor({ state: "hidden" });
    await waitForFiniteAnimations(
      page,
      viewport.isMobile ? 'nav[aria-label="Mobile navigation"]' : "header",
    );
    await waitForStableFrame(page);

    const expandedPath = new URL(page.url()).pathname;
    const launcherHiddenOnChat = (await page.locator(chatLauncherSelector).count()) === 0;
    const expandedMessagesText =
      (await page.locator('.voka-chat-panel [role="log"]').textContent()) ?? "";
    const expandedPreservedReply =
      expandedMessagesText.includes("Offline Tutor Mode for") &&
      expandedMessagesText.includes(displayedTerm);
    const expandedCardContextVisible = await page
      .locator('[data-testid="chat-page-view"] [data-testid="ai-tutor-card-context"]')
      .isVisible();

    if (expandedPath !== "/chat") {
      failures.push(`Expected expandHref to navigate to /chat, got "${expandedPath}"`);
    }
    if (!launcherHiddenOnChat) {
      failures.push("Floating ChatLauncher remained visible after expanding to /chat");
    }
    if (!expandedPreservedReply || !expandedCardContextVisible) {
      failures.push(
        `Expanding to /chat did not preserve card tutor conversation (preservedReply=${expandedPreservedReply}, cardContextVisible=${expandedCardContextVisible})`,
      );
    }
    if (viewport.isMobile) {
      const dismissBtnBox = await page
        .locator(
          '[data-testid="chat-page-view"] button[aria-label="Switch to general Voka chat"]',
        )
        .first()
        .boundingBox();
      if (!dismissBtnBox || dismissBtnBox.width < 44 || dismissBtnBox.height < 44) {
        failures.push(
          `Mobile expanded card-context dismiss button touch target < 44x44px: ${JSON.stringify(dismissBtnBox)}`,
        );
      }
    }

    const layoutExpandedChat = await measureLayoutMetrics(page);
    if (
      layoutExpandedChat.scrollWidth > layoutExpandedChat.innerWidth ||
      layoutExpandedChat.overflowContainers.length > 0
    ) {
      failures.push(
        `Horizontal overflow on expanded /chat view: scrollWidth=${layoutExpandedChat.scrollWidth} innerWidth=${layoutExpandedChat.innerWidth} containers=${layoutExpandedChat.overflowContainers.join(",")}`,
      );
    }

    const expandedShot = join(outDir, `${prefix}-chat-expanded.png`);
    await page.screenshot({ path: expandedShot });
    screenshots.chatExpanded = toRepoRelativePath(expandedShot, repoRoot);

    // 4. Verify general-chat continuity across ChatSidebar -> expandHref="/chat" -> follow-up -> Stats reopen
    if (viewport.isMobile) {
      await page
        .locator('nav[aria-label="Mobile navigation"] a', { hasText: "Stats" })
        .first()
        .click();
    } else {
      await page
        .locator('header nav[aria-label="Main"] a', { hasText: "Stats" })
        .first()
        .click();
    }
    await page.locator('h1:has-text("Stats")').waitFor({ state: "visible" });
    await page.locator(chatLauncherSelector).click();
    await page.locator(tutorSidebarSelector).waitFor({ state: "visible" });
    await page.locator(tutorInputSelector).fill("First general question");
    await page.locator(tutorSendSelector).click();
    await page
      .locator(tutorMessagesSelector)
      .getByText('You said: "First general question"', { exact: false })
      .waitFor({ state: "visible" });
    await page.waitForFunction(
      (sel: string) => document.querySelector(sel)?.getAttribute("aria-busy") !== "true",
      tutorMessagesSelector,
    );
    await page.locator(tutorExpandSelector).click();
    await page.locator('[data-testid="chat-page-view"]').waitFor({ state: "visible" });
    await page.locator(".voka-chat-panel textarea").fill("Second general follow-up");
    await page.locator('.voka-chat-panel button[aria-label="Send message"]').click();
    await page
      .locator('.voka-chat-panel [role="log"]')
      .getByText('You said: "Second general follow-up"', { exact: false })
      .waitFor({ state: "visible" });
    await page.waitForFunction(
      () =>
        document.querySelector('.voka-chat-panel [role="log"]')?.getAttribute("aria-busy") !==
        "true",
    );
    // Return to Stats and reopen drawer: verify both turns stay synchronized (no stale sidebar state).
    if (viewport.isMobile) {
      await page
        .locator('nav[aria-label="Mobile navigation"] a', { hasText: "Stats" })
        .first()
        .click();
    } else {
      await page
        .locator('header nav[aria-label="Main"] a', { hasText: "Stats" })
        .first()
        .click();
    }
    await page.locator(chatLauncherSelector).click();
    await page.locator(tutorSidebarSelector).waitFor({ state: "visible" });
    const syncedSidebarText = (await page.locator(tutorMessagesSelector).textContent()) ?? "";
    const generalSyncOk =
      syncedSidebarText.includes('You said: "First general question"') &&
      syncedSidebarText.includes('You said: "Second general follow-up"');
    if (!generalSyncOk) {
      failures.push("General chat sidebar was stale after continuing conversation on /chat");
    }
    await page.keyboard.press("Escape");
    await page.locator(tutorSidebarSelector).waitFor({ state: "hidden" });

    // 3. Active Recall AI Grading Motion Verification:
    //    Navigate back to Review (card 1 is still unrated at top of due queue) and verify:
    //    (a) Incorrect explanation -> flip open without Auto-Easy, then manual Good advance
    //    (b) Accurate explanation -> celebratory flip + Auto-Easy (rating 4) auto-advance
    //    (c) Accurate explanation + Stay & inspect -> cancels Auto-Easy (no stale rating)
    const cardMap = await fetchCardMapByTerm(baseUrl);

    if (viewport.isMobile) {
      await page
        .locator('nav[aria-label="Mobile navigation"] a', { hasText: "Review" })
        .first()
        .click();
    } else {
      await page
        .locator('header nav[aria-label="Main"] a', { hasText: "Review" })
        .first()
        .click();
    }
    await page.locator('[data-testid="review-flashcard"]').waitFor({ state: "visible" });
    await page.locator('[data-testid="active-recall-input"]').waitFor({ state: "visible" });
    await waitForStableFrame(page);

    // Verify Space key still flips the card cleanly when focus is not inside the recall composer
    await page.keyboard.press("Space");
    await page.locator('[aria-label="Rate your recall"]').waitFor({ state: "visible" });
    await waitForFiniteAnimations(page, '[data-testid="review-flashcard"]');
    const spaceFlippedToBack =
      (await page.locator('[data-testid="review-flashcard"]').getAttribute("data-flipped")) ===
      "true";
    await page.keyboard.press("Space");
    await page.locator('[data-testid="active-recall-input"]').waitFor({ state: "visible" });
    await waitForFiniteAnimations(page, '[data-testid="review-flashcard"]');
    const spaceFlippedBackToFront =
      (await page.locator('[data-testid="review-flashcard"]').getAttribute("data-flipped")) ===
      "false";
    if (!spaceFlippedToBack || !spaceFlippedBackToFront) {
      failures.push(
        `Space keyboard shortcut failed to toggle card flip (toBack=${spaceFlippedToBack}, toFront=${spaceFlippedBackToFront})`,
      );
    }

    // 3a. Typing spaces, rating keys (1-4), and IME composition Enter inside explain input must NEVER flip or submit
    const recallInput = page.locator('[data-testid="active-recall-input"]');
    await recallInput.click();
    await recallInput.type("completely wrong guess 1234 ", { delay: 4 });
    let gradeRequestsDuringIme = 0;
    const onGradeReqIme = (req: import("playwright").Request) => {
      if (req.url().includes("/api/review/grade") && req.method() === "POST") {
        gradeRequestsDuringIme += 1;
      }
    };
    page.on("request", onGradeReqIme);
    await recallInput.evaluate((el) => {
      el.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
          isComposing: true,
        }),
      );
    });
    await waitMs(80);
    page.off("request", onGradeReqIme);
    const imeCompositionIgnored = gradeRequestsDuringIme === 0;
    if (!imeCompositionIgnored) {
      failures.push("IME composing Enter unexpectedly submitted active recall grading");
    }

    const stayedUnflippedWhileTyping =
      (await page.locator('[data-testid="review-flashcard"]').getAttribute("data-flipped")) ===
      "false";
    if (!stayedUnflippedWhileTyping) {
      failures.push("Typing spaces/digits in Active Recall input flipped the card prematurely");
    }

    await page.locator('[data-testid="active-recall-submit"]').click();
    await page
      .locator('[data-testid="active-recall-feedback"][data-verdict="incorrect"]')
      .waitFor({ state: "visible" });
    await waitForFiniteAnimations(page, '[data-testid="review-flashcard"]');

    const autoEasyShownOnIncorrect = await page
      .locator('[data-testid="auto-easy-banner"]')
      .isVisible();
    if (autoEasyShownOnIncorrect) {
      failures.push("Auto-Easy banner appeared after an incorrect active recall attempt");
    }

    const layoutRecallIncorrect = await measureLayoutMetrics(page);
    if (
      layoutRecallIncorrect.scrollWidth > layoutRecallIncorrect.innerWidth ||
      layoutRecallIncorrect.overflowContainers.length > 0
    ) {
      failures.push(
        `Horizontal overflow on incorrect active recall feedback: scrollWidth=${layoutRecallIncorrect.scrollWidth} innerWidth=${layoutRecallIncorrect.innerWidth}`,
      );
    }

    const recallIncorrectShot = join(outDir, `${prefix}-recall-incorrect.png`);
    await page.screenshot({ path: recallIncorrectShot });
    screenshots.recallIncorrect = toRepoRelativePath(recallIncorrectShot, repoRoot);

    // Rate manually with Good (3) to advance to the next card and verify live nav due badge update
    const reviewNavLinkSelector = viewport.isMobile
      ? 'nav[aria-label="Mobile navigation"] a[href="/"]'
      : 'header nav[aria-label="Main"] a[href="/"]';
    const activePage = page;
    const readReviewNavDueCount = async (): Promise<number | null> => {
      const text = (await activePage.locator(reviewNavLinkSelector).first().textContent()) ?? "";
      const match = text.match(/\d+/);
      return match ? Number(match[0]) : null;
    };
    const dueBadgeBeforeRate = await readReviewNavDueCount();

    const goodButton = page.locator('[aria-label="Rate your recall"] button', {
      hasText: "Good",
    });
    await goodButton.click();
    await page.waitForFunction(
      (prevTerm: string) => {
        const heading = document
          .querySelector('[data-testid="review-flashcard"] h1')
          ?.textContent?.trim();
        return Boolean(heading) && heading !== prevTerm;
      },
      displayedTerm,
    );
    await waitForStableFrame(page);

    const dueBadgeAfterRate = await readReviewNavDueCount();
    const liveDueBadgeUpdated =
      dueBadgeBeforeRate !== null &&
      dueBadgeAfterRate !== null &&
      dueBadgeAfterRate === dueBadgeBeforeRate - 1;
    if (!liveDueBadgeUpdated) {
      failures.push(
        `Review nav due badge did not decrement live after rating without reload (before=${dueBadgeBeforeRate}, after=${dueBadgeAfterRate})`,
      );
    }

    // 3b. Celebratory correct flip + Auto-Easy (rating 4) auto-advance
    const card2Term =
      (await page.locator('[data-testid="review-flashcard"] h1').first().textContent())?.trim() ??
      "";
    const card2Info = cardMap.get(card2Term);
    const card2Explanation = card2Info
      ? `${card2Info.shortDefinition} ${card2Info.paraphraseTrigger}`.trim()
      : "Accurate explanation matching the core definition and paraphrase trigger.";

    const autoEasyAnswerPromise = page.waitForResponse(
      (res) =>
        res.url().includes("/api/review/answer") &&
        res.request().method() === "POST" &&
        res.status() === 200,
      { timeout: timeoutMs },
    );

    await recallInput.fill(card2Explanation);
    await page.locator('[data-testid="active-recall-submit"]').click();
    await page
      .locator('[data-testid="active-recall-feedback"][data-verdict="correct"]')
      .waitFor({ state: "visible" });
    await page.locator('[data-testid="auto-easy-banner"]').waitFor({ state: "visible" });
    await waitMs(expectReduced ? 120 : 420);

    const celebrateState = await page.evaluate(() => {
      const back = document.querySelector<HTMLElement>(".voka-card-face-back");
      const sparkle = document.querySelector<HTMLElement>(".voka-celebrate-sparkle");
      return {
        hasCelebrateClass: back?.classList.contains("voka-card-celebrate") ?? false,
        backAnimationName: back ? window.getComputedStyle(back).animationName : "",
        sparkleDisplay: sparkle ? window.getComputedStyle(sparkle).display : "none",
      };
    });

    if (!celebrateState.hasCelebrateClass) {
      failures.push("Expected .voka-card-celebrate class on back face after correct recall");
    }
    if (expectReduced) {
      if (celebrateState.backAnimationName !== "none") {
        failures.push(
          `Expected .voka-card-celebrate animationName="none" under reduced motion, got "${celebrateState.backAnimationName}"`,
        );
      }
      if (celebrateState.sparkleDisplay !== "none") {
        failures.push(
          `Expected sparkles hidden under reduced motion, got display="${celebrateState.sparkleDisplay}"`,
        );
      }
    }

    const layoutRecallCorrect = await measureLayoutMetrics(page);
    if (
      layoutRecallCorrect.scrollWidth > layoutRecallCorrect.innerWidth ||
      layoutRecallCorrect.overflowContainers.length > 0
    ) {
      failures.push(
        `Horizontal overflow on celebratory active recall feedback: scrollWidth=${layoutRecallCorrect.scrollWidth} innerWidth=${layoutRecallCorrect.innerWidth}`,
      );
    }

    const recallCorrectShot = join(outDir, `${prefix}-recall-correct.png`);
    await page.screenshot({ path: recallCorrectShot });
    screenshots.recallCorrect = toRepoRelativePath(recallCorrectShot, repoRoot);

    // Wait for Auto-Easy to submit rating 4 and advance automatically to card 3
    const autoEasyAnswerRes = await autoEasyAnswerPromise;
    const autoEasyRequestBody = autoEasyAnswerRes.request().postDataJSON() as {
      cardId?: number;
      rating?: number;
    };
    const autoEasySubmittedRating4 = autoEasyRequestBody?.rating === 4;
    if (!autoEasySubmittedRating4) {
      failures.push(
        `Expected Auto-Easy to submit rating=4, got ${JSON.stringify(autoEasyRequestBody)}`,
      );
    }

    await page.waitForFunction(
      (prevTerm: string) => {
        const heading = document
          .querySelector('[data-testid="review-flashcard"] h1')
          ?.textContent?.trim();
        return Boolean(heading) && heading !== prevTerm;
      },
      card2Term,
    );
    await waitForStableFrame(page);

    // 3c. Verify cancelling Auto-Easy keeps card open AND emits zero POST /api/review/answer requests
    const card3Term =
      (await page.locator('[data-testid="review-flashcard"] h1').first().textContent())?.trim() ??
      "";
    const card3Info = cardMap.get(card3Term);
    const card3Explanation = card3Info
      ? `${card3Info.shortDefinition} ${card3Info.paraphraseTrigger}`.trim()
      : "Accurate explanation matching the core definition and paraphrase trigger.";

    let answerRequestsAfterCancel = 0;
    const onAnswerAfterCancel = (req: import("playwright").Request) => {
      if (req.url().includes("/api/review/answer") && req.method() === "POST") {
        answerRequestsAfterCancel += 1;
      }
    };

    await recallInput.fill(card3Explanation);
    await page.locator('[data-testid="active-recall-submit"]').click();
    await page.locator('[data-testid="cancel-auto-easy"]').waitFor({ state: "visible" });
    page.on("request", onAnswerAfterCancel);
    await page.locator('[data-testid="cancel-auto-easy"]').click();
    await page.locator('[data-testid="auto-easy-paused"]').waitFor({ state: "visible" });
    await waitMs(2100);
    page.off("request", onAnswerAfterCancel);

    const card3FlippedAfterCancel =
      (await page.locator('[data-testid="review-flashcard"]').getAttribute("data-flipped")) ===
      "true";
    const card3BackTitleAfterCancel =
      (await page.locator('[data-testid="review-flashcard"] h2').first().textContent())?.trim() ??
      "";
    const cancelKeptCardOpen =
      card3FlippedAfterCancel &&
      card3BackTitleAfterCancel === card3Term &&
      answerRequestsAfterCancel === 0;
    if (!cancelKeptCardOpen) {
      failures.push(
        `Cancelling Auto-Easy failed (flipped=${card3FlippedAfterCancel}, backTitle="${card3BackTitleAfterCancel}", expected="${card3Term}", answerRequests=${answerRequestsAfterCancel})`,
      );
    }

    // 5. Verify Glossary-card tutor expand preserves transcript and card context on /chat
    if (viewport.isMobile) {
      await page
        .locator('nav[aria-label="Mobile navigation"] a', { hasText: "Glossary" })
        .first()
        .click();
    } else {
      await page
        .locator('header nav[aria-label="Main"] a', { hasText: "Glossary" })
        .first()
        .click();
    }
    await page.locator("article button").first().waitFor({ state: "visible" });
    const glossaryTerm = (await page.locator("article h2").first().textContent())?.trim() ?? "";
    await page.locator("article button").first().click();
    const detailDialog = page.locator('[role="dialog"]').first();
    await detailDialog.waitFor({ state: "visible" });
    await detailDialog.locator(chatLauncherSelector).click();
    await detailDialog.waitFor({ state: "hidden" });
    await page.locator(tutorSidebarSelector).waitFor({ state: "visible" });
    await page.locator(tutorInputSelector).fill("Explain with an analogy");
    await page.locator(tutorSendSelector).click();
    await page
      .locator(tutorMessagesSelector)
      .getByText("Offline Tutor Mode for", { exact: false })
      .waitFor({ state: "visible" });
    await page.waitForFunction(
      (sel: string) => document.querySelector(sel)?.getAttribute("aria-busy") !== "true",
      tutorMessagesSelector,
    );
    await page.locator(tutorExpandSelector).click();
    await page.locator('[data-testid="chat-page-view"]').waitFor({ state: "visible" });
    await page.locator(tutorSidebarSelector).waitFor({ state: "hidden" });
    const glossaryExpandedLog =
      (await page.locator('.voka-chat-panel [role="log"]').textContent()) ?? "";
    const glossaryExpandPreserved =
      glossaryExpandedLog.includes("Offline Tutor Mode for") &&
      (glossaryTerm ? glossaryExpandedLog.includes(glossaryTerm) : true);
    if (!glossaryExpandPreserved) {
      failures.push(
        `Expanding Glossary card tutor for "${glossaryTerm}" to /chat lost transcript`,
      );
    }

    if (recordVideo) {
      await waitMs(180);
    }

    assertions = {
      displayedTerm,
      zeroReviewDomainPills: reviewDomainPillsCount === 0,
      showAnswerRemoved: showAnswerCount === 0,
      ghostFlipVisible,
      centeredProgressText,
      zeroRecallLabels: recallLabelCount === 0,
      recallOutsideCardInBottomBar:
        recallPlacement.outsideCard && recallPlacement.insideBottomBar,
      multilineClearedLauncher,
      spaceKeyFlipVerified: spaceFlippedToBack && spaceFlippedBackToFront,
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
      imeCompositionIgnored,
      stayedUnflippedWhileTyping,
      autoEasyAbsentOnIncorrect: !autoEasyShownOnIncorrect,
      liveDueBadgeUpdated,
      celebrateClassApplied: celebrateState.hasCelebrateClass,
      autoEasySubmittedRating4,
      cancelKeptCardOpen,
      answerRequestsAfterCancel,
      expandedToFullChat: expandedPath === "/chat",
      launcherHiddenOnChat,
      expandedPreservedReply,
      generalSyncOk,
      glossaryExpandPreserved,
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
