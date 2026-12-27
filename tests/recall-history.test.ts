import { describe, expect, test } from "bun:test";
import { CHAT_PROTOCOL_HEADER, CHAT_PROTOCOL_VERSION } from "@pelen/kit/chat";
import {
  createTestRouter,
  readChatEvents,
  reply,
  scriptedProvider,
} from "@pelen/kit/testing";
import { createApp } from "../server/app.ts";
import { openDb, upsertDeck, type DeckPayload } from "../server/db.ts";
import {
  createGetCardRecallHistoryTool,
  findCardIdByTerm,
  getCardRecallHistory,
  recordRecallAttempt,
  type CardRecallHistoryResponse,
} from "../server/recall-history.ts";

const RECALL_HISTORY_DECK: DeckPayload = {
  source: "recall-history-test",
  domains: [
    {
      slug: "distributed-systems",
      name: "Distributed Systems",
      description: "Consistency and durability",
      color: "blue",
      icon: "server",
    },
  ],
  cards: [
    {
      domain_slug: "distributed-systems",
      term: "Linearizability",
      short_definition:
        "Strongest single-object consistency guarantee where once a write completes every subsequent read observes that value or a newer one.",
      paraphrase_trigger: "When nobody can read stale data after a write finishes",
      example: "Quorum reads routed through an elected leader.",
      tags: ["consistency", "replication"],
    },
    {
      domain_slug: "distributed-systems",
      term: "Write-Ahead Log (WAL)",
      short_definition:
        "Append-only durability log flushed to disk before mutating in-place data pages.",
      paraphrase_trigger: "Sequential file written before data pages for crash recovery",
      example: "SQLite WAL mode.",
      tags: ["storage", "durability"],
    },
    {
      domain_slug: "distributed-systems",
      term: "Write Amplification",
      short_definition:
        "Ratio of physical storage bytes written compared to logical application bytes written.",
      paraphrase_trigger: "When compaction multiplies physical SSD writes",
      example: "LSM-tree compaction rewriting SSTables.",
      tags: ["storage"],
    },
  ],
};

const BASE_URL = "http://127.0.0.1:3010";

function setupSeededDb() {
  const db = openDb(":memory:");
  upsertDeck(db, RECALL_HISTORY_DECK);
  const rows = db
    .query<{ id: number; term: string }, []>("SELECT id, term FROM cards ORDER BY id ASC")
    .all();
  const byTerm = (term: string) => rows.find((r) => r.term === term)!.id;
  return {
    db,
    linearizabilityId: byTerm("Linearizability"),
    walId: byTerm("Write-Ahead Log (WAL)"),
    writeAmpId: byTerm("Write Amplification"),
  };
}

