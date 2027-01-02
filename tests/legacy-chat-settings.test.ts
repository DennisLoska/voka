import { describe, expect, test } from "bun:test";
import { takeLegacyChatSettings } from "../src/lib/legacy-chat-settings.ts";

function storageWith(value: string | null) {
  let stored = value;
  return {
    getItem: () => stored,
    removeItem: () => {
      stored = null;
    },
  };
}

describe("takeLegacyChatSettings", () => {
  test("keeps saved choices once and drops the old VAD default", () => {
    const storage = storageWith(
      JSON.stringify({ sttEnabled: false, vadShortcut: "Alt+M", vadEnabled: false }),
    );
    expect(takeLegacyChatSettings(() => storage)).toEqual({ sttEnabled: false, vadShortcut: "Alt+M" });
    expect(takeLegacyChatSettings(() => storage)).toEqual({});
  });

  test("ignores blocked, missing or damaged storage", () => {
    expect(
      takeLegacyChatSettings(() => {
        throw new Error("SecurityError");
      }),
    ).toEqual({});
    expect(takeLegacyChatSettings(() => storageWith(null))).toEqual({});
    expect(takeLegacyChatSettings(() => storageWith("{bad"))).toEqual({});
    expect(takeLegacyChatSettings(() => storageWith("[1]"))).toEqual({});
  });
});
