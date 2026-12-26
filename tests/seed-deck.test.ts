import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { findHygieneViolationsInText } from "../scripts/check-public-hygiene.ts";
import { openDb, upsertDeck } from "../server/db.ts";

interface DomainSeed {
  slug: string;
  name: string;
  description: string;
  color: string;
  icon: string;
}

interface CardSeed {
  domain_slug: string;
  term: string;
  term_slug: string;
  short_definition: string;
  paraphrase_trigger: string;
  example: string;
  diagram_type: string;
  diagram_content: string | null;
  source_signal: string;
  tags: string[];
}

interface DeckSeed {
  source: string;
  summary: string;
  domains: DomainSeed[];
  cards: CardSeed[];
}

const EXPECTED_DOMAINS = [
  "distributed-systems",
  "web-engineering",
  "mental-models",
] as const;

const VALID_DIAGRAM_TYPES = new Set(["none", "ascii", "svg"]);
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const deckPath = path.resolve(import.meta.dirname, "../seed/initial-deck.json");
const rawJson = fs.readFileSync(deckPath, "utf8");
const deck = JSON.parse(rawJson) as DeckSeed;

function assertWellFormedSvg(svg: string, cardId: string): void {
  const trimmed = svg.trim();
  assert.ok(trimmed.startsWith("<svg"), `${cardId}: SVG must start with <svg`);
  assert.ok(trimmed.endsWith("</svg>"), `${cardId}: SVG must end with </svg>`);
  assert.match(trimmed, /\bviewBox="[^"]+"/, `${cardId}: SVG must define viewBox`);
  assert.match(trimmed, /currentColor/, `${cardId}: SVG should use currentColor for theme compatibility`);
  assert.doesNotMatch(trimmed, /<script\b/i, `${cardId}: SVG must not contain <script>`);
  assert.doesNotMatch(trimmed, /\bon[a-z]+\s*=/i, `${cardId}: SVG must not contain inline event handlers`);
  assert.doesNotMatch(trimmed, /\bid\s*=/i, `${cardId}: SVG should avoid id attributes to prevent DOM collisions`);

  // Verify balanced opening/closing tags and valid attribute quoting.
  const tagRegex = /<\/?([a-zA-Z][a-zA-Z0-9:-]*)(\s[^<>]*?)?(\/?)>/g;
  const stack: string[] = [];
  let match: RegExpExecArray | null;
  let tagCount = 0;

  while ((match = tagRegex.exec(trimmed)) !== null) {
    tagCount++;
    const full = match[0];
    const tagName = match[1];
    const isClosing = full.startsWith("</");
    const isSelfClosing = match[3] === "/";

    if (isClosing) {
      const open = stack.pop();
      assert.equal(open, tagName, `${cardId}: mismatched closing tag </${tagName}> (expected </${open ?? "none"}>)`);
    } else if (!isSelfClosing) {
      stack.push(tagName);
    }
  }

  assert.ok(tagCount >= 2, `${cardId}: SVG must contain valid elements`);
  assert.equal(stack.length, 0, `${cardId}: unclosed SVG tags remaining: ${stack.join(", ")}`);
}