describe("Active recall attempt persistence and REST endpoint", () => {
  test("POST /api/review/grade persists attempts in SQLite and returns attemptId", async () => {
    const { db, linearizabilityId } = setupSeededDb();
    let tick = 0;
    const baseMs = Date.parse("2026-06-01T10:00:00.000Z");
    const app = createApp(
      { VOKA_DB_PATH: ":memory:", OPENCODE_AUTH_FILE: "none" },
      {
        db,
        autoSeed: false,
        now: () => new Date(baseMs + tick++ * 60_000),
      },
    );

    try {
      const wrongRes = await app.fetch(
        new Request(`${BASE_URL}/api/review/grade`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            cardId: linearizabilityId,
            explanation: "Unrelated kitchen recipe",
            direction: "term-first",
          }),
        }),
      );
      expect(wrongRes.status).toBe(200);
      const wrongData = (await wrongRes.json()) as {
        attemptId: number;
        cardId: number;
        correct: boolean;
        verdict: string;
        feedback: string;
        matchedPoints: string[];
        missingPoints: string[];
        mode: string;
        route: { provider: string; model: string };
      };
      expect(typeof wrongData.attemptId).toBe("number");
      expect(wrongData.attemptId).toBeGreaterThan(0);
      expect(wrongData.cardId).toBe(linearizabilityId);
      expect(wrongData.correct).toBe(false);
      expect(wrongData.verdict).toBe("incorrect");
      expect(wrongData.mode).toBe("offline");
      expect(wrongData.route).toEqual({ provider: "offline", model: "offline" });

      const rightRes = await app.fetch(
        new Request(`${BASE_URL}/api/review/grade`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            cardId: linearizabilityId,
            explanation:
              "Strongest single-object consistency guarantee where once a write completes every subsequent read observes that value or a newer one.",
            direction: "term-first",
          }),
        }),
      );
      expect(rightRes.status).toBe(200);
      const rightData = (await rightRes.json()) as {
        attemptId: number;
        correct: boolean;
        verdict: string;
        feedback: string;
      };
      expect(rightData.attemptId).toBeGreaterThan(wrongData.attemptId);
      expect(rightData.correct).toBe(true);
      expect(rightData.verdict).toBe("correct");

      // GET /api/cards/:id/recall-history returns newest-first with no-store header
      const historyRes = await app.fetch(
        new Request(`${BASE_URL}/api/cards/${linearizabilityId}/recall-history`),
      );
      expect(historyRes.status).toBe(200);
      expect(historyRes.headers.get("cache-control")).toBe("no-store");
      const history = (await historyRes.json()) as CardRecallHistoryResponse;

      expect(history.cardId).toBe(linearizabilityId);
      expect(history.cardTerm).toBe("Linearizability");
      expect(history.total).toBe(2);
      expect(history.attempts).toHaveLength(2);
      expect(history.attempts[0]!.id).toBe(rightData.attemptId);
      expect(history.attempts[0]!.verdict).toBe("correct");
      expect(history.attempts[0]!.feedback).toBe(rightData.feedback);
      expect(history.attempts[1]!.id).toBe(wrongData.attemptId);
      expect(history.attempts[1]!.userInput).toBe("Unrelated kitchen recipe");
      expect(history.attempts[1]!.verdict).toBe("incorrect");
      expect(history.attempts[1]!.feedback).toBe(wrongData.feedback);
      expect(history.summary.totalAttempts).toBe(2);
      expect(history.summary.correctCount).toBe(1);
      expect(history.summary.incorrectCount).toBe(1);
      expect(history.summary.accuracyRate).toBe(50);
    } finally {
      db.close();
    }
  });

  test("POST /api/review/grade persists live router route metadata and points", async () => {
    const { db, walId } = setupSeededDb();
    const rig = createTestRouter({
      providers: [
        scriptedProvider("openai", [
          reply.object({
            verdict: "partial",
            feedback: "You remembered crash recovery, but mention flushing before modifying pages.",
            matchedPoints: ["crash recovery"],
            missingPoints: ["flush before page mutation"],
          }),
        ]),
      ],
    });
    const app = createApp(
      { VOKA_DB_PATH: ":memory:" },
      { db, autoSeed: false, router: rig.router, mode: "live" },
    );

    try {
      const res = await app.fetch(
        new Request(`${BASE_URL}/api/review/grade`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            cardId: walId,
            explanation: "A log used for crash recovery.",
            direction: "paraphrase-first",
          }),
        }),
      );
      expect(res.status).toBe(200);
      const data = (await res.json()) as { attemptId: number; verdict: string };
      expect(data.verdict).toBe("partial");

      const history = getCardRecallHistory(db, walId)!;
      expect(history.total).toBe(1);
      const attempt = history.attempts[0]!;
      expect(attempt.id).toBe(data.attemptId);
      expect(attempt.direction).toBe("paraphrase-first");
      expect(attempt.userInput).toBe("A log used for crash recovery.");
      expect(attempt.correct).toBe(false);
      expect(attempt.verdict).toBe("partial");
      expect(attempt.matchedPoints).toEqual(["crash recovery"]);
      expect(attempt.missingPoints).toEqual(["flush before page mutation"]);
      expect(attempt.provider).toBe("openai");
      expect(attempt.mode).toBe("live");
      rig.verify();
    } finally {
      db.close();
    }
  });

  test("GET /api/cards/:id/recall-history supports pagination, summary ranking, validation, and cascade delete", async () => {
    const { db, linearizabilityId } = setupSeededDb();
    const app = createApp(
      { VOKA_DB_PATH: ":memory:", OPENCODE_AUTH_FILE: "none" },
      { db, autoSeed: false },
    );

    try {
      recordRecallAttempt(db, {
        cardId: linearizabilityId,
        userInput: "Attempt 1",
        correct: false,
        verdict: "incorrect",
        feedback: "Missed single-copy semantics.",
        matchedPoints: [],
        missingPoints: ["single-copy view", "real-time ordering"],
        createdAt: "2026-06-01T10:00:00.000Z",
      });
      recordRecallAttempt(db, {
        cardId: linearizabilityId,
        userInput: "Attempt 2",
        correct: false,
        verdict: "partial",
        feedback: "Close on freshness, still missed real-time ordering.",
        matchedPoints: ["no stale reads"],
        missingPoints: ["Real-Time Ordering", "write completion boundary"],
        createdAt: "2026-06-01T10:05:00.000Z",
      });
      recordRecallAttempt(db, {
        cardId: linearizabilityId,
        userInput: "Attempt 3",
        correct: true,
        verdict: "correct",
        feedback: "Nailed both freshness and ordering.",
        matchedPoints: ["real-time ordering", "no stale reads"],
        missingPoints: [],
        createdAt: "2026-06-01T10:10:00.000Z",
      });

      // Page 1 (limit=2, offset=0) still returns full aggregate summary across all 3 attempts
      const page1Res = await app.fetch(
        new Request(
          `${BASE_URL}/api/cards/${linearizabilityId}/recall-history?limit=2&offset=0`,
        ),
      );
      expect(page1Res.status).toBe(200);
      const page1 = (await page1Res.json()) as CardRecallHistoryResponse;
      expect(page1.total).toBe(3);
      expect(page1.attempts.map((a) => a.userInput)).toEqual(["Attempt 3", "Attempt 2"]);
      expect(page1.summary.totalAttempts).toBe(3);
      expect(page1.summary.correctCount).toBe(1);
      expect(page1.summary.partialCount).toBe(1);
      expect(page1.summary.incorrectCount).toBe(1);
      expect(page1.summary.accuracyRate).toBe(33);
      // "Real-Time Ordering" appeared twice (case-insensitive) -> ranked #1
      expect(page1.summary.recurringMissingPoints[0]?.toLowerCase()).toBe("real-time ordering");
      expect(page1.summary.recentMatchedPoints).toEqual(["real-time ordering", "no stale reads"]);

      // Page 2 (limit=2, offset=2)
      const page2Res = await app.fetch(
        new Request(
          `${BASE_URL}/api/cards/${linearizabilityId}/recall-history?limit=2&offset=2`,
        ),
      );
      expect(page2Res.status).toBe(200);
      const page2 = (await page2Res.json()) as CardRecallHistoryResponse;
      expect(page2.total).toBe(3);
      expect(page2.attempts.map((a) => a.userInput)).toEqual(["Attempt 1"]);

      // Validation: invalid card id -> 400; missing card -> 404; invalid limit -> 400
      const badIdRes = await app.fetch(
        new Request(`${BASE_URL}/api/cards/not-a-number/recall-history`),
      );
      expect(badIdRes.status).toBe(400);

      const badLimitRes = await app.fetch(
        new Request(`${BASE_URL}/api/cards/${linearizabilityId}/recall-history?limit=0`),
      );
      expect(badLimitRes.status).toBe(400);

      const missingRes = await app.fetch(
        new Request(`${BASE_URL}/api/cards/999999/recall-history`),
      );
      expect(missingRes.status).toBe(404);
      expect(missingRes.headers.get("cache-control")).toBe("no-store");

      // Deleting the card cascades and removes all associated recall_attempts rows
      const deleteRes = await app.fetch(
        new Request(`${BASE_URL}/api/cards/${linearizabilityId}`, { method: "DELETE" }),
      );
      expect(deleteRes.status).toBe(200);
      const remaining = db
        .query<{ count: number }, [number]>(
          "SELECT COUNT(*) AS count FROM recall_attempts WHERE card_id = ?",
        )
        .get(linearizabilityId);
      expect(remaining?.count).toBe(0);
    } finally {
      db.close();
    }
  });
});

