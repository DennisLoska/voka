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
});
