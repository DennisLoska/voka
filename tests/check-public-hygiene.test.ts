import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  checkHygienePaths,
  collectTrackedFiles,
  findHygieneViolationsInText,
} from "../scripts/check-public-hygiene.ts";

// Assemble synthetic test fixtures programmatically so this test file stays hygiene-clean.
const SAMPLE_USER = ["den", "nis"].join("");
const SAMPLE_SURNAME = ["los", "ka"].join("");
const SAMPLE_HANDLE = [SAMPLE_USER, SAMPLE_SURNAME].join("");
const SAMPLE_MAC_HOME = ["/", "Us", "ers", "/alice/projects/voka"].join("");
const SAMPLE_WIN_HOME = ["C:\\", "Us", "ers", "\\bob\\voka"].join("");
const SAMPLE_LINUX_HOME = ["/home/", SAMPLE_USER, "/work/voka"].join("");
const SAMPLE_TAILSCALE_IP = ["100", "79", "86", "17"].join(".");
const SAMPLE_CGNAT_HIGH = ["100", "127", "0", "1"].join(".");
const SAMPLE_OPENAI_KEY = ["s", "k-proj-abcdefghijklmnopqrstuvwxyz123456"].join("");
const SAMPLE_GH_TOKEN = ["gh", "p_1234567890abcdef1234567890abcdef"].join("");
const SAMPLE_GOOGLE_KEY = ["AI", "zaSyA1234567890abcdef1234567890abcdef"].join("");
const SAMPLE_PRIVATE_KEY = ["-----BEGIN ", "RSA ", "PRIVATE KEY-----"].join("");

