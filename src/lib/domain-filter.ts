export interface DomainFilterItem {
  slug: string;
  name: string;
  color: string;
}

export interface PartitionedDomains<T extends DomainFilterItem> {
  visible: T[];
  hiddenCount: number;
  hasOverflow: boolean;
}

/**
 * Splits domain items into visible pills and collapsed overflow count while
 * guaranteeing that an active selected domain always remains visible when collapsed.
 */
export function partitionDomainsForDisplay<T extends DomainFilterItem>(
  domains: readonly T[],
  selectedSlug: string,
  maxVisible: number,
  expanded: boolean,
): PartitionedDomains<T> {
  const safeMax = Math.max(1, Math.floor(maxVisible));
  if (domains.length <= safeMax) {
    return {
      visible: [...domains],
      hiddenCount: 0,
      hasOverflow: false,
    };
  }

  if (expanded) {
    return {
      visible: [...domains],
      hiddenCount: 0,
      hasOverflow: true,
    };
  }

  const head = domains.slice(0, safeMax);
  const selectedIndex = selectedSlug
    ? domains.findIndex((domain) => domain.slug === selectedSlug)
    : -1;

  if (selectedIndex >= safeMax) {
    const selectedDomain = domains[selectedIndex];
    if (selectedDomain) {
      head[safeMax - 1] = selectedDomain;
    }
  }

  return {
    visible: head,
    hiddenCount: domains.length - head.length,
    hasOverflow: true,
  };
}
