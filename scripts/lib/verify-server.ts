import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { serveStatic } from "hono/bun";
import { chromium, type Browser, type Page } from "playwright";
import { createApp } from "../../server/app.ts";
import { openDb, seedFromFileIfEmpty } from "../../server/db.ts";
import type { AppEnv } from "../../server/router.ts";

export interface VerifyCliOptions {
  outDir?: string;
  forceBuild: boolean;
  timeoutMs: number;
  help: boolean;
}

export interface VerifyServerHandle {
  baseUrl: string;
  port: number;
  dbPath: string;
  seedPath: string;
  mode: string;
  stop: () => Promise<void>;
}

export interface PageDiagnostics {
  consoleErrors: string[];
  pageErrors: string[];
  failedApiRequests: string[];
  reset: () => void;
  snapshot: () => {
    consoleErrors: string[];
    pageErrors: string[];
    failedApiRequests: string[];
  };
}

export interface LayoutMetrics {
  innerWidth: number;
  scrollWidth: number;
  overflowX: number;
  overflowContainers: string[];
  themeAttr: string | null;
  isDarkClass: boolean;
}

interface BunServeInstance {
  port: number;
  stop(closeActiveConnections?: boolean): void | Promise<void>;
}

interface BunServeRuntime {
  serve(options: {
    hostname: string;
    port: number;
    idleTimeout?: number;
    fetch: (req: Request) => Response | Promise<Response>;
  }): BunServeInstance;
}

export const SYSTEM_CHROMIUM_CANDIDATES: readonly string[] = [
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
];

const DEFAULT_TIMEOUT_MS = 15_000;

export function getRepoRoot(): string {
  const thisFile = fileURLToPath(import.meta.url);
  return resolve(thisFile, "../../..");
}

/**
 * Parses CLI flags shared by `scripts/verify-visual.ts` and `scripts/verify-motion.ts`.
 */
export function parseVerifyCliArgs(argv: readonly string[]): VerifyCliOptions {
  let outDir: string | undefined;
  let forceBuild = false;
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (arg === "--build" || arg === "--rebuild") {
      forceBuild = true;
      continue;
    }
    if (arg === "--out" || arg === "--out-dir") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error(`Missing directory value after ${arg}`);
      }
      outDir = next;
      i += 1;
      continue;
    }
    if (arg.startsWith("--out=") || arg.startsWith("--out-dir=")) {
      const val = arg.slice(arg.indexOf("=") + 1).trim();
      if (!val) throw new Error(`Missing directory value in ${arg.slice(0, arg.indexOf("=") + 1)}<dir>`);
      outDir = val;
      continue;
    }
    if (arg === "--timeout") {
      const next = argv[i + 1];
      if (!next || !/^\d+$/.test(next)) {
        throw new Error("Expected a positive integer millisecond value after --timeout");
      }
      timeoutMs = Number(next);
      i += 1;
      continue;
    }
    if (arg.startsWith("--timeout=")) {
      const val = arg.slice("--timeout=".length).trim();
      if (!/^\d+$/.test(val)) {
        throw new Error("Expected a positive integer millisecond value in --timeout=<ms>");
      }
      timeoutMs = Number(val);
      continue;
    }
    throw new Error(`Unknown CLI argument: ${arg}`);
  }

  if (!Number.isFinite(timeoutMs) || timeoutMs < 1000) {
    throw new Error("--timeout must be at least 1000 ms");
  }

  return { outDir, forceBuild, timeoutMs, help };
}

/**
 * Builds a deterministic Offline Mode server env that never touches live `data/`,
 * never loads personal seed decks, and clears all provider API keys and OpenCode auth files.
 */
export function buildOfflineServerEnv(tempDbPath: string, seedPath: string): AppEnv {
  return {
    VOKA_DB_PATH: tempDbPath,
    VOKA_SEED_PATH: seedPath,
    OPENCODE_AUTH_FILE: "none",
    ANTHROPIC_API_KEY: "",
    OPENAI_API_KEY: "",
    OPENCODE_API_KEY: "",
    GEMINI_API_KEY: "",
    GOOGLE_API_KEY: "",
    LMSTUDIO_BASE_URL: "",
    LMSTUDIO_MODEL: "",
    VOKA_LMSTUDIO_ALLOW_REMOTE: "0",
  };
}

/**
 * Converts a local file path inside `repoRoot` into a portable POSIX-relative path
 * so verification reports never leak personal home directories.
 */
export function toRepoRelativePath(targetPath: string, repoRoot: string): string {
  const absRoot = resolve(repoRoot);
  const absTarget = resolve(targetPath);
  const rel = relative(absRoot, absTarget);
  if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
    return rel.replaceAll("\\", "/");
  }
  return absTarget.replaceAll("\\", "/");
}