describe("scripts/check-public-hygiene.ts", () => {
  it("passes clean generic text including lowercase /users/ routes and non-CGNAT IPs", () => {
    const clean = [
      "WorkingDirectory={{VOKA_ROOT}}",
      "Local URL: http://127.0.0.1:3010",
      "API route: GET /api/users/123",
      "Profile URL: https://github.com/users/octocat",
      "Public IP example: 100.63.0.1 or 100.128.0.1",
      "Repo placeholder: https://github.com/<owner>/voka",
      "Env var: VOKA_SEED_PATH=data/personal-deck.json",
    ].join("\n");

    const matches = findHygieneViolationsInText("clean.md", clean);
    assert.deepEqual(matches, []);
  });

  it("detects personal home paths on Linux, macOS, and Windows", () => {
    const sample = [
      `linux=${SAMPLE_LINUX_HOME}`,
      `mac=${SAMPLE_MAC_HOME}`,
      `win=${SAMPLE_WIN_HOME}`,
    ].join("\n");

    const matches = findHygieneViolationsInText("paths.sh", sample);
    const homeMatches = matches.filter((m) => m.rule === "personal-home-path");
    assert.equal(homeMatches.length, 3);
    assert.deepEqual(
      homeMatches.map((m) => m.line),
      [1, 2, 3],
    );
  });

  it("detects hardcoded Tailscale / CGNAT IPs while ignoring non-CGNAT ranges", () => {
    const sample = [
      "ok 100.63.255.254",
      `bad http://${SAMPLE_TAILSCALE_IP}:3010`,
      `bad ${SAMPLE_CGNAT_HIGH}`,
      "ok 100.128.0.1",
    ].join("\n");

    const matches = findHygieneViolationsInText("deploy.sh", sample);
    assert.equal(matches.length, 2);
    assert.deepEqual(
      matches.map((m) => ({ line: m.line, rule: m.rule })),
      [
        { line: 2, rule: "private-tailscale-ip" },
        { line: 3, rule: "private-tailscale-ip" },
      ],
    );
  });

  it("detects common secret patterns and fully redacts excerpts even with adjacent secrets", () => {
    const sample = [
      `{"a":"${SAMPLE_OPENAI_KEY}","b":"${SAMPLE_GH_TOKEN}"}`,
      `GOOGLE_KEY=${SAMPLE_GOOGLE_KEY}`,
      `${SAMPLE_PRIVATE_KEY}MIIEpAIBAAKCAQEA`,
    ].join("\n");

    const matches = findHygieneViolationsInText("leak.txt", sample);
    assert.equal(matches.length, 4);
    for (const match of matches) {
      assert.equal(match.rule, "secret-pattern");
      assert.equal(match.excerpt, "<redacted>");
    }
  });

  it("detects personal name, snake_case identifiers, handle, and surname references", () => {
    const sample = [
      `Curated from ${SAMPLE_USER}'s sessions`,
      `Owner: ${SAMPLE_HANDLE}`,
      `const ${SAMPLE_USER}_workspace = true;`,
      `Surname: ${SAMPLE_SURNAME}`,
    ].join("\n");

    const matches = findHygieneViolationsInText("doc.md", sample);
    const nameMatches = matches.filter((m) => m.rule === "personal-name");
    assert.equal(nameMatches.length, 4);
    assert.deepEqual(
      nameMatches.map((m) => m.line),
      [1, 2, 3, 4],
    );
  });

  it("allows canonical public voka repository URLs while still rejecting other handle references", () => {
    const allowed = [
      `git clone https://github.com/${SAMPLE_HANDLE}/voka.git && cd voka`,
      `Repo: https://github.com/${SAMPLE_HANDLE}/voka`,
      `CI: https://github.com/${SAMPLE_HANDLE}/voka/actions/workflows/ci.yml`,
      `Badge: https://img.shields.io/github/actions/workflow/status/${SAMPLE_HANDLE}/voka/ci.yml?style=flat-square&label=CI`,
    ].join("\n");

    assert.deepEqual(findHygieneViolationsInText("README.md", allowed), []);

    const rejected = [
      `Other repo: https://github.com/${SAMPLE_HANDLE}/private-repo`,
      `Prefix trick: https://github.com/${SAMPLE_HANDLE}/voka-private`,
      `Trailing name: https://github.com/${SAMPLE_HANDLE}/voka/blob/main/${SAMPLE_USER}.md`,
      `Same line leak: https://github.com/${SAMPLE_HANDLE}/voka by ${SAMPLE_USER}`,
    ].join("\n");

    const matches = findHygieneViolationsInText("README.md", rejected);
    assert.deepEqual(
      matches.map((m) => ({ line: m.line, rule: m.rule })),
      [
        { line: 1, rule: "personal-name" },
        { line: 2, rule: "personal-name" },
        { line: 3, rule: "personal-name" },
        { line: 4, rule: "personal-name" },
      ],
    );
  });

  it("scans git-tracked files only, flags tracked .env files, and allows .env.example", () => {
    const dir = mkdtempSync(join(tmpdir(), "voka-hygiene-git-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: dir });
      mkdirSync(join(dir, "data"), { recursive: true });
      writeFileSync(join(dir, "README.md"), "Clean public README\n", "utf8");
      writeFileSync(join(dir, ".env.example"), "PORT=3010\n", "utf8");
      writeFileSync(
        join(dir, "data", "personal-deck.json"),
        `{"owner": "${SAMPLE_USER}", "path": "${SAMPLE_LINUX_HOME}"}\n`,
        "utf8",
      );
      execFileSync("git", ["add", "README.md", ".env.example"], { cwd: dir });

      const cleanTracked = collectTrackedFiles(dir);
      assert.deepEqual(cleanTracked.sort(), [".env.example", "README.md"]);

      const cleanResult = checkHygienePaths(cleanTracked, dir);
      assert.equal(cleanResult.filesScanned, 2);
      assert.deepEqual(cleanResult.matches, []);

      // Force-adding a real .env file must fail hygiene check without echoing contents.
      writeFileSync(join(dir, ".env.production"), "TOP_SECRET=do-not-print\n", "utf8");
      execFileSync("git", ["add", "-f", ".env.production"], { cwd: dir });

      const dirtyTracked = collectTrackedFiles(dir);
      const dirtyResult = checkHygienePaths(dirtyTracked, dir);
      assert.equal(dirtyResult.matches.length, 1);
      assert.equal(dirtyResult.matches[0]?.rule, "tracked-env-file");
      assert.equal(dirtyResult.matches[0]?.file, ".env.production");
      assert.equal(dirtyResult.matches[0]?.excerpt, "<redacted>");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("throws on missing explicit paths", () => {
    const dir = mkdtempSync(join(tmpdir(), "voka-hygiene-missing-"));
    try {
      assert.throws(
        () => checkHygienePaths([join(dir, "missing.txt")], dir),
        /File or directory not found/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
