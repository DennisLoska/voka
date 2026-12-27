import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../server/app.ts";
import {
  DEFAULT_SEED_PATH,
  ValidationError,
  openDb,
  resolveSeedPath,
  seedFromFileIfEmpty,
  upsertDeck,
  type DeckPayload,
} from "../server/db.ts";

const SAMPLE_DECK: DeckPayload = {
  source: "test-seed",
  summary: "Initial test deck",
  domains: [
    {
      slug: "system-design",
      name: "System Design",
      description: "Distributed systems and storage internals",
      color: "#2563eb",
      icon: "server",
    },
    {
      slug: "ui-ux",
      name: "UI & Design Systems",
      description: "Layout, typography, and interaction craft",
      color: "#059669",
      icon: "layout",
    },
  ],
  cards: [
    {
      domain_slug: "system-design",
      term: "Write-Ahead Log (WAL)",
      term_slug: "write-ahead-log",
      short_definition: "Append-only durability log flushed before in-place page writes.",
      paraphrase_trigger: "When you reach for 'that crash-recovery append log databases write first'",
      example: "SQLite WAL mode lets readers run concurrently with a single writer.",
      diagram_type: "ascii",
      diagram_content: "  [Client] -> [WAL File] -> [Checkpoint] -> [Main DB]",
      source_signal: "DDIA Ch. 3",
      tags: ["storage", "durability"],
    },
    {
      domain_slug: "system-design",
      term: "Linearizability",
      short_definition: "Recency guarantee making a distributed system behave like one copy of data.",
      paraphrase_trigger: "When you mean 'strongest single-register consistency'",
      example: "Leader election locks require linearizable compare-and-set.",
      diagram_type: "none",
      tags: ["consensus", "consistency"],
    },
    {
      domain_slug: "ui-ux",
      term: "tabular-nums",
      short_definition: "CSS font-variant-numeric value giving digits equal width so counters never jitter.",
      paraphrase_trigger: "When you say 'monospace numbers so timers stop jumping sideways'",
      example: "Apply font-variant-numeric: tabular-nums to review streak counters.",
      diagram_type: "svg",
      diagram_content: "<svg viewBox=\"0 0 100 20\"><text x=\"0\" y=\"15\">01:23</text></svg>",
      tags: ["css", "typography", "100%_aligned"],
    },
  ],
};

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "voka-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("SQLite persistence, seeding, and idempotent upsert", () => {
  test("openDb creates nested parent dirs, enables WAL mode and foreign keys", () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "nested", "dir", "voka.sqlite");
    const db = openDb(dbPath);
    try {
      const journal = db.query<{ journal_mode: string }, []>("PRAGMA journal_mode;").get();
      const fk = db.query<{ foreign_keys: number }, []>("PRAGMA foreign_keys;").get();
      const tables = db
        .query<{ name: string }, []>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .all()
        .map((r) => r.name);

      expect(journal?.journal_mode.toLowerCase()).toBe("wal");
      expect(fk?.foreign_keys).toBe(1);
      expect(tables).toEqual([
        "ai_disabled_models",
        "ai_ladder",
        "ai_settings",
        "card_embeddings",
        "cards",
        "curation_runs",
        "domains",
        "recall_attempts",
        "review_logs",
      ]);
    } finally {
      db.close();
    }
  });

  test("seedFromFileIfEmpty loads once when empty and is idempotent afterwards", () => {
    const dir = makeTempDir();
    const seedPath = join(dir, "initial-deck.json");
    writeFileSync(seedPath, JSON.stringify(SAMPLE_DECK), "utf8");

    const db = openDb(":memory:");
    try {
      const missing = seedFromFileIfEmpty(db, join(dir, "does-not-exist.json"));
      expect(missing.seeded).toBe(false);
      expect(missing.reason).toBe("file_not_found");

      const first = seedFromFileIfEmpty(db, seedPath);
      expect(first.seeded).toBe(true);
      expect(first.domainsUpserted).toBe(2);
      expect(first.cardsAdded).toBe(3);
      expect(first.cardsUpdated).toBe(0);

      const second = seedFromFileIfEmpty(db, seedPath);
      expect(second.seeded).toBe(false);
      expect(second.reason).toBe("already_populated");

      const runCount = db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM curation_runs").get();
      expect(runCount?.count).toBe(1);
    } finally {
      db.close();
    }
  });

  test("seedFromFileIfEmpty respects VOKA_SEED_PATH and skips seeding when set to none", async () => {
    const dir = makeTempDir();
    const customSeedPath = join(dir, "custom-deck.json");
    writeFileSync(customSeedPath, JSON.stringify(SAMPLE_DECK), "utf8");

    expect(resolveSeedPath(undefined, {})).toBe(DEFAULT_SEED_PATH);
    expect(resolveSeedPath(undefined, { VOKA_SEED_PATH: "  " })).toBe(DEFAULT_SEED_PATH);
    expect(resolveSeedPath("", { VOKA_SEED_PATH: "none" })).toBeNull();
    expect(resolveSeedPath("  ", { VOKA_SEED_PATH: customSeedPath })).toBe(customSeedPath);
    expect(resolveSeedPath(undefined, { VOKA_SEED_PATH: "none" })).toBeNull();
    expect(resolveSeedPath(undefined, { VOKA_SEED_PATH: " NONE " })).toBeNull();
    expect(resolveSeedPath(undefined, { VOKA_SEED_PATH: customSeedPath })).toBe(customSeedPath);
    expect(resolveSeedPath("none", { VOKA_SEED_PATH: customSeedPath })).toBeNull();

    const prevSeedEnv = process.env.VOKA_SEED_PATH;
    const dbDisabled = openDb(":memory:");
    const dbCustom = openDb(":memory:");
    try {
      process.env.VOKA_SEED_PATH = "none";
      const skipped = seedFromFileIfEmpty(dbDisabled);
      expect(skipped.seeded).toBe(false);
      expect(skipped.reason).toBe("disabled");
      const disabledCount = dbDisabled.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM cards").get();
      expect(disabledCount?.count).toBe(0);

      // createApp(env) must be isolated from process.env.VOKA_SEED_PATH when env omits it
      const appDefaultSeed = createApp({ VOKA_DB_PATH: ":memory:" });
      const resDefaultSeed = await appDefaultSeed.fetch(new Request("http://127.0.0.1:3010/api/cards"));
      const dataDefaultSeed = (await resDefaultSeed.json()) as { total: number };
      expect(dataDefaultSeed.total).toBeGreaterThanOrEqual(12);

      process.env.VOKA_SEED_PATH = customSeedPath;
      const seeded = seedFromFileIfEmpty(dbCustom);
      expect(seeded.seeded).toBe(true);
      expect(seeded.cardsAdded).toBe(3);

      // curation_runs.source should record deck metadata or basename, never full server path
      const run = dbCustom
        .query<{ source: string }, []>("SELECT source FROM curation_runs ORDER BY id DESC LIMIT 1")
        .get();
      expect(run?.source).toBe("test-seed");

      // createApp should also pass env.VOKA_SEED_PATH when auto-seeding
      const appNoSeed = createApp({ VOKA_DB_PATH: ":memory:", VOKA_SEED_PATH: "none" });
      const resNoSeed = await appNoSeed.fetch(new Request("http://127.0.0.1:3010/api/cards"));
      const dataNoSeed = (await resNoSeed.json()) as { total: number };
      expect(dataNoSeed.total).toBe(0);

      const appCustomSeed = createApp({ VOKA_DB_PATH: ":memory:", VOKA_SEED_PATH: customSeedPath });
      const resCustomSeed = await appCustomSeed.fetch(new Request("http://127.0.0.1:3010/api/cards"));
      const dataCustomSeed = (await resCustomSeed.json()) as { total: number };
      expect(dataCustomSeed.total).toBe(3);
    } finally {
      if (prevSeedEnv === undefined) {
        delete process.env.VOKA_SEED_PATH;
      } else {
        process.env.VOKA_SEED_PATH = prevSeedEnv;
      }
      dbDisabled.close();
      dbCustom.close();
    }
  });

  test("upsertDeck preserves FSRS review progress and ASCII indentation on updates", () => {
    const db = openDb(":memory:");
    try {
      const first = upsertDeck(db, SAMPLE_DECK);
      expect(first).toEqual({ domainsUpserted: 2, cardsAdded: 3, cardsUpdated: 0 });

      // Simulate review progress on WAL card
      db.run(
        `UPDATE cards
         SET state = 'review', stability = 18.5, difficulty = 4.2, reps = 5, lapses = 1,
             due_at = '2026-07-01T00:00:00.000Z', last_review_at = '2026-06-12T00:00:00.000Z'
         WHERE term_slug = 'write-ahead-log'`,
      );

      // Re-run identical payload: zero updates
      const noop = upsertDeck(db, SAMPLE_DECK);
      expect(noop).toEqual({ domainsUpserted: 2, cardsAdded: 0, cardsUpdated: 0 });

      // Update WAL definition and add a new card
      const updatedDeck: DeckPayload = {
        ...SAMPLE_DECK,
        cards: [
          {
            ...SAMPLE_DECK.cards[0],
            short_definition: "Updated WAL definition with clearer crash semantics.",
          },
          ...SAMPLE_DECK.cards.slice(1),
          {
            domain_slug: "system-design",
            term: "Backpressure",
            short_definition: "Flow-control signal telling upstream producers to slow down.",
          },
        ],
      };

      const second = upsertDeck(db, updatedDeck, { recordRun: true, source: "daily-curation" });
      expect(second.domainsUpserted).toBe(2);
      expect(second.cardsAdded).toBe(1);
      expect(second.cardsUpdated).toBe(1);
      expect(second.curationRunId).toBeDefined();

      const wal = db
        .query<
          {
            short_definition: string;
            diagram_content: string;
            state: string;
            stability: number;
            difficulty: number;
            reps: number;
            lapses: number;
            due_at: string;
          },
          []
        >(
          "SELECT short_definition, diagram_content, state, stability, difficulty, reps, lapses, due_at FROM cards WHERE term_slug = 'write-ahead-log'",
        )
        .get();

      expect(wal?.short_definition).toBe("Updated WAL definition with clearer crash semantics.");
      expect(wal?.diagram_content.startsWith("  [Client]")).toBe(true);
      expect(wal?.state).toBe("review");
      expect(wal?.stability).toBe(18.5);
      expect(wal?.difficulty).toBe(4.2);
      expect(wal?.reps).toBe(5);
      expect(wal?.lapses).toBe(1);
      expect(wal?.due_at).toBe("2026-07-01T00:00:00.000Z");
    } finally {
      db.close();
    }
  });

  test("upsertDeck rejects invalid payload atomically", () => {
    const db = openDb(":memory:");
    try {
      expect(() =>
        upsertDeck(db, {
          domains: [{ slug: "sys", name: "Sys" }],
          cards: [
            { domain_slug: "sys", term: "Valid", short_definition: "Valid def" },
            { domain_slug: "unknown-domain", term: "Broken", short_definition: "Def" },
          ],
        }),
      ).toThrow(ValidationError);

      const count = db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM cards").get();
      expect(count?.count).toBe(0);
    } finally {
      db.close();
    }
  });

  test("upsertDeck preserves omitted domain metadata and deduplicates duplicate payload entries", () => {
    const db = openDb(":memory:");
    try {
      upsertDeck(db, SAMPLE_DECK);

      // Re-upsert domain without description/color/icon and with duplicate card entries
      const res = upsertDeck(db, {
        domains: [{ slug: "system-design", name: "System Design & Distributed Systems" }],
        cards: [
          {
            domain_slug: "system-design",
            term: "Raft",
            short_definition: "First draft definition",
          },
          {
            domain_slug: "system-design",
            term: "Raft",
            short_definition: "Final consensus definition",
          },
          {
            domain_slug: "system-design",
            term: "Write-Ahead Log (WAL)",
            term_slug: "write-ahead-log",
            short_definition: "Updated once",
          },
          {
            domain_slug: "system-design",
            term: "Write-Ahead Log (WAL)",
            term_slug: "write-ahead-log",
            short_definition: "Updated twice",
          },
        ],
      });

      expect(res).toEqual({ domainsUpserted: 1, cardsAdded: 1, cardsUpdated: 1 });

      const domain = db
        .query<{ name: string; description: string; color: string; icon: string }, []>(
          "SELECT name, description, color, icon FROM domains WHERE slug = 'system-design'",
        )
        .get();
      expect(domain).toEqual({
        name: "System Design & Distributed Systems",
        description: "Distributed systems and storage internals",
        color: "#2563eb",
        icon: "server",
      });

      const raft = db
        .query<{ short_definition: string }, []>(
          "SELECT short_definition FROM cards WHERE term_slug = 'raft'",
        )
        .get();
      expect(raft?.short_definition).toBe("Final consensus definition");
    } finally {
      db.close();
    }
  });
});

