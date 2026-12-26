# Voca

Personal, mobile-first spaced-repetition (FSRS-5 / Anki-style) vocabulary and concept mastery web app built with SolidJS, Hono, Bun SQLite (`bun:sqlite`), and `@pelen/kit@0.6.0`.

Voca turns paraphrased ideas, newly encountered engineering concepts, and curated domain knowledge into quick daily recall sessions accessible on desktop and phone over Tailscale.

## Highlights

- **FSRS-5 Spaced-Repetition Engine (`server/fsrs.ts`):** Tracks `new`, `learning`, `review`, and `relearning` states with 4 ratings (`Again`, `Hard`, `Good`, `Easy`), live interval previews, stability/difficulty updates, full `review_logs`, mastery counts, and daily study streaks.
- **7 Domains & 126 Curated Seed Cards (`seed/initial-deck.json`):** Auto-seeded idempotently into SQLite on first startup. Every card pairs a concise definition with a `paraphrase_trigger` ("when you mean ..."), a concrete example, tags, and optional visual diagrams (97 diagrams total: 62 theme-aware inline SVGs using `currentColor` and 35 compact ASCII diagrams).
- **Mobile-First 3D Card-Flip UI (`src/`):** Built on SolidJS and `@pelen/kit/ui` themes with responsive study controls, keyboard shortcuts, domain filtering, deck browsing/search, card editing/creation, and progress stats.
- **Automated Daily T3 Code Curation (`docs/curation-workflow.md`):** A ready-to-schedule daily prompt mines the last 24 hours of T3 Code sessions for vocabulary gaps and high-leverage concepts, deduplicates against SQLite, and upserts batches via `scripts/upsert-cards.ts` without resetting FSRS progress.
- **Self-Contained Bun + SQLite Deployment (`deploy/voca.service`):** Single Bun process serving the built Vite SPA and Hono REST API on `0.0.0.0:3010` (`http://100.79.86.17:3010` on Tailscale) backed by WAL-mode SQLite.

## Seeded Domains (126 Cards)

| Domain Slug | Domain Name | Cards |
| --- | --- | --- |
| `system-design` | System Design & Distributed Systems | 18 |
| `ai-engineering` | AI, ML & Agent Engineering | 18 |
| `ui-ux-craft` | UI/UX, CSS & Design Systems | 18 |
| `software-architecture` | Software Architecture & DDD | 18 |
| `philosophy-literature` | Philosophy, Theology & Psychology | 18 |
| `cinematography-media` | Cinematography, Media & Visual Craft | 18 |
| `history-alchemy-rhetoric` | Medieval History, Alchemy & Classical Rhetoric | 18 |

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
| `bun run typecheck` | TypeScript strict check (`tsc --noEmit`) |
| `bun run test` | Run FSRS, API, seed-deck, emdash unit tests + offline smoke test |
| `bun run verify:quick` | `check:emdash` + `typecheck` + `test` |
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
| `server/main.ts` | Production Bun HTTP server (`dist/` + `/api/*`, auto-seed on empty DB) |
| `server/app.ts` | Hono app mounting Voca routes and Pelen server features |
| `server/db.ts` | SQLite schema (`domains`, `cards`, `review_logs`, `curation_runs`) and idempotent upserts |
| `server/fsrs.ts` | FSRS-5 scheduling math and interval previews |
| `server/routes/voca.ts` | Voca REST API handlers and input validation |
| `seed/initial-deck.json` | Initial 126-card curated deck |
| `scripts/upsert-cards.ts` | CLI deck/batch upserter |
| `scripts/check-emdash.ts` | Repository-wide U+2014 emdash guard |
| `scripts/deploy-local.sh` | Local build, systemd unit install, restart, and health check |
| `deploy/voca.service` | User systemd unit for `0.0.0.0:3010` |
| `docs/curation-workflow.md` | Daily T3 Code curation prompt and schema reference |
| `tests/` | Unit, API, FSRS, seed-deck, emdash, and smoke tests |

## Production Deployment (Tailscale on `:3010`)

Production runs from `/home/dennis/work/voca` via a user systemd unit (`deploy/voca.service`) bound to `0.0.0.0:3010` with SQLite stored at `/home/dennis/work/voca/data/voca.sqlite` (gitignored).

```sh
cd /home/dennis/work/voca
./scripts/deploy-local.sh
```

`scripts/deploy-local.sh` installs dependencies, builds `dist/`, copies `deploy/voca.service` to `~/.config/systemd/user/voca.service`, reloads systemd, enables and restarts `voca.service`, and verifies `http://127.0.0.1:3010/api/health`.

- Local URL: `http://127.0.0.1:3010`
- Tailscale URL: `http://100.79.86.17:3010`
- Logs: `~/.cache/voca/voca.log`

Optional environment variables (`.env` in `/home/dennis/work/voca`, gitignored):

- `VOCA_DB_PATH`: SQLite path (default `data/voca.sqlite`; production unit pins `/home/dennis/work/voca/data/voca.sqlite`).
- `HOST` / `PORT`: Server bind address (default `0.0.0.0:3010`).
- `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `OPENCODE_API_KEY`: Optional keys for Pelen chat features; with none set, chat runs in Offline Mode.

## Daily Curation Workflow

See [docs/curation-workflow.md](docs/curation-workflow.md) for the ready-to-schedule **Voca Daily Curator** prompt. You can also upsert any curated JSON batch manually:

```sh
bun scripts/check-emdash.ts /tmp/batch.json
VOCA_DB_PATH=/home/dennis/work/voca/data/voca.sqlite bun run scripts/upsert-cards.ts /tmp/batch.json
```

See [AGENTS.md](AGENTS.md) for agent conventions and the full Verification Matrix.
