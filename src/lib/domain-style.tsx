import type { Component } from "solid-js";
import {
  createIcon,
  IconAudio,
  IconBot,
  IconCode,
  IconCpu,
  IconDatabase,
  IconFile,
  IconGitBranch,
  IconGpu,
  IconImage,
  IconMonitor,
  IconServer,
  IconShield,
  IconSliders,
  IconSparkles,
  IconTerminal,
  IconVideo,
  IconVolume,
  IconWrench,
  type IconProps,
} from "@pelen/kit/ui";
import type { CardState } from "./api.ts";

// Custom geometric icons genuinely absent from @pelen/kit/ui's 68-icon ICON_CATALOG.
export const IconLayers = createIcon("IconLayers", () => (
  <>
    <path d="M12 3 2 8l10 5 10-5-10-5Z" />
    <path d="m2 13 10 5 10-5" />
    <path d="m2 18 10 5 10-5" />
  </>
));

export const IconBookOpen = createIcon("IconBookOpen", () => (
  <>
    <path d="M2 5.5A2.5 2.5 0 0 1 4.5 3H11v17H4.5A2.5 2.5 0 0 0 2 22.5V5.5Z" />
    <path d="M22 5.5A2.5 2.5 0 0 0 19.5 3H13v17h6.5a2.5 2.5 0 0 1 2.5 2.5V5.5Z" />
  </>
));

export const IconBarChart = createIcon("IconBarChart", () => (
  <>
    <path d="M4 20V10" />
    <path d="M10 20V4" />
    <path d="M16 20v-7" />
    <path d="M22 20v-4" />
  </>
));

export const IconFlip = createIcon("IconFlip", () => (
  <>
    <path d="M7 16V4m0 0L3 8m4-4 4 4" />
    <path d="M17 8v12m0 0 4-4m-4 4-4-4" />
  </>
));

export const IconFlame = createIcon("IconFlame", () => (
  <path d="M12 3c.5 3.2-2 5-2 7.5a3.5 3.5 0 0 0 7 0c0-1.6-.7-3-1.5-4.1 2.7 1.2 4.5 4 4.5 7.1A8 8 0 1 1 4 13.5C4 9.5 7.2 6.5 12 3Z" />
));

export const IconLayout = createIcon("IconLayout", () => (
  <>
    <rect x="3" y="3" width="18" height="18" rx="2" />
    <path d="M3 9h18" />
    <path d="M9 21V9" />
  </>
));

export const IconBlocks = createIcon("IconBlocks", () => (
  <>
    <rect x="3" y="13" width="8" height="8" rx="1.5" />
    <rect x="13" y="13" width="8" height="8" rx="1.5" />
    <rect x="8" y="3" width="8" height="8" rx="1.5" />
  </>
));

export const IconScroll = createIcon("IconScroll", () => (
  <>
    <path d="M8 21h10a2 2 0 0 0 2-2v-1H8v1a2 2 0 1 1-4 0V5a2 2 0 1 1 4 0v13" />
    <path d="M8 5h10a2 2 0 0 1 2 2v11" />
    <path d="M11 9h6" />
    <path d="M11 13h4" />
  </>
));

export const IconPencil = createIcon("IconPencil", () => (
  <>
    <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4 12.5-12.5Z" />
  </>
));

export const IconNetwork = createIcon("IconNetwork", () => (
  <>
    <circle cx="6" cy="6" r="2.5" />
    <circle cx="18" cy="7" r="2.5" />
    <circle cx="12" cy="18" r="2.5" />
    <path d="M8.2 7.2 15.6 7.1" />
    <path d="M7.3 8.2 10.7 15.7" />
    <path d="M16.6 9.1 13.4 15.8" />
  </>
));

export const IconRotateCcw = createIcon("IconRotateCcw", () => (
  <>
    <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
    <path d="M3 3v5h5" />
  </>
));

