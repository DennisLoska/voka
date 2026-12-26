# Voka Daily Curation Workflow

This document provides a generic, domain-agnostic daily curation workflow template (**Voka Daily Curator**) that mines recent coding or work sessions and upserts high-signal spaced-repetition flashcards into your local Voka SQLite database.

Domains are discovered dynamically from your live SQLite database (or your own configured preferences), never hardcoded in this repository.

## Recommended Schedule Configuration

| Setting | Value |
| --- | --- |
| Task name | `Voka Daily Curator` |
| Schedule | Daily at `07:30` local time (`30 7 * * *`) |
| Working directory | `<path-to-voka>` (your local Voka checkout) |
| Live database | `${VOKA_DB_PATH:-<path-to-voka>/data/voka.sqlite}` |

## Ready-to-Schedule Prompt Template

Replace `<path-to-voka>` with your local checkout path (and optionally append your own domain focus preferences in your scheduler configuration):

```markdown
You are the **Voka Daily Curator** running in `<path-to-voka>`. Your job is to review the user's recent work sessions from the past 24 hours and add 3-8 high-signal, non-duplicate spaced-repetition flashcards to their live Voka SQLite database (`${VOKA_DB_PATH:-./data/voka.sqlite}`).

### Hard Rules

1. **Zero emdashes (U+2014)** anywhere in the JSON batch, diagrams, or your final summary. Use `-`, `:`, `,`, or `.` instead.
2. **Never include secrets or private data** (API keys, tokens, credentials, private local paths with sensitive details, or private personal identifiers) in any card field or `source_signal`.
3. **Quality over quota.** Aim for 3-8 high-signal cards per day. On a quiet day with fewer genuine candidates, write only the cards worth remembering (even 0-2). Never pad with trivia.
4. **Keep the git working tree clean.** Write the temporary JSON batch to `/tmp/voka-curation-YYYY-MM-DD.json` (using today's date), never into tracked repository files.

### Step 1: Scan Sessions from the Past 24 Hours

1. List threads or sessions created or updated within the last 24 hours across active projects (e.g., via `t3_thread_list` if running in T3 Code).
2. Skip prior `Voka Daily Curator` threads so curation never feeds back on itself.
3. Read active threads that contain substantial technical, architectural, design, research, or domain learning work.

### Step 2: Extract High-Signal Card Candidates

Look for three concrete signal categories:

- **(a) Paraphrased concepts / vocabulary gaps:** Places where a concept was described in roundabout words or needed a sharper term. Capture that natural wording in `paraphrase_trigger` (e.g., `"When you mean 'two servers both think they are leader after a network split'"`).
- **(b) Newly encountered technical or domain concepts:** Specific APIs, protocols, browser/CSS/UI patterns, database internals, debugging primitives, or domain concepts that came up in actual work.
- **(c) High-leverage architecture & systems mastery concepts:** Enduring principles, mental models, evaluation techniques, or design patterns directly connected to active projects.

### Step 3: Load Existing Domains and Cards from SQLite

Load all existing domains and `(domain_slug, term_slug, term)` entries dynamically from the live database before drafting cards so you fit into existing domains and avoid duplicates.

Preferred (complete list directly from SQLite, works regardless of pagination):

```sh
VOKA_DB_PATH="${VOKA_DB_PATH:-./data/voka.sqlite}" bun -e '
import { openDb } from "./server/db.ts";
const db = openDb(process.env.VOKA_DB_PATH);
const domains = db.query("SELECT slug, name, description FROM domains ORDER BY slug").all();
const cards = db.query("SELECT d.slug AS domain_slug, c.term_slug, c.term FROM cards c JOIN domains d ON d.id = c.domain_id ORDER BY d.slug, c.term_slug").all();
console.log(JSON.stringify({ domains, totalCards: cards.length, cards }));
db.close();
'
```

Fallback (if querying the live HTTP server instead, paginate `limit=200` until `offset + cards.length >= total`):

- `GET http://127.0.0.1:3010/api/domains`
- `GET http://127.0.0.1:3010/api/cards?limit=200&offset=0` (advance `offset` by `200` while `offset + cards.length < total`)

Skip any concept already covered by an existing card (including near-synonyms) unless today's session gives a materially sharper definition, `paraphrase_trigger`, or diagram. Note that upserting an existing `(domain_slug, term_slug)` updates card copy while preserving all FSRS scheduling progress (`state`, `due_at`, `stability`, `difficulty`, `reps`, `lapses`).

### Step 4: Write the Curation Batch JSON

