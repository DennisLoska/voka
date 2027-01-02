import { createChatSettings, type ChatSettingsController } from "@pelen/kit/ui";
import { takeLegacyChatSettings } from "./legacy-chat-settings.ts";

/** Chat preferences with speech input and hands-free detection on by default. */
export function createVokaChatSettings(): ChatSettingsController {
  const settings = createChatSettings({
    storageKey: "voka-chat-preferences",
    defaults: { vadEnabled: true },
  });
  if (typeof window !== "undefined") {
    settings.update(takeLegacyChatSettings(() => window.localStorage));
  }
  return settings;
}
