<p align="center">
  <img src="public/icon-512.png" alt="Voka" width="120" height="120" />
</p>

<h1 align="center">Voka</h1>

<p align="center">
  <strong>Turn your AI coding sessions into a living FSRS spaced-repetition flashcard app.</strong>
</p>

<p align="center">
  <a href="https://github.com/DennisLoska/voka/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/DennisLoska/voka/ci.yml?style=flat-square&label=CI" alt="CI" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/Bun-runtime-black?style=flat-square&logo=bun&logoColor=white" alt="Bun runtime" />
  <img src="https://img.shields.io/badge/TypeScript-strict-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript strict" />
  <img src="https://img.shields.io/badge/SolidJS-1.9-2C4F7C?style=flat-square&logo=solid&logoColor=white" alt="SolidJS 1.9" />
  <img src="https://img.shields.io/badge/Hono-4.x-E36002?style=flat-square&logo=hono&logoColor=white" alt="Hono 4.x" />
  <img src="https://img.shields.io/badge/SQLite-bun%3Asqlite-003B57?style=flat-square&logo=sqlite&logoColor=white" alt="SQLite (bun:sqlite)" />
  <img src="https://img.shields.io/badge/FSRS--5-Spaced%20Repetition-6366F1?style=flat-square" alt="FSRS-5 Spaced Repetition" />
  <a href="https://pelen.dev"><img src="https://img.shields.io/badge/%40pelen%2Fkit-0.16.0-0EA5E9?style=flat-square" alt="@pelen/kit 0.16.0" /></a>
  <img src="https://img.shields.io/badge/Biome-lint-60A5FA?style=flat-square&logo=biome&logoColor=white" alt="Biome lint" />
</p>

<p align="center">
  <a href="#why-voka">Why Voka</a> &middot;
  <a href="#onboard-with-your-ai-agent">Agent Onboarding</a> &middot;
  <a href="#showcase">Showcase</a> &middot;
  <a href="#quick-install--run">Quick Install</a> &middot;
  <a href="#architecture">Architecture</a> &middot;
  <a href="docs/curation-workflow.md">Daily Curation</a> &middot;
  <a href="#license">License</a>
</p>

---

## Why Voka

Stop paraphrasing half-remembered technical concepts to AI agents by mining your real coding sessions into FSRS-5 flashcards with paraphrase triggers, concrete examples, inline diagrams, AI-graded active recall, and a semantic concept graph you actually internalize.

---

## The Core Idea in 3 Steps

```mermaid
flowchart LR
  S1["1. Capture<br/>T3 Code, Claude Code,<br/>Codex, Antigravity,<br/>Cursor, or JSON"]
  S2["2. Curate<br/>Extract paraphrased gaps,<br/>examples, and diagrams<br/>into SQLite"]
  S3["3. Master<br/>3D card flips, AI recall,<br/>concept graph + FSRS-5"]

  S1 -->|"Session transcripts<br/>or manual batches"| S2
  S2 -->|"Idempotent upsert<br/>(preserves FSRS state)"| S3
  S3 -.->|"Next day's sessions<br/>reveal new gaps"| S1
```

1. **Capture:** Point any AI session source (T3 Code, Claude Code, Codex, Antigravity, Cursor, or hand-authored JSON) at Voka.
2. **Curate:** Extract paraphrased gaps, newly encountered concepts, and crisp visual SVG/ASCII diagrams into SQLite without resetting existing study progress.
3. **Master:** Review anywhere on mobile or desktop with distraction-free 3D card flips, a bottom-docked AI-graded active recall composer, recall history tracking, a semantic concept graph, and FSRS-5 spaced-repetition intervals.

---

## Onboard with Your AI Agent

Copy this prompt and paste it into Claude Code, Codex, T3 Code, Cursor, or Antigravity to install Voka, mine your coding session history into personal flashcards, and launch the app in one shot:

