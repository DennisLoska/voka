# Voca

Personal, mobile-first spaced-repetition (FSRS-5 / Anki-style) vocabulary and concept mastery web app built with SolidJS, Hono, Bun SQLite (`bun:sqlite`), and `@pelen/kit@0.6.0`.

Voca turns paraphrased ideas, newly encountered engineering concepts, and custom domain decks into quick daily recall sessions accessible on desktop and phone (including over Tailscale or a local network).

## Highlights

- **FSRS-5 Spaced-Repetition Engine (`server/fsrs.ts`):** Tracks `new`, `learning`, `review`, and `relearning` states with 4 ratings (`Again`, `Hard`, `Good`, `Easy`), live interval previews, stability/difficulty updates, full `review_logs`, mastery counts, and daily study streaks.
- **12-Factor Data Separation:** The tracked repository ships only application code, tests, ops templates, and a small generic sample deck (`seed/initial-deck.json`: 15 cards across 3 domains). Personal decks and your live SQLite database live in gitignored `data/` and are configured via `VOCA_DB_PATH` and `VOCA_SEED_PATH` (or upserted via `scripts/upsert-cards.ts`).
- **Domain-Agnostic Architecture:** Domains are loaded dynamically from SQLite. Create any domains you want via your own seed file, curation batches, or the UI.
- **Mobile-First 3D Card-Flip UI (`src/`):** Built on SolidJS and `@pelen/kit/ui` themes with responsive study controls, keyboard shortcuts, domain filtering, deck browsing/search, card editing/creation, and progress stats.
- **Automated Daily Curation Template (`docs/curation-workflow.md`):** A ready-to-schedule, domain-agnostic curation prompt mines recent work sessions for vocabulary gaps and high-leverage concepts, deduplicates against SQLite, and upserts batches via `scripts/upsert-cards.ts` without resetting FSRS progress.
- **Self-Contained Bun + SQLite Deployment (`deploy/voca.service`):** Single Bun process serving the built Vite SPA and Hono REST API backed by WAL-mode SQLite, installed dynamically via `scripts/deploy-local.sh`.

## Sample Public Deck (`seed/initial-deck.json`)

On first startup against an empty database, Voca auto-seeds from `VOCA_SEED_PATH` (defaulting to `seed/initial-deck.json`). The tracked sample deck contains 15 cards across 3 generic domains with inline `currentColor` SVGs and compact ASCII diagrams:

| Domain Slug | Domain Name | Sample Cards |
| --- | --- | --- |
| `distributed-systems` | Distributed Systems | 5 |
| `web-engineering` | Web Engineering | 5 |
| `mental-models` | Mental Models & Craft | 5 |

## Bringing Your Own Personal Deck (12-Factor Pattern)

Keep all personal decks and SQLite databases inside the gitignored `data/` directory:

1. Save your personal deck JSON to `data/personal-deck.json` (matching the schema in `seed/initial-deck.json`).
2. Configure startup auto-seeding via environment variables (in `.env` or your service unit):
   - `VOCA_DB_PATH=data/voca.sqlite` (SQLite database path)
   - `VOCA_SEED_PATH=data/personal-deck.json` (used only when the `cards` table is empty)
   - Or set `VOCA_SEED_PATH=none` to skip auto-seeding and start with an empty database.
3. Or upsert any deck/batch incrementally at any time without losing FSRS progress:

```sh
VOCA_DB_PATH=data/voca.sqlite bun run scripts/upsert-cards.ts data/personal-deck.json
```

## Local Development & Verification

