import { execFileSync } from "node:child_process";
import { closeSync, existsSync, lstatSync, openSync, readdirSync, readFileSync, readSync } from "node:fs";
import { extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const EMDASH = "\u2014";

const BINARY_SAMPLE_BYTES = 8192;

const IGNORED_DIRS = new Set([
  ".git",
  ".verify",
  "data",
  "dist",
  "node_modules",
]);

const BINARY_EXTENSIONS = new Set([
  ".avif",
  ".bin",
  ".db",
  ".gif",
  ".gz",
  ".ico",
  ".jpeg",
  ".jpg",
  ".mkv",
  ".mov",
  ".mp3",
  ".mp4",
  ".pdf",
  ".png",
  ".sqlite",
  ".sqlite-shm",
  ".sqlite-wal",
  ".tar",
  ".wasm",
  ".wav",
  ".webm",
  ".webp",
  ".woff",
  ".woff2",
  ".zip",
]);

export interface EmdashMatch {
  file: string;
  line: number;
  column: number;
  excerpt: string;
}

export interface CheckResult {
  filesScanned: number;
  matches: EmdashMatch[];
}

export function isLikelyBinaryPath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".sqlite-wal") || lower.endsWith(".sqlite-shm")) {
    return true;
  }
  return BINARY_EXTENSIONS.has(extname(lower));
}

export function isBinaryBuffer(buf: Buffer, length = buf.length): boolean {
  const sampleLength = Math.min(length, BINARY_SAMPLE_BYTES);
  for (let i = 0; i < sampleLength; i += 1) {
    if (buf[i] === 0) {
      return true;
    }
  }
  return false;
}

export function isBinaryFile(fullPath: string): boolean {
  const fd = openSync(fullPath, "r");
  try {
    const sample = Buffer.allocUnsafe(BINARY_SAMPLE_BYTES);
    const bytesRead = readSync(fd, sample, 0, BINARY_SAMPLE_BYTES, 0);
    return isBinaryBuffer(sample, bytesRead);
  } finally {
    closeSync(fd);
  }
}

export function findEmdashesInText(file: string, content: string): EmdashMatch[] {
  if (!content.includes(EMDASH)) {
    return [];
  }

  const matches: EmdashMatch[] = [];
  const lines = content.split(/\r?\n/);
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const lineText = lines[lineIdx] ?? "";
    let searchFrom = 0;
    while (true) {
      const colIdx = lineText.indexOf(EMDASH, searchFrom);
      if (colIdx === -1) {
        break;
      }
      const start = Math.max(0, colIdx - 24);
      const end = Math.min(lineText.length, colIdx + 25);
      const excerpt = lineText
        .slice(start, end)
        .replaceAll(EMDASH, "<U+2014>")
        .trim();

      matches.push({
        file,
        line: lineIdx + 1,
        column: colIdx + 1,
        excerpt,
      });
      searchFrom = colIdx + 1;
    }
  }

  return matches;
}

export function isIgnoredEnvFile(name: string): boolean {
  return (name === ".env" || name.startsWith(".env.")) && name !== ".env.example";
}

export function walkTextFiles(rootDir: string, displayBaseDir = rootDir): string[] {
  const files: string[] = [];
  const stack: string[] = [resolve(rootDir)];

  while (stack.length > 0) {
    const currentDir = stack.pop();
    if (!currentDir) {
      continue;
    }

    const entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue;
      }
      const fullEntry = join(currentDir, entry.name);
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) {
          stack.push(fullEntry);
        }
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }
      if (isIgnoredEnvFile(entry.name) || isLikelyBinaryPath(fullEntry)) {
        continue;
      }
      const rel = relative(displayBaseDir, fullEntry);
      files.push(rel.length > 0 ? rel : fullEntry);
    }
  }

  return files;
}

export function collectRepoFiles(cwd = process.cwd()): string[] {
  try {
    const raw = execFileSync(
      "git",
      ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
      { cwd, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] },
    );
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

function expandTargetPaths(paths: string[], cwd: string): Array<{ displayPath: string; fullPath: string }> {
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

export function checkPaths(paths: string[], cwd = process.cwd()): CheckResult {
  const matches: EmdashMatch[] = [];
  let filesScanned = 0;

  for (const target of expandTargetPaths(paths, cwd)) {
    if (isBinaryFile(target.fullPath)) {
      continue;
    }

    filesScanned += 1;
    const text = readFileSync(target.fullPath, "utf8");
    matches.push(...findEmdashesInText(target.displayPath, text));
  }

  return { filesScanned, matches };
}

const isMain =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
  try {
    const cliPaths = process.argv.slice(2);
    const targets = cliPaths.length > 0 ? cliPaths : collectRepoFiles(process.cwd());
    const result = checkPaths(targets, process.cwd());

    if (result.matches.length > 0) {
      for (const match of result.matches) {
        console.error(
          `${match.file}:${match.line}:${match.column}: forbidden emdash (U+2014) | ${match.excerpt}`,
        );
      }
      console.error(
        `emdash check failed: found ${result.matches.length} U+2014 character(s) across ${result.filesScanned} file(s).`,
      );
      process.exit(1);
    }

    console.log(`emdash check passed (${result.filesScanned} files scanned, 0 U+2014 found)`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`Error: ${message}`);
    process.exit(1);
  }
}
