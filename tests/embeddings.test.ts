import { describe, expect, test } from "bun:test";
import { writeSavedLmStudioConfig } from "../server/ai-store.ts";
import { createApp } from "../server/app.ts";
import { openDb, seedFromFileIfEmpty, upsertDeck } from "../server/db.ts";
import {
  LOCAL_EMBEDDING_DIMENSIONS,
  LOCAL_EMBEDDING_MODEL,
  computeCardContentHash,
  computeLocalSemanticVectors,
  cosineSimilarity,
  getConceptGraph,
  getRelatedCards,
  reindexCardEmbeddings,
} from "../server/embeddings.ts";

const BASE_URL = "http://127.0.0.1:3010";

function createSeededMemoryDb() {
  const db = openDb(":memory:");
  seedFromFileIfEmpty(db, "seed/initial-deck.json");
  return db;
}

describe("embedding math & local semantic fallback", () => {
  test("cosineSimilarity handles identical, orthogonal, opposite, and mismatched vectors", () => {
    expect(cosineSimilarity([1, 0, 0], [1, 0, 0])).toBeCloseTo(1, 5);
    expect(cosineSimilarity([1, 0, 0], [0, 1, 0])).toBeCloseTo(0, 5);
    expect(cosineSimilarity([1, 0], [-1, 0])).toBeCloseTo(-1, 5);
    expect(cosineSimilarity([3, 4], [6, 8])).toBeCloseTo(1, 5);
    expect(cosineSimilarity([1, 0], [1, 0, 0])).toBe(0);
    expect(cosineSimilarity([], [])).toBe(0);
    expect(cosineSimilarity([0, 0], [1, 1])).toBe(0);
  });

  test("computeLocalSemanticVectors is deterministic and yields meaningful intra- and cross-domain links", () => {
    const db = createSeededMemoryDb();
    try {
      const cards = db
        .query<
          {
            id: number;
            term: string;
            domain_slug: string;
            short_definition: string;
            paraphrase_trigger: string;
            example: string;
            source_signal: string;
            tags_json: string;
          },
          []
        >(`
          SELECT c.id, c.term, d.slug AS domain_slug, c.short_definition,
                 c.paraphrase_trigger, c.example, c.source_signal, c.tags_json
          FROM cards c
          JOIN domains d ON d.id = c.domain_id
          ORDER BY c.id ASC
        `)
        .all();

      const firstRun = computeLocalSemanticVectors(cards);
      const secondRun = computeLocalSemanticVectors(cards);

      expect(firstRun.size).toBe(cards.length);
      for (const card of cards) {
        const v1 = firstRun.get(card.id)!;
        const v2 = secondRun.get(card.id)!;
        expect(v1.length).toBe(LOCAL_EMBEDDING_DIMENSIONS);
        expect(v1).toEqual(v2);
      }

      const byTerm = new Map(cards.map((c) => [c.term, c]));
      const fencing = firstRun.get(byTerm.get("Fencing Token")!.id)!;
      const splitBrain = firstRun.get(byTerm.get("Split-Brain")!.id)!;
      const swr = firstRun.get(byTerm.get("Stale-While-Revalidate")!.id)!;
      const deepModule = firstRun.get(byTerm.get("Deep Module")!.id)!;
      const tabularNums = firstRun.get(byTerm.get("tabular-nums")!.id)!;
      const stackingCtx = firstRun.get(byTerm.get("Stacking Context")!.id)!;

      // Intra-domain semantic pairs
      expect(cosineSimilarity(fencing, splitBrain)).toBeGreaterThan(0.2);
      expect(cosineSimilarity(tabularNums, stackingCtx)).toBeGreaterThan(0.2);
      // Cross-domain semantic bridge (caching / buffering)
      expect(cosineSimilarity(swr, deepModule)).toBeGreaterThan(0.15);
    } finally {
      db.close();
    }
  });
});