function isStrictSubpath(candidatePath: string, parentDir: string): boolean {
  const rel = relative(parentDir, candidatePath);
  return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel);
}

function canonicalizeWithUncreatedTail(targetPath: string): string {
  const absTarget = resolve(targetPath);
  const missingSegments: string[] = [];
  let cursor = absTarget;

  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) {
      return absTarget;
    }
    missingSegments.unshift(cursor.slice(parent.length).replace(/^[/\\]+/, ""));
    cursor = parent;
  }

  const realExisting = realpathSync(cursor);
  return missingSegments.length > 0 ? join(realExisting, ...missingSegments) : realExisting;
}

/**
 * Validates that a verification output directory is a strict subdirectory of either
 * `<repoRoot>/.verify/` or `os.tmpdir()`, with no symlinks escaping those roots.
 * Prevents destructive recursive deletion of repo files, `data/`, or host directories.
 */
export function resolveSafeVerifyOutputDir(
  repoRoot: string,
  requestedOutDir: string | undefined,
  defaultSubdir: string,
): string {
  const absRepoRoot = resolve(repoRoot);
  const verifyRoot = resolve(absRepoRoot, ".verify");
  const rawTarget = resolve(absRepoRoot, requestedOutDir ?? defaultSubdir);

  if (existsSync(rawTarget)) {
    const stat = lstatSync(rawTarget);
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing to use symlink as verification output directory: ${rawTarget}`);
    }
  }

  // Reject symlinked ancestors inside `.verify` before canonicalization.
  let probe = rawTarget;
  while (probe.startsWith(`${verifyRoot}${sep}`) || probe === verifyRoot) {
    if (existsSync(probe) && lstatSync(probe).isSymbolicLink()) {
      throw new Error(`Refusing to traverse symlink inside .verify: ${probe}`);
    }
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }

  const realRepoRoot = realpathSync(absRepoRoot);
  const realVerifyRoot = existsSync(verifyRoot)
    ? realpathSync(verifyRoot)
    : join(realRepoRoot, ".verify");
  const realTmpRoot = realpathSync(tmpdir());
  const canonicalTarget = canonicalizeWithUncreatedTail(rawTarget);

  const isRepoOrAncestor =
    canonicalTarget === realRepoRoot || isStrictSubpath(realRepoRoot, canonicalTarget);
  if (isRepoOrAncestor) {
    throw new Error(
      `Refusing unsafe verification output directory "${requestedOutDir ?? defaultSubdir}": must be a strict subdirectory inside .verify/ or the system temp directory.`,
    );
  }

  const isInsideRepo = isStrictSubpath(canonicalTarget, realRepoRoot);
  const allowedInVerify = isStrictSubpath(canonicalTarget, realVerifyRoot);
  const allowedInTmp = !isInsideRepo && isStrictSubpath(canonicalTarget, realTmpRoot);

  if (!allowedInVerify && !allowedInTmp) {
    throw new Error(
      `Refusing unsafe verification output directory "${requestedOutDir ?? defaultSubdir}": must be a strict subdirectory inside .verify/ or the system temp directory.`,
    );
  }

  return canonicalTarget;
}

/**
 * Creates a clean, validated verification output directory (removing stale artifacts inside it).
 */
export function prepareOutputDir(
  repoRoot: string,
  requestedOutDir: string | undefined,
  defaultSubdir: string,
): string {
  const safeDir = resolveSafeVerifyOutputDir(repoRoot, requestedOutDir, defaultSubdir);
  rmSync(safeDir, { recursive: true, force: true });
  mkdirSync(safeDir, { recursive: true });
  return safeDir;
}

/**
 * Resolves a Chromium executable for Playwright:
 * 1. Explicit `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` env override
 * 2. Playwright's own downloaded Chromium binary (returns `undefined` to use Playwright default)
 * 3. First available system Chromium binary
 */
export function resolveChromiumExecutablePath(options: {
  env?: Record<string, string | undefined>;
  playwrightExecutablePath?: string;
  fileExists?: (path: string) => boolean;
  candidates?: readonly string[];
} = {}): string | undefined {
  const env = options.env ?? process.env;
  const checkExists = options.fileExists ?? existsSync;
  const candidates = options.candidates ?? SYSTEM_CHROMIUM_CANDIDATES;

  const explicit = env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH?.trim();
  if (explicit) {
    if (!checkExists(explicit)) {
      throw new Error(
        `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH does not exist: ${explicit}`,
      );
    }
    return explicit;
  }

  const managedPath = options.playwrightExecutablePath ?? chromium.executablePath();
  if (managedPath && checkExists(managedPath)) {
    return undefined;
  }

  for (const candidate of candidates) {
    if (checkExists(candidate)) {
      return candidate;
    }
  }

  throw new Error(
    "No Chromium binary found for Playwright. Run `bunx playwright install chromium` or set PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH.",
  );
}

/**
 * Ensures `dist/index.html` exists by running `bun run build` when missing or when `forceBuild` is set.
 */
export function ensureDistBuilt(repoRoot: string, forceBuild = false): void {
  const distIndex = join(repoRoot, "dist", "index.html");
  if (!forceBuild && existsSync(distIndex)) {
    return;
  }

  const res = spawnSync("bun", ["run", "build"], {
    cwd: repoRoot,
    stdio: "inherit",
  });
  if (res.status !== 0) {
    throw new Error(`Failed to build dist/ (exit code ${res.status ?? "unknown"})`);
  }
  if (!existsSync(distIndex)) {
    throw new Error("Build completed but dist/index.html was not generated");
  }
}

/**
 * Registers one-shot SIGINT/SIGTERM handlers that run async cleanup before exiting.
 * Returns a disposer to remove the listeners when normal execution completes.
 */
export function registerShutdownTeardown(cleanup: () => Promise<void>): () => void {
  let shuttingDown = false;

  const onSignal = (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    const exitCode = signal === "SIGINT" ? 130 : 143;
    void cleanup().finally(() => {
      process.exit(exitCode);
    });
  };

  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  return () => {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  };
}

/**
 * Starts an isolated, ephemeral loopback Voka HTTP server seeded strictly from `seed/initial-deck.json`
 * in deterministic Offline Mode, with guaranteed teardown via `stop()`.
 */
export async function startVerifyServer(options: {
  repoRoot?: string;
  forceBuild?: boolean;
  skipBuild?: boolean;
} = {}): Promise<VerifyServerHandle> {
  const repoRoot = resolve(options.repoRoot ?? getRepoRoot());
  if (!options.skipBuild) {
    ensureDistBuilt(repoRoot, options.forceBuild ?? false);
  }

  const runtime = globalThis as unknown as { Bun?: BunServeRuntime };
  if (!runtime.Bun) {
    throw new Error("Verification server requires the Bun runtime.");
  }

  const seedPath = join(repoRoot, "seed", "initial-deck.json");
  if (!existsSync(seedPath)) {
    throw new Error(`Public sample deck not found at ${seedPath}`);
  }

  const tempDir = mkdtempSync(join(tmpdir(), "voka-verify-"));
  const dbPath = join(tempDir, "voka.sqlite");
  const offlineEnv = buildOfflineServerEnv(dbPath, seedPath);

  let db: ReturnType<typeof openDb> | null = null;
  let server: BunServeInstance | null = null;
  let stopped = false;

  const cleanup = async () => {
    if (stopped) return;
    stopped = true;
    try {
      await server?.stop(true);
    } catch {
      // Ignore shutdown races.
    }
    try {
      db?.close();
    } catch {
      // Ignore DB close errors on teardown.
    }
    rmSync(tempDir, { recursive: true, force: true });
  };

  try {
    db = openDb(dbPath);
    const seeded = seedFromFileIfEmpty(db, seedPath, offlineEnv);
    if (!seeded.seeded || seeded.cardsAdded === 0) {
      throw new Error(`Expected public sample deck to seed cards, got reason=${seeded.reason}`);
    }

    const app = createApp(offlineEnv, { db });
    const relDist = relative(process.cwd(), join(repoRoot, "dist"));
    const distRoot = relDist === "" ? "." : relDist;
    const relIndex = relative(process.cwd(), join(repoRoot, "dist", "index.html"));
    const distIndex = relIndex === "" ? "./index.html" : relIndex;
    app.use("/*", serveStatic({ root: distRoot }));
    app.get("*", serveStatic({ path: distIndex }));

    server = runtime.Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 30,
      fetch: app.fetch,
    });

    const baseUrl = `http://127.0.0.1:${server.port}`;

    // Verify health endpoint reports Offline Mode before handing off to Playwright.
    const healthRes = await fetch(`${baseUrl}/api/health`);
    if (!healthRes.ok) {
      throw new Error(`Verify server /api/health returned HTTP ${healthRes.status}`);
    }
    const healthJson = (await healthRes.json()) as { status?: string; mode?: string };
    if (healthJson.status !== "ok" || healthJson.mode !== "offline") {
      throw new Error(
        `Verify server expected offline health status, got status=${healthJson.status} mode=${healthJson.mode}`,
      );
    }

    return {
      baseUrl,
      port: server.port,
      dbPath,
      seedPath,
      mode: healthJson.mode,
      stop: cleanup,
    };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

export async function launchVerifyBrowser(): Promise<Browser> {
  const executablePath = resolveChromiumExecutablePath();
  return chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
  });
}

