export type VoiceTranscriptMode = "browser" | "provider" | "local";

export interface BrowserDictationAnchor {
  /** Base draft text before this browser dictation session began (trimmed end). */
  readonly baseDraft: string;
  /** Last full draft value written by this session (detects manual edits mid-dictation). */
  readonly lastWrittenDraft: string;
  /** Last cumulative transcript received from the browser recognizer in this session. */
  readonly lastCumulativeTranscript: string;
}

export function joinDraftText(base: string, addition: string): string {
  const trimmedAddition = addition.trim();
  if (!trimmedAddition) return base;
  const trimmedBase = base.trimEnd();
  return trimmedBase ? `${trimmedBase} ${trimmedAddition}` : trimmedAddition;
}

/**
 * Merges a voice transcript into the active composer draft.
 *
 * - For `"provider"` and `"local"` modes, each transcription is a single-shot result appended cleanly.
 * - For `"browser"` mode, Web Speech `continuous: true` emits cumulative `isFinal` text on every
 *   pause/utterance, so repeated callbacks update from the session's anchor without duplicating
 *   earlier utterances (while preserving any manual user edits made mid-dictation).
 */
export function applyVoiceTranscriptToDraft(params: {
  currentDraft: string;
  transcript: string;
  mode: VoiceTranscriptMode;
  browserAnchor: BrowserDictationAnchor | null;
}): { nextDraft: string; nextBrowserAnchor: BrowserDictationAnchor | null } {
  const trimmed = params.transcript.trim();
  if (!trimmed) {
    return { nextDraft: params.currentDraft, nextBrowserAnchor: params.browserAnchor };
  }

  if (params.mode !== "browser") {
    return {
      nextDraft: joinDraftText(params.currentDraft, trimmed),
      nextBrowserAnchor: null,
    };
  }

  const anchor = params.browserAnchor;
  if (!anchor) {
    const nextDraft = joinDraftText(params.currentDraft, trimmed);
    return {
      nextDraft,
      nextBrowserAnchor: {
        baseDraft: params.currentDraft.trimEnd(),
        lastWrittenDraft: nextDraft,
        lastCumulativeTranscript: trimmed,
      },
    };
  }

  // No manual edits since our previous browser dictation write: replace cleanly from baseDraft.
  if (params.currentDraft === anchor.lastWrittenDraft) {
    const nextDraft = joinDraftText(anchor.baseDraft, trimmed);
    return {
      nextDraft,
      nextBrowserAnchor: {
        baseDraft: anchor.baseDraft,
        lastWrittenDraft: nextDraft,
        lastCumulativeTranscript: trimmed,
      },
    };
  }

  // User manually edited the textarea mid-session: append only the new delta beyond prior text.
  let delta = trimmed;
  if (anchor.lastCumulativeTranscript && trimmed.startsWith(anchor.lastCumulativeTranscript)) {
    delta = trimmed.slice(anchor.lastCumulativeTranscript.length).trim();
  }
  const nextDraft = delta ? joinDraftText(params.currentDraft, delta) : params.currentDraft;
  return {
    nextDraft,
    nextBrowserAnchor: {
      baseDraft: params.currentDraft.trimEnd(),
      lastWrittenDraft: nextDraft,
      lastCumulativeTranscript: trimmed,
    },
  };
}
