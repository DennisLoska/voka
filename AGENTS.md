# Voca - Agent Guide

Voca is a personal, mobile-first spaced-repetition (FSRS-5 / Anki-style) vocabulary and concept mastery web app built with SolidJS, Hono, Bun SQLite (`bun:sqlite`), and `@pelen/kit@0.6.0`.

## 12-Factor Data & Config Split

- **Tracked repository:** Application code (`src/`, `server/`), tests (`tests/`), generic ops templates (`deploy/`, `scripts/`), generic workflow docs (`docs/`), and a clean 15-card public sample deck (`seed/initial-deck.json` across 3 generic domains).
- **Local runtime state (gitignored `data/`):** Live SQLite database (`data/voca.sqlite`) and any personal seed decks (`data/personal-deck.json`) never enter git. Inject them via `VOCA_DB_PATH`, `VOCA_SEED_PATH`, or `scripts/upsert-cards.ts`.
- **Zero PII / secrets in tracked files:** Enforced automatically by `bun run check:hygiene` (`scripts/check-public-hygiene.ts`). Never hardcode personal home paths, private Tailscale/CGNAT IPs, personal names, or private domain/book lists into tracked files.

## Architecture Overview

| Path | Responsibility |
| --- | --- |
| `src/` | SolidJS SPA (mobile-first 3D card-flip study UI, deck browser, card CRUD, stats, `@pelen/kit/ui` shell & themes) |
| `server/main.ts` | Production Bun entry: binds `HOST:PORT` (default `0.0.0.0:3010`), auto-seeds SQLite from `VOCA_SEED_PATH` if empty, serves `/api/*` + `dist/` |
| `server/app.ts` | Hono app mounting Voca REST routes (`server/routes/voca.ts`) and Pelen routes under `/api` |
| `server/db.ts` | Bun SQLite schema (`domains`, `cards`, `review_logs`, `curation_runs`), `openDb`, `upsertDeck`, `resolveSeedPath`, `seedFromFileIfEmpty` |
| `server/fsrs.ts` | Pure FSRS-5 spaced-repetition scheduler (`scheduleCard`, `previewIntervals`, mastery threshold) |
| `server/routes/voca.ts` | REST endpoints: `/api/domains`, `/api/cards`, `/api/review/due`, `/api/review/answer`, `/api/stats`, `/api/curate/upsert` |
| `seed/initial-deck.json` | Clean generic 15-card public sample deck across 3 domains (`distributed-systems`, `web-engineering`, `mental-models`) |
| `scripts/upsert-cards.ts` | Idempotent CLI batch upserter that preserves FSRS progress and logs `curation_runs` |
| `scripts/check-emdash.ts` | Fast U+2014 emdash guard across all tracked/untracked non-ignored text files (or explicit paths) |
| `scripts/check-public-hygiene.ts` | Automated guard scanning git-tracked files for personal paths, private Tailscale IPs, secrets, and personal identifiers |
| `scripts/deploy-local.sh` | Builds `dist/`, dynamically renders `deploy/voca.service` to `~/.config/systemd/user/`, restarts service, and verifies `/api/health` |
| `deploy/voca.service` | Parameterized user systemd unit template rendered by `scripts/deploy-local.sh` |
| `docs/curation-workflow.md` | Generic, domain-agnostic daily curation workflow template (**Voca Daily Curator**) and batch schema |
| `tests/` | Unit/API/FSRS/seed/emdash/hygiene tests (`bun test`) and in-process offline smoke test (`bun tests/smoke.ts`) |
| `.github/workflows/ci.yml` | Path-scoped GitHub Actions CI running `bun run verify:full` and deploy script syntax check |
| `.github/workflows/emdash.yml` | Fast unconditional GitHub Actions emdash guard (`bun scripts/check-emdash.ts`) across all commits, including docs-only PRs |
| `.github/workflows/hygiene.yml` | Fast unconditional GitHub Actions public-hygiene guard (`bun scripts/check-public-hygiene.ts`) across all commits, including docs-only PRs |

## Key Conventions