/**
 * Waits for two animation frames so DOM layout and styles have settled.
 */
export async function waitForStableFrame(page: Page): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>((resolveFrame) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolveFrame()));
      }),
  );
}

/**
 * Waits for finite CSS animations/transitions on `selector` (ignoring infinite loaders/spinners)
 * with a bounded timeout so verification never hangs indefinitely.
 */
export async function waitForFiniteAnimations(
  page: Page,
  selector: string,
  maxWaitMs = 2000,
): Promise<void> {
  await page
    .locator(selector)
    .first()
    .evaluate(async (el, timeoutMs) => {
      const finite = el.getAnimations({ subtree: true }).filter((animation) => {
        const timing = animation.effect?.getComputedTiming();
        return typeof timing?.iterations === "number" && Number.isFinite(timing.iterations);
      });
      if (finite.length === 0) return;

      await Promise.race([
        Promise.all(finite.map((animation) => animation.finished.catch(() => undefined))),
        new Promise<void>((resolveTimer) => setTimeout(resolveTimer, timeoutMs)),
      ]);
    }, maxWaitMs);
  await waitForStableFrame(page);
}

/**
 * Attaches listeners to capture console errors, uncaught page errors, and failed `/api/*` requests.
 */
export function attachPageDiagnostics(page: Page): PageDiagnostics {
  let consoleErrors: string[] = [];
  let pageErrors: string[] = [];
  let failedApiRequests: string[] = [];

  page.on("console", (msg) => {
    if (msg.type() === "error") {
      consoleErrors.push(msg.text());
    }
  });

  page.on("pageerror", (err) => {
    pageErrors.push(err instanceof Error ? err.message : String(err));
  });

  page.on("requestfailed", (req) => {
    const url = req.url();
    if (!url.includes("/api/")) return;
    const reason = req.failure()?.errorText ?? "request failed";
    // Intentional abort controllers on route switch or drawer close should not count as errors.
    if (reason === "net::ERR_ABORTED") return;
    failedApiRequests.push(`${req.method()} ${new URL(url).pathname}: ${reason}`);
  });

  page.on("response", (res) => {
    const url = res.url();
    if (!url.includes("/api/")) return;
    if (res.status() >= 400) {
      failedApiRequests.push(
        `${res.request().method()} ${new URL(url).pathname}: HTTP ${res.status()}`,
      );
    }
  });

  return {
    get consoleErrors() {
      return consoleErrors;
    },
    get pageErrors() {
      return pageErrors;
    },
    get failedApiRequests() {
      return failedApiRequests;
    },
    reset() {
      consoleErrors = [];
      pageErrors = [];
      failedApiRequests = [];
    },
    snapshot() {
      return {
        consoleErrors: [...consoleErrors],
        pageErrors: [...pageErrors],
        failedApiRequests: [...failedApiRequests],
      };
    },
  };
}

