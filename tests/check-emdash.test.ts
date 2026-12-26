import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { EMDASH, checkPaths, collectRepoFiles, findEmdashesInText } from "../scripts/check-emdash.ts";

describe("scripts/check-emdash.ts", () => {
  it("returns no matches for clean text", () => {
    const matches = findEmdashesInText("clean.md", "No forbidden dashes - only hyphens and colons.");
    assert.deepEqual(matches, []);
  });

  it("reports exact 1-based line and column for every U+2014 occurrence", () => {
    const sample = [
      "line one clean",
      `alpha ${EMDASH} beta ${EMDASH} gamma`,
      `third${EMDASH}line`,
    ].join("\n");

    const matches = findEmdashesInText("sample.txt", sample);
    assert.equal(matches.length, 3);
    assert.deepEqual(
      matches.map(({ file, line, column }) => ({ file, line, column })),
      [
        { file: "sample.txt", line: 2, column: 7 },
        { file: "sample.txt", line: 2, column: 14 },
        { file: "sample.txt", line: 3, column: 6 },
      ],
    );
    assert.ok(matches[0]?.excerpt.includes("<U+2014>"));
  });

  it("scans text files, skips binary files and symlinks, and errors on missing paths", () => {
    const dir = mkdtempSync(join(tmpdir(), "voka-emdash-test-"));
    try {
      const cleanPath = join(dir, "clean.ts");
      const dirtyPath = join(dir, "dirty.md");
      const binaryPath = join(dir, "blob.dat");
      const symlinkPath = join(dir, "link-to-dirty.md");
      const brokenSymlinkPath = join(dir, "broken-link.md");

      writeFileSync(cleanPath, "export const ok = true;\n", "utf8");
      writeFileSync(dirtyPath, `Heading\nBad ${EMDASH} dash\n`, "utf8");
      writeFileSync(binaryPath, Buffer.from([0x00, 0x01, 0xe2, 0x80, 0x94]));
      symlinkSync(dirtyPath, symlinkPath);
      symlinkSync(join(dir, "missing-target.md"), brokenSymlinkPath);

      const cleanResult = checkPaths([cleanPath, binaryPath, symlinkPath, brokenSymlinkPath], dir);
      assert.equal(cleanResult.filesScanned, 1);
      assert.deepEqual(cleanResult.matches, []);

      const dirtyResult = checkPaths([cleanPath, dirtyPath, binaryPath], dir);
      assert.equal(dirtyResult.filesScanned, 2);
      assert.equal(dirtyResult.matches.length, 1);
      assert.equal(dirtyResult.matches[0]?.line, 2);
      assert.equal(dirtyResult.matches[0]?.column, 5);

      assert.throws(() => checkPaths([join(dir, "does-not-exist.txt")], dir), /File or directory not found/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("recursively scans directories passed to checkPaths and falls back outside git", () => {
    const dir = mkdtempSync(join(tmpdir(), "voka-emdash-dir-"));
    try {
      const docsDir = join(dir, "docs");
      const nestedDir = join(docsDir, "nested");
      const ignoredDir = join(dir, "node_modules", "pkg");
      mkdirSync(nestedDir, { recursive: true });
      mkdirSync(ignoredDir, { recursive: true });

      writeFileSync(join(docsDir, "ok.md"), "Clean doc\n", "utf8");
      writeFileSync(join(nestedDir, "bad.md"), `Nested ${EMDASH} emdash\n`, "utf8");
      writeFileSync(join(ignoredDir, "ignored.md"), `Ignored ${EMDASH} emdash\n`, "utf8");
      writeFileSync(join(dir, ".env"), `SECRET=${EMDASH}\n`, "utf8");
      writeFileSync(join(dir, ".env.local"), `SECRET=${EMDASH}\n`, "utf8");
      writeFileSync(join(dir, ".env.example"), "PORT=3010\n", "utf8");

      const dirResult = checkPaths(["docs"], dir);
      assert.equal(dirResult.filesScanned, 2);
      assert.equal(dirResult.matches.length, 1);
      assert.equal(dirResult.matches[0]?.file, join("docs", "nested", "bad.md"));
      assert.equal(dirResult.matches[0]?.line, 1);
      assert.equal(dirResult.matches[0]?.column, 8);

      const fallbackFiles = collectRepoFiles(dir);
      assert.deepEqual(
        fallbackFiles.sort(),
        [".env.example", join("docs", "nested", "bad.md"), join("docs", "ok.md")].sort(),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