- For `@pelen/kit` APIs and conventions, check `node_modules/@pelen/kit/skills/*/SKILL.md`.
- Always reuse `@pelen/kit/ui` primitives, themes, and layout components before writing custom CSS/HTML.
- Never output the emdash character (U+2014) anywhere (code, UI copy, seed decks, docs, commit messages). Enforced by `bun run check:emdash`.
- Never commit personal paths, private Tailscale IPs, secrets, or personal names. Enforced by `bun run check:hygiene`.
- Runtime & package manager: `bun` (`bun:sqlite` for persistence).
- Database path: `process.env.VOCA_DB_PATH || "data/voca.sqlite"` (gitignored; tests use `:memory:` or temp files).
- Startup seed path: `process.env.VOCA_SEED_PATH || "seed/initial-deck.json"` (set `VOCA_SEED_PATH=none` to skip auto-seeding).
- Upserts (`upsertDeck` / `scripts/upsert-cards.ts` / `POST /api/curate/upsert`) deduplicate by `(domain_slug, term_slug)` and preserve all FSRS progress fields on existing cards.
- Default production bind: `HOST=0.0.0.0`, `PORT=3010` (configurable via `VOCA_HOST` / `VOCA_PORT`).

## Verification Matrix

Run the minimum rows matching every surface you touched. Always run `V0` before opening or merging any code or config PR (docs-only PRs may run `V5` alone).

| Row | Changed Surface | Required Verification Commands |
| --- | --- | --- |
| `V0` | Every code/config PR (baseline) | `bun run verify:full` (`check:emdash` + `check:hygiene` + `typecheck` + `test` + `build`) |
| `V1` | Backend, FSRS, SQLite schema, or scripts (`server/`, `scripts/`) | `bun run verify:quick` (includes `tests/fsrs.test.ts`, `tests/api.test.ts`, `tests/check-emdash.test.ts`, `tests/check-public-hygiene.test.ts`, `tests/smoke.ts`) + new/updated tests for changed behavior |
| `V2` | Seed deck or curation batch (`seed/`, JSON batches) | `bun run check:emdash && bun run check:hygiene && bun test tests/seed-deck.test.ts` (for temp batches: `bun scripts/check-emdash.ts <batch.json>`, seed a temp `VOCA_DB_PATH` with the base deck, then dry-run upsert `<batch.json>`) |
| `V3` | Frontend UI, routes, styles, or `index.html` (`src/`, `public/`, `index.html`) | `bun run verify:full` + verify rendered mobile (~390px) and desktop layouts in light/dark themes when UI changed |
| `V4` | Deployment or CI (`deploy/`, `scripts/deploy-local.sh`, `.github/workflows/`) | `bun run verify:full && bash -n scripts/deploy-local.sh` (do not run `deploy-local.sh` from a worktree) |
| `V5` | Docs only (`README.md`, `AGENTS.md`, `docs/`) | `bun run check:emdash && bun run check:hygiene` (`emdash.yml` and `hygiene.yml` run on all PRs while `ci.yml` skips full builds via `paths-ignore`) |

## Deployment

Always deploy from your primary local checkout after merging to `main` (never from a linked git worktree):

```sh
cd <path-to-voca>
git pull --ff-only
./scripts/deploy-local.sh
```

`scripts/deploy-local.sh` renders `deploy/voca.service` dynamically using the checkout root, `VOCA_HOST` (default `0.0.0.0`), `VOCA_PORT` (default `3010`), `VOCA_DB_PATH` (default `<repo>/data/voca.sqlite`), and `VOCA_SEED_PATH` (defaults to `<repo>/data/personal-deck.json` if present, else `<repo>/seed/initial-deck.json`).

Useful service commands:

```sh
systemctl --user status voca.service
systemctl --user restart voca.service
tail -n 50 ~/.cache/voca/voca.log
curl -fsS http://127.0.0.1:3010/api/health
```

## Daily Curation Workflow

See [docs/curation-workflow.md](docs/curation-workflow.md) for the domain-agnostic **Voca Daily Curator** prompt template, dynamic SQLite deduplication queries, JSON batch contract, SVG/ASCII diagram rules, and manual upsert instructions.

To upsert a validated batch file directly:

```sh
bun scripts/check-emdash.ts /path/to/batch.json
VOCA_DB_PATH=data/voca.sqlite bun run scripts/upsert-cards.ts /path/to/batch.json
```
