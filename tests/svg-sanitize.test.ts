import { describe, expect, test } from "bun:test";
import deck from "../seed/initial-deck.json";
import { safeImageUrl, sanitizeSvg, sanitizeSvgFallback } from "../src/lib/svg-sanitize.ts";

describe("SVG & image diagram sanitization", () => {
  test("strips script tags, event handlers, foreignObject, title/desc CDATA mXSS, slash attrs, and external urls", () => {
    const malicious = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" onload="alert(1)" width="900" height="500">
      <title><![CDATA[><img src=x onerror=alert(1)>]]></title>
      <?pi ><img src=x onerror=alert(2)?>
      <script>alert("xss")</script >
      <foreignObject width="100" height="100"><body><img src="x" onerror="alert(3)"/></body></foreignObject>
      <rect/onload="alert(4)" x="0" y="0" width="50" height="50" onclick="steal()" fill="url(https://evil.example/a#x)" style="background:url(https://evil.example)"/>
      <rect x="4" y="4" width="20" height="20" fill="url(#safe-grad)" stroke="currentColor"/>
      <a href="javascript:alert(5)"><text x="10" y="20">Hi</text></a>
    </svg>`;

    const cleaned = sanitizeSvgFallback(malicious);
    expect(cleaned).not.toContain("<script");
    expect(cleaned).not.toContain("<title");
    expect(cleaned).not.toContain("CDATA");
    expect(cleaned).not.toContain("<?pi");
    expect(cleaned).not.toContain("alert(");
    expect(cleaned).not.toContain("onload");
    expect(cleaned).not.toContain("onclick");
    expect(cleaned).not.toContain("onerror");
    expect(cleaned).not.toContain("foreignObject");
    expect(cleaned).not.toContain("javascript:");
    expect(cleaned).not.toContain("evil.example");
    expect(cleaned).not.toContain("style=");
    expect(cleaned).not.toContain('width="900"');
    expect(cleaned).toContain('viewBox="0 0 100 100"');
    expect(cleaned).toContain('fill="url(#safe-grad)"');
    expect(cleaned).toContain("<rect");
  });

  test("preserves every valid SVG diagram in seed/initial-deck.json", () => {
    const svgCards = deck.cards.filter((c) => c.diagram_type === "svg");
    expect(svgCards.length).toBeGreaterThanOrEqual(6);
    for (const card of svgCards) {
      expect(typeof card.diagram_content).toBe("string");
      const cleaned = sanitizeSvg(card.diagram_content ?? "");
      expect(cleaned.startsWith("<svg")).toBe(true);
      expect(cleaned.endsWith("</svg>")).toBe(true);
      expect(cleaned).toContain("viewBox=");
    }
  });

  test("rejects non-SVG payloads", () => {
    expect(sanitizeSvg("<div>not svg</div>")).toBe("");
    expect(sanitizeSvg("")).toBe("");
  });

  test("safeImageUrl allows https, http, and relative paths, rejects protocol-relative, backslash, javascript, and data", () => {
    expect(safeImageUrl("https://example.com/diagram.png")).toBe("https://example.com/diagram.png");
    expect(safeImageUrl("/diagrams/arch.png")).toBe("/diagrams/arch.png");
    expect(safeImageUrl("//evil.example/a.png")).toBeNull();
    expect(safeImageUrl("/\\evil.example/a.png")).toBeNull();
    expect(safeImageUrl("javascript:alert(1)")).toBeNull();
    expect(safeImageUrl("data:text/html,<script>alert(1)</script>")).toBeNull();
  });
});