/**
 * Measures root viewport overflow AND checks clipped primary layout containers
 * (`body`, `main`, active view wrappers, and open AI Tutor drawer) so `overflow-x-hidden`
 * cannot mask unintended horizontal bleed. Intentional horizontal scrollers (`overflow-x: auto/scroll`,
 * `.no-scrollbar`) are excluded.
 */
export async function measureLayoutMetrics(page: Page): Promise<LayoutMetrics> {
  return page.evaluate(() => {
    const docEl = document.documentElement;
    const innerWidth = window.innerWidth;
    const scrollWidth = docEl.scrollWidth;
    const overflowContainers: string[] = [];

    const candidates: Array<{ label: string; selector: string }> = [
      { label: "body", selector: "body" },
      { label: "main", selector: "main" },
      { label: "active-tabpanel", selector: '[role="tabpanel"]:not([hidden]) > div' },
      { label: "ai-tutor-drawer", selector: "aside.voka-tutor-sidebar" },
      { label: "ai-tutor-messages", selector: 'aside.voka-tutor-sidebar [role="log"]' },
      { label: "chat-page-messages", selector: '.voka-chat-panel [role="log"]' },
    ];

    for (const candidate of candidates) {
      const elements = document.querySelectorAll<HTMLElement>(candidate.selector);
      for (const el of elements) {
        const style = window.getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden") continue;
        if (el.clientWidth === 0 || el.clientHeight === 0) continue;
        if (
          el.classList.contains("no-scrollbar") ||
          style.overflowX === "auto" ||
          style.overflowX === "scroll"
        ) {
          continue;
        }
        if (el.scrollWidth > el.clientWidth + 1) {
          overflowContainers.push(
            `${candidate.label}(scrollWidth=${el.scrollWidth},clientWidth=${el.clientWidth})`,
          );
        }
      }
    }

    return {
      innerWidth,
      scrollWidth,
      overflowX: Math.max(0, scrollWidth - innerWidth),
      overflowContainers,
      themeAttr: docEl.getAttribute("data-theme"),
      isDarkClass: docEl.classList.contains("dark"),
    };
  });
}
