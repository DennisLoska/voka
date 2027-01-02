# Voka - Agent Guide

Voka is a personal, mobile-first spaced-repetition (FSRS-5 / Anki-style) vocabulary and concept mastery web app built with SolidJS, Hono, Bun SQLite (`bun:sqlite`), and `@pelen/kit@0.16.1`.

## 12-Factor Data & Config Split

- **Tracked repository:** Application code (`src/`, `server/`), tests (`tests/`), verification harnesses and generic ops templates (`deploy/`, `scripts/`), generic workflow docs (`docs/`), and a clean 15-card public sample deck (`seed/initial-deck.json` across 3 generic domains).
- **Local runtime state (gitignored `data/` and `.verify/`):** Live SQLite database (`data/voka.sqlite`), any personal seed decks (`data/personal-deck.json`), and local Playwright verification artifacts (`.verify/`) never enter git. Inject runtime data via `VOKA_DB_PATH`, `VOKA_SEED_PATH`, or `scripts/upsert-cards.ts`.
- **Zero PII / secrets in tracked files:** Enforced automatically by `bun run check:hygiene` (`scripts/check-public-hygiene.ts`). Never hardcode personal home paths, private Tailscale/CGNAT IPs, personal names, secrets, or private domain/book lists into tracked files.

## Architecture Overview

| Path | Responsibility |
| --- | --- |
| `src/` | SolidJS SPA (`@pelen/kit/ui` `AppShell` navigation and themes, mobile-first 3D card-flip Review loop, Glossary browser, card CRUD, Concept Graph, Chat, Stats, Settings) |
| `src/views/ChatView.tsx` | Dedicated AI Chat view with resizable session history sidebar, starter prompts, and `get_card_recall_history` tool support |
| `src/views/GraphView.tsx` | Interactive Semantic Concept Graph with domain clustering, cross-domain bridge highlighting, fullscreen mode, and embedding reindex controls |
| `src/components/ActiveRecall.tsx` | Bottom-docked AI-Graded Active Recall composer, structured verdict feedback panel, and Auto-Easy celebration controls |
| `src/components/CardTutorDrawer.tsx` | Mobile-first Card-Aware AI Tutor built with `@pelen/kit/ui` `<ChatSidebar>`, `<ChatPanel>`, and `createPelenChat` streaming card-anchored SSE replies from `POST /api/tutor/chat` |
| `src/components/RecallHistorySidebar.tsx` | Per-card Active Recall History slide-over displaying accuracy metrics, recurring missing points, and paginated attempt logs |
| `src/components/RelatedCardsSection.tsx` | Semantically related cards list (compact and drawer variants) with similarity badges and concept-graph jump actions |
| `src/components/AiSettingsSection.tsx` | SQLite-backed LM Studio runtime endpoint form, plus the `@pelen/kit/ui` AI settings blocks (one card each for Text, Embedding, Speech to text with its fallback ladder; providers and models) under one `AiSettingsProvider`, and the voice mode, chat preference and VAD blocks |
| `src/lib/navigation.ts` | Primary 5-item `@pelen/kit/ui` `AppShell` navigation items (`Review`, `Glossary`, `Chat`, `Stats`, `Settings`) and route-title mapping |
| `server/main.ts` | Production Bun entry: binds `HOST:PORT` (default `0.0.0.0:3010`), auto-seeds SQLite from `VOKA_SEED_PATH` if empty, serves `/api/*` + `dist/` |
| `server/app.ts` | Hono app mounting Voka REST routes (`server/routes/voka.ts`), `/api/review/grade`, `/api/tutor/chat`, `/api/ai/runtime`, and Pelen chat/settings routes under `/api` |
| `server/db.ts` | Bun SQLite schema (`domains`, `cards`, `review_logs`, `curation_runs`, `ai_settings`, `ai_ladder`, `ai_disabled_models`, `card_embeddings`, `recall_attempts`), `openDb`, `upsertDeck`, `resolveSeedPath`, `seedFromFileIfEmpty` |
| `server/fsrs.ts` | Pure FSRS-5 spaced-repetition scheduler (`scheduleCard`, `previewIntervals`, mastery threshold) |
| `server/router.ts` | Multi-provider `@pelen/kit/ai` router (Anthropic, OpenCode Go, OpenAI, Google Gemini, LM Studio) with separate chat and embedding ladders and deterministic Offline Mode fallback |
| `server/ai-store.ts` | SQLite `AiSettingsStore` (one fallback ladder per capability and disabled models; no model overrides) and validated LM Studio runtime config |
| `server/tutor.ts` | Server-side card-anchored tutor system prompt builder and deterministic Offline Mode tutor reply formatter |
| `server/grader.ts` | Structured Active Recall grading prompt builder, schema, and deterministic Offline Mode grader for `POST /api/review/grade` |
| `server/recall-history.ts` | SQLite persistence, accuracy and recurring-gap summaries, and `get_card_recall_history` AI tool for per-card active recall attempts |
| `server/embeddings.ts` | Card index built with `router.embed()` (one Embedding Space at a time, local semantic TF-IDF as full re-index fallback only), SQLite vector cache, related-card lookup, and concept graph builder |
| `server/routes/voka.ts` | REST endpoints: `/api/domains`, `/api/cards`, `/api/cards/:id/related`, `/api/cards/:id/recall-history`, `/api/review/due`, `/api/review/answer`, `/api/stats`, `/api/graph`, `/api/graph/status`, `/api/graph/reindex`, `/api/curate/upsert` |
| `seed/initial-deck.json` | Clean generic 15-card public sample deck across 3 domains (`distributed-systems`, `web-engineering`, `mental-models`) |
| `scripts/upsert-cards.ts` | Idempotent CLI batch upserter that preserves FSRS progress and logs `curation_runs` |
| `scripts/lib/verify-server.ts` | Shared isolated loopback verification server (temp SQLite DB seeded from `seed/initial-deck.json`, Offline Mode, guaranteed teardown) and Chromium resolver |
| `scripts/verify-visual.ts` | Playwright visual screenshot verification across desktop (`1280x800`) and mobile (`390x844`) in light and dark themes (outputs to `.verify/visual/`) |
| `scripts/verify-motion.ts` | Playwright motion and WebM screen-recording verification for 3D card-flip, Card-Aware AI Tutor drawer, and `prefers-reduced-motion: reduce` (outputs to `.verify/motion/`) |
| `scripts/check-emdash.ts` | Fast U+2014 emdash guard across all tracked/untracked non-ignored text files (or explicit paths) |
| `scripts/check-public-hygiene.ts` | Automated guard scanning git-tracked files for personal paths, private Tailscale IPs, secrets, and personal identifiers |
| `scripts/deploy-local.sh` | Builds `dist/`, dynamically renders `deploy/voka.service` to `~/.config/systemd/user/`, restarts service, and verifies `/api/health` |
| `deploy/voka.service` | Parameterized user systemd unit template rendered by `scripts/deploy-local.sh` |
| `docs/curation-workflow.md` | Generic, domain-agnostic daily curation workflow template (**Voka Daily Curator**) and batch schema |
| `tests/` | Unit/API/FSRS/AI-tutor/seed/emdash/hygiene/verify-script tests (`bun test`) and in-process offline smoke test (`bun tests/smoke.ts`) |
| `.verify/` | Gitignored local Playwright verification output (visual PNGs, motion keyframes, WebM recordings, and JSON reports) |
| `biome.json` | Biome linter/formatter configuration for TypeScript, SolidJS, and Tailwind CSS |
| `.github/workflows/ci.yml` | Consolidated, path-scoped GitHub Actions CI running `check:emdash` and `check:hygiene` on every PR/push, plus cached `lint`, `typecheck`, `test`, `build`, Playwright `verify:e2e`, and deploy syntax checks on code/config changes |