```text
Set up Voka for me and build my personal spaced-repetition deck from my coding history:

1. Clone https://github.com/DennisLoska/voka (`git clone https://github.com/DennisLoska/voka.git && cd voka`) and install dependencies with `bun install`.
2. Read `AGENTS.md` and `docs/curation-workflow.md` first so you follow Voka's 12-factor split: keep all personal decks and SQLite state inside the gitignored `data/` directory and never write personal data into tracked files.
3. Mine my entire AI coding session history (plus local notes or projects if accessible) for paraphrased vocabulary gaps, newly encountered technical or domain terms, and high-leverage mental models.
4. Build a deduplicated JSON deck batch matching the schema in `docs/curation-workflow.md` with crisp definitions, "When you reach for this word" paraphrase triggers, concrete examples grounded in my actual work, and theme-adaptive `currentColor` inline SVG or compact ASCII diagrams where helpful (zero U+2014 emdashes, zero secrets or PII).
5. Validate the batch with `bun scripts/check-emdash.ts <batch.json>`, save a local backup to `data/personal-deck.json`, and upsert it idempotently into `data/voka.sqlite` via `VOKA_DB_PATH=data/voka.sqlite bun run scripts/upsert-cards.ts <batch.json>` (preserving any existing FSRS progress).
6. Start Voka (`bun run dev` or `bun run build && bun run start`), share the local URL with a short summary of what you curated, and ask if I want to set up the recurring daily curation job from `docs/curation-workflow.md`.
```

---

## Showcase

All screenshots below are captured directly against the clean 15-card public sample deck (`seed/initial-deck.json`).

### Distraction-Free 3D Review Loop & AI-Graded Active Recall

Tap a card (or press `Space`) to flip in 3D, switch recall direction (`Term -> Def` or `Trigger -> Term`) directly from the header toggle, or type your explanation into the bottom-docked **Active Recall** composer for structured AI grading (`matched` vs `missing` points), celebratory **Auto-Easy** on nailed answers, and live FSRS-5 rating previews (`1`-`4` for `Again`, `Hard`, `Good`, `Easy`).

![Voka 3D card-flip review demo](docs/assets/review-flip.gif)

![Voka desktop review view in dark mode](docs/assets/review-desktop-dark.png)

### Per-Card Active Recall History

Every graded recall attempt is persisted in SQLite and surfaced in the slide-over **RecallHistorySidebar** from both the Review and Glossary views, showing overall accuracy, recurring missing points, and timestamped attempt logs. Both the general Chat view and the Card-Aware AI Tutor can query this history on demand via the `get_card_recall_history` tool.

![Voka desktop per-card active recall history sidebar in dark mode](docs/assets/recall-history-desktop-dark.png)

### Semantic Concept Graph & Cross-Domain Bridges

Explore how your concepts cluster and connect across domains using an LM Studio, OpenAI, or Google Gemini embedding model, with an automatic local semantic TF-IDF fallback. Inspect similarity edges, highlight cross-domain bridges, jump directly from related cards into the graph, or reindex embeddings on demand.

![Voka desktop semantic concept graph in dark mode](docs/assets/concept-graph-desktop-dark.png)

### Dedicated AI Chat & Card-Aware AI Tutor

Study with a full-screen **Chat** view featuring a resizable session history sidebar, or use the floating **ChatLauncher** on other views (Review, Glossary, Concept Graph, Stats, and Settings; hidden on `/chat`) to open the slide-over AI drawer without leaving your current screen. From Review or Glossary, you can also open the card-anchored **Ask AI** drawer to stream explanations, analogies, and scenarios grounded in the active card. Powered by SQLite-persisted multi-provider routing across **Anthropic**, **OpenCode Go**, **OpenAI**, **LM Studio**, and deterministic **Offline Mode** when no provider is configured.

![Voka desktop dedicated chat view in dark mode](docs/assets/chat-desktop-dark.png)

![Voka desktop Card-Aware AI Tutor drawer in dark mode](docs/assets/ai-tutor-desktop-dark.png)

### Glossary & Deck Browser

Filter by domain, FSRS state (`New`, `Learning`, `Review`, `Relearning`), or full-text search across terms, triggers, definitions, and tags, with related-card discovery, recall history access, and light/dark themes powered by `@pelen/kit`.

![Voka desktop glossary view in light mode](docs/assets/glossary-desktop-light.png)

### Retention Stats, Custom Date Ranges & Paginated Curation Runs

Track your daily streak, review activity across selectable presets or custom date ranges, deck maturity distribution, per-domain mastery progress, and paginated curation run history.

![Voka desktop stats view in dark mode](docs/assets/stats-desktop-dark.png)

### Ordered Settings & Multi-Provider AI Control

Manage study behavior and AI routing from the structured **Settings** view: **Study Preferences** (default card flip direction), **Deck & Database Summary**, a SQLite-persisted **Local AI Endpoint** form, one card each for **Text**, **Embedding**, and **Speech to text** (pick a model or order a fallback ladder), **Providers** and their models, **Voice & Speech-to-Text**, and **Voice Activity Detection**. Changing the embedding model re-indexes every card. Light and dark themes are controlled solely via the `<ThemeSwitcher>` in the header.

### Mobile-First Study Experience

Designed for thumb-friendly review on your phone over your LAN or Tailscale, complete with `@pelen/kit/ui` `AppShell` sticky bottom navigation, 44px touch targets, 16px zoom-safe inputs, and responsive diagrams.

<p align="center">
  <img src="docs/assets/mobile-review-dark.png" alt="Voka mobile review view in dark mode" width="360" />
</p>

---

## Quick Install & Run

Requires [Bun](https://bun.sh/).

```sh
# 1. Clone the repository
git clone https://github.com/DennisLoska/voka.git && cd voka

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

