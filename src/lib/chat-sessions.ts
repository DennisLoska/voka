import { chatEndpoints, type ChatSessionSummary, type UiMessage } from "@pelen/kit/chat";
import { ApiError } from "./api.ts";

export interface LoadedChatSession {
  id: string;
  messages: UiMessage[];
}

async function requestSessionJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }

  if (!response.ok) {
    let message = `Request failed with status ${response.status}`;
    if (payload && typeof payload === "object" && "error" in payload) {
      const errField = (payload as { error: unknown }).error;
      if (typeof errField === "string") {
        message = errField;
      } else if (
        errField &&
        typeof errField === "object" &&
        "message" in errField &&
        typeof (errField as { message: unknown }).message === "string"
      ) {
        message = (errField as { message: string }).message;
      }
    }
    throw new ApiError(message, response.status);
  }

  return payload as T;
}

export async function listChatSessions(
  apiBase = "/api",
  signal?: AbortSignal,
): Promise<ChatSessionSummary[]> {
  const { sessions } = chatEndpoints(apiBase);
  const data = await requestSessionJson<{ sessions: ChatSessionSummary[] }>(sessions, {
    signal,
  });
  return Array.isArray(data.sessions) ? data.sessions : [];
}

export async function getChatSession(
  id: string,
  apiBase = "/api",
  signal?: AbortSignal,
): Promise<LoadedChatSession> {
  const { sessions } = chatEndpoints(apiBase);
  return requestSessionJson<LoadedChatSession>(`${sessions}/${encodeURIComponent(id)}`, {
    signal,
  });
}

export async function renameChatSession(
  id: string,
  title: string,
  apiBase = "/api",
): Promise<void> {
  const { sessions } = chatEndpoints(apiBase);
  await requestSessionJson<{ renamed: true }>(`${sessions}/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title }),
  });
}

export async function deleteChatSession(id: string, apiBase = "/api"): Promise<void> {
  const { sessions } = chatEndpoints(apiBase);
  await requestSessionJson<{ deleted: true }>(`${sessions}/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}