## Mobile-First (`390x844`) Architectural Invariant

Mobile usability at `390x844` is a binding architectural invariant, not an afterthought. Every view (`Review`, `Glossary`, `CardTutorDrawer`, `Stats`, `Settings`) must render cleanly at both `390x844` (mobile) and `1280x800` (desktop):

- **Zero horizontal scroll bleed:** `document.documentElement.scrollWidth <= window.innerWidth` on every route, drawer, and interaction state (front card, flipped card, open AI Tutor drawer, Glossary, Stats, Settings).
- **Touch targets >= 44px:** All primary mobile actions (Active Recall submit button, header flip-direction toggle, FSRS rating buttons, `Ask AI` trigger, domain filter pills, mobile bottom navigation tabs, AI Tutor starter prompts and send button) must meet at least `44px` hit height.
- **No iOS Safari auto-zoom:** Every mobile text input and textarea (`CardTutorDrawer` composer, `Glossary` search input, `Settings` LM Studio fields) must use `>= 16px` computed font size (`text-base` on mobile, optionally `sm:text-sm` on desktop).
- **Smooth 3D card-flip & reduced motion:** The Review flashcard uses GPU-friendly 3D CSS transforms (`perspective`, `rotateY(180deg)`, `backface-visibility: hidden`) with zero card-width layout shift across flip, plus a `@media (prefers-reduced-motion: reduce)` opacity-swap fallback that preserves full flip and AI Tutor functionality.
- **Theme-adaptive light/dark contrast:** All views use `@pelen/kit/themes` semantic tokens (`light` and `matte-black` dark default) with the FOUC-free pre-paint script in `index.html`. The header `<ThemeSwitcher>` is the sole theme control; never add a duplicate Appearance Theme card to `Settings`.

