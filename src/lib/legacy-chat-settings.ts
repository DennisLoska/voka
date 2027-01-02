import type { ChatSettingsState } from "@pelen/kit/ui";

const LEGACY_KEY = "voka-chat-settings";

/**
 * Reads the preferences saved before @pelen/kit 0.16 and removes them. That format stored every
 * setting, so `vadEnabled: false` says nothing about the user and is left out.
 */
export function takeLegacyChatSettings(
  openStorage: () => Pick<Storage, "getItem" | "removeItem">,
): Partial<ChatSettingsState> {
  try {
    // Reading `window.localStorage` itself throws when the browser blocks storage.
    const storage = openStorage();
    const raw = storage.getItem(LEGACY_KEY);
    if (!raw) return {};
    storage.removeItem(LEGACY_KEY);
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    const { vadEnabled: _default, ...choices } = value as Record<string, unknown>;
    return choices as Partial<ChatSettingsState>;
  } catch {
    return {};
  }
}
