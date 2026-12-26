import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isBinaryFile, isIgnoredEnvFile, isLikelyBinaryPath, walkTextFiles } from "./check-emdash.ts";

export type HygieneRuleId =
  | "personal-home-path"
  | "private-tailscale-ip"
  | "secret-pattern"
  | "personal-name"
  | "tracked-env-file";

export interface HygieneMatch {
  file: string;
  line: number;
  column: number;
  rule: HygieneRuleId;
  message: string;
  excerpt: string;
}

export interface HygieneCheckResult {
  filesScanned: number;
  matches: HygieneMatch[];
}

interface HygieneRule {
  id: HygieneRuleId;
  message: string;
  pattern: RegExp;
  redact?: boolean;
}

// Build sensitive literals programmatically so this guard can scan itself cleanly without allowlists.
const PERSONAL_USER = ["den", "nis"].join("");
const PERSONAL_SURNAME = ["los", "ka"].join("");
const PUBLIC_VOKA_OWNER = `${PERSONAL_USER}${PERSONAL_SURNAME}`;
const USERS_DIR = ["Us", "ers"].join("");

// Canonical public repository URLs for this open-source project are allowed for the
// personal-name rule only; non-voka repos, home paths, and standalone personal names still fail.
const ALLOWED_PUBLIC_REPO_PREFIX_PATTERNS: readonly RegExp[] = [
  new RegExp(
    `https:\\/\\/github\\.com\\/${PUBLIC_VOKA_OWNER}\\/voka(?:\\.git(?![A-Za-z0-9._-])|\\/|(?![A-Za-z0-9._-]))`,
    "gi",
  ),
  new RegExp(
    `https:\\/\\/img\\.shields\\.io\\/github\\/actions\\/workflow\\/status\\/${PUBLIC_VOKA_OWNER}\\/voka\\/`,
    "gi",
  ),
];

function getAllowedPublicRepoSpans(lineText: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  for (const pattern of ALLOWED_PUBLIC_REPO_PREFIX_PATTERNS) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(lineText)) !== null) {
      if (!match[0]) {
        pattern.lastIndex += 1;
        continue;
      }
      spans.push([match.index, match.index + match[0].length]);
    }
  }
  return spans;
}

const HYGIENE_RULES: readonly HygieneRule[] = [
  {
    id: "personal-home-path",
    message: "forbidden personal home path",
    pattern: new RegExp(
      `(?:\\/home\\/${PERSONAL_USER}(?![A-Za-z0-9_-])|[A-Za-z]:[\\\\/]${USERS_DIR}[\\\\/])`,
      "gi",
    ),
  },
  {
    id: "personal-home-path",
    message: "forbidden personal macOS home path",
    // Case-sensitive so lowercase URLs/routes like /api/users/123 do not falsely match.
    pattern: new RegExp(`(?<![A-Za-z0-9_.-])\\/${USERS_DIR}\\/[A-Za-z0-9._-]+`, "g"),
  },
  {
    id: "private-tailscale-ip",
    message: "forbidden hardcoded Tailscale/CGNAT IP address",
    pattern:
      /(?<![0-9.])100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)(?![0-9.])/g,
  },
  {
    id: "secret-pattern",
    message: "potential secret or private key material",
    redact: true,
    pattern: new RegExp(
      [
        `\\b${["s", "k"].join("")}-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}\\b`,
        `\\b(?:${["gh", "p"].join("")}|${["gh", "o"].join("")}|${["gh", "u"].join("")}|${["gh", "s"].join("")}|${["gh", "r"].join("")})_[A-Za-z0-9]{20,}\\b`,
        `\\b${["github", "_pat_"].join("")}[A-Za-z0-9_]{20,}\\b`,
        `\\b${["AI", "za"].join("")}[0-9A-Za-z_-]{35,}\\b`,
        `${["-----BEGIN ", "[A-Z0-9 ]*", "PRIVATE KEY-----"].join("")}`,
      ].join("|"),
      "g",
    ),
  },
  {
    id: "personal-name",
    message: "forbidden personal name reference",
    pattern: new RegExp(
      `(?<![A-Za-z0-9])(?:${PERSONAL_USER}(?:${PERSONAL_SURNAME}|['\u2019]s)?|${PERSONAL_SURNAME})(?![A-Za-z0-9])`,
      "gi",
    ),
  },
];

function buildExcerpt(lineText: string, startIdx: number, matchText: string, redact: boolean): string {
  // Never emit surrounding characters for secret matches (guards against adjacent secrets on the same line).
  if (redact) {
    return "<redacted>";
  }
  const start = Math.max(0, startIdx - 24);
  const end = Math.min(lineText.length, startIdx + matchText.length + 24);
  return lineText.slice(start, end).trim();
}