## Pelen Kit Composition Rule (Binding)

Before writing or refactoring UI, chat, AI routing, theme, or test code in Voka:

- **Read the shipped skills first:** Check the relevant `node_modules/@pelen/kit/skills/*/SKILL.md` files (`pelen`, `pelen-ui`, `pelen-chat`, `pelen-ai`, `pelen-themes`, `pelen-testing`) and inspect `@pelen/kit`'s TypeScript declarations before inventing abstractions.
- **Compose high-level `@pelen/kit/ui` components instead of hand-rolling equivalents:** Always reuse `<ChatSidebar>`, `<ChatPanel>`, `createPelenChat`, `<AiSettingsProvider>` with its settings blocks, `<PageHeader>`, `<MetricCard>`, `<BarChart>`, `<ProgressBar>`, `<ThemeSwitcher>`, `<Toaster>`, and the 70 built-in `ICON_CATALOG` icons before writing custom HTML, CSS, state reducers, or SVG icons (`createIcon` is reserved for icons genuinely absent from `ICON_CATALOG`).
- **Use `@pelen/kit/testing` for router and chat tests:** Exercise multi-provider routing, cooldowns, fallbacks, and chat handlers with `createTestRouter`, `scriptedProvider`, `reply`, `fail`, `expectRoutes`, and `runChatTurn` instead of hand-rolled `custom()` transports.

## Key Conventions

- Never output the emdash character (U+2014) anywhere (code, UI copy, seed decks, docs, commit messages, PR bodies). Enforced by `bun run check:emdash`.
- Never commit personal paths, private Tailscale IPs, secrets, or personal names. Enforced by `bun run check:hygiene`.
- Runtime & package manager: `bun` (`bun:sqlite` for persistence).
- Database path: `process.env.VOKA_DB_PATH || "data/voka.sqlite"` (gitignored; tests and verification harnesses use `:memory:` or ephemeral temp files).
- Startup seed path: `process.env.VOKA_SEED_PATH || "seed/initial-deck.json"` (set `VOKA_SEED_PATH=none` to skip auto-seeding).
- Upserts (`upsertDeck` / `scripts/upsert-cards.ts` / `POST /api/curate/upsert`) deduplicate by `(domain_slug, term_slug)` and preserve all FSRS progress fields on existing cards.
- Default production bind: `HOST=0.0.0.0`, `PORT=3010` (configurable via `VOKA_HOST` / `VOKA_PORT`).

## Verification Matrix (Binding)

A feature request describes the desired outcome, not the verification steps. Every agent independently classifies a change by both changed paths and downstream user-visible effects before planning, then executes the union of applicable rows. Upstream logic, dependency, or config changes that affect rendered UI, motion, or curation activate those rows too.

When changing rendered UI (`V3`) or motion (`V4`), capture and inspect rendered screenshots/keyframes rather than assuming layout, contrast, or animation behavior from code alone.

| Row | Trigger / Changed Surface | Mandatory Verification |
| --- | --- | --- |
| `V0` | Every code/config PR (baseline; cannot be waived) | `bun run verify:full` (`check:emdash` + `check:hygiene` + `lint` + `typecheck` + `test` + `build`), mandatory PR `## Verification Evidence`, teardown of ephemeral servers/browsers, and green CI before merge |
| `V1` | Backend, FSRS-5, SQLite schema, AI router/tutor, or scripts (`server/`, `scripts/`) | `bun run verify:quick` + targeted TDD unit/API tests (`bun test`) on isolated `:memory:` or temp SQLite DBs (never live `data/voka.sqlite`) covering changed behavior |
| `V2` | Seed deck or curation batches (`seed/`, JSON batches) | `bun run check:emdash && bun run check:hygiene && bun test tests/seed-deck.test.ts` (for temp batches: `bun scripts/check-emdash.ts <batch.json>`, seed a temp `VOKA_DB_PATH` with the base deck, then dry-run upsert `<batch.json>`) |
| `V3` | Frontend UI, routes, themes, layout, copy, or `index.html` (`src/`, `public/`, `index.html`) | `bun run verify:full` + Playwright visual screenshot verification (`bun run verify:visual`) at desktop `1280x800` and mobile `390x844` in both light and dark themes; open and visually inspect rendered PNGs in gitignored `.verify/visual/` |
| `V4` | Motion, animation, 3D card-flip, or interactive AI drawer (`ReviewView`, `CardTutorDrawer`, CSS transforms/transitions in `src/styles.css`) | `V3` + Playwright motion and screen-recording verification (`bun run verify:motion`) capturing WebM recordings and keyframes of the 3D card-flip and Card-Aware AI Tutor drawer on desktop `1280x800` and mobile `390x844`, plus `prefers-reduced-motion: reduce` verification; inspect keyframes and `.verify/motion/report.json` |
| `V5` | Deployment or CI (`deploy/`, `scripts/deploy-local.sh`, `.github/workflows/`) | `bun run verify:full && bash -n scripts/deploy-local.sh` (plus `actionlint` when installed). Never run `scripts/deploy-local.sh` from a linked worktree; live deploy requires explicit user authorization after merge to `main` |
| `V6` | Docs only (`README.md`, `AGENTS.md`, `docs/`) | `bun run check:emdash && bun run check:hygiene` (`ci.yml` runs both guards on every PR and skips install, lint, tests, build, and Playwright for docs-only diffs) |