describe("SQLite card_embeddings persistence, invalidation, and LM Studio integration", () => {
  test("persists local semantic embeddings, reuses cache on subsequent reads, and invalidates on edit/upsert/delete", async () => {
    const db = createSeededMemoryDb();
    try {
      const graph1 = await getConceptGraph(db, {}, { env: {} });
      expect(graph1.nodes.length).toBe(15);
      expect(graph1.edges.length).toBeGreaterThan(10);
      expect(graph1.stats.crossDomainEdges).toBeGreaterThan(0);
      expect(graph1.stats.intraDomainEdges).toBeGreaterThan(0);
      expect(graph1.status.backend).toBe("local-semantic");
      expect(graph1.status.model).toBe(LOCAL_EMBEDDING_MODEL);
      expect(graph1.status.indexedCards).toBe(15);

      const storedCount = db
        .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM card_embeddings")
        .get();
      expect(storedCount?.count).toBe(15);

      // Edit a card via upsertDeck and confirm its cached embedding row is invalidated.
      const firstCard = graph1.nodes[0]!;
      const beforeRow = db
        .query<{ content_hash: string }, [number]>(
          "SELECT content_hash FROM card_embeddings WHERE card_id = ?",
        )
        .get(firstCard.id);
      expect(beforeRow).not.toBeNull();

      upsertDeck(db, {
        domains: [{ slug: firstCard.domainSlug, name: firstCard.domainName }],
        cards: [
          {
            domain_slug: firstCard.domainSlug,
            term: firstCard.term,
            term_slug: firstCard.termSlug,
            short_definition: `${firstCard.shortDefinition} Updated for cache invalidation.`,
            tags: firstCard.tags,
          },
        ],
      });

      const afterUpsertRow = db
        .query<{ content_hash: string }, [number]>(
          "SELECT content_hash FROM card_embeddings WHERE card_id = ?",
        )
        .get(firstCard.id);
      expect(afterUpsertRow).toBeNull();

      // Next graph read automatically recomputes and persists the updated content hash.
      const graph2 = await getConceptGraph(db, {}, { env: {} });
      expect(graph2.status.indexedCards).toBe(15);
      const refreshedRow = db
        .query<{ content_hash: string }, [number]>(
          "SELECT content_hash FROM card_embeddings WHERE card_id = ?",
        )
        .get(firstCard.id);
      expect(refreshedRow).not.toBeNull();
      expect(refreshedRow?.content_hash).not.toBe(beforeRow?.content_hash);

      // Deleting a card cascades to card_embeddings automatically via ON DELETE CASCADE.
      db.prepare("DELETE FROM cards WHERE id = ?").run(firstCard.id);
      const afterDeleteRow = db
        .query<{ card_id: number }, [number]>(
          "SELECT card_id FROM card_embeddings WHERE card_id = ?",
        )
        .get(firstCard.id);
      expect(afterDeleteRow).toBeNull();
    } finally {
      db.close();
    }
  });

  test("uses mocked LM Studio /v1/embeddings when configured and falls back cleanly on upstream failure", async () => {
    const db = openDb(":memory:");
    try {
      upsertDeck(db, {
        domains: [
          { slug: "systems", name: "Systems", color: "blue", icon: "server" },
          { slug: "web", name: "Web", color: "emerald", icon: "layout" },
        ],
        cards: [
          {
            domain_slug: "systems",
            term: "Backpressure",
            short_definition: "Flow-control signal slowing upstream producers.",
          },
          {
            domain_slug: "web",
            term: "Rate Limiting",
            short_definition: "Throttling client requests to protect downstream capacity.",
          },
          {
            domain_slug: "web",
            term: "CSS Grid",
            short_definition: "Two-dimensional layout system for rows and columns.",
          },
        ],
      });

      writeSavedLmStudioConfig(db, {
        enabled: true,
        baseUrl: "http://127.0.0.1:1234/v1",
        defaultModel: "text-embedding-test",
      });

      let requestedUrl = "";
      let requestedModel = "";
      let fetchCalls = 0;

      const mockSuccessFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        fetchCalls += 1;
        requestedUrl = String(input);
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          model: string;
          input: string[];
        };
        requestedModel = body.model;
        // Return out-of-order indices to verify OpenAI index sorting!
        const vectors: Record<number, number[]> = {
          0: [0.95, 0.31, 0.0], // Backpressure
          1: [0.92, 0.39, 0.0], // Rate Limiting (cross-domain bridge with Backpressure!)
          2: [0.0, 0.0, 1.0], // CSS Grid (orthogonal)
        };
        const data = body.input.map((_text, idx) => ({
          index: idx,
          embedding: vectors[idx] ?? [1, 0, 0],
        }));
        data.reverse();

        return new Response(
          JSON.stringify({
            model: "text-embedding-test-resolved",
            data,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch;

      const reindexRes = await reindexCardEmbeddings(db, {
        env: {},
        fetchFn: mockSuccessFetch,
      });

      expect(fetchCalls).toBe(1);
      expect(requestedUrl).toBe("http://127.0.0.1:1234/v1/embeddings");
      expect(requestedModel).toBe("text-embedding-test");
      expect(reindexRes.backend).toBe("lmstudio");
      expect(reindexRes.model).toBe("text-embedding-test-resolved");
      expect(reindexRes.dimensions).toBe(3);
      expect(reindexRes.indexedCards).toBe(3);
      expect(reindexRes.fallbackReason).toBeNull();

      // Reading the graph reuses cached LM Studio vectors without another network call.
      const graph = await getConceptGraph(
        db,
        { minSimilarity: 0.5 },
        { env: {}, fetchFn: mockSuccessFetch },
      );
      expect(fetchCalls).toBe(1);
      expect(graph.status.backend).toBe("lmstudio");
      expect(graph.edges.length).toBe(1);
      expect(graph.edges[0]?.crossDomain).toBe(true);
      expect(graph.edges[0]?.similarity).toBeGreaterThan(0.95);

      // Verify related cards endpoint honors LM Studio vectors and crossDomain flag.
      const backpressure = graph.nodes.find((n) => n.term === "Backpressure")!;
      const related = await getRelatedCards(
        db,
        backpressure.id,
        { limit: 5, minSimilarity: 0.5 },
        { env: {}, fetchFn: mockSuccessFetch },
      );
      expect(related?.related.length).toBe(1);
      expect(related?.related[0]?.term).toBe("Rate Limiting");
      expect(related?.related[0]?.crossDomain).toBe(true);

      // Now simulate LM Studio failure (HTTP 503): reindex must fall back cleanly to local-semantic.
      const mockFailureFetch = (async () => {
        return new Response("upstream error with secret-token-xyz", { status: 503 });
      }) as typeof fetch;

      const fallbackRes = await reindexCardEmbeddings(db, {
        env: {},
        fetchFn: mockFailureFetch,
        force: true,
      });
      expect(fallbackRes.backend).toBe("local-semantic");
      expect(fallbackRes.model).toBe(LOCAL_EMBEDDING_MODEL);
      expect(fallbackRes.dimensions).toBe(LOCAL_EMBEDDING_DIMENSIONS);
      expect(fallbackRes.lmstudioConfigured).toBe(true);
      expect(fallbackRes.fallbackReason).toBe(
        "LM Studio embeddings unavailable; using local semantic fallback",
      );
      // Must never leak raw upstream error text.
      expect(fallbackRes.fallbackReason).not.toContain("secret-token-xyz");
    } finally {
      db.close();
    }
  });

  test("computeCardContentHash changes when semantic card text changes", () => {
    const base = {
      term: "Backpressure",
      short_definition: "Flow control.",
      paraphrase_trigger: "",
      example: "",
      source_signal: "",
      tags_json: "[]",
    };
    const h1 = computeCardContentHash(base);
    const h2 = computeCardContentHash({ ...base, short_definition: "Updated flow control." });
    expect(h1).not.toBe(h2);
  });
});

describe("Graph & Related REST endpoints", () => {
  test("GET /api/graph, GET /api/cards/:id/related, and POST /api/graph/reindex work end-to-end", async () => {
    const db = createSeededMemoryDb();
    const app = createApp({ VOKA_DB_PATH: ":memory:" }, { db, autoSeed: false });

    try {
      // 1. GET /api/graph returns nodes, edges, cross-domain bridges, and status
      const graphRes = await app.fetch(new Request(`${BASE_URL}/api/graph`));
      expect(graphRes.status).toBe(200);
      const graphBody = (await graphRes.json()) as {
        nodes: Array<{ id: number; domainSlug: string; x: number; y: number }>;
        edges: Array<{ source: number; target: number; similarity: number; crossDomain: boolean }>;
        domains: Array<{ slug: string; nodeCount: number }>;
        status: { backend: string; indexedCards: number; totalCards: number };
        stats: { totalNodes: number; totalEdges: number; crossDomainEdges: number };
      };
      expect(graphBody.nodes.length).toBe(15);
      expect(graphBody.domains.length).toBe(3);
      expect(graphBody.edges.length).toBeGreaterThan(0);
      expect(graphBody.stats.crossDomainEdges).toBeGreaterThan(0);
      expect(graphBody.status.backend).toBe("local-semantic");
      for (const node of graphBody.nodes) {
        expect(node.x).toBeGreaterThanOrEqual(0);
        expect(node.x).toBeLessThanOrEqual(1);
        expect(node.y).toBeGreaterThanOrEqual(0);
        expect(node.y).toBeLessThanOrEqual(1);
      }

      // 2. Domain filter + limit + minSimilarity validation
      const filteredRes = await app.fetch(
        new Request(`${BASE_URL}/api/graph?domain=distributed-systems&minSimilarity=0.05&limit=5`),
      );
      expect(filteredRes.status).toBe(200);
      const filteredBody = (await filteredRes.json()) as {
        nodes: Array<{ domainSlug: string }>;
        edges: Array<{ crossDomain: boolean }>;
      };
      expect(filteredBody.nodes.length).toBe(5);
      expect(filteredBody.nodes.every((n) => n.domainSlug === "distributed-systems")).toBe(true);
      expect(filteredBody.edges.length).toBeLessThanOrEqual(5);
      expect(filteredBody.edges.every((e) => !e.crossDomain)).toBe(true);

      const badSimRes = await app.fetch(new Request(`${BASE_URL}/api/graph?minSimilarity=1.5`));
      expect(badSimRes.status).toBe(400);

      // 3. GET /api/cards/:id/related
      const firstId = graphBody.nodes[0]!.id;
      const relatedRes = await app.fetch(
        new Request(`${BASE_URL}/api/cards/${firstId}/related?limit=4`),
      );
      expect(relatedRes.status).toBe(200);
      const relatedBody = (await relatedRes.json()) as {
        cardId: number;
        related: Array<{ id: number; similarity: number; crossDomain: boolean }>;
      };
      expect(relatedBody.cardId).toBe(firstId);
      expect(relatedBody.related.length).toBeGreaterThan(0);
      expect(relatedBody.related.length).toBeLessThanOrEqual(4);
      expect(relatedBody.related.every((r) => r.id !== firstId)).toBe(true);
      // Sorted descending by similarity
      for (let i = 1; i < relatedBody.related.length; i += 1) {
        expect(relatedBody.related[i - 1]!.similarity).toBeGreaterThanOrEqual(
          relatedBody.related[i]!.similarity,
        );
      }

      const missingRes = await app.fetch(new Request(`${BASE_URL}/api/cards/999999/related`));
      expect(missingRes.status).toBe(404);

      // 4. PATCH /api/cards/:id invalidates cached embedding
      const patchRes = await app.fetch(
        new Request(`${BASE_URL}/api/cards/${firstId}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            shortDefinition: "Updated linearizability definition to verify embedding invalidation.",
          }),
        }),
      );
      expect(patchRes.status).toBe(200);
      const invalidated = db
        .query<{ card_id: number }, [number]>(
          "SELECT card_id FROM card_embeddings WHERE card_id = ?",
        )
        .get(firstId);
      expect(invalidated).toBeNull();

      // 5. POST /api/graph/reindex same-origin guard + execution
      const crossOriginReindex = await app.fetch(
        new Request(`${BASE_URL}/api/graph/reindex`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "https://evil.example",
          },
          body: JSON.stringify({ force: true }),
        }),
      );
      expect(crossOriginReindex.status).toBe(403);

      const crossSiteReindex = await app.fetch(
        new Request(`${BASE_URL}/api/graph/reindex`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "sec-fetch-site": "cross-site",
          },
          body: JSON.stringify({ force: true }),
        }),
      );
      expect(crossSiteReindex.status).toBe(403);

      const badCtReindex = await app.fetch(
        new Request(`${BASE_URL}/api/graph/reindex`, {
          method: "POST",
          headers: { "content-type": "text/plain" },
          body: "{}",
        }),
      );
      expect(badCtReindex.status).toBe(415);

      const okReindex = await app.fetch(
        new Request(`${BASE_URL}/api/graph/reindex`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: BASE_URL,
            "sec-fetch-site": "same-origin",
          },
          body: JSON.stringify({ force: true }),
        }),
      );
      expect(okReindex.status).toBe(200);
      const reindexBody = (await okReindex.json()) as {
        indexedCards: number;
        totalCards: number;
        backend: string;
      };
      expect(reindexBody.indexedCards).toBe(15);
      expect(reindexBody.totalCards).toBe(15);
      expect(reindexBody.backend).toBe("local-semantic");
    } finally {
      db.close();
    }
  });

  test("handles empty database cleanly on /api/graph and /api/graph/reindex", async () => {
    const db = openDb(":memory:");
    const app = createApp({ VOKA_DB_PATH: ":memory:" }, { db, autoSeed: false });

    try {
      const graphRes = await app.fetch(new Request(`${BASE_URL}/api/graph`));
      expect(graphRes.status).toBe(200);
      const graph = (await graphRes.json()) as {
        nodes: unknown[];
        edges: unknown[];
        stats: { totalNodes: number; totalEdges: number };
      };
      expect(graph.nodes).toEqual([]);
      expect(graph.edges).toEqual([]);
      expect(graph.stats.totalNodes).toBe(0);
      expect(graph.stats.totalEdges).toBe(0);

      const reindexRes = await app.fetch(
        new Request(`${BASE_URL}/api/graph/reindex`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        }),
      );
      expect(reindexRes.status).toBe(200);
      const reindex = (await reindexRes.json()) as { totalCards: number; indexedCards: number };
      expect(reindex.totalCards).toBe(0);
      expect(reindex.indexedCards).toBe(0);
    } finally {
      db.close();
    }
  });

  test("local-semantic corpus fingerprint refreshes TF-IDF vectors immediately after card deletion", async () => {
    const db = createSeededMemoryDb();
    try {
      const initial = await getConceptGraph(db, {}, { env: {} });
      const deletedId = initial.nodes[0]!.id;

      db.prepare("DELETE FROM cards WHERE id = ?").run(deletedId);

      // Next read must detect corpus change and match a forced reindex identically.
      const afterDelete = await getConceptGraph(db, {}, { env: {} });
      await reindexCardEmbeddings(db, { env: {}, force: true });
      const afterForced = await getConceptGraph(db, {}, { env: {} });

      expect(afterDelete.nodes.length).toBe(14);
      expect(afterDelete.edges).toEqual(afterForced.edges);
    } finally {
      db.close();
    }
  });

  test("concurrent card deletion during in-flight LM Studio request never fails with FK error", async () => {
    const db = openDb(":memory:");
    try {
      upsertDeck(db, {
        domains: [{ slug: "systems", name: "Systems" }],
        cards: [
          { domain_slug: "systems", term: "Alpha", short_definition: "First card" },
          { domain_slug: "systems", term: "Beta", short_definition: "Second card" },
          { domain_slug: "systems", term: "Gamma", short_definition: "Third card" },
        ],
      });

      writeSavedLmStudioConfig(db, {
        enabled: true,
        baseUrl: "http://127.0.0.1:1234/v1",
        defaultModel: "embed-v1",
      });

      const firstCard = db
        .query<{ id: number }, []>("SELECT id FROM cards ORDER BY id ASC LIMIT 1")
        .get()!;

      const deletingFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { input: string[] };
        // Simulate concurrent DELETE while LM Studio request is in flight.
        db.prepare("DELETE FROM cards WHERE id = ?").run(firstCard.id);
        return new Response(
          JSON.stringify({
            model: "embed-v1",
            data: body.input.map((_t, idx) => ({
              index: idx,
              embedding: [1, idx + 1, 0],
            })),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch;

      const result = await reindexCardEmbeddings(db, { env: {}, fetchFn: deletingFetch });
      expect(result.backend).toBe("lmstudio");
      expect(result.totalCards).toBe(2);
      expect(result.indexedCards).toBe(2);

      const stored = db
        .query<{ card_id: number }, []>("SELECT card_id FROM card_embeddings ORDER BY card_id ASC")
        .all();
      expect(stored.length).toBe(2);
      expect(stored.some((r) => r.card_id === firstCard.id)).toBe(false);
    } finally {
      db.close();
    }
  });

  test("LM Studio same-dimension model swap rebuilds uniformly, and resolved model preserves partial reuse", async () => {
    const db = openDb(":memory:");
    try {
      upsertDeck(db, {
        domains: [{ slug: "systems", name: "Systems" }],
        cards: [
          { domain_slug: "systems", term: "Card One", short_definition: "Distributed queues" },
          { domain_slug: "systems", term: "Card Two", short_definition: "Message brokers" },
          { domain_slug: "systems", term: "Card Three", short_definition: "Storage logs" },
        ],
      });

      writeSavedLmStudioConfig(db, {
        enabled: true,
        baseUrl: "http://127.0.0.1:1234/v1",
        defaultModel: "alias-embed",
      });

      let currentBackendModel = "resolved-model-A";
      const batchSizes: number[] = [];

      const dynamicFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { model: string; input: string[] };
        batchSizes.push(body.input.length);
        const vec =
          currentBackendModel === "resolved-model-A" ? [1, 0, 0] : [0, 1, 0];
        return new Response(
          JSON.stringify({
            model: currentBackendModel,
            data: body.input.map((_t, idx) => ({ index: idx, embedding: vec })),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch;

      // 1. Initial index with resolved-model-A (3 cards).
      const r1 = await reindexCardEmbeddings(db, { env: {}, fetchFn: dynamicFetch, force: true });
      expect(r1.model).toBe("resolved-model-A");
      expect(batchSizes).toEqual([3]);

      // 2. Edit 1 card under the SAME model -> partial reuse embeds ONLY 1 card!
      const c1 = db.query<{ id: number }, []>("SELECT id FROM cards ORDER BY id ASC LIMIT 1").get()!;
      db.prepare("UPDATE cards SET short_definition = ? WHERE id = ?").run(
        "Updated distributed queues",
        c1.id,
      );
      const r2 = await reindexCardEmbeddings(db, { env: {}, fetchFn: dynamicFetch, force: false });
      expect(r2.indexedCards).toBe(1);
      expect(r2.reusedCards).toBe(2);
      expect(batchSizes).toEqual([3, 1]);

      // 3. Backend silently swaps alias-embed from resolved-model-A -> resolved-model-B (same 3D!)
      //    Edit 1 card -> must detect model mismatch and rebuild ALL 3 cards cleanly (never mixing vectors!).
      currentBackendModel = "resolved-model-B";
      db.prepare("UPDATE cards SET short_definition = ? WHERE id = ?").run(
        "Second update triggering model swap detection",
        c1.id,
      );
      const r3 = await reindexCardEmbeddings(db, { env: {}, fetchFn: dynamicFetch, force: false });
      expect(r3.model).toBe("resolved-model-B");
      expect(r3.indexedCards).toBe(3);
      expect(r3.reusedCards).toBe(0);
      expect(batchSizes).toEqual([3, 1, 1, 3]);

      const storedRows = db
        .query<{ model: string; vector_json: string }, []>(
          "SELECT model, vector_json FROM card_embeddings",
        )
        .all();
      expect(storedRows.every((r) => r.model === "resolved-model-B")).toBe(true);
      expect(storedRows.every((r) => r.vector_json === "[0,1,0]")).toBe(true);

      // 4. Changing configured defaultModel in settings invalidates cache even with force: false.
      writeSavedLmStudioConfig(db, {
        enabled: true,
        baseUrl: "http://127.0.0.1:1234/v1",
        defaultModel: "explicit-model-C",
      });
      currentBackendModel = "explicit-model-C";
      const r4 = await reindexCardEmbeddings(db, { env: {}, fetchFn: dynamicFetch, force: false });
      expect(r4.model).toBe("explicit-model-C");
      expect(r4.indexedCards).toBe(3);
      expect(r4.reusedCards).toBe(0);
    } finally {
      db.close();
    }
  });

  test("guards GET /api/graph and /api/cards/:id/related against cross-site requests and 404 lazy indexing", async () => {
    const db = createSeededMemoryDb();
    writeSavedLmStudioConfig(db, {
      enabled: true,
      baseUrl: "http://127.0.0.1:1234/v1",
      defaultModel: "embed-test",
    });

    let outboundCalls = 0;
    const countingFetch = (async () => {
      outboundCalls += 1;
      return new Response("fail", { status: 503 });
    }) as typeof fetch;

    const app = createApp(
      { VOKA_DB_PATH: ":memory:", LMSTUDIO_EMBEDDING_MODEL: "override-embed" },
      { db, autoSeed: false, embeddingFetch: countingFetch },
    );

    try {
      // Cross-site GETs are blocked before touching embeddings or LM Studio.
      const crossGraph = await app.fetch(
        new Request(`${BASE_URL}/api/graph`, {
          headers: { "sec-fetch-site": "cross-site" },
        }),
      );
      expect(crossGraph.status).toBe(403);
      expect(outboundCalls).toBe(0);

      const crossRelated = await app.fetch(
        new Request(`${BASE_URL}/api/cards/1/related`, {
          headers: { "sec-fetch-site": "cross-site" },
        }),
      );
      expect(crossRelated.status).toBe(403);
      expect(outboundCalls).toBe(0);

      // Nonexistent card returns 404 immediately with ZERO outbound embedding calls.
      const missingRes = await app.fetch(new Request(`${BASE_URL}/api/cards/999999/related`));
      expect(missingRes.status).toBe(404);
      expect(outboundCalls).toBe(0);

      // Invalid reindex payload returns 400.
      const badReindex = await app.fetch(
        new Request(`${BASE_URL}/api/graph/reindex`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ force: "yes" }),
        }),
      );
      expect(badReindex.status).toBe(400);
    } finally {
      db.close();
    }
  });

  test("bounded edge selection preserves per-node neighbors and isolated cards stay at 0 similarity", async () => {
    const db = openDb(":memory:");
    try {
      upsertDeck(db, {
        domains: [
          { slug: "alpha", name: "Alpha" },
          { slug: "beta", name: "Beta" },
        ],
        cards: [
          { domain_slug: "alpha", term: "Xylophone", short_definition: "Unique percussion instrument" },
          { domain_slug: "beta", term: "Quasar", short_definition: "Distant luminous galaxy nucleus" },
        ],
      });

      const isolatedGraph = await getConceptGraph(db, { minSimilarity: 0.01 }, { env: {} });
      expect(isolatedGraph.nodes.length).toBe(2);
      // Zero shared features must yield 0 edges (no false hash collisions).
      expect(isolatedGraph.edges.length).toBe(0);

      // Now test per-node neighbor preservation on a 20-card multi-cluster deck with tight edge limit.
      const clusterCards = [];
      for (let i = 0; i < 10; i += 1) {
        clusterCards.push({
          domain_slug: "alpha",
          term: `Distributed Consensus ${i}`,
          short_definition: `Quorum leader replication protocol variant ${i} for fault tolerance.`,
          tags: ["consensus", "quorum", "replication"],
        });
        clusterCards.push({
          domain_slug: "beta",
          term: `Browser Typography ${i}`,
          short_definition: `CSS font layout metrics variant ${i} for responsive rendering.`,
          tags: ["css", "typography", "layout"],
        });
      }
      upsertDeck(db, {
        domains: [
          { slug: "alpha", name: "Alpha" },
          { slug: "beta", name: "Beta" },
        ],
        cards: clusterCards,
      });

      const boundedGraph = await getConceptGraph(
        db,
        { minSimilarity: 0.05, limit: 20 },
        { env: {} },
      );
      expect(boundedGraph.edges.length).toBe(20);
      // Both alpha and beta clusters must retain connected nodes (neither cluster starved).
      const alphaConnected = boundedGraph.nodes.filter(
        (n) => n.domainSlug === "alpha" && n.degree > 0,
      ).length;
      const betaConnected = boundedGraph.nodes.filter(
        (n) => n.domainSlug === "beta" && n.degree > 0,
      ).length;
      expect(alphaConnected).toBeGreaterThanOrEqual(8);
      expect(betaConnected).toBeGreaterThanOrEqual(8);
    } finally {
      db.close();
    }
  });

  test("concurrent edit and addition during in-flight LM Studio request converge cleanly without stale vectors", async () => {
    const db = openDb(":memory:");
    try {
      upsertDeck(db, {
        domains: [{ slug: "systems", name: "Systems" }],
        cards: [
          { domain_slug: "systems", term: "Alpha", short_definition: "Initial alpha definition" },
          { domain_slug: "systems", term: "Beta", short_definition: "Initial beta definition" },
        ],
      });

      writeSavedLmStudioConfig(db, {
        enabled: true,
        baseUrl: "http://127.0.0.1:1234/v1",
        defaultModel: "embed-conv",
      });

      const alpha = db
        .query<{ id: number }, []>("SELECT id FROM cards WHERE term = 'Alpha'")
        .get()!;

      let callNum = 0;
      const mutatingFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        callNum += 1;
        const body = JSON.parse(String(init?.body ?? "{}")) as { input: string[] };
        if (callNum === 1) {
          // Mutate Alpha AND insert Gamma while first LM Studio request is in flight!
          db.prepare("UPDATE cards SET short_definition = ? WHERE id = ?").run(
            "Updated alpha definition mid-flight",
            alpha.id,
          );
          upsertDeck(db, {
            domains: [{ slug: "systems", name: "Systems" }],
            cards: [
              { domain_slug: "systems", term: "Gamma", short_definition: "Added mid-flight" },
            ],
          });
        }
        return new Response(
          JSON.stringify({
            model: "embed-conv",
            data: body.input.map((text, idx) => ({
              index: idx,
              embedding: text.includes("Updated alpha") ? [0, 1, 0] : [1, 0, 0],
            })),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch;

      const res = await reindexCardEmbeddings(db, { env: {}, fetchFn: mutatingFetch, force: true });
      expect(callNum).toBe(2);
      expect(res.totalCards).toBe(3);
      expect(res.indexedCards).toBe(3);
      expect(res.reusedCards).toBe(0);
      expect(res.backend).toBe("lmstudio");

      // Confirm Alpha has the updated [0,1,0] vector and Gamma is indexed too.
      const rows = db
        .query<{ card_id: number; vector_json: string }, []>(
          "SELECT card_id, vector_json FROM card_embeddings ORDER BY card_id ASC",
        )
        .all();
      expect(rows.length).toBe(3);
      const alphaRow = rows.find((r) => r.card_id === alpha.id);
      expect(alphaRow?.vector_json).toBe("[0,1,0]");
    } finally {
      db.close();
    }
  });

  test("serializes multiple queued forced reindexes so an older call never overwrites a newer model", async () => {
    const db = openDb(":memory:");
    try {
      upsertDeck(db, {
        domains: [{ slug: "systems", name: "Systems" }],
        cards: [{ domain_slug: "systems", term: "Solo", short_definition: "Single card" }],
      });

      writeSavedLmStudioConfig(db, {
        enabled: true,
        baseUrl: "http://127.0.0.1:1234/v1",
        defaultModel: "model-1",
      });

      const executionOrder: string[] = [];

      const delayedFetch = (label: string, delayMs: number, vec: number[]) =>
        (async (_input: RequestInfo | URL, init?: RequestInit) => {
          executionOrder.push(`start:${label}`);
          await new Promise((r) => setTimeout(r, delayMs));
          const body = JSON.parse(String(init?.body ?? "{}")) as { input: string[] };
          executionOrder.push(`end:${label}`);
          return new Response(
            JSON.stringify({
              model: label,
              data: body.input.map((_t, idx) => ({ index: idx, embedding: vec })),
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }) as typeof fetch;

      const p1 = reindexCardEmbeddings(db, {
        env: {},
        fetchFn: delayedFetch("model-1", 40, [1, 0, 0]),
        force: true,
      });
      const p2 = reindexCardEmbeddings(db, {
        env: {},
        fetchFn: delayedFetch("model-2", 25, [0, 1, 0]),
        force: true,
      });
      const p3 = reindexCardEmbeddings(db, {
        env: {},
        fetchFn: delayedFetch("model-3", 5, [0, 0, 1]),
        force: true,
      });

      await Promise.all([p1, p2, p3]);

      // Strictly serialized: each starts only after the previous finishes.
      expect(executionOrder).toEqual([
        "start:model-1",
        "end:model-1",
        "start:model-2",
        "end:model-2",
        "start:model-3",
        "end:model-3",
      ]);

      const stored = db
        .query<{ model: string; vector_json: string }, []>(
          "SELECT model, vector_json FROM card_embeddings",
        )
        .get();
      expect(stored?.model).toBe("model-3");
      expect(stored?.vector_json).toBe("[0,0,1]");
    } finally {
      db.close();
    }
  });

  test("non-forced read failure rejects cleanly without unhandled promise rejections", async () => {
    const db = openDb(":memory:");
    db.close();

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      let threw = false;
      try {
        await getConceptGraph(db, {}, { env: {} });
      } catch {
        threw = true;
      }
      expect(threw).toBe(true);
      // Flush microtask/macrotask queues so any detached .finally() rejection would surface.
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
