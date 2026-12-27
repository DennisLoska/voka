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
    | "recall-incorrect"
    | "recall-correct"
    | "tutor-drawer"
    | "glossary"
    | "graph"
    | "stats"
    | "settings"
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

function printUsage(): void {
  console.log(
    [
      "Usage: bun scripts/verify-visual.ts [--out <dir>] [--build] [--timeout <ms>]",
      "",
      "Captures desktop (1280x800) and mobile (390x844) screenshots in light and dark themes",
      "across Review, AI Tutor Drawer, Glossary, Concept Graph, Stats, and Settings, asserting layout and runtime invariants.",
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

async function getMinControlHeightPx(page: Page, selector: string): Promise<{ count: number; minHeight: number }> {
  const locator = page.locator(selector);
  const count = await locator.count();
  let minHeight = Number.POSITIVE_INFINITY;
  for (let i = 0; i < count; i += 1) {
    const box = await locator.nth(i).boundingBox();
    if (box) {
      minHeight = Math.min(minHeight, Math.round(box.height));
    }
  }
  return {
    count,
    minHeight: Number.isFinite(minHeight) ? minHeight : 0,
  };
}

async function getComputedFontSizePx(page: Page, selector: string): Promise<number> {
  return page.locator(selector).first().evaluate((el) => {
    const raw = window.getComputedStyle(el).fontSize;
    const parsed = Number.parseFloat(raw);
    return Number.isFinite(parsed) ? parsed : 0;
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
    failures.push(`Console errors (${diag.consoleErrors.length}): ${diag.consoleErrors.join(" | ")}`);
  }
  if (diag.pageErrors.length > 0) {
    failures.push(`Uncaught page errors (${diag.pageErrors.length}): ${diag.pageErrors.join(" | ")}`);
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
  label: "Review" | "Glossary" | "Stats" | "Settings",
): Promise<void> {
  if (viewport.isMobile) {
    await page
      .locator('nav[aria-label="Mobile navigation"] button', { hasText: label })
      .first()
      .click();
  } else {
    await page
      .locator('[aria-label="Primary navigation"] [role="tab"]', { hasText: label })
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

export async function runVisualVerification(options: {
  repoRoot?: string;
  outDir?: string;
  forceBuild?: boolean;
  timeoutMs?: number;
} = {}): Promise<VisualReport> {
  const repoRoot = resolve(options.repoRoot ?? getRepoRoot());
  const outDir = prepareOutputDir(repoRoot, options.outDir, ".verify/visual");
  const timeoutMs = options.timeoutMs ?? 15_000;

  const server = await startVerifyServer({
    repoRoot,
    forceBuild: options.forceBuild,
  });

  let browser: Browser | null = null;
  const checks: VisualCheckRecord[] = [];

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

          // 1. Review view
          currentView = "review";
          diagnostics.reset();
          await page.goto(`${server.baseUrl}/`, { waitUntil: "networkidle" });
          await page.locator('[data-testid="review-flashcard"]').waitFor({ state: "visible" });
          await page.locator('[data-testid="ask-ai-trigger"]').waitFor({ state: "visible" });
          await waitForStableFrame(page);

          const reviewCardTerm =
            (await page.locator('[data-testid="review-flashcard"] h1').first().textContent())?.trim() ??
            "";
          const reviewCardBox = await getBoundingBoxSummary(page, '[data-testid="review-flashcard"]');
          const showAnswerBox = await getBoundingBoxSummary(
            page,
            'button:has-text("Show Answer")',
          );
          const askAiBox = await getBoundingBoxSummary(page, '[data-testid="ask-ai-trigger"]');
          const recallInputBox = await getBoundingBoxSummary(
            page,
            '[data-testid="active-recall-input"]',
          );
          const recallSubmitBox = await getBoundingBoxSummary(
            page,
            '[data-testid="active-recall-submit"]',
          );
          const flipSurfaceBox = await getBoundingBoxSummary(
            page,
            '[data-testid="flashcard-flip-surface"]',
          );
          const recallInputFontPx = await getComputedFontSizePx(
            page,
            '[data-testid="active-recall-input"]',
          );
          const domainPills = await getMinControlHeightPx(
            page,
            '[aria-label="Filter review queue by domain"] button',
          );
          const mobileNav = viewport.isMobile
            ? await getMinControlHeightPx(page, 'nav[aria-label="Mobile navigation"] button')
            : { count: 0, minHeight: 0 };

          const reviewLayout = await measureLayoutMetrics(page);
          const reviewDiag = diagnostics.snapshot();
          const reviewFailures = evaluateBaseFailures(reviewLayout, theme, reviewDiag);

          if (!reviewCardTerm) {
            reviewFailures.push("Active review card term heading was empty");
          }
          if (!reviewCardBox || reviewCardBox.width < 200 || reviewCardBox.height < 200) {
            reviewFailures.push(
              `Invalid review flashcard bounding box: ${JSON.stringify(reviewCardBox)}`,
            );
          }
          if (!showAnswerBox || showAnswerBox.height < 44) {
            reviewFailures.push(
              `Show Answer button height < 44px: ${JSON.stringify(showAnswerBox)}`,
            );
          }
          if (!recallInputBox || recallInputBox.width < 140 || recallInputBox.height < 44) {
            reviewFailures.push(
              `Invalid active recall input bounding box: ${JSON.stringify(recallInputBox)}`,
            );
          }
          if (!recallSubmitBox || recallSubmitBox.height < 44) {
            reviewFailures.push(
              `Active recall submit button height < 44px: ${JSON.stringify(recallSubmitBox)}`,
            );
          }
          if (
            showAnswerBox &&
            recallSubmitBox &&
            recallSubmitBox.y + recallSubmitBox.height > showAnswerBox.y
          ) {
            reviewFailures.push(
              `Active recall input is clipped below Show Answer bar (submit bottom=${recallSubmitBox.y + recallSubmitBox.height}px, showAnswer top=${showAnswerBox.y}px)`,
            );
          }
          if (viewport.isMobile) {
            if (recallInputFontPx < 16) {
              reviewFailures.push(
                `Mobile active recall input font-size (${recallInputFontPx}px) must be >= 16px`,
              );
            }
            if (!askAiBox || askAiBox.height < 44) {
              reviewFailures.push(
                `Mobile Ask AI trigger height < 44px: ${JSON.stringify(askAiBox)}`,
              );
            }
            if (!flipSurfaceBox || flipSurfaceBox.height < 44) {
              reviewFailures.push(
                `Mobile flip surface button height < 44px: ${JSON.stringify(flipSurfaceBox)}`,
              );
            }
            if (domainPills.count < 2 || domainPills.minHeight < 44) {
              reviewFailures.push(
                `Mobile domain filter pills height < 44px (count=${domainPills.count}, minHeight=${domainPills.minHeight}px)`,
              );
            }
            if (mobileNav.count !== 4 || mobileNav.minHeight < 44) {
              reviewFailures.push(
                `Mobile bottom nav tabs height < 44px (count=${mobileNav.count}, minHeight=${mobileNav.minHeight}px)`,
              );
            }
          }

          const reviewShotPath = join(outDir, `review-${viewport.name}-${theme.name}.png`);
          await page.screenshot({ path: reviewShotPath });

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
              cardWidth: reviewCardBox?.width ?? 0,
              cardHeight: reviewCardBox?.height ?? 0,
              showAnswerHeight: showAnswerBox?.height ?? 0,
              askAiHeight: askAiBox?.height ?? 0,
              recallInputFontPx,
              recallSubmitHeight: recallSubmitBox?.height ?? 0,
              minDomainPillHeight: domainPills.minHeight,
              ...(viewport.isMobile ? { minMobileNavHeight: mobileNav.minHeight } : {}),
            },
            failures: reviewFailures,
            passed: reviewFailures.length === 0,
          });

          // 2. Card-Aware AI Tutor Sidebar (@pelen/kit/ui ChatSidebar + ChatPanel + ChatComposer)
          currentView = "tutor-drawer";
          diagnostics.reset();
          const tutorSidebarSelector = 'aside[aria-label="Ask AI Tutor"]';
          const tutorInputSelector = `${tutorSidebarSelector} textarea`;
          const tutorSendSelector = `${tutorSidebarSelector} button[aria-label="Send message"]`;
          const tutorSuggestionsSelector = `${tutorSidebarSelector} ul[aria-label="Suggestions"] button`;

          await page.locator('[data-testid="ask-ai-trigger"]').click();
          await page.locator(tutorSidebarSelector).waitFor({ state: "visible" });
          await page.locator('[data-testid="ai-tutor-card-context"]').waitFor({ state: "visible" });
          await page.locator(tutorInputSelector).waitFor({ state: "visible" });
          await waitForFiniteAnimations(page, tutorSidebarSelector);

          const drawerBox = await getBoundingBoxSummary(page, tutorSidebarSelector);
          const sendBox = await getBoundingBoxSummary(page, tutorSendSelector);
          const starterPrompts = await getMinControlHeightPx(page, tutorSuggestionsSelector);
          const composerFontPx = await getComputedFontSizePx(page, tutorInputSelector);
          const resizeHandleVisible = await page
            .locator(`${tutorSidebarSelector} [role="separator"]`)
            .isVisible();
          const cardContextText =
            (await page.locator('[data-testid="ai-tutor-card-context"]').textContent())?.trim() ??
            "";
          const tutorLayout = await measureLayoutMetrics(page);
          const tutorDiag = diagnostics.snapshot();
          const tutorFailures = evaluateBaseFailures(tutorLayout, theme, tutorDiag);

          if (!drawerBox || drawerBox.width < 280 || drawerBox.height < 300) {
            tutorFailures.push(`Invalid AI tutor sidebar bounding box: ${JSON.stringify(drawerBox)}`);
          }
          if (!cardContextText.includes(reviewCardTerm)) {
            tutorFailures.push(
              `AI tutor card context pill missing displayed term "${reviewCardTerm}"`,
            );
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
            if (starterPrompts.count < 1 || starterPrompts.minHeight < 44) {
              tutorFailures.push(
                `Mobile AI tutor starter prompts height < 44px (count=${starterPrompts.count}, minHeight=${starterPrompts.minHeight}px)`,
              );
            }
          } else {
            if (!resizeHandleVisible) {
              tutorFailures.push("Desktop ChatSidebar resize handle ([role='separator']) was not visible");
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
              minStarterPromptHeight: starterPrompts.minHeight,
              resizeHandleVisible,
              cardContextMatchesTerm: cardContextText.includes(reviewCardTerm),
            },
            failures: tutorFailures,
            passed: tutorFailures.length === 0,
          });

          // Close drawer cleanly before Active Recall checks.
          await page.keyboard.press("Escape");
          await page.locator(tutorSidebarSelector).waitFor({ state: "hidden" });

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

          // 2c. Active Recall: celebratory correct explanation flip + cancellable Auto-Easy
          currentView = "recall-correct";
          diagnostics.reset();
          // Flip back to front face via the semantic flip-back header button
          await page.locator('[data-testid="flashcard-flip-back"]').click();
          await waitForFiniteAnimations(page, '[data-testid="review-flashcard"]');

          const authoritativeExplanation =
            (await fetchCardDefinitionByTerm(server.baseUrl, reviewCardTerm)) ||
            "Single-object consistency guarantee where every subsequent read observes a completed write value.";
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
          await page.locator('h1:has-text("Glossary")').waitFor({ state: "visible" });
          await page.locator("article").first().waitFor({ state: "visible" });
          await waitForStableFrame(page);

          const glossaryCardCount = await page.locator("article").count();
          const glossaryFirstCardBox = await getBoundingBoxSummary(page, "article");
          const glossarySearchFontPx = await getComputedFontSizePx(
            page,
            'input[type="search"]',
          );
          const glossaryLayout = await measureLayoutMetrics(page);
          const glossaryDiag = diagnostics.snapshot();
          const glossaryFailures = evaluateBaseFailures(glossaryLayout, theme, glossaryDiag);

          if (glossaryCardCount < 1) {
            glossaryFailures.push("Expected at least 1 card in Glossary");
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
          if (viewport.isMobile && glossarySearchFontPx < 16) {
            glossaryFailures.push(
              `Mobile Glossary search input font-size (${glossarySearchFontPx}px) must be >= 16px`,
            );
          }

          const glossaryShotPath = join(outDir, `glossary-${viewport.name}-${theme.name}.png`);
          await page.screenshot({ path: glossaryShotPath });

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
              firstCardWidth: glossaryFirstCardBox?.width ?? 0,
              searchInputFontPx: glossarySearchFontPx,
            },
            failures: glossaryFailures,
            passed: glossaryFailures.length === 0,
          });

          // 3b. Concept Graph view (/graph reached from Glossary switch)
          currentView = "graph";
          diagnostics.reset();
          await page.locator('[data-testid="open-concept-graph-btn"]').click();
          await page.locator('h1:has-text("Concept Graph")').waitFor({ state: "visible" });
          await page.locator('[data-testid="concept-graph-canvas"]').waitFor({ state: "visible" });
          await page.locator('[data-testid="graph-node"]').first().waitFor({ state: "visible" });
          await waitForStableFrame(page);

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

          // Click the first concept node to verify interactive neighborhood & inspector selection.
          await page.locator('[data-testid="graph-node"]').first().click();
          await waitForStableFrame(page);

          const graphClearSelectionBox = await getBoundingBoxSummary(
            page,
            '[data-testid="graph-inspector-panel"] button[aria-label="Clear selection"]',
          );
          const graphNodeHitBox = await getBoundingBoxSummary(
            page,
            '[data-testid="graph-node-hit"]',
          );

          const graphInspectorText =
            (await page.locator('[data-testid="graph-inspector-panel"]').textContent())?.trim() ??
            "";
          const graphLayout = await measureLayoutMetrics(page);
          const graphDiag = diagnostics.snapshot();
          const graphFailures = evaluateBaseFailures(graphLayout, theme, graphDiag);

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
            if (graphZoomButtons.count < 3 || graphZoomButtons.minHeight < 44) {
              graphFailures.push(
                `Mobile Concept Graph zoom buttons height < 44px (count=${graphZoomButtons.count}, minHeight=${graphZoomButtons.minHeight}px)`,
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

          checks.push({
            id: `graph-${viewport.name}-${theme.name}`,
            viewport: viewport.name,
            theme: theme.name,
            view: "graph",
            screenshot: toRepoRelativePath(graphShotPath, repoRoot),
            layout: graphLayout,
            ...graphDiag,
            assertions: {
              nodeCount: graphNodeCount,
              edgeCount: graphEdgeCount,
              crossDomainBridgeCount: graphBridgeCount,
              canvasWidth: graphCanvasBox?.width ?? 0,
              canvasHeight: graphCanvasBox?.height ?? 0,
              searchInputFontPx: graphSearchFontPx,
              backendBadge: graphBackendBadgeText,
            },
            failures: graphFailures,
            passed: graphFailures.length === 0,
          });

          // 4. Stats view
          currentView = "stats";
          diagnostics.reset();
          await navigateToRoute(page, viewport, "Stats");
          await page.locator('h1:has-text("Stats")').waitFor({ state: "visible" });
          await page.getByText("Deck Maturity").waitFor({ state: "visible" });
          await page.getByText("Mastery by Domain").waitFor({ state: "visible" });
          await waitForStableFrame(page);

          const chartBox = await getBoundingBoxSummary(
            page,
            '[role="img"][aria-label*="14-day review activity"]',
          );
          const statsLayout = await measureLayoutMetrics(page);
          const statsDiag = diagnostics.snapshot();
          const statsFailures = evaluateBaseFailures(statsLayout, theme, statsDiag);

          if (!chartBox || chartBox.width < 200 || chartBox.height < 100) {
            statsFailures.push(
              `Invalid 14-day activity chart bounding box: ${JSON.stringify(chartBox)}`,
            );
          }

          const statsShotPath = join(outDir, `stats-${viewport.name}-${theme.name}.png`);
          await page.screenshot({ path: statsShotPath });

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
            },
            failures: statsFailures,
            passed: statsFailures.length === 0,
          });

          // 5. Settings view
          currentView = "settings";
          diagnostics.reset();
          await navigateToRoute(page, viewport, "Settings");
          await page.locator('h1:has-text("Settings")').waitFor({ state: "visible" });
          await page.getByText("Total Cards").waitFor({ state: "visible" });
          await page.getByText("AI Providers & Local Endpoint").waitFor({ state: "visible" });
          await page.getByText("Active AI Model").waitFor({ state: "visible" });
          await page.getByText("Provider availability in fallback ladder order.").waitFor({
            state: "visible",
          });
          await page.getByText("Offline Mode").waitFor({ state: "visible" });
          await waitForStableFrame(page);

          const settingsText = (await page.locator("main").textContent()) ?? "";
          const hasAppearanceThemeCard = /Appearance\s*Theme|Appearance/i.test(settingsText);
          const hasAllProviders =
            settingsText.includes("Anthropic") &&
            settingsText.includes("OpenCode Go") &&
            settingsText.includes("OpenAI") &&
            settingsText.includes("LM Studio");
          const lmUrlFontPx = await getComputedFontSizePx(page, "#lmstudio-base-url");
          const lmModelFontPx = await getComputedFontSizePx(page, "#lmstudio-default-model");
          const aiSectionBox = await getBoundingBoxSummary(
            page,
            "form:has(#lmstudio-base-url)",
          );
          const settingsLayout = await measureLayoutMetrics(page);
          const settingsDiag = diagnostics.snapshot();
          const settingsFailures = evaluateBaseFailures(settingsLayout, theme, settingsDiag);

          if (hasAppearanceThemeCard) {
            settingsFailures.push(
              "Settings view unexpectedly rendered an Appearance Theme card",
            );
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

          const settingsShotPath = join(outDir, `settings-${viewport.name}-${theme.name}.png`);
          await page.screenshot({ path: settingsShotPath });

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