### Verification Rules

- **Canonical commands:** `bun run verify:quick`, `bun run verify:full`, `bun run verify:visual`, `bun run verify:motion`, `bun run verify:e2e`, `bun run check:emdash`, `bun run check:hygiene`.
- **Honesty rules:** Report every row `V0`..`V6` as `PASS`, `FAIL`, `BLOCKED`, or `N/A`.
  - `PASS` requires actual, candidate-HEAD-bound command output and (for `V3`/`V4`) visually inspected screenshots/keyframes from the current change. Skipped tests, stale-HEAD runs, uninspected artifacts, or confidence are not evidence.
  - `BLOCKED` is required when mandatory infrastructure is unavailable (for example, missing Chromium binary or unreachable remote CI); never downgrade a blocked gate to `PASS`.
  - `N/A` is permitted only for rows whose trigger and downstream effects were not touched, with a brief reason. `V0` is never `N/A` on any code or config PR.
- **Isolation & mandatory teardown:** Playwright verification harnesses (`scripts/lib/verify-server.ts`) run strictly in deterministic Offline Mode (`OPENCODE_AUTH_FILE=none`, empty API keys) against an ephemeral temp SQLite DB seeded solely from `seed/initial-deck.json` on an ephemeral loopback port. Never touch `data/voka.sqlite` or personal decks. Always stop agent-owned servers/browsers and remove temp DBs before handoff; never commit `.verify/`.
- **Pre-review vs post-merge deploy boundaries:**
  - **Pre-review:** Complete all applicable `V0`..`V6` local gates, inspect `V3`/`V4` screenshots and keyframes, confirm teardown, and include `## Verification Evidence` in the PR description. Any missing, failed, blocked, stale-HEAD, or unjustified `N/A` row is a blocking review finding.
  - **Post-merge deploy:** Live deployment (`./scripts/deploy-local.sh`) is permitted only from the primary local checkout after review, green CI, and merge to `main`, and only when explicitly authorized. A feature request never authorizes live deployment.
- **Mandatory PR `## Verification Evidence` section:** Every PR body must include a `## Verification Evidence` section containing:
  - Base and candidate HEAD SHAs
  - Status table for `V0`..`V6` (`PASS` / `FAIL` / `BLOCKED` / `N/A`) with exact commands or `N/A` rationale
  - Concrete results (test counts, screenshot/video counts, and notes on what was visually inspected in `.verify/`)
  - Teardown confirmation (ephemeral server/browser stopped, working tree clean, `.verify/` gitignored)

## Deployment

Always deploy from your primary local checkout after review and merge to `main` (never from a linked git worktree, and only when explicitly authorized):

```sh
cd <path-to-voka>
git pull --ff-only
./scripts/deploy-local.sh
```

`scripts/deploy-local.sh` renders `deploy/voka.service` dynamically using the checkout root, `VOKA_HOST` (default `0.0.0.0`), `VOKA_PORT` (default `3010`), `VOKA_DB_PATH` (default `<repo>/data/voka.sqlite`), and `VOKA_SEED_PATH` (defaults to `<repo>/data/personal-deck.json` if present, else `<repo>/seed/initial-deck.json`).

Useful service commands:

```sh
systemctl --user status voka.service
systemctl --user restart voka.service
tail -n 50 ~/.cache/voka/voka.log
curl -fsS http://127.0.0.1:3010/api/health
```

## Daily Curation Workflow

See [docs/curation-workflow.md](docs/curation-workflow.md) for the domain-agnostic **Voka Daily Curator** prompt template, dynamic SQLite deduplication queries, JSON batch contract, SVG/ASCII diagram rules, and manual upsert instructions.

To upsert a validated batch file directly:

```sh
bun scripts/check-emdash.ts /path/to/batch.json
VOKA_DB_PATH=data/voka.sqlite bun run scripts/upsert-cards.ts /path/to/batch.json
```
