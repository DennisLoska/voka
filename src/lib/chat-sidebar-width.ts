export const CHAT_SIDEBAR_STORAGE_KEY = "voka-chat-sidebar-width";
export const CHAT_SIDEBAR_DEFAULT_WIDTH = 272;
export const CHAT_SIDEBAR_MIN_WIDTH = 200;
export const CHAT_SIDEBAR_MAX_WIDTH = 460;
export const CHAT_SIDEBAR_MIN_MAIN_WIDTH = 360;
export const CHAT_SIDEBAR_KEY_STEP = 16;
export const CHAT_SIDEBAR_KEY_STEP_LARGE = 48;

export interface ChatSidebarBounds {
  min: number;
  max: number;
}

export function resolveChatSidebarBounds(viewportWidth?: number): ChatSidebarBounds {
  const min = CHAT_SIDEBAR_MIN_WIDTH;
  if (typeof viewportWidth === "number" && Number.isFinite(viewportWidth) && viewportWidth > 0) {
    const viewportCap = Math.floor(viewportWidth - CHAT_SIDEBAR_MIN_MAIN_WIDTH);
    return {
      min,
      max: Math.max(min, Math.min(CHAT_SIDEBAR_MAX_WIDTH, viewportCap)),
    };
  }
  return {
    min,
    max: CHAT_SIDEBAR_MAX_WIDTH,
  };
}

export function clampChatSidebarWidth(value: number, viewportWidth?: number): number {
  const { min, max } = resolveChatSidebarBounds(viewportWidth);
  if (!Number.isFinite(value)) {
    return Math.min(max, Math.max(min, CHAT_SIDEBAR_DEFAULT_WIDTH));
  }
  return Math.min(max, Math.max(min, Math.round(value)));
}

export function parseStoredChatSidebarWidth(
  raw: string | null | undefined,
  viewportWidth?: number,
): number {
  if (typeof raw !== "string") {
    return clampChatSidebarWidth(CHAT_SIDEBAR_DEFAULT_WIDTH, viewportWidth);
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return clampChatSidebarWidth(CHAT_SIDEBAR_DEFAULT_WIDTH, viewportWidth);
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return clampChatSidebarWidth(CHAT_SIDEBAR_DEFAULT_WIDTH, viewportWidth);
  }
  return clampChatSidebarWidth(parsed, viewportWidth);
}

function defaultStorage(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function readStoredChatSidebarWidth(
  storage: Pick<Storage, "getItem"> | null | undefined = defaultStorage(),
  viewportWidth?: number,
): number {
  if (!storage) {
    return clampChatSidebarWidth(CHAT_SIDEBAR_DEFAULT_WIDTH, viewportWidth);
  }
  try {
    return parseStoredChatSidebarWidth(storage.getItem(CHAT_SIDEBAR_STORAGE_KEY), viewportWidth);
  } catch {
    return clampChatSidebarWidth(CHAT_SIDEBAR_DEFAULT_WIDTH, viewportWidth);
  }
}

export function writeStoredChatSidebarWidth(
  width: number,
  storage: Pick<Storage, "setItem"> | null | undefined = defaultStorage(),
  viewportWidth?: number,
): number {
  const clamped = clampChatSidebarWidth(width, viewportWidth);
  if (storage) {
    try {
      storage.setItem(CHAT_SIDEBAR_STORAGE_KEY, String(clamped));
    } catch {
      // Ignore storage quota or private mode restrictions.
    }
  }
  return clamped;
}

export function stepChatSidebarWidth(
  currentWidth: number,
  key: string,
  shiftKey: boolean,
  viewportWidth?: number,
): number | null {
  const bounds = resolveChatSidebarBounds(viewportWidth);
  const step = shiftKey ? CHAT_SIDEBAR_KEY_STEP_LARGE : CHAT_SIDEBAR_KEY_STEP;
  switch (key) {
    case "ArrowRight":
      return clampChatSidebarWidth(currentWidth + step, viewportWidth);
    case "ArrowLeft":
      return clampChatSidebarWidth(currentWidth - step, viewportWidth);
    case "Home":
      return bounds.min;
    case "End":
      return bounds.max;
    default:
      return null;
  }
}