Keep personal decks and live databases inside the gitignored `data/` directory so tracked files stay 100% clean. See [.env.example](.env.example) for the complete annotated template including optional provider keys and LM Studio settings.

| Variable | Default | Purpose |
| --- | --- | --- |
| `VOKA_DB_PATH` | `data/voka.sqlite` | Path to the SQLite database (auto-created with WAL mode and foreign keys) |
| `VOKA_SEED_PATH` | `seed/initial-deck.json` | JSON deck auto-seeded when the `cards` table is empty (set `none` to start empty) |
| `VOKA_PORT` / `PORT` | `3010` | HTTP listen port for `server/main.ts` and `scripts/deploy-local.sh` |
| `VOKA_HOST` / `HOST` | `0.0.0.0` | HTTP bind address (`127.0.0.1` for local-only, `0.0.0.0` for LAN/Tailscale) |
| `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` / `OPENCODE_API_KEY` / `GEMINI_API_KEY` (`GOOGLE_API_KEY`) | *(unset)* | Optional server-side AI provider keys (app runs in Offline Mode when none are set) |
| `LMSTUDIO_BASE_URL` / `LMSTUDIO_MODEL` | `http://127.0.0.1:1234/v1` / `local-model` | Optional local LM Studio endpoint and model (also configurable in Settings) |
| `LMSTUDIO_EMBEDDING_MODEL` | `text-embedding-qwen3-embedding-8b` | Default LM Studio embedding model. Without LM Studio, a configured OpenAI or Gemini key provides the default embedding model, unless you saved an embedding ladder |
| `VOKA_LMSTUDIO_ALLOW_REMOTE` | `0` | Set to `1` to allow non-loopback LM Studio hosts (loopback-only by default) |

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
  Core["SQLite (bun:sqlite)<br/>FSRS-5 + Recall History<br/>+ Semantic Embeddings"]
  API["Hono REST & SSE API<br/>(server/app.ts,<br/>server/routes/voka.ts)"]
  UI["SolidJS + @pelen/kit<br/>Mobile / Desktop UI<br/>(src/)"]

  Sources --> Ingest
  Ingest --> Core
  Core <--> API
  API <--> UI
