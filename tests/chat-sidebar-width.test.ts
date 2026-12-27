import { describe, expect, it } from "bun:test";
import {
  CHAT_SIDEBAR_DEFAULT_WIDTH,
  CHAT_SIDEBAR_KEY_STEP,
  CHAT_SIDEBAR_KEY_STEP_LARGE,
  CHAT_SIDEBAR_MAX_WIDTH,
  CHAT_SIDEBAR_MIN_MAIN_WIDTH,
  CHAT_SIDEBAR_MIN_WIDTH,
  CHAT_SIDEBAR_STORAGE_KEY,
  clampChatSidebarWidth,
  parseStoredChatSidebarWidth,
  readStoredChatSidebarWidth,
  resolveChatSidebarBounds,
  stepChatSidebarWidth,
  writeStoredChatSidebarWidth,
} from "../src/lib/chat-sidebar-width.ts";

class MemoryStorage {
  private map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.has(key) ? (this.map.get(key) ?? null) : null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
}

describe("chat-sidebar-width", () => {
  it("resolves sensible desktop bounds and caps max width on narrow viewports", () => {
    expect(CHAT_SIDEBAR_MIN_WIDTH).toBe(200);
    expect(CHAT_SIDEBAR_MAX_WIDTH).toBe(460);
    expect(CHAT_SIDEBAR_DEFAULT_WIDTH).toBeGreaterThanOrEqual(CHAT_SIDEBAR_MIN_WIDTH);
    expect(CHAT_SIDEBAR_DEFAULT_WIDTH).toBeLessThanOrEqual(CHAT_SIDEBAR_MAX_WIDTH);

    // Wide desktop (1280px): full 200..460 range
    expect(resolveChatSidebarBounds(1280)).toEqual({ min: 200, max: 460 });
    expect(resolveChatSidebarBounds(undefined)).toEqual({ min: 200, max: 460 });

    // Narrow desktop (768px): keeps at least CHAT_SIDEBAR_MIN_MAIN_WIDTH for the chat thread
    expect(resolveChatSidebarBounds(768)).toEqual({
      min: 200,
      max: Math.max(200, 768 - CHAT_SIDEBAR_MIN_MAIN_WIDTH),
    });

    // Very narrow viewport: max never drops below min
    expect(resolveChatSidebarBounds(400)).toEqual({ min: 200, max: 200 });
  });

  it("clamps and rounds numeric widths safely", () => {
    expect(clampChatSidebarWidth(120, 1280)).toBe(200);
    expect(clampChatSidebarWidth(620, 1280)).toBe(460);
    expect(clampChatSidebarWidth(315.6, 1280)).toBe(316);
    expect(clampChatSidebarWidth(Number.NaN, 1280)).toBe(CHAT_SIDEBAR_DEFAULT_WIDTH);
    expect(clampChatSidebarWidth(Number.POSITIVE_INFINITY, 1280)).toBe(
      CHAT_SIDEBAR_DEFAULT_WIDTH,
    );
    expect(clampChatSidebarWidth(450, 768)).toBe(Math.max(200, 768 - CHAT_SIDEBAR_MIN_MAIN_WIDTH));
  });

  it("parses stored values and falls back cleanly on missing or corrupt storage", () => {
    expect(parseStoredChatSidebarWidth(null, 1280)).toBe(CHAT_SIDEBAR_DEFAULT_WIDTH);
    expect(parseStoredChatSidebarWidth(undefined, 1280)).toBe(CHAT_SIDEBAR_DEFAULT_WIDTH);
    expect(parseStoredChatSidebarWidth("", 1280)).toBe(CHAT_SIDEBAR_DEFAULT_WIDTH);
    expect(parseStoredChatSidebarWidth("   ", 1280)).toBe(CHAT_SIDEBAR_DEFAULT_WIDTH);
    expect(parseStoredChatSidebarWidth("not-a-number", 1280)).toBe(CHAT_SIDEBAR_DEFAULT_WIDTH);
    expect(parseStoredChatSidebarWidth("NaN", 1280)).toBe(CHAT_SIDEBAR_DEFAULT_WIDTH);
    expect(parseStoredChatSidebarWidth("Infinity", 1280)).toBe(CHAT_SIDEBAR_DEFAULT_WIDTH);
    expect(parseStoredChatSidebarWidth("-50", 1280)).toBe(CHAT_SIDEBAR_DEFAULT_WIDTH);
    expect(parseStoredChatSidebarWidth("0", 1280)).toBe(CHAT_SIDEBAR_DEFAULT_WIDTH);
    expect(parseStoredChatSidebarWidth("320px", 1280)).toBe(CHAT_SIDEBAR_DEFAULT_WIDTH);

    expect(parseStoredChatSidebarWidth("340", 1280)).toBe(340);
    expect(parseStoredChatSidebarWidth(" 340.4 ", 1280)).toBe(340);
    expect(parseStoredChatSidebarWidth("120", 1280)).toBe(200);
    expect(parseStoredChatSidebarWidth("900", 1280)).toBe(460);
  });

  it("reads and writes safely to storage, tolerating SSR null storage and throwing storage", () => {
    const storage = new MemoryStorage();

    // Unset storage falls back to default
    expect(readStoredChatSidebarWidth(storage, 1280)).toBe(CHAT_SIDEBAR_DEFAULT_WIDTH);

    // Persists clamped width and reads it back
    const saved = writeStoredChatSidebarWidth(382.2, storage, 1280);
    expect(saved).toBe(382);
    expect(storage.getItem(CHAT_SIDEBAR_STORAGE_KEY)).toBe("382");
    expect(readStoredChatSidebarWidth(storage, 1280)).toBe(382);

    // Out-of-bounds write clamps before persisting
    expect(writeStoredChatSidebarWidth(999, storage, 1280)).toBe(460);
    expect(storage.getItem(CHAT_SIDEBAR_STORAGE_KEY)).toBe("460");

    // Corrupt stored value recovers cleanly
    storage.setItem(CHAT_SIDEBAR_STORAGE_KEY, "{broken");
    expect(readStoredChatSidebarWidth(storage, 1280)).toBe(CHAT_SIDEBAR_DEFAULT_WIDTH);

    // SSR / null storage never throws
    expect(readStoredChatSidebarWidth(null, 1280)).toBe(CHAT_SIDEBAR_DEFAULT_WIDTH);
    expect(writeStoredChatSidebarWidth(310, null, 1280)).toBe(310);

    // Throwing storage (private browsing / quota exceeded) never throws
    const brokenStorage = {
      getItem(): string | null {
        throw new Error("SecurityError");
      },
      setItem(): void {
        throw new Error("QuotaExceededError");
      },
    };
    expect(readStoredChatSidebarWidth(brokenStorage, 1280)).toBe(CHAT_SIDEBAR_DEFAULT_WIDTH);
    expect(writeStoredChatSidebarWidth(310, brokenStorage, 1280)).toBe(310);
  });

  it("computes keyboard resize steps for ArrowLeft, ArrowRight, Home, End, and Shift modifier", () => {
    expect(stepChatSidebarWidth(272, "ArrowRight", false, 1280)).toBe(
      272 + CHAT_SIDEBAR_KEY_STEP,
    );
    expect(stepChatSidebarWidth(272, "ArrowLeft", false, 1280)).toBe(
      272 - CHAT_SIDEBAR_KEY_STEP,
    );
    expect(stepChatSidebarWidth(272, "ArrowRight", true, 1280)).toBe(
      272 + CHAT_SIDEBAR_KEY_STEP_LARGE,
    );
    expect(stepChatSidebarWidth(272, "ArrowLeft", true, 1280)).toBe(
      272 - CHAT_SIDEBAR_KEY_STEP_LARGE,
    );
    expect(stepChatSidebarWidth(320, "Home", false, 1280)).toBe(200);
    expect(stepChatSidebarWidth(320, "End", false, 1280)).toBe(460);
    expect(stepChatSidebarWidth(320, "Tab", false, 1280)).toBeNull();
  });
});
