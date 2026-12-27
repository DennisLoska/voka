import { describe, expect, it } from "bun:test";
import {
  buildAppNavItems,
  resolveShellNavPath,
  titleForPath,
  VOKA_NAV_DESTINATIONS,
} from "../src/lib/navigation.ts";

describe("Voka AppShell navigation config", () => {
  it("defines the 5 primary destinations in exact order with Chat centered", () => {
    expect(VOKA_NAV_DESTINATIONS.map((item) => item.href)).toEqual([
      "/",
      "/glossary",
      "/chat",
      "/stats",
      "/settings",
    ]);
    expect(VOKA_NAV_DESTINATIONS.map((item) => item.label)).toEqual([
      "Review",
      "Glossary",
      "Chat",
      "Stats",
      "Settings",
    ]);
    expect(VOKA_NAV_DESTINATIONS[2]?.href).toBe("/chat");
    expect(VOKA_NAV_DESTINATIONS[2]?.label).toBe("Chat");
  });

  it("maps /graph to /glossary for AppShell active highlighting", () => {
    expect(resolveShellNavPath("/graph")).toBe("/glossary");
    expect(resolveShellNavPath("/")).toBe("/");
    expect(resolveShellNavPath("/glossary")).toBe("/glossary");
    expect(resolveShellNavPath("/glossary/extra")).toBe("/glossary/extra");
    expect(resolveShellNavPath("/chat")).toBe("/chat");
    expect(resolveShellNavPath("/stats")).toBe("/stats");
    expect(resolveShellNavPath("/settings")).toBe("/settings");
    expect(resolveShellNavPath("/missing")).toBe("/missing");
  });

  // Note: @pelen/kit/ui initializes browser-only @kobalte/core on import, so live
  // TopNav/MobileBottomNav active highlighting is exercised in Playwright (verify:visual).
  it("uses exact matching on every primary destination so subpaths and unknown routes do not false-match", () => {
    const items = buildAppNavItems({
      renderDueBadge: () => undefined,
    });

    for (const item of items) {
      expect(item.match).toBe("exact");
    }

    const activeLabelsFor = (path: string) => {
      const resolved = resolveShellNavPath(path);
      return items.filter((item) => item.href === resolved).map((item) => item.label);
    };

    expect(activeLabelsFor("/")).toEqual(["Review"]);
    expect(activeLabelsFor("/glossary")).toEqual(["Glossary"]);
    expect(activeLabelsFor("/graph")).toEqual(["Glossary"]);
    expect(activeLabelsFor("/glossary/extra")).toEqual([]);
    expect(activeLabelsFor("/chat")).toEqual(["Chat"]);
    expect(activeLabelsFor("/stats")).toEqual(["Stats"]);
    expect(activeLabelsFor("/settings")).toEqual(["Settings"]);
    expect(activeLabelsFor("/unknown")).toEqual([]);
  });

  it("evaluates the Review due-now badge lazily without recreating nav items", () => {
    let dueCount = 0;
    const items = buildAppNavItems({
      renderDueBadge: () => (dueCount > 0 ? `${dueCount}` : undefined),
    });

    const reviewItem = items[0];
    expect(reviewItem?.href).toBe("/");
    expect(reviewItem?.badge).toBeUndefined();

    dueCount = 12;
    expect(reviewItem?.badge).toBe("12");

    dueCount = 0;
    expect(reviewItem?.badge).toBeUndefined();

    // Non-review items never carry a due badge.
    for (const other of items.slice(1)) {
      expect(other.badge).toBeUndefined();
    }
  });

  it("formats document titles for all known routes and unknown fallback", () => {
    expect(titleForPath("/")).toBe("Review - Voka");
    expect(titleForPath("/glossary")).toBe("Glossary - Voka");
    expect(titleForPath("/graph")).toBe("Concept Graph - Voka");
    expect(titleForPath("/chat")).toBe("Chat - Voka");
    expect(titleForPath("/stats")).toBe("Stats - Voka");
    expect(titleForPath("/settings")).toBe("Settings - Voka");
    expect(titleForPath("/unknown")).toBe("Not Found - Voka");
  });
});