describe("findCardIdByTerm and get_card_recall_history tool", () => {
  test("findCardIdByTerm matches exact term, slug, and unambiguous partial match", () => {
    const { db, linearizabilityId, walId, writeAmpId } = setupSeededDb();
    try {
      expect(findCardIdByTerm(db, "  linearizability ")).toBe(linearizabilityId);
      expect(findCardIdByTerm(db, "write-ahead-log-wal")).toBe(walId);
      expect(findCardIdByTerm(db, "Amplification")).toBe(writeAmpId);
      // Ambiguous partial match ("Write" matches both WAL and Write Amplification) -> null
      expect(findCardIdByTerm(db, "Write")).toBeNull();
      expect(findCardIdByTerm(db, "Nonexistent Concept")).toBeNull();
      expect(findCardIdByTerm(db, "   ")).toBeNull();
    } finally {
      db.close();
    }
  });

  test("direct tool execution handles cardId, term, default tutor context, missing, and ambiguous inputs", async () => {
    const { db, linearizabilityId, walId } = setupSeededDb();
    try {
      recordRecallAttempt(db, {
        cardId: linearizabilityId,
        userInput: "Reads see latest completed write",
        correct: true,
        verdict: "correct",
        feedback: "Spot on.",
        matchedPoints: ["latest completed write"],
        missingPoints: [],
      });

      const tutorTool = createGetCardRecallHistoryTool<{ activeCardId: number }>(db, {
        getDefaultCardId: (ctx) => ctx.activeCardId,
      });

      // Default to active tutor card when neither cardId nor term is passed
      const defaultRes = await tutorTool.run({}, { activeCardId: linearizabilityId });
      expect(defaultRes.found).toBe(true);
      if (defaultRes.found) {
        expect(defaultRes.cardId).toBe(linearizabilityId);
        expect(defaultRes.total).toBe(1);
        expect(tutorTool.summarize?.(defaultRes)).toContain("Linearizability: 1 attempt (100% accuracy)");
      }

      // Lookup by term
      const byTermRes = await tutorTool.run(
        { term: "Write-Ahead Log (WAL)", limit: 5 },
        { activeCardId: linearizabilityId },
      );
      expect(byTermRes.found).toBe(true);
      if (byTermRes.found) {
        expect(byTermRes.cardId).toBe(walId);
        expect(byTermRes.total).toBe(0);
      }

      // Ambiguous term returns helpful candidate list with card IDs
      const ambiguousRes = await tutorTool.run({ term: "Write" }, { activeCardId: linearizabilityId });
      expect(ambiguousRes.found).toBe(false);
      if (!ambiguousRes.found) {
        expect(ambiguousRes.candidates?.length).toBeGreaterThanOrEqual(2);
        expect(ambiguousRes.candidates?.every((c) => /\(id: \d+\)$/.test(c))).toBe(true);
      }

      // activityLabel safely handles malformed/non-string raw args and truncates long terms
      expect(tutorTool.resolveActivityLabel(null)).toBe("Checking active recall history");
      expect(tutorTool.resolveActivityLabel({ term: 12345 })).toBe("Checking active recall history");
      const longLabel = tutorTool.resolveActivityLabel({ term: "A".repeat(120) });
      expect(longLabel).toBe(`Checking recall history for ${"A".repeat(57)}...`);

      // getCardRecallHistory guards NaN / Infinity limit & offset safely
      const safeBounded = getCardRecallHistory(db, linearizabilityId, {
        limit: Number.NaN,
        offset: Number.POSITIVE_INFINITY,
      });
      expect(safeBounded?.attempts).toHaveLength(1);

      // Tool caps per-attempt userInput to 500 chars while SQLite/REST keeps full input
      const longUserInput = "x".repeat(750);
      recordRecallAttempt(db, {
        cardId: walId,
        userInput: longUserInput,
        correct: false,
        verdict: "incorrect",
        feedback: "Too verbose.",
      });
      const fullHistory = getCardRecallHistory(db, walId)!;
      expect(fullHistory.attempts[0]!.userInput.length).toBe(750);
      const cappedToolRes = await tutorTool.run({ cardId: walId }, { activeCardId: linearizabilityId });
      expect(cappedToolRes.found).toBe(true);
      if (cappedToolRes.found) {
        expect(cappedToolRes.attempts[0]!.userInput.length).toBe(500);
        expect(cappedToolRes.attempts[0]!.userInput.endsWith("...")).toBe(true);
      }

      // Missing cardId returns found: false
      const missingRes = await tutorTool.run({ cardId: 9999 }, { activeCardId: linearizabilityId });
      expect(missingRes.found).toBe(false);

      // Invalid input rejected by safeParse
      let cardIdErr: unknown;
      try {
        await tutorTool.run({ cardId: -5 }, { activeCardId: linearizabilityId });
      } catch (err) {
        cardIdErr = err;
      }
      expect(cardIdErr instanceof Error ? cardIdErr.message : "").toContain("cardId");

      let limitErr: unknown;
      try {
        await tutorTool.run({ limit: 500 }, { activeCardId: linearizabilityId });
      } catch (err) {
        limitErr = err;
      }
      expect(limitErr instanceof Error ? limitErr.message : "").toContain("limit");
    } finally {
      db.close();
    }
  });

  test("get_card_recall_history works end-to-end in both general /api/chat and /api/tutor/chat via @pelen/kit/testing", async () => {
    const { db, linearizabilityId } = setupSeededDb();
    recordRecallAttempt(db, {
      cardId: linearizabilityId,
      userInput: "Eventual consistency across nodes",
      correct: false,
      verdict: "incorrect",
      feedback: "Linearizability is stronger than eventual consistency.",
      matchedPoints: [],
      missingPoints: ["real-time single-copy guarantee"],
    });

    const rig = createTestRouter({
      providers: [
        scriptedProvider("openai", [
          // Turn 1: General /api/chat invokes tool by term name
          reply.toolCalls([
            {
              id: "call-general-1",
              name: "get_card_recall_history",
              arguments: { term: "Linearizability", limit: 5 },
            },
          ]),
          reply.text("You confused Linearizability with eventual consistency; focus on the real-time single-copy guarantee."),
          // Turn 2: Card Tutor /api/tutor/chat invokes tool with empty args (defaults to active card)
          reply.toolCalls([
            {
              id: "call-tutor-1",
              name: "get_card_recall_history",
              arguments: {},
            },
          ]),
          reply.text("Looking at your history on this card, reinforce the real-time single-copy guarantee."),
        ]),
      ],
    });

    const app = createApp(
      { VOKA_DB_PATH: ":memory:" },
      { db, autoSeed: false, router: rig.router, mode: "live" },
    );

    try {
      // 1. General /api/chat
      const generalRes = await app.fetch(
        new Request(`${BASE_URL}/api/chat`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [CHAT_PROTOCOL_HEADER]: String(CHAT_PROTOCOL_VERSION),
          },
          body: JSON.stringify({
            message: { content: "What did I miss on Linearizability?" },
          }),
        }),
      );
      expect(generalRes.status).toBe(200);
      const generalEvents = await readChatEvents(generalRes);
      const generalToolCall = generalEvents.find((e) => e.type === "tool_call");
      const generalToolResult = generalEvents.find((e) => e.type === "tool_result");
      expect(generalToolCall?.type).toBe("tool_call");
      if (generalToolCall?.type === "tool_call") {
        expect(generalToolCall.name).toBe("get_card_recall_history");
      }
      expect(generalToolResult?.type).toBe("tool_result");
      if (generalToolResult?.type === "tool_result") {
        expect(generalToolResult.ok).toBe(true);
        expect(generalToolResult.summary).toContain("Linearizability: 1 attempt (0% accuracy)");
      }
      const generalText = generalEvents
        .filter((e) => e.type === "delta")
        .map((e) => e.text)
        .join("");
      expect(generalText).toContain("real-time single-copy guarantee");

      // 2. Card Tutor /api/tutor/chat?cardId=<linearizabilityId>
      const tutorRes = await app.fetch(
        new Request(`${BASE_URL}/api/tutor/chat?cardId=${linearizabilityId}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [CHAT_PROTOCOL_HEADER]: String(CHAT_PROTOCOL_VERSION),
          },
          body: JSON.stringify({
            message: { content: "Summarize my past recall attempts on this card." },
          }),
        }),
      );
      expect(tutorRes.status).toBe(200);
      const tutorEvents = await readChatEvents(tutorRes);
      const tutorToolResult = tutorEvents.find((e) => e.type === "tool_result");
      expect(tutorToolResult?.type).toBe("tool_result");
      if (tutorToolResult?.type === "tool_result") {
        expect(tutorToolResult.ok).toBe(true);
        expect(tutorToolResult.summary).toContain("Linearizability: 1 attempt (0% accuracy)");
      }
      const tutorText = tutorEvents
        .filter((e) => e.type === "delta")
        .map((e) => e.text)
        .join("");
      expect(tutorText).toContain("reinforce the real-time single-copy guarantee");

      rig.verify();
    } finally {
      db.close();
    }
  });
});