describe("Voka REST API", () => {
  const base = "http://127.0.0.1:3010";

  function setupApp(initialNow = new Date("2026-06-15T10:00:00.000Z")) {
    let currentNow = new Date(initialNow.getTime());
    const db: Database = openDb(":memory:");
    upsertDeck(db, SAMPLE_DECK, { recordRun: true, source: "seed", summary: "Seeded", now: currentNow });
    const app = createApp({}, { db, now: () => currentNow });
    return {
      db,
      app,
      setNow(next: Date) {
        currentNow = new Date(next.getTime());
      },
    };
  }

  test("GET /api/domains returns domain card, due, and mastered counts", async () => {
    const { db, app } = setupApp();
    try {
      // Mark one system-design card as mastered review (future due)
      db.run(
        `UPDATE cards
         SET state = 'review', stability = 30, due_at = '2026-07-15T10:00:00.000Z'
         WHERE term_slug = 'linearizability'`,
      );

      const res = await app.fetch(new Request(`${base}/api/domains`));
      expect(res.status).toBe(200);
      const data = (await res.json()) as {
        domains: Array<{ slug: string; totalCards: number; dueCards: number; masteredCards: number }>;
      };

      expect(data.domains).toHaveLength(2);
      const sys = data.domains.find((d) => d.slug === "system-design")!;
      expect(sys.totalCards).toBe(2);
      expect(sys.dueCards).toBe(1);
      expect(sys.masteredCards).toBe(1);

      const ui = data.domains.find((d) => d.slug === "ui-ux")!;
      expect(ui.totalCards).toBe(1);
      expect(ui.dueCards).toBe(1);
      expect(ui.masteredCards).toBe(0);
    } finally {
      db.close();
    }
  });

  test("CRUD lifecycle for /api/cards including search, filtering, and cascade delete", async () => {
    const { db, app } = setupApp();
    try {
      // Search with LIKE metacharacters (% and _)
      const searchRes = await app.fetch(new Request(`${base}/api/cards?q=100%25_aligned`));
      expect(searchRes.status).toBe(200);
      const searchData = (await searchRes.json()) as { cards: Array<{ term: string }>; total: number };
      expect(searchData.total).toBe(1);
      expect(searchData.cards[0].term).toBe("tabular-nums");

      // Filter by domain + pagination
      const filteredRes = await app.fetch(
        new Request(`${base}/api/cards?domain=system-design&state=new&limit=1&offset=1`),
      );
      expect(filteredRes.status).toBe(200);
      const filtered = (await filteredRes.json()) as {
        cards: Array<{ term: string }>;
        total: number;
        limit: number;
        offset: number;
      };
      expect(filtered.total).toBe(2);
      expect(filtered.cards).toHaveLength(1);
      expect(filtered.limit).toBe(1);
      expect(filtered.offset).toBe(1);

      // Create card manually
      const createRes = await app.fetch(
        new Request(`${base}/api/cards`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            domainSlug: "system-design",
            term: "Idempotency Key",
            shortDefinition: "Client-generated token ensuring retried mutations apply at most once.",
            tags: ["api", "reliability"],
          }),
        }),
      );
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as {
        card: { id: number; termSlug: string; intervalPreviews: Record<string, { label: string }> };
      };
      expect(created.card.termSlug).toBe("idempotency-key");
      expect(created.card.intervalPreviews["1"].label).toBe("1m");

      // Duplicate card returns 409
      const dupRes = await app.fetch(
        new Request(`${base}/api/cards`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            domainSlug: "system-design",
            term: "Idempotency Key",
            shortDefinition: "Duplicate",
          }),
        }),
      );
      expect(dupRes.status).toBe(409);

      // GET /api/cards/:id
      const detailRes = await app.fetch(new Request(`${base}/api/cards/${created.card.id}`));
      expect(detailRes.status).toBe(200);
      const detail = (await detailRes.json()) as {
        card: { id: number; intervalPreviews: Record<string, { label: string }> };
      };
      expect(detail.card.id).toBe(created.card.id);
      expect(detail.card.intervalPreviews["4"].label).toMatch(/\dd$/);

      // Answer once, then PATCH content and confirm FSRS progress is preserved
      const answerRes = await app.fetch(
        new Request(`${base}/api/review/answer`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ cardId: created.card.id, rating: 4 }),
        }),
      );
      expect(answerRes.status).toBe(200);

      const patchRes = await app.fetch(
        new Request(`${base}/api/cards/${created.card.id}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            shortDefinition: "Edited definition",
            example: "Stripe POST /v1/charges with Idempotency-Key header.",
          }),
        }),
      );
      expect(patchRes.status).toBe(200);
      const patched = (await patchRes.json()) as {
        card: { shortDefinition: string; state: string; reps: number };
      };
      expect(patched.card.shortDefinition).toBe("Edited definition");
      expect(patched.card.state).toBe("review");
      expect(patched.card.reps).toBe(1);

      // PATCH preserves custom term_slug even when term is resent unchanged (edit form round-trip)
      const walRow = db
        .query<{ id: number; term: string; term_slug: string }, []>(
          "SELECT id, term, term_slug FROM cards WHERE term_slug = 'write-ahead-log'",
        )
        .get()!;
      const patchWal = await app.fetch(
        new Request(`${base}/api/cards/${walRow.id}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            term: walRow.term,
            example: "Edited example text",
          }),
        }),
      );
      expect(patchWal.status).toBe(200);
      const patchedWal = (await patchWal.json()) as { card: { termSlug: string; example: string } };
      expect(patchedWal.card.termSlug).toBe("write-ahead-log");
      expect(patchedWal.card.example).toBe("Edited example text");

      // PATCH slug collision returns 409 and unknown card returns 404
      const conflictPatch = await app.fetch(
        new Request(`${base}/api/cards/${walRow.id}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ termSlug: "linearizability" }),
        }),
      );
      expect(conflictPatch.status).toBe(409);

      const missingPatch = await app.fetch(
        new Request(`${base}/api/cards/999999`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ example: "none" }),
        }),
      );
      expect(missingPatch.status).toBe(404);

      const missingDelete = await app.fetch(new Request(`${base}/api/cards/999999`, { method: "DELETE" }));
      expect(missingDelete.status).toBe(404);

      // DELETE card cascades to review_logs
      const delRes = await app.fetch(new Request(`${base}/api/cards/${created.card.id}`, { method: "DELETE" }));
      expect(delRes.status).toBe(200);

      const logsAfterDelete = db
        .query<{ count: number }, [number]>("SELECT COUNT(*) AS count FROM review_logs WHERE card_id = ?")
        .get(created.card.id);
      expect(logsAfterDelete?.count).toBe(0);

      const notFoundRes = await app.fetch(new Request(`${base}/api/cards/${created.card.id}`));
      expect(notFoundRes.status).toBe(404);
    } finally {
      db.close();
    }
  });

  test("GET /api/review/due prioritizes overdue review, then learning, then new cards", async () => {
    const { db, app } = setupApp(new Date("2026-06-15T10:00:00.000Z"));
    try {
      // Card 1 (WAL): due learning card
      db.run(
        `UPDATE cards SET state = 'learning', due_at = '2026-06-15T09:50:00.000Z', stability = 1.2, difficulty = 5.5
         WHERE term_slug = 'write-ahead-log'`,
      );
      // Card 2 (Linearizability): overdue review card
      db.run(
        `UPDATE cards SET state = 'review', due_at = '2026-06-13T10:00:00.000Z', stability = 5.0, difficulty = 5.0,
         last_review_at = '2026-06-08T10:00:00.000Z'
         WHERE term_slug = 'linearizability'`,
      );
      // Card 3 (tabular-nums): remains 'new'
      // Add a 4th card that is NOT due yet
      db.run(
        `INSERT INTO cards (domain_id, term, term_slug, short_definition, state, due_at, stability, difficulty, created_at, updated_at)
         SELECT id, 'Future Card', 'future-card', 'Not due yet', 'review', '2026-06-25T10:00:00.000Z', 10, 5, '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z'
         FROM domains WHERE slug = 'system-design'`,
      );

      const res = await app.fetch(new Request(`${base}/api/review/due?limit=20`));
      expect(res.status).toBe(200);
      const data = (await res.json()) as {
        cards: Array<{ termSlug: string; state: string; intervalPreviews: Record<string, { label: string }> }>;
        totalDue: number;
        counts: { overdue: number; learning: number; newCards: number };
      };

      expect(data.totalDue).toBe(3);
      expect(data.counts).toEqual({ overdue: 1, learning: 1, newCards: 1 });
      expect(data.cards.map((c) => c.termSlug)).toEqual([
        "linearizability",
        "write-ahead-log",
        "tabular-nums",
      ]);
      for (const card of data.cards) {
        expect(Object.keys(card.intervalPreviews)).toEqual(["1", "2", "3", "4"]);
      }

      // Domain filter (case-insensitive / slugified)
      const uiDueRes = await app.fetch(new Request(`${base}/api/review/due?domain=UI-UX`));
      expect(uiDueRes.status).toBe(200);
      const uiDue = (await uiDueRes.json()) as { cards: Array<{ termSlug: string }>; totalDue: number };
      expect(uiDue.totalDue).toBe(1);
      expect(uiDue.cards.map((c) => c.termSlug)).toEqual(["tabular-nums"]);
    } finally {
      db.close();
    }
  });

  test("POST /api/review/answer and GET /api/stats track streak, 14-day history, and curation runs", async () => {
    const day1 = new Date("2026-06-13T14:00:00.000Z");
    const day2 = new Date("2026-06-14T14:00:00.000Z");
    const day3 = new Date("2026-06-15T14:00:00.000Z");
    const { db, app, setNow } = setupApp(day1);

    try {
      const listRes = await app.fetch(new Request(`${base}/api/cards`));
      const listed = (await listRes.json()) as { cards: Array<{ id: number; termSlug: string }> };
      const walId = listed.cards.find((c) => c.termSlug === "write-ahead-log")!.id;
      const linId = listed.cards.find((c) => c.termSlug === "linearizability")!.id;

      // Day 1 review
      const ans1 = await app.fetch(
        new Request(`${base}/api/review/answer`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ cardId: walId, rating: 4 }),
        }),
      );
      expect(ans1.status).toBe(200);
      const ans1Data = (await ans1.json()) as {
        card: { state: string; reps: number };
        reviewLog: { rating: number; stateBefore: string; stateAfter: string };
        dailyStats: { reviewedToday: number; currentStreakDays: number };
      };
      expect(ans1Data.card.state).toBe("review");
      expect(ans1Data.card.reps).toBe(1);
      expect(ans1Data.reviewLog.stateBefore).toBe("new");
      expect(ans1Data.reviewLog.stateAfter).toBe("review");
      expect(ans1Data.dailyStats.reviewedToday).toBe(1);
      expect(ans1Data.dailyStats.currentStreakDays).toBe(1);

      // Day 2 review
      setNow(day2);
      const ans2 = await app.fetch(
        new Request(`${base}/api/review/answer`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ cardId: linId, rating: 3 }),
        }),
      );
      expect(ans2.status).toBe(200);

      // Day 3 before reviewing today: streak should still be 2 (yesterday + day before)
      setNow(day3);
      const statsBeforeToday = await app.fetch(new Request(`${base}/api/stats`));
      expect(statsBeforeToday.status).toBe(200);
      const stats1 = (await statsBeforeToday.json()) as {
        totalCards: number;
        reviewedToday: number;
        currentStreakDays: number;
        history14Days: Array<{ date: string; reviews: number; good: number; easy: number }>;
        recentCurationRuns: Array<{ source: string; cardsAdded: number }>;
      };
      expect(stats1.totalCards).toBe(3);
      expect(stats1.reviewedToday).toBe(0);
      expect(stats1.currentStreakDays).toBe(2);
      expect(stats1.history14Days).toHaveLength(14);
      expect(stats1.history14Days.find((d) => d.date === "2026-06-13")?.easy).toBe(1);
      expect(stats1.history14Days.find((d) => d.date === "2026-06-14")?.good).toBe(1);
      expect(stats1.recentCurationRuns).toHaveLength(1);
      expect(stats1.recentCurationRuns[0].cardsAdded).toBe(3);

      // Day 3 review extends streak to 3
      const ans3 = await app.fetch(
        new Request(`${base}/api/review/answer`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ cardId: linId, rating: 3 }),
        }),
      );
      expect(ans3.status).toBe(200);
      const ans3Data = (await ans3.json()) as { dailyStats: { currentStreakDays: number; reviewedToday: number } };
      expect(ans3Data.dailyStats.reviewedToday).toBe(1);
      expect(ans3Data.dailyStats.currentStreakDays).toBe(3);

      // Jump 3 days ahead with no reviews: streak resets to 0
      setNow(new Date("2026-06-18T14:00:00.000Z"));
      const statsBroken = (await (await app.fetch(new Request(`${base}/api/stats`))).json()) as {
        currentStreakDays: number;
      };
      expect(statsBroken.currentStreakDays).toBe(0);
    } finally {
      db.close();
    }
  });

  test("GET /api/stats supports ?days=1|7|14|30|90, custom ?from=&to=, preserves history14Days, and validates errors", async () => {
    const today = new Date("2026-06-15T14:00:00.000Z");
    const { db, app } = setupApp(today);

    try {
      const cardRow = db
        .query<{ id: number }, []>("SELECT id FROM cards ORDER BY id ASC LIMIT 1")
        .get()!;

      const insertLog = db.prepare<unknown, [number, number, string]>(`
        INSERT INTO review_logs (
          card_id, rating, state_before, state_after,
          stability_before, stability_after,
          difficulty_before, difficulty_after,
          scheduled_days, reviewed_at
        )
        VALUES (?, ?, 'new', 'review', 0, 5, 0, 5, 5, ?)
      `);

      // Seed logs across 90 days + historical custom window
      insertLog.run(cardRow.id, 4, "2026-06-15T09:00:00.000Z"); // today (day 1)
      insertLog.run(cardRow.id, 1, "2026-06-15T11:30:00.000Z"); // today (2nd review)
      insertLog.run(cardRow.id, 3, "2026-06-10T10:00:00.000Z"); // within 7d
      insertLog.run(cardRow.id, 2, "2026-05-25T10:00:00.000Z"); // within 30d
      insertLog.run(cardRow.id, 3, "2026-04-05T10:00:00.000Z"); // within 90d
      insertLog.run(cardRow.id, 4, "2025-12-20T10:00:00.000Z"); // older custom window

      // Verify preset ?days=1, 7, 14, 30, 90
      for (const days of [1, 7, 14, 30, 90]) {
        const res = await app.fetch(new Request(`${base}/api/stats?days=${days}`));
        expect(res.status).toBe(200);
        const body = (await res.json()) as {
          activityHistory: Array<{
            date: string;
            reviews: number;
            again: number;
            hard: number;
            good: number;
            easy: number;
          }>;
          activityRange: { from: string; to: string; days: number };
          history14Days: Array<{ date: string; reviews: number }>;
        };
        expect(body.activityHistory).toHaveLength(days);
        expect(body.activityRange.days).toBe(days);
        expect(body.activityRange.to).toBe("2026-06-15");
        expect(body.activityHistory[0]!.date).toBe(body.activityRange.from);
        expect(body.activityHistory[days - 1]!.date).toBe("2026-06-15");
        expect(body.history14Days).toHaveLength(14);
        expect(body.history14Days[13]!.date).toBe("2026-06-15");
        expect(body.history14Days[13]!.reviews).toBe(2);

        const todayBucket = body.activityHistory[days - 1]!;
        expect(todayBucket.reviews).toBe(2);
        expect(todayBucket.again).toBe(1);
        expect(todayBucket.easy).toBe(1);

        if (days === 1) {
          expect(body.activityRange.from).toBe("2026-06-15");
        }
        if (days >= 7) {
          expect(body.activityHistory.find((d) => d.date === "2026-06-10")?.good).toBe(1);
        }
        if (days >= 30) {
          expect(body.activityHistory.find((d) => d.date === "2026-05-25")?.hard).toBe(1);
        }
        if (days >= 90) {
          expect(body.activityHistory.find((d) => d.date === "2026-04-05")?.good).toBe(1);
        }
      }

      // Custom range outside the last 14 days preserves history14Days independently
      const customRes = await app.fetch(
        new Request(`${base}/api/stats?from=2025-12-18&to=2025-12-22`),
      );
      expect(customRes.status).toBe(200);
      const customBody = (await customRes.json()) as {
        activityHistory: Array<{ date: string; reviews: number; easy: number }>;
        activityRange: { from: string; to: string; days: number };
        history14Days: Array<{ date: string; reviews: number }>;
      };
      expect(customBody.activityRange).toEqual({
        from: "2025-12-18",
        to: "2025-12-22",
        days: 5,
      });
      expect(customBody.activityHistory).toHaveLength(5);
      expect(customBody.activityHistory.find((d) => d.date === "2025-12-20")?.easy).toBe(1);
      expect(customBody.history14Days).toHaveLength(14);
      expect(customBody.history14Days[13]!.date).toBe("2026-06-15");

      // Single-day custom range (from === to) and 365-day boundary + leap day
      const singleDayRes = await app.fetch(
        new Request(`${base}/api/stats?from=2024-02-29&to=2024-02-29`),
      );
      expect(singleDayRes.status).toBe(200);
      const singleDay = (await singleDayRes.json()) as {
        activityRange: { from: string; to: string; days: number };
        activityHistory: Array<{ date: string }>;
      };
      expect(singleDay.activityRange).toEqual({
        from: "2024-02-29",
        to: "2024-02-29",
        days: 1,
      });
      expect(singleDay.activityHistory).toHaveLength(1);

      const maxSpanRes = await app.fetch(
        new Request(`${base}/api/stats?from=2025-06-16&to=2026-06-15`),
      );
      expect(maxSpanRes.status).toBe(200);
      const maxSpan = (await maxSpanRes.json()) as {
        activityRange: { days: number };
        activityHistory: Array<{ date: string }>;
      };
      expect(maxSpan.activityRange.days).toBe(365);
      expect(maxSpan.activityHistory).toHaveLength(365);

      // Invalid range query params must return HTTP 400 (including empty/whitespace params)
      const invalidQueries = [
        "days=",
        "days=%20",
        "days=0",
        "days=-7",
        "days=366",
        "days=14.5",
        "days=abc",
        "from=",
        "to=",
        "from=&to=",
        "from=%20&to=%20",
        "from=2026-06-01",
        "to=2026-06-15",
        "days=7&from=",
        "days=7&to=",
        "days=7&from=2026-06-01&to=2026-06-07",
        "from=2026-6-1&to=2026-06-15",
        "from=2026-02-29&to=2026-03-01",
        "from=2026-06-20&to=2026-06-15",
        "from=2025-06-15&to=2026-06-15",
      ];
      for (const qs of invalidQueries) {
        const badRes = await app.fetch(new Request(`${base}/api/stats?${qs}`));
        expect(badRes.status).toBe(400);
      }
    } finally {
      db.close();
    }
  });

  test("GET /api/stats?days=1 uses a rolling 24-hour window across UTC midnight boundary", async () => {
    const justAfterMidnight = new Date("2026-06-15T00:10:00.000Z");
    const { db, app } = setupApp(justAfterMidnight);

    try {
      const cardRow = db
        .query<{ id: number }, []>("SELECT id FROM cards ORDER BY id ASC LIMIT 1")
        .get()!;

      const insertLog = db.prepare<unknown, [number, number, string]>(`
        INSERT INTO review_logs (
          card_id, rating, state_before, state_after,
          stability_before, stability_after,
          difficulty_before, difficulty_after,
          scheduled_days, reviewed_at
        )
        VALUES (?, ?, 'new', 'review', 0, 5, 0, 5, 5, ?)
      `);

      // 11 minutes ago (previous UTC calendar day, inside rolling 24h)
      insertLog.run(cardRow.id, 3, "2026-06-14T23:59:00.000Z");
      // 23h 59m ago (inside rolling 24h)
      insertLog.run(cardRow.id, 4, "2026-06-14T00:11:00.000Z");
      // 24h 1s ago (outside rolling 24h)
      insertLog.run(cardRow.id, 1, "2026-06-14T00:09:59.000Z");

      const rollingRes = await app.fetch(new Request(`${base}/api/stats?days=1`));
      expect(rollingRes.status).toBe(200);
      const rolling = (await rollingRes.json()) as {
        activityRange: { from: string; to: string; days: number };
        activityHistory: Array<{
          date: string;
          reviews: number;
          again: number;
          hard: number;
          good: number;
          easy: number;
        }>;
      };
      expect(rolling.activityRange).toEqual({
        from: "2026-06-15",
        to: "2026-06-15",
        days: 1,
      });
      expect(rolling.activityHistory).toEqual([
        {
          date: "2026-06-15",
          reviews: 2,
          again: 0,
          hard: 0,
          good: 1,
          easy: 1,
        },
      ]);

      // Explicit single-day custom calendar range remains strictly UTC calendar day
      const calRes = await app.fetch(
        new Request(`${base}/api/stats?from=2026-06-15&to=2026-06-15`),
      );
      expect(calRes.status).toBe(200);
      const cal = (await calRes.json()) as {
        activityHistory: Array<{ date: string; reviews: number }>;
      };
      expect(cal.activityHistory).toEqual([{ date: "2026-06-15", reviews: 0, again: 0, hard: 0, good: 0, easy: 0 }]);
    } finally {
      db.close();
    }
  });

  test("GET /api/stats paginates curation runs with strict validation", async () => {
    const today = new Date("2026-06-15T14:00:00.000Z");
    const { db, app } = setupApp(today);

    try {
      // setupApp already logged 1 seed run; insert 24 more runs -> 25 total
      const insertRun = db.prepare<unknown, [string, string, number, number, string]>(`
        INSERT INTO curation_runs (source, summary, cards_added, cards_updated, ran_at)
        VALUES (?, ?, ?, ?, ?)
      `);
      for (let i = 1; i <= 24; i += 1) {
        const day = String((i % 28) + 1).padStart(2, "0");
        const sec = String(i).padStart(2, "0");
        insertRun.run(
          `batch-${i}`,
          `Curation summary #${i}`,
          i,
          i % 3,
          `2026-06-${day}T12:00:${sec}.000Z`,
        );
      }

      // Default page 1, pageSize 10
      const page1Res = await app.fetch(new Request(`${base}/api/stats`));
      expect(page1Res.status).toBe(200);
      const page1 = (await page1Res.json()) as {
        recentCurationRuns: Array<{ id: number; source: string; ranAt: string }>;
        curationRunsPagination: {
          page: number;
          pageSize: number;
          total: number;
          totalPages: number;
        };
      };
      expect(page1.recentCurationRuns).toHaveLength(10);
      expect(page1.curationRunsPagination).toEqual({
        page: 1,
        pageSize: 10,
        total: 25,
        totalPages: 3,
      });

      // Verify descending ran_at order
      for (let i = 1; i < page1.recentCurationRuns.length; i += 1) {
        expect(page1.recentCurationRuns[i - 1]!.ranAt >= page1.recentCurationRuns[i]!.ranAt).toBe(
          true,
        );
      }

      // Page 3 has remaining 5 items with zero overlap against page 1 & page 2
      const page2 = (await (
        await app.fetch(new Request(`${base}/api/stats?runsPage=2&runsPageSize=10`))
      ).json()) as {
        recentCurationRuns: Array<{ id: number }>;
        curationRunsPagination: { page: number; pageSize: number; total: number; totalPages: number };
      };
      const page3 = (await (
        await app.fetch(new Request(`${base}/api/stats?runsPage=3&runsPageSize=10`))
      ).json()) as {
        recentCurationRuns: Array<{ id: number }>;
        curationRunsPagination: { page: number; pageSize: number; total: number; totalPages: number };
      };
      expect(page2.recentCurationRuns).toHaveLength(10);
      expect(page2.curationRunsPagination.page).toBe(2);
      expect(page3.recentCurationRuns).toHaveLength(5);
      expect(page3.curationRunsPagination.page).toBe(3);

      const allIds = new Set([
        ...page1.recentCurationRuns.map((r) => r.id),
        ...page2.recentCurationRuns.map((r) => r.id),
        ...page3.recentCurationRuns.map((r) => r.id),
      ]);
      expect(allIds.size).toBe(25);

      // Past last page returns empty rows with accurate pagination metadata
      const page4Res = await app.fetch(new Request(`${base}/api/stats?runsPage=4&runsPageSize=10`));
      expect(page4Res.status).toBe(200);
      const page4 = (await page4Res.json()) as {
        recentCurationRuns: unknown[];
        curationRunsPagination: { page: number; total: number; totalPages: number };
      };
      expect(page4.recentCurationRuns).toHaveLength(0);
      expect(page4.curationRunsPagination).toEqual({
        page: 4,
        pageSize: 10,
        total: 25,
        totalPages: 3,
      });

      // Custom runsPageSize=5
      const smallPageRes = await app.fetch(
        new Request(`${base}/api/stats?runsPage=2&runsPageSize=5`),
      );
      expect(smallPageRes.status).toBe(200);
      const smallPage = (await smallPageRes.json()) as {
        recentCurationRuns: unknown[];
        curationRunsPagination: { page: number; pageSize: number; total: number; totalPages: number };
      };
      expect(smallPage.recentCurationRuns).toHaveLength(5);
      expect(smallPage.curationRunsPagination).toEqual({
        page: 2,
        pageSize: 5,
        total: 25,
        totalPages: 5,
      });

      // Combined custom range + runs pagination works cleanly
      const combinedRes = await app.fetch(
        new Request(`${base}/api/stats?from=2026-06-01&to=2026-06-15&runsPage=2&runsPageSize=5`),
      );
      expect(combinedRes.status).toBe(200);
      const combined = (await combinedRes.json()) as {
        activityRange: { from: string; to: string; days: number };
        recentCurationRuns: unknown[];
        curationRunsPagination: { page: number; pageSize: number; total: number; totalPages: number };
      };
      expect(combined.activityRange).toEqual({ from: "2026-06-01", to: "2026-06-15", days: 15 });
      expect(combined.recentCurationRuns).toHaveLength(5);
      expect(combined.curationRunsPagination).toEqual({
        page: 2,
        pageSize: 5,
        total: 25,
        totalPages: 5,
      });

      // Tie-breaking by id DESC when two runs share the exact same ran_at timestamp
      insertRun.run("tie-first", "First at tie timestamp", 1, 0, "2026-06-30T23:59:59.000Z");
      insertRun.run("tie-second", "Second at tie timestamp", 2, 0, "2026-06-30T23:59:59.000Z");
      const tieRes = await app.fetch(new Request(`${base}/api/stats?runsPage=1&runsPageSize=2`));
      expect(tieRes.status).toBe(200);
      const tieBody = (await tieRes.json()) as {
        recentCurationRuns: Array<{ id: number; source: string }>;
      };
      expect(tieBody.recentCurationRuns.map((r) => r.source)).toEqual(["tie-second", "tie-first"]);
      expect(tieBody.recentCurationRuns[0]!.id).toBeGreaterThan(tieBody.recentCurationRuns[1]!.id);

      // Invalid pagination params return HTTP 400 (including empty/whitespace and out-of-bounds)
      for (const qs of [
        "runsPage=",
        "runsPage=%20",
        "runsPage=0",
        "runsPage=-1",
        "runsPage=10001",
        "runsPage=abc",
        "runsPage=1.2",
        "runsPageSize=",
        "runsPageSize=%20",
        "runsPageSize=0",
        "runsPageSize=-5",
        "runsPageSize=51",
        "runsPageSize=xyz",
      ]) {
        const badRes = await app.fetch(new Request(`${base}/api/stats?${qs}`));
        expect(badRes.status).toBe(400);
      }

      // Empty curation_runs table reports total=0, totalPages=0 cleanly
      db.run("DELETE FROM curation_runs");
      const emptyRes = await app.fetch(new Request(`${base}/api/stats`));
      expect(emptyRes.status).toBe(200);
      const emptyBody = (await emptyRes.json()) as {
        recentCurationRuns: unknown[];
        curationRunsPagination: { page: number; pageSize: number; total: number; totalPages: number };
      };
      expect(emptyBody.recentCurationRuns).toHaveLength(0);
      expect(emptyBody.curationRunsPagination).toEqual({
        page: 1,
        pageSize: 10,
        total: 0,
        totalPages: 0,
      });
    } finally {
      db.close();
    }
  });

  test("POST /api/curate/upsert logs curation run and keeps Pelen /api/health working", async () => {
    const { db, app } = setupApp();
    try {
      const curateRes = await app.fetch(
        new Request(`${base}/api/curate/upsert`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            source: "daily-t3-curate",
            summary: "Added Raft consensus card",
            cards: [
              {
                domain_slug: "system-design",
                term: "Raft Consensus",
                short_definition: "Understandable leader-based consensus algorithm for replicated logs.",
              },
            ],
          }),
        }),
      );
      expect(curateRes.status).toBe(200);
      const curateData = (await curateRes.json()) as {
        domainsUpserted: number;
        cardsAdded: number;
        cardsUpdated: number;
        curationRunId: number;
      };
      expect(curateData.cardsAdded).toBe(1);
      expect(curateData.cardsUpdated).toBe(0);
      expect(curateData.curationRunId).toBeGreaterThan(0);

      const healthRes = await app.fetch(new Request(`${base}/api/health`));
      expect(healthRes.status).toBe(200);
      const health = (await healthRes.json()) as { status: string };
      expect(health.status).toBe("ok");
    } finally {
      db.close();
    }
  });

  test("validation, CSRF, and not-found errors return proper status codes", async () => {
    const { db, app } = setupApp();
    try {
      const badRating = await app.fetch(
        new Request(`${base}/api/review/answer`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ cardId: 1, rating: 9 }),
        }),
      );
      expect(badRating.status).toBe(400);

      const missingAnswer = await app.fetch(
        new Request(`${base}/api/review/answer`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ cardId: 999999, rating: 3 }),
        }),
      );
      expect(missingAnswer.status).toBe(404);

      const nullDomain = await app.fetch(
        new Request(`${base}/api/cards/1`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ domainId: null }),
        }),
      );
      expect(nullDomain.status).toBe(400);

      const badId = await app.fetch(new Request(`${base}/api/cards/not-a-number`));
      expect(badId.status).toBe(400);

      const badState = await app.fetch(new Request(`${base}/api/cards?state=invalid`));
      expect(badState.status).toBe(400);

      const badJson = await app.fetch(
        new Request(`${base}/api/cards`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{not-json",
        }),
      );
      expect(badJson.status).toBe(400);

      const wrongContentType = await app.fetch(
        new Request(`${base}/api/cards`, {
          method: "POST",
          headers: { "content-type": "text/plain" },
          body: JSON.stringify({ domainSlug: "ui-ux", term: "X", shortDefinition: "Y" }),
        }),
      );
      expect(wrongContentType.status).toBe(415);

      const crossOrigin = await app.fetch(
        new Request(`${base}/api/review/answer`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "https://evil.example",
          },
          body: JSON.stringify({ cardId: 1, rating: 3 }),
        }),
      );
      expect(crossOrigin.status).toBe(403);
    } finally {
      db.close();
    }
  });
});

