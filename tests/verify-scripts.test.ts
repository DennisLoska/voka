import { describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  buildOfflineServerEnv,
  getRepoRoot,
  parseVerifyCliArgs,
  prepareOutputDir,
  resolveChromiumExecutablePath,
  resolveSafeVerifyOutputDir,
  startVerifyServer,
  toRepoRelativePath,
} from "../scripts/lib/verify-server.ts";
import { MOTION_VIEWPORTS } from "../scripts/verify-motion.ts";
import { VISUAL_THEMES, VISUAL_VIEWPORTS } from "../scripts/verify-visual.ts";

describe("verify-server helpers", () => {
  it("parses default CLI options cleanly", () => {
    expect(parseVerifyCliArgs([])).toEqual({
      outDir: undefined,
      forceBuild: false,
      timeoutMs: 15_000,
      help: false,
    });
  });

  it("parses explicit CLI flags (--out, --out-dir, --build, --timeout, --help)", () => {
    expect(
      parseVerifyCliArgs(["--out", ".verify/custom", "--build", "--timeout", "25000"]),
    ).toEqual({
      outDir: ".verify/custom",
      forceBuild: true,
      timeoutMs: 25_000,
      help: false,
    });

    expect(
      parseVerifyCliArgs(["--out=.verify/inline", "--rebuild", "--timeout=8000", "--help"]),
    ).toEqual({
      outDir: ".verify/inline",
      forceBuild: true,
      timeoutMs: 8_000,
      help: true,
    });

    expect(parseVerifyCliArgs(["--out-dir=.verify/nested"])).toEqual({
      outDir: ".verify/nested",
      forceBuild: false,
      timeoutMs: 15_000,
      help: false,
    });
  });

  it("rejects invalid CLI arguments and too-small timeouts", () => {
    expect(() => parseVerifyCliArgs(["--unknown"])).toThrow("Unknown CLI argument");
    expect(() => parseVerifyCliArgs(["--out"])).toThrow("Missing directory value");
    expect(() => parseVerifyCliArgs(["--out="])).toThrow("Missing directory value");
    expect(() => parseVerifyCliArgs(["--out-dir="])).toThrow("Missing directory value");
    expect(() => parseVerifyCliArgs(["--timeout", "abc"])).toThrow("positive integer");
    expect(() => parseVerifyCliArgs(["--timeout=500"])).toThrow("at least 1000 ms");
  });

  it("builds a strictly offline, zero-secret server env using only the public seed", () => {
    const env = buildOfflineServerEnv("/tmp/voka-verify-test/voka.sqlite", "seed/initial-deck.json");

    expect(env.VOKA_DB_PATH).toBe("/tmp/voka-verify-test/voka.sqlite");
    expect(env.VOKA_SEED_PATH).toBe("seed/initial-deck.json");
    expect(env.OPENCODE_AUTH_FILE).toBe("none");
    expect(env.ANTHROPIC_API_KEY).toBe("");
    expect(env.OPENAI_API_KEY).toBe("");
    expect(env.OPENCODE_API_KEY).toBe("");
    expect(env.GEMINI_API_KEY).toBe("");
    expect(env.GOOGLE_API_KEY).toBe("");
    expect(env.LMSTUDIO_BASE_URL).toBe("");
    expect(env.LMSTUDIO_MODEL).toBe("");
    expect(env.VOKA_LMSTUDIO_ALLOW_REMOTE).toBe("0");
  });

  it("converts in-repo paths to portable POSIX-relative paths without leaking host prefixes", () => {
    const repoRoot = resolve("/tmp/voka-repo-sample");
    const insidePath = resolve(repoRoot, ".verify/visual/review-mobile-dark.png");
    expect(toRepoRelativePath(insidePath, repoRoot)).toBe(".verify/visual/review-mobile-dark.png");
  });

  it("enforces safe output directory boundaries and blocks destructive paths or symlinks", () => {
    const sandbox = mkdtempSync(join(tmpdir(), "voka-safe-out-"));
    const fakeRepo = join(sandbox, "repo");
    const outsideDir = join(sandbox, "outside");
    mkdirSync(join(fakeRepo, ".verify"), { recursive: true });
    mkdirSync(join(fakeRepo, "data"), { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(fakeRepo, "data", "keep.txt"), "do-not-delete", "utf8");
    symlinkSync(outsideDir, join(fakeRepo, ".verify", "escape-link"));

    try {
      // Allowed: strict subdirectory inside .verify/
      const allowedVerify = prepareOutputDir(fakeRepo, ".verify/visual", ".verify/visual");
      expect(allowedVerify).toBe(join(realpathSync(fakeRepo), ".verify", "visual"));
      expect(existsSync(allowedVerify)).toBe(true);

      // Allowed: strict subdirectory inside system tmpdir
      const tmpSubdir = join(sandbox, "custom-out");
      const allowedTmp = prepareOutputDir(fakeRepo, tmpSubdir, ".verify/visual");
      expect(allowedTmp).toBe(realpathSync(tmpSubdir));

      // Blocked: repo root, parent, data/, .verify/ root, tmpdir root, and symlinks
      expect(() => resolveSafeVerifyOutputDir(fakeRepo, ".", ".verify/visual")).toThrow(
        "Refusing unsafe verification output directory",
      );
      expect(() => resolveSafeVerifyOutputDir(fakeRepo, "..", ".verify/visual")).toThrow(
        "Refusing unsafe verification output directory",
      );
      expect(() => resolveSafeVerifyOutputDir(fakeRepo, "data", ".verify/visual")).toThrow(
        "Refusing unsafe verification output directory",
      );
      expect(() => resolveSafeVerifyOutputDir(fakeRepo, ".verify", ".verify/visual")).toThrow(
        "Refusing unsafe verification output directory",
      );
      expect(() => resolveSafeVerifyOutputDir(fakeRepo, tmpdir(), ".verify/visual")).toThrow(
        "Refusing unsafe verification output directory",
      );
      expect(() =>
        resolveSafeVerifyOutputDir(fakeRepo, ".verify/escape-link", ".verify/visual"),
      ).toThrow("symlink");
      expect(() =>
        resolveSafeVerifyOutputDir(fakeRepo, ".verify/escape-link/nested", ".verify/visual"),
      ).toThrow("symlink");

      // Confirm live data file was untouched
      expect(existsSync(join(fakeRepo, "data", "keep.txt"))).toBe(true);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it("resolves Chromium executable priority: explicit env > managed Playwright > system fallback", () => {
    // 1. Explicit env override wins when present on disk
    expect(
      resolveChromiumExecutablePath({
        env: { PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH: "/opt/custom/chrome" },
        playwrightExecutablePath: "/cache/ms-playwright/chrome",
        fileExists: (p) => p === "/opt/custom/chrome",
      }),
    ).toBe("/opt/custom/chrome");

    // Explicit env override fails loudly when missing
    expect(() =>
      resolveChromiumExecutablePath({
        env: { PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH: "/opt/missing/chrome" },
        fileExists: () => false,
      }),
    ).toThrow("PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH does not exist");

    // 2. Managed Playwright binary returns undefined so Playwright uses its own launch binary
    expect(
      resolveChromiumExecutablePath({
        env: {},
        playwrightExecutablePath: "/cache/ms-playwright/chrome",
        fileExists: (p) => p === "/cache/ms-playwright/chrome",
      }),
    ).toBeUndefined();

    // 3. System fallback selects the first available candidate when managed binary is absent
    expect(
      resolveChromiumExecutablePath({
        env: {},
        playwrightExecutablePath: "/cache/ms-playwright/missing",
        candidates: ["/usr/bin/missing-chrome", "/usr/bin/chromium"],
        fileExists: (p) => p === "/usr/bin/chromium",
      }),
    ).toBe("/usr/bin/chromium");

    // 4. Clear error if no Chromium binary is available
    expect(() =>
      resolveChromiumExecutablePath({
        env: {},
        playwrightExecutablePath: "/cache/ms-playwright/missing",
        candidates: ["/usr/bin/chromium"],
        fileExists: () => false,
      }),
    ).toThrow("No Chromium binary found");
  });

  it("starts an isolated offline verify server and tears down temp DB cleanly", async () => {
    const repoRoot = getRepoRoot();
    const handle = await startVerifyServer({ repoRoot, skipBuild: true });
    const tempDir = dirname(handle.dbPath);

    try {
      expect(handle.mode).toBe("offline");
      expect(handle.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(existsSync(handle.dbPath)).toBe(true);
      expect(handle.seedPath.endsWith("seed/initial-deck.json")).toBe(true);

      const res = await fetch(`${handle.baseUrl}/api/domains`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { domains: unknown[] };
      expect(body.domains.length).toBe(3);
    } finally {
      await handle.stop();
    }

    expect(existsSync(tempDir)).toBe(false);
  });
});

describe("verification matrix viewport and theme coverage", () => {
  it("covers exact desktop 1280x800 and mobile 390x844 viewports in both light and dark themes", () => {
    expect(VISUAL_VIEWPORTS).toEqual([
      { name: "desktop", width: 1280, height: 800, isMobile: false, hasTouch: false },
      { name: "mobile", width: 390, height: 844, isMobile: true, hasTouch: true },
    ]);

    expect(VISUAL_THEMES.map((t) => [t.name, t.themeId, t.expectDarkClass])).toEqual([
      ["light", "light", false],
      ["dark", "matte-black", true],
    ]);

    expect(MOTION_VIEWPORTS).toEqual([
      { name: "desktop", width: 1280, height: 800, isMobile: false, hasTouch: false },
      { name: "mobile", width: 390, height: 844, isMobile: true, hasTouch: true },
    ]);
  });
});
