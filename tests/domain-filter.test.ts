import { describe, expect, it } from "bun:test";
import { partitionDomainsForDisplay, type DomainFilterItem } from "../src/lib/domain-filter.ts";

function makeDomains(count: number): DomainFilterItem[] {
  return Array.from({ length: count }, (_, idx) => ({
    slug: `domain-${idx + 1}`,
    name: `Domain ${idx + 1}`,
    color: "blue",
  }));
}

describe("partitionDomainsForDisplay", () => {
  it("returns all domains without overflow when count is within maxVisible", () => {
    const domains = makeDomains(3);
    const result = partitionDomainsForDisplay(domains, "", 6, false);

    expect(result.visible.map((d) => d.slug)).toEqual(["domain-1", "domain-2", "domain-3"]);
    expect(result.hiddenCount).toBe(0);
    expect(result.hasOverflow).toBe(false);
  });

  it("collapses excess domains and reports hiddenCount when not expanded", () => {
    const domains = makeDomains(10);
    const result = partitionDomainsForDisplay(domains, "", 6, false);

    expect(result.visible.map((d) => d.slug)).toEqual([
      "domain-1",
      "domain-2",
      "domain-3",
      "domain-4",
      "domain-5",
      "domain-6",
    ]);
    expect(result.hiddenCount).toBe(4);
    expect(result.hasOverflow).toBe(true);
  });

  it("keeps a selected domain from the overflow slice visible while collapsed", () => {
    const domains = makeDomains(10);
    const result = partitionDomainsForDisplay(domains, "domain-9", 6, false);

    expect(result.visible.map((d) => d.slug)).toEqual([
      "domain-1",
      "domain-2",
      "domain-3",
      "domain-4",
      "domain-5",
      "domain-9",
    ]);
    expect(result.hiddenCount).toBe(4);
    expect(result.hasOverflow).toBe(true);
  });

  it("returns all domains and marks hasOverflow=true when expanded", () => {
    const domains = makeDomains(10);
    const result = partitionDomainsForDisplay(domains, "domain-9", 6, true);

    expect(result.visible).toHaveLength(10);
    expect(result.hiddenCount).toBe(0);
    expect(result.hasOverflow).toBe(true);
  });

  it("clamps maxVisible to at least 1", () => {
    const domains = makeDomains(4);
    const result = partitionDomainsForDisplay(domains, "domain-3", 0, false);

    expect(result.visible.map((d) => d.slug)).toEqual(["domain-3"]);
    expect(result.hiddenCount).toBe(3);
    expect(result.hasOverflow).toBe(true);
  });
});
