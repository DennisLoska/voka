<p align="center">
  <img src="public/icon-512.png" alt="Voka" width="120" height="120" />
</p>

<h1 align="center">Voka</h1>

<p align="center">
  <strong>Turn your AI coding sessions into a living FSRS spaced-repetition flashcard app.</strong>
</p>

<p align="center">
  SolidJS &middot; Hono &middot; Bun SQLite &middot; FSRS-5 &middot; <code>@pelen/kit</code>
</p>

---

## Why Voka

You spend hours every day talking to AI coding agents ("the clankers"), hand-waving through half-remembered terms like *"that monotonic lock number storage checks so stale writers lose"* or *"the append-only file databases flush before touching data pages"*. The model fills in the word (`Fencing Token`, `Write-Ahead Log`), you keep shipping, and by Friday the term has evaporated again.

**Voka closes that loop.** It mines your real session history into crisp flashcards with paraphrase triggers, concrete engineering examples, and inline diagrams, then schedules them with **FSRS-5** on a snappy, mobile-first 3D card-flip UI. You stop paraphrasing concepts you work with every day and actually internalize the vocabulary.

---

## The Core Idea in 3 Steps

```mermaid
flowchart LR
  S1["1. Capture<br/>T3 Code, Claude Code,<br/>Codex, Antigravity,<br/>Cursor, or JSON"]
  S2["2. Curate<br/>Extract paraphrased gaps,<br/>examples, and diagrams<br/>into SQLite"]
  S3["3. Master<br/>3D card flips + FSRS-5<br/>on mobile or desktop"]

  S1 -->|"Session transcripts<br/>or manual batches"| S2
  S2 -->|"Idempotent upsert<br/>(preserves FSRS state)"| S3
  S3 -.->|"Next day's sessions<br/>reveal new gaps"| S1
```

1. **Capture:** Point any AI session source (T3 Code, Claude Code, Codex, Antigravity, Cursor, or hand-authored JSON) at Voka.
2. **Curate:** Extract paraphrased gaps, newly encountered concepts, and crisp visual SVG/ASCII diagrams into SQLite without resetting existing study progress.
3. **Master:** Review anywhere on mobile or desktop with snappy 3D card flips, recall-direction toggles (`Term -> Def` or `Trigger -> Term`), and FSRS-5 spaced-repetition intervals.

---

## Showcase

All screenshots below are captured directly against the clean 15-card public sample deck (`seed/initial-deck.json`).

### 3D Card-Flip Study Loop

Tap a card (or press `Space`) to flip in 3D, check the definition, paraphrase trigger, real-world example, and diagram, then rate with keys `1`-`4` (`Again`, `Hard`, `Good`, `Easy`) backed by live FSRS-5 interval previews.

![Voka 3D card-flip review demo](docs/assets/review-flip.gif)

### Concept Cards with Inline Diagrams & FSRS-5 Ratings

Every card pairs a concise definition with a **"When you reach for this word"** trigger cue, a concrete example, and an inline SVG or compact ASCII diagram.

![Voka desktop review view in dark mode](docs/assets/review-desktop-dark.png)

### Glossary & Deck Browser

Filter by domain, state (`New`, `Learning`, `Review`, `Relearning`), or full-text search across terms, triggers, definitions, and tags, with built-in light and dark themes powered by `@pelen/kit`.

![Voka desktop glossary view in light mode](docs/assets/glossary-desktop-light.png)

### Retention Stats, Deck Maturity & Daily Streaks

Track your daily streak, 14-day review activity, deck maturity distribution, per-domain progress, and recent curation runs.

![Voka desktop stats view in dark mode](docs/assets/stats-desktop-dark.png)

### Mobile-First Study Experience

Designed for thumb-friendly review on your phone over your LAN or Tailscale, complete with sticky bottom navigation, 44px touch targets, and responsive diagrams.

<p align="center">
  <img src="docs/assets/mobile-review-dark.png" alt="Voka mobile review view in dark mode" width="360" />
</p>

---

## Quick Install & Run