export const IconMinimize = createIcon("IconMinimize", () => (
  <>
    <polyline points="19.5 10 14 10 14 4.5" />
    <line x1="20" y1="4" x2="14" y2="10" />
    <polyline points="4.5 14 10 14 10 19.5" />
    <line x1="4" y1="20" x2="10" y2="14" />
  </>
));

const DOMAIN_ICON_MAP: Record<string, Component<IconProps>> = {
  // Built-in @pelen/kit/ui icons (ICON_CATALOG)
  server: IconServer,
  cpu: IconCpu,
  gpu: IconGpu,
  database: IconDatabase,
  code: IconCode,
  terminal: IconTerminal,
  wrench: IconWrench,
  shield: IconShield,
  bot: IconBot,
  music: IconAudio,
  audio: IconAudio,
  volume: IconVolume,
  film: IconVideo,
  video: IconVideo,
  image: IconImage,
  monitor: IconMonitor,
  sliders: IconSliders,
  file: IconFile,
  "git-branch": IconGitBranch,
  sparkles: IconSparkles,
  // Custom domain icons not present in ICON_CATALOG
  layout: IconLayout,
  blocks: IconBlocks,
  "book-open": IconBookOpen,
  scroll: IconScroll,
};

export function getDomainIcon(iconName: string): Component<IconProps> {
  return DOMAIN_ICON_MAP[iconName] ?? IconSparkles;
}

/**
 * Maps a domain's color key to a Pelen semantic chart token (`--chart-0`..`--chart-7`).
 */
const DOMAIN_CHART_TOKEN_MAP: Record<string, string> = {
  blue: "var(--chart-0)",
  violet: "var(--chart-1)",
  emerald: "var(--chart-2)",
  cyan: "var(--chart-3)",
  amber: "var(--chart-4)",
  rose: "var(--chart-5)",
  orange: "var(--chart-6)",
  teal: "var(--chart-7)",
};

export function getDomainAccentColor(color: string): string {
  return DOMAIN_CHART_TOKEN_MAP[color] ?? "var(--primary)";
}

export function stateBadgeVariant(
  state: CardState,
): "info" | "warning" | "success" | "destructive" | "secondary" {
  switch (state) {
    case "new":
      return "info";
    case "learning":
      return "warning";
    case "relearning":
      return "destructive";
    case "review":
      return "success";
    default:
      return "secondary";
  }
}

export function stateLabel(state: CardState): string {
  switch (state) {
    case "new":
      return "New";
    case "learning":
      return "Learning";
    case "relearning":
      return "Relearning";
    case "review":
      return "Review";
  }
}

export function formatShortDate(iso: string | null): string {
  if (!iso) return "Never";
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  return parsed.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: parsed.getFullYear() !== new Date().getFullYear() ? "numeric" : undefined,
  });
}

export function formatRelativeDue(dueIso: string, state: CardState): string {
  if (state === "new") return "New";
  const dueMs = new Date(dueIso).getTime();
  if (Number.isNaN(dueMs)) return "Scheduled";
  const diffMs = dueMs - Date.now();
  if (diffMs <= 0) return "Due now";
  const minutes = Math.round(diffMs / 60_000);
  if (minutes < 60) return `In ${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `In ${hours}h`;
  const days = Math.round(hours / 24);
  if (days < 30) return `In ${days}d`;
  const months = Math.round((days / 30) * 10) / 10;
  return `In ${months}mo`;
}

export function shortenDomainName(name: string): string {
  const shortMap: Record<string, string> = {
    "System Design & Distributed Systems": "System Design",
    "AI, ML & Agent Engineering": "AI & Agents",
    "UI/UX, CSS & Design Systems": "UI/UX Craft",
    "Software Architecture & DDD": "Architecture",
    "Philosophy, Theology & Psychology": "Philosophy",
    "Cinematography, Media & Visual Craft": "Cinematography",
    "Medieval History, Alchemy & Classical Rhetoric": "History & Rhetoric",
  };
  return shortMap[name] ?? name;
}