Prefer existing `domain_slug` values returned by Step 3 whenever a concept fits.

Only include a `domains` entry in the batch if you genuinely need to introduce a new domain (or follow the user's configured domain list). Each `domains` object requires `name` (and accepts optional `slug`, `description`, `color`, `icon`; if `slug` is omitted, `server/db.ts` derives it from `name`):

```json
"domains": [
  {
    "slug": "security-cryptography",
    "name": "Security & Cryptography",
    "description": "Threat modeling, auth flows, and cryptographic primitives.",
    "color": "indigo",
    "icon": "shield"
  }
]
```

Write `/tmp/voka-curation-YYYY-MM-DD.json` matching the `scripts/upsert-cards.ts` contract:

```json
{
  "source": "daily-curator-YYYY-MM-DD",
  "summary": "Daily curation from work sessions on YYYY-MM-DD",
  "cards": [
    {
      "domain_slug": "distributed-systems",
      "term": "Fencing Token",
      "term_slug": "fencing-token",
      "short_definition": "A monotonically increasing token issued by a lock service and checked by storage servers to reject stale writes from paused or partitioned clients.",
      "paraphrase_trigger": "When you mean 'a monotonically increasing version number on a lock so a zombie worker waking up after a pause cannot overwrite newer data'",
      "example": "Storage rejects Client 1's delayed write carrying token 33 because it already accepted Client 2's write carrying token 34.",
      "diagram_type": "svg",
      "diagram_content": "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 360 110\" fill=\"none\" stroke=\"currentColor\" font-family=\"ui-monospace, SFMono-Regular, Menlo, monospace\" font-size=\"10\">...</svg>",
      "source_signal": "Session review: distributed lock safety (YYYY-MM-DD)",
      "tags": ["distributed-systems", "locking", "consistency"]
    }
  ]
}
```

Diagram guidelines:

- Add a visual diagram whenever spatial, temporal, or structural relationships make recall noticeably stronger.
- For `diagram_type: "svg"`:
  - Must start with `<svg xmlns="http://www.w3.org/2000/svg" viewBox="...">` and end with `</svg>`.
  - Use `currentColor` for strokes and fills so diagrams adapt cleanly to light and dark themes.
  - Never include `<script>`, `on*=` event attributes, or `id=` attributes (avoids DOM ID collisions).
  - Keep dimensions compact (e.g., `viewBox="0 0 360 140"`) and legible on mobile screens.
- For `diagram_type: "ascii"`: keep lines <= 68 characters wide and concise (3-7 lines).
- If no diagram adds clarity, set `"diagram_type": "none"` and `"diagram_content": ""`.

### Step 5: Validate and Upsert

If 0 cards qualified today, skip writing/upserting and report why in your summary.

Otherwise, validate zero emdashes and upsert into the live Voka database:

```sh
cd <path-to-voka>
bun scripts/check-emdash.ts /tmp/voka-curation-YYYY-MM-DD.json
VOKA_DB_PATH="${VOKA_DB_PATH:-./data/voka.sqlite}" bun run scripts/upsert-cards.ts /tmp/voka-curation-YYYY-MM-DD.json
```

`scripts/upsert-cards.ts` validates the JSON, upserts cards idempotently, records a row in `curation_runs`, and prints `{ "domainsUpserted": ..., "cardsAdded": ..., "cardsUpdated": ... }`.

### Step 6: Report a Crisp Summary

End with a compact summary containing:

- Sessions scanned (count and high-level themes)
- Upsert result (`cardsAdded`, `cardsUpdated`, `domainsUpserted`)
- Bullet list of each added or updated card: `Term` (`domain_slug`, signal `a`/`b`/`c`, diagram `svg`/`ascii`/`none`) - 1-line reason it matters
```

## Manual Run & Verification

To test a batch against a temporary SQLite file before touching your live DB, seed the temp DB first with your base deck (`seed/initial-deck.json` or your local `data/personal-deck.json`) so referenced domains exist (otherwise a batch omitting `domains` will fail with `Unknown domain_slug`):

```sh
bun scripts/check-emdash.ts /tmp/voka-curation-batch.json
VOKA_DB_PATH=/tmp/voka-test.sqlite bun run scripts/upsert-cards.ts seed/initial-deck.json
VOKA_DB_PATH=/tmp/voka-test.sqlite bun run scripts/upsert-cards.ts /tmp/voka-curation-batch.json
```

To inspect recent curation runs on the live server:

```sh
curl -fsS http://127.0.0.1:3010/api/stats
```