Requires [Bun](https://bun.sh/).

```sh
# 1. Clone the repository
git clone <repo-url> voka && cd voka

# 2. Install dependencies
bun install

# 3. Start Voka (auto-seeds the 15-card sample deck on first launch)
bun run dev          # Vite dev server + Hono /api with hot reload
```

For production (single Bun process serving the built SPA + REST API + WAL-mode SQLite):

```sh
bun run build
bun run start        # Serves http://0.0.0.0:3010
```

### Configuration (12-Factor Environment Variables)

Keep personal decks and live databases inside the gitignored `data/` directory so tracked files stay 100% clean.

| Variable | Default | Purpose |
| --- | --- | --- |
| `VOKA_DB_PATH` | `data/voka.sqlite` | Path to the SQLite database (auto-created with WAL mode and foreign keys) |
| `VOKA_SEED_PATH` | `seed/initial-deck.json` | JSON deck auto-seeded when the `cards` table is empty (set `none` to start empty) |
| `VOKA_PORT` / `PORT` | `3010` | HTTP listen port for `server/main.ts` and `scripts/deploy-local.sh` |
| `VOKA_HOST` / `HOST` | `0.0.0.0` | HTTP bind address (`127.0.0.1` for local-only, `0.0.0.0` for LAN/Tailscale) |

To bring your own deck or upsert a freshly curated batch without losing any FSRS review history:

```sh
bun scripts/check-emdash.ts data/personal-deck.json
VOKA_DB_PATH=data/voka.sqlite bun run scripts/upsert-cards.ts data/personal-deck.json
```

See [docs/curation-workflow.md](docs/curation-workflow.md) for the domain-agnostic **Voka Daily Curator** prompt template, deduplication queries, and JSON batch schema.

---

## Architecture

Voka is completely provider-agnostic: any tool or script that can emit JSON can feed cards into the local SQLite database via CLI or REST.

```mermaid
flowchart LR
  Sources["Any AI Session Source<br/>(T3 Code, Claude Code, Codex,<br/>Antigravity, Cursor, JSON)"]
  Ingest["Upsert CLI / REST API<br/>(scripts/upsert-cards.ts<br/>POST /api/curate/upsert)"]
  Core["SQLite (bun:sqlite)<br/>+ FSRS-5 Scheduler<br/>(server/db.ts, server/fsrs.ts)"]
  API["Hono REST API<br/>(server/routes/voka.ts)"]
  UI["SolidJS + @pelen/kit<br/>Mobile / Desktop UI<br/>(src/)"]

  Sources --> Ingest
  Ingest --> Core
  Core <--> API
  API <--> UI
```

### REST API Endpoints

| Endpoint | Description |
| --- | --- |
| `GET /api/health` | Service health and runtime mode |
| `GET /api/domains` | List domains with total, due, and mastered card counts |
| `GET /api/cards` | Search and filter cards (`domain`, `q`, `state`, `limit`, `offset`) |
| `POST /api/cards` / `PATCH /api/cards/:id` / `DELETE /api/cards/:id` | Create, edit, and delete cards |
| `GET /api/review/due` | Fetch due review queue with FSRS-5 interval previews |
| `POST /api/review/answer` | Submit FSRS rating (`1` Again, `2` Hard, `3` Good, `4` Easy) |
| `GET /api/stats` | Due counts, reviewed today, daily streak, per-domain mastery, curation runs |
| `POST /api/curate/upsert` | Idempotent batch upsert of domains and cards (preserves FSRS state) |

---

## Verification & Deployment

| Command | Purpose |
| --- | --- |
| `bun run lint` | Biome lint check across `src/`, `server/`, `scripts/`, `tests/` |
| `bun run check:emdash` | Fail if any non-ignored text file contains U+2014 emdash |
| `bun run check:hygiene` | Fail if any tracked file leaks personal paths, private IPs, secrets, or PII |
| `bun run typecheck` | Strict TypeScript check (`tsc --noEmit`) |
| `bun run test` | Unit, FSRS-5, API, seed-deck, hygiene, and offline smoke tests |
| `bun run verify:full` | Run all checks (`check:emdash`, `check:hygiene`, `lint`, `typecheck`, `test`, `build`) |

To run Voka as a background Linux user service from your primary checkout:

```sh
./scripts/deploy-local.sh
```

`scripts/deploy-local.sh` builds `dist/`, renders `deploy/voka.service` into `~/.config/systemd/user/voka.service`, restarts the service, and verifies `/api/health`. See [AGENTS.md](AGENTS.md) for the full project layout and verification matrix.