export function findHygieneViolationsInText(file: string, content: string): HygieneMatch[] {
  const matches: HygieneMatch[] = [];
  const lines = content.split(/\r?\n/);

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const lineText = lines[lineIdx] ?? "";
    if (!lineText) {
      continue;
    }

    let allowedRepoSpans: Array<[number, number]> | null = null;

    for (const rule of HYGIENE_RULES) {
      rule.pattern.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = rule.pattern.exec(lineText)) !== null) {
        const matchedText = match[0];
        if (!matchedText) {
          rule.pattern.lastIndex += 1;
          continue;
        }
        if (rule.id === "personal-name") {
          allowedRepoSpans ??= getAllowedPublicRepoSpans(lineText);
          const matchStart = match.index;
          const matchEnd = matchStart + matchedText.length;
          if (allowedRepoSpans.some(([start, end]) => matchStart >= start && matchEnd <= end)) {
            continue;
          }
        }
        matches.push({
          file,
          line: lineIdx + 1,
          column: match.index + 1,
          rule: rule.id,
          message: rule.message,
          excerpt: buildExcerpt(lineText, match.index, matchedText, rule.redact === true),
        });
      }
    }
  }

  return matches;
}

export function collectTrackedFiles(cwd = process.cwd()): string[] {
  try {
    const raw = execFileSync("git", ["ls-files", "-z"], {
      cwd,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return raw
      .split("\0")
      .filter((entry) => entry.length > 0)
      .filter((entry) => !isLikelyBinaryPath(entry))
      .filter((entry) => {
        const fullPath = resolve(cwd, entry);
        if (!existsSync(fullPath)) {
          return false;
        }
        try {
          return lstatSync(fullPath).isFile();
        } catch {
          return false;
        }
      });
  } catch {
    return walkTextFiles(cwd, cwd);
  }
}

function expandTargetPaths(
  paths: string[],
  cwd: string,
): Array<{ displayPath: string; fullPath: string }> {
  const expanded: Array<{ displayPath: string; fullPath: string }> = [];
  const seen = new Set<string>();

  for (const relOrAbs of paths) {
    const fullPath = resolve(cwd, relOrAbs);
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(fullPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        throw new Error(`File or directory not found: ${relOrAbs}`);
      }
      throw err;
    }
    if (stat.isSymbolicLink()) {
      continue;
    }
    if (stat.isDirectory()) {
      const walked = walkTextFiles(fullPath, cwd);
      for (const walkedPath of walked) {
        const resolvedWalked = resolve(cwd, walkedPath);
        if (!seen.has(resolvedWalked)) {
          seen.add(resolvedWalked);
          expanded.push({ displayPath: walkedPath, fullPath: resolvedWalked });
        }
      }
      continue;
    }
    if (!stat.isFile() || isLikelyBinaryPath(relOrAbs)) {
      continue;
    }
    if (!seen.has(fullPath)) {
      seen.add(fullPath);
      expanded.push({ displayPath: relOrAbs, fullPath });
    }
  }

  return expanded;
}

export function checkHygienePaths(paths: string[], cwd = process.cwd()): HygieneCheckResult {
  const matches: HygieneMatch[] = [];
  let filesScanned = 0;

  for (const target of expandTargetPaths(paths, cwd)) {
    if (isIgnoredEnvFile(basename(target.fullPath))) {
      filesScanned += 1;
      matches.push({
        file: target.displayPath,
        line: 1,
        column: 1,
        rule: "tracked-env-file",
        message: "forbidden tracked secret env file (must be gitignored)",
        excerpt: "<redacted>",
      });
      continue;
    }

    if (isBinaryFile(target.fullPath)) {
      continue;
    }

    filesScanned += 1;
    const text = readFileSync(target.fullPath, "utf8");
    matches.push(...findHygieneViolationsInText(target.displayPath, text));
  }

  return { filesScanned, matches };
}

const isMain =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
  try {
    const cliPaths = process.argv.slice(2);
    const targets = cliPaths.length > 0 ? cliPaths : collectTrackedFiles(process.cwd());
    const result = checkHygienePaths(targets, process.cwd());

    if (result.matches.length > 0) {
      for (const match of result.matches) {
        console.error(
          `${match.file}:${match.line}:${match.column}: [${match.rule}] ${match.message} | ${match.excerpt}`,
        );
      }
      console.error(
        `public hygiene check failed: found ${result.matches.length} issue(s) across ${result.filesScanned} file(s).`,
      );
      process.exit(1);
    }

    console.log(
      `public hygiene check passed (${result.filesScanned} files scanned, 0 issues found)`,
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`Error: ${message}`);
    process.exit(1);
  }
}
