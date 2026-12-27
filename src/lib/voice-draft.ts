export type VoiceTranscriptMode = "browser" | "provider" | "local";

export interface BrowserDictationAnchor {
  /** Base draft text before this browser dictation anchor began (trimmed end). */
  readonly baseDraft: string;
  /** Cumulative browser transcript prefix already accounted for in `baseDraft`. */
  readonly baseTranscriptPrefix: string;
  /** Last full draft value written by this session (detects manual edits or sends mid-dictation). */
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
 * Strips an already-committed cumulative transcript prefix only at a clean word/punctuation
 * boundary so a prefix like `"cat"` never splits `"category"`.
 */
function stripTranscriptPrefix(transcript: string, prefix: string): string | null {
  if (!prefix) return transcript;
  const lowerTranscript = transcript.toLowerCase();
  const lowerPrefix = prefix.toLowerCase();
  if (lowerTranscript === lowerPrefix) {
    return "";
  }
  if (!lowerTranscript.startsWith(lowerPrefix)) {
    return null;
  }
  const boundaryChar = transcript.charAt(prefix.length);
  if (/\s/.test(boundaryChar)) {
    return transcript.slice(prefix.length).trim();
  }
  if (/[,.;:!?)}\]-]/.test(boundaryChar)) {
    return transcript
      .slice(prefix.length)
      .replace(/^[,.;:!?)}\]-]+\s*/, "")
      .trim();
  }
  return null;
}

/**
 * Merges a voice transcript into the active composer draft.
 *
 * - For `"provider"` and `"local"` modes, each transcription is a single-shot result appended cleanly.
 * - For `"browser"` mode, Web Speech `continuous: true` emits cumulative `isFinal` text on every
 *   pause/utterance, so repeated callbacks update from the session's anchor without duplicating
 *   earlier utterances (while preserving manual user edits or mid-dictation sends).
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
        baseTranscriptPrefix: "",
        lastWrittenDraft: nextDraft,
        lastCumulativeTranscript: trimmed,
      },
    };
  }

  // No manual edits since our previous browser dictation write: replace cleanly from baseDraft,
  // stripping any transcript prefix already baked into baseDraft after an earlier re-anchor.
  if (params.currentDraft === anchor.lastWrittenDraft) {
    const suffix = stripTranscriptPrefix(trimmed, anchor.baseTranscriptPrefix) ?? trimmed;
    const nextDraft = suffix ? joinDraftText(anchor.baseDraft, suffix) : anchor.baseDraft;
    return {
      nextDraft,
      nextBrowserAnchor: {
        baseDraft: anchor.baseDraft,
        baseTranscriptPrefix: anchor.baseTranscriptPrefix,
        lastWrittenDraft: nextDraft,
        lastCumulativeTranscript: trimmed,
      },
    };
  }

  // User manually edited or cleared (sent) the textarea mid-session: re-anchor to the new
  // baseDraft and record lastCumulativeTranscript as the prefix already handled prior to the edit.
  const delta = stripTranscriptPrefix(trimmed, anchor.lastCumulativeTranscript) ?? trimmed;
  const nextDraft = delta ? joinDraftText(params.currentDraft, delta) : params.currentDraft;
  return {
    nextDraft,
    nextBrowserAnchor: {
      baseDraft: params.currentDraft.trimEnd(),
      baseTranscriptPrefix: anchor.lastCumulativeTranscript,
      lastWrittenDraft: nextDraft,
      lastCumulativeTranscript: trimmed,
    },
  };
}