Requires [Bun](https://bun.sh/).

```sh
bun install
bun run dev          # Vite dev server + Hono /api with hot reload
```

Verification & quality scripts:

| Command | Purpose |
| --- | --- |
| `bun run check:emdash` | Fail if any non-ignored text file contains U+2014 emdash |
| `bun run check:hygiene` | Fail if any git-tracked file contains personal home paths, private Tailscale/CGNAT IPs, personal names, or secrets |
| `bun run typecheck` | TypeScript strict check (`tsc --noEmit`) |
| `bun run test` | Run FSRS, API, seed-deck, emdash, and hygiene unit tests + offline smoke test |
| `bun run verify:quick` | `check:emdash` + `check:hygiene` + `typecheck` + `test` |
| `bun run verify:full` | `verify:quick` + production Vite build (`dist/`) |
| `bun run build` | Build production SPA into `dist/` |
| `bun run start` | Serve built `dist/` + `/api/*` via `bun server/main.ts` |

## REST API Overview

All Voca endpoints live under `/api`:

| Endpoint | Description |
| --- | --- |
| `GET /api/health` | Service health and Pelen runtime mode (`offline` / `live`) |
| `GET /api/domains` | List domains with total, due, and mastered card counts |
| `GET /api/cards` | Search/filter cards (`domain`, `q`, `state`, `limit`, `offset`) |
| `GET /api/cards/:id` | Single card with FSRS interval previews |
| `POST /api/cards` | Create a card |
| `PATCH /api/cards/:id` | Edit card fields |
| `DELETE /api/cards/:id` | Delete a card |
| `GET /api/review/due` | Fetch due review queue with interval previews |
| `POST /api/review/answer` | Submit FSRS rating (`1` Again, `2` Hard, `3` Good, `4` Easy) |
| `GET /api/stats` | Due counts, reviewed today, streak, per-domain progress, recent curation runs |
| `POST /api/curate/upsert` | Idempotent batch upsert of domains and cards (preserves FSRS state) |

## Architecture & Project Layout

| Path | Responsibility |
| --- | --- |
| `src/` | SolidJS frontend views, components, router, and `@pelen/kit` styles |
| `server/main.ts` | Production Bun HTTP server (`dist/` + `/api/*`, auto-seed on empty DB via `VOCA_SEED_PATH`) |
| `server/app.ts` | Hono app mounting Voca routes and Pelen server features |
| `server/db.ts` | SQLite schema (`domains`, `cards`, `review_logs`, `curation_runs`), `VOCA_SEED_PATH` seeding, and idempotent upserts |
| `server/fsrs.ts` | FSRS-5 scheduling math and interval previews |
| `server/routes/voca.ts` | Voca REST API handlers and input validation |
| `seed/initial-deck.json` | Generic 15-card public sample deck (3 domains) |
| `scripts/upsert-cards.ts` | CLI deck/batch upserter |
| `scripts/check-emdash.ts` | Repository-wide U+2014 emdash guard |
| `scripts/check-public-hygiene.ts` | Git-tracked public-hygiene guard (paths, private IPs, secrets, personal identifiers) |
| `scripts/deploy-local.sh` | Local build, dynamic systemd unit rendering/install, restart, and health check |
| `deploy/voca.service` | Parameterized user systemd unit template |
| `docs/curation-workflow.md` | Generic daily curation prompt template and batch schema |
| `tests/` | Unit, API, FSRS, seed-deck, emdash, hygiene, and smoke tests |

## Production Deployment (systemd User Service)

From your primary local checkout (not a temporary git worktree):

```sh
cd <path-to-voca>
./scripts/deploy-local.sh
```

`scripts/deploy-local.sh` auto-detects the repository root, builds `dist/`, renders `deploy/voca.service` into `~/.config/systemd/user/voca.service`, reloads systemd, enables and restarts `voca.service`, verifies `/api/health`, and prints the local URL (plus the Tailscale URL if `tailscale` is installed).

Configurable environment variables for `scripts/deploy-local.sh` (and `.env` / runtime):

- `VOCA_HOST` / `HOST`: Bind address (default `0.0.0.0`).
- `VOCA_PORT` / `PORT`: Listen port (default `3010`).
- `VOCA_DB_PATH`: SQLite path (default `<repo>/data/voca.sqlite`).
- `VOCA_SEED_PATH`: Startup seed deck JSON (default `<repo>/data/personal-deck.json` if present, else `<repo>/seed/initial-deck.json`; set to `none` to disable auto-seeding).
- `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `OPENCODE_API_KEY`: Optional keys in gitignored `.env` for Pelen chat features; with none set, chat runs in Offline Mode.
- Logs: `~/.cache/voca/voca.log`

## Daily Curation Workflow

See [docs/curation-workflow.md](docs/curation-workflow.md) for the ready-to-schedule **Voca Daily Curator** template. You can also upsert any curated JSON batch manually:

```sh
bun scripts/check-emdash.ts /tmp/batch.json
VOCA_DB_PATH=data/voca.sqlite bun run scripts/upsert-cards.ts /tmp/batch.json
```

See [AGENTS.md](AGENTS.md) for agent conventions and the full Verification Matrix.