```

### REST API Endpoints

| Endpoint | Description |
| --- | --- |
| `GET /api/health` | Service health and runtime mode (`live` or `offline`) |
| `GET /api/domains` | List domains with total, due, and mastered card counts |
| `GET /api/cards` | Search and filter cards (`domain`, `q`, `state`, `limit`, `offset`) |
| `POST /api/cards` / `PATCH /api/cards/:id` / `DELETE /api/cards/:id` | Create, edit, and delete cards |
| `GET /api/cards/:id/related` | Fetch semantically related cards and cross-domain bridge scores |
| `GET /api/cards/:id/recall-history` | Fetch paginated active recall attempts, accuracy metrics, and recurring gaps |
| `GET /api/review/due` | Fetch due review queue with FSRS-5 interval previews |
| `POST /api/review/grade` | Grade a free-text active recall explanation and persist the attempt in SQLite |
| `POST /api/review/answer` | Submit FSRS rating (`1` Again, `2` Hard, `3` Good, `4` Easy) |
| `GET /api/stats` | Due counts, reviewed today, daily streak, custom-range activity, domain mastery, paginated curation runs |
| `GET /api/graph` | Fetch semantic concept graph nodes, similarity edges, and domain clusters |
| `GET /api/graph/status` | Report whether a card re-index is queued, running, or waiting to retry |
| `POST /api/graph/reindex` | Recompute cached card embeddings via the embedding ladder or local semantic TF-IDF fallback |
| `POST /api/curate/upsert` | Idempotent batch upsert of domains and cards (preserves FSRS state) |
| `POST /api/chat` / `GET /api/chat/sessions` | Stream general AI Chat SSE replies with session management and `get_card_recall_history` tool support |
| `POST /api/tutor/chat?cardId=<id>` | Stream card-anchored AI Tutor SSE replies bound to the specified card |
| `GET /api/ai/runtime` / `PUT /api/ai/runtime` | Read multi-provider status and persist validated LM Studio endpoint config in SQLite |
| `GET /api/ai/settings`, `PUT /api/ai/settings/ladders`, `GET`/`POST`/`PUT /api/ai/settings/models` | Read and update the SQLite-persisted text, embedding, and speech-to-text fallback ladders and disabled models |

---

## Verification & Deployment

| Command | Purpose |
| --- | --- |
| `bun run lint` | Biome lint check across `src/`, `server/`, `scripts/`, `tests/` |
| `bun run check:emdash` | Fail if any non-ignored text file contains U+2014 emdash |
| `bun run check:hygiene` | Fail if any tracked file leaks personal paths, private IPs, secrets, or PII |
| `bun run typecheck` | Strict TypeScript check (`tsc --noEmit`) |
| `bun run test` | Unit, FSRS-5, API, recall-history, embeddings, seed-deck, hygiene, and offline smoke tests |
| `bun run verify:full` | Run all checks (`check:emdash`, `check:hygiene`, `lint`, `typecheck`, `test`, `build`) |
| `bun run verify:visual` | Playwright screenshot verification on desktop (`1280x800`) and mobile (`390x844`) in light and dark themes |
| `bun run verify:motion` | Playwright WebM recordings and keyframes for 3D card-flip, AI Tutor drawer, and `prefers-reduced-motion` |
| `bun run verify:e2e` | Run both Playwright visual and motion verification suites (`verify:visual` + `verify:motion`) |

To run Voka as a background Linux user service from your primary checkout:

```sh
./scripts/deploy-local.sh
```

`scripts/deploy-local.sh` builds `dist/`, renders `deploy/voka.service` into `~/.config/systemd/user/voka.service`, restarts the service, and verifies `/api/health`. See [AGENTS.md](AGENTS.md) for the full project layout and verification matrix.

---

## License

Voka is released under the [MIT License](LICENSE).
