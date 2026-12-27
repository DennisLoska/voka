import type { Component, JSX } from "solid-js";
import type { IconProps, NavItem } from "@pelen/kit/ui";

export type VokaPrimaryPath = "/" | "/glossary" | "/chat" | "/stats" | "/settings";

export interface VokaNavDestination {
  id: string;
  href: VokaPrimaryPath;
  label: string;
  match: "exact";
}

/**
 * Primary Voka navigation destinations in display order (5 items, Chat centered at index 2).
 */
export const VOKA_NAV_DESTINATIONS: readonly VokaNavDestination[] = [
  { id: "review", href: "/", label: "Review", match: "exact" },
  { id: "glossary", href: "/glossary", label: "Glossary", match: "exact" },
  { id: "chat", href: "/chat", label: "Chat", match: "exact" },
  { id: "stats", href: "/stats", label: "Stats", match: "exact" },
  { id: "settings", href: "/settings", label: "Settings", match: "exact" },
];

export interface BuildAppNavItemsOptions {
  icons?: Partial<Record<VokaPrimaryPath, Component<IconProps>>>;
  renderDueBadge?: () => JSX.Element;
}

/**
 * Builds stable NavItem entries for @pelen/kit/ui AppShell (TopNav + MobileBottomNav).
 * Review's badge uses a getter so SolidJS tracks dueNow() reactively without remounting nav links.
 */
export function buildAppNavItems(options: BuildAppNavItemsOptions = {}): NavItem[] {
  return VOKA_NAV_DESTINATIONS.map((dest) => {
    const icon = options.icons?.[dest.href];
    if (dest.href === "/" && options.renderDueBadge) {
      const renderDueBadge = options.renderDueBadge;
      return {
        id: dest.id,
        href: dest.href,
        label: dest.label,
        match: dest.match,
        ...(icon ? { icon } : {}),
        get badge() {
          return renderDueBadge();
        },
      };
    }
    return {
      id: dest.id,
      href: dest.href,
      label: dest.label,
      match: dest.match,
      ...(icon ? { icon } : {}),
    };
  });
}

/**
 * Maps sub-routes to the primary nav path that should stay highlighted in AppShell.
 * /graph maps to /glossary so the 5-item nav stays balanced with Chat centered.
 */
export function resolveShellNavPath(path: string): string {
  if (path === "/graph") return "/glossary";
  return path;
}

export function titleForPath(path: string): string {
  switch (path) {
    case "/":
      return "Review - Voka";
    case "/glossary":
      return "Glossary - Voka";
    case "/graph":
      return "Concept Graph - Voka";
    case "/chat":
      return "Chat - Voka";
    case "/stats":
      return "Stats - Voka";
    case "/settings":
      return "Settings - Voka";
    default:
      return "Not Found - Voka";
  }
}