describe("scripts/upsert-cards.ts CLI", () => {
  test("upserts JSON deck into VOKA_DB_PATH, logs curation run, and is idempotent", async () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "cli-test.sqlite");
    const deckPath = join(dir, "deck.json");
    writeFileSync(deckPath, JSON.stringify(SAMPLE_DECK), "utf8");

    const runCli = (args: string[]) => {
      const res = spawnSync("bun", ["run", "scripts/upsert-cards.ts", ...args], {
        env: { ...process.env, VOKA_DB_PATH: dbPath },
        encoding: "utf8",
      });
      return {
        stdout: (res.stdout ?? "").trim(),
        stderr: (res.stderr ?? "").trim(),
        exitCode: res.status ?? 1,
      };
    };

    const first = runCli([deckPath]);
    expect(first.exitCode).toBe(0);
    expect(JSON.parse(first.stdout)).toEqual({
      domainsUpserted: 2,
      cardsAdded: 3,
      cardsUpdated: 0,
    });

    // Second run with same file should add 0 and update 0
    const second = runCli([deckPath]);
    expect(second.exitCode).toBe(0);
    expect(JSON.parse(second.stdout)).toEqual({
      domainsUpserted: 2,
      cardsAdded: 0,
      cardsUpdated: 0,
    });

    // Verify curation_runs rows exist
    const db = openDb(dbPath);
    try {
      const runs = db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM curation_runs").get();
      expect(runs?.count).toBe(2);
    } finally {
      db.close();
    }

    // Missing file exits non-zero
    const missing = runCli([join(dir, "nope.json")]);
    expect(missing.exitCode).toBe(1);
    expect(missing.stderr).toMatch(/Deck file not found/);

    // Missing argument exits non-zero
    const noArgs = runCli([]);
    expect(noArgs.exitCode).toBe(1);
  });
});