describe("seed/initial-deck.json", () => {
  it("contains zero emdash (U+2014) characters and zero PII/personal paths", () => {
    assert.equal(rawJson.includes("\u2014"), false, "seed/initial-deck.json must not contain U+2014 emdash");
    const hygieneMatches = findHygieneViolationsInText("seed/initial-deck.json", rawJson);
    assert.deepEqual(hygieneMatches, [], "seed/initial-deck.json must not contain PII, personal names, or private paths");
  });

  it("matches top-level upsertDeck metadata contract", () => {
    assert.equal(typeof deck.source, "string");
    assert.ok(deck.source.trim().length > 0, "source must be non-empty");
    assert.equal(typeof deck.summary, "string");
    assert.ok(deck.summary.trim().length > 0, "summary must be non-empty");
    assert.ok(Array.isArray(deck.domains), "domains must be an array");
    assert.ok(Array.isArray(deck.cards), "cards must be an array");
  });

  it("represents 3 generic public domains with complete metadata", () => {
    const slugs = deck.domains.map((d) => d.slug);
    assert.equal(slugs.length, EXPECTED_DOMAINS.length, `expected ${EXPECTED_DOMAINS.length} generic domains`);
    assert.equal(new Set(slugs).size, slugs.length, "domain slugs must be unique");

    for (const required of EXPECTED_DOMAINS) {
      assert.ok(slugs.includes(required), `missing required domain: ${required}`);
    }

    for (const domain of deck.domains) {
      assert.match(domain.slug, SLUG_RE, `invalid domain slug: ${domain.slug}`);
      assert.ok(domain.name.trim().length > 0, `${domain.slug}: name must be non-empty`);
      assert.ok(domain.description.trim().length > 0, `${domain.slug}: description must be non-empty`);
      assert.ok(domain.color.trim().length > 0, `${domain.slug}: color must be non-empty`);
      assert.ok(domain.icon.trim().length > 0, `${domain.slug}: icon must be non-empty`);
    }
  });

  it("contains 12-15 high-craft sample cards balanced across all 3 domains", () => {
    assert.ok(
      deck.cards.length >= 12 && deck.cards.length <= 15,
      `expected 12-15 public sample cards, got ${deck.cards.length}`,
    );

    const counts = new Map<string, number>();
    for (const card of deck.cards) {
      counts.set(card.domain_slug, (counts.get(card.domain_slug) ?? 0) + 1);
    }

    for (const slug of EXPECTED_DOMAINS) {
      const count = counts.get(slug) ?? 0;
      assert.ok(count >= 4, `expected >= 4 sample cards in ${slug}, got ${count}`);
    }
  });

  it("has no duplicate (domain_slug, term_slug) pairs and valid card fields", () => {
    const domainSet = new Set(deck.domains.map((d) => d.slug));
    const seen = new Set<string>();

    for (const card of deck.cards) {
      const cardId = `${card.domain_slug}/${card.term_slug}`;
      assert.ok(domainSet.has(card.domain_slug), `${cardId}: unknown domain_slug`);
      assert.match(card.term_slug, SLUG_RE, `${cardId}: invalid term_slug`);
      assert.equal(seen.has(cardId), false, `duplicate card key: ${cardId}`);
      seen.add(cardId);

      assert.ok(card.term.trim().length > 0, `${cardId}: term must be non-empty`);
      assert.ok(card.short_definition.trim().length > 0, `${cardId}: short_definition must be non-empty`);
      assert.ok(card.paraphrase_trigger.trim().length > 0, `${cardId}: paraphrase_trigger must be non-empty`);
      assert.ok(card.example.trim().length > 0, `${cardId}: example must be non-empty`);
      assert.ok(card.source_signal.trim().length > 0, `${cardId}: source_signal must be non-empty`);
      assert.ok(Array.isArray(card.tags) && card.tags.length > 0, `${cardId}: tags must be a non-empty array`);
      for (const tag of card.tags) {
        assert.equal(typeof tag, "string", `${cardId}: tag must be a string`);
        assert.ok(tag.trim().length > 0, `${cardId}: tag must be non-empty`);
      }
    }
  });

  it("validates diagrams (svg and ascii types, well-formed SVGs, compact ASCII)", () => {
    let svgCount = 0;
    let asciiCount = 0;

    for (const card of deck.cards) {
      const cardId = `${card.domain_slug}/${card.term_slug}`;
      assert.ok(VALID_DIAGRAM_TYPES.has(card.diagram_type), `${cardId}: invalid diagram_type ${card.diagram_type}`);

      if (card.diagram_type === "none") {
        assert.ok(
          card.diagram_content === null || card.diagram_content === "",
          `${cardId}: diagram_content should be null or empty when diagram_type is none`,
        );
      } else if (card.diagram_type === "ascii") {
        asciiCount++;
        assert.equal(typeof card.diagram_content, "string", `${cardId}: ascii diagram_content must be a string`);
        const content = card.diagram_content ?? "";
        assert.ok(content.trim().length > 0, `${cardId}: ascii diagram_content must be non-empty`);
        for (const line of content.split("\n")) {
          assert.ok(line.length <= 68, `${cardId}: ascii line exceeds 68 chars (${line.length})`);
        }
      } else if (card.diagram_type === "svg") {
        svgCount++;
        assert.equal(typeof card.diagram_content, "string", `${cardId}: svg diagram_content must be a string`);
        assertWellFormedSvg(card.diagram_content ?? "", cardId);
      }
    }

    assert.ok(svgCount >= 5, `expected >= 5 SVG diagrams, got ${svgCount}`);
    assert.ok(asciiCount >= 2, `expected >= 2 ASCII diagrams, got ${asciiCount}`);
  });

  it("loads cleanly into SQLite via upsertDeck", () => {
    const db = openDb(":memory:");
    try {
      const result = upsertDeck(db, deck, { recordRun: true, source: "seed/initial-deck.json" });
      assert.equal(result.domainsUpserted, deck.domains.length);
      assert.equal(result.cardsAdded, deck.cards.length);
      assert.equal(result.cardsUpdated, 0);
    } finally {
      db.close();
    }
  });
});
