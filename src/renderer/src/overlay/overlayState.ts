/** Pure state machine for the push-to-talk overlay pill, free of React/DOM/IPC so it is unit-testable (overlayState.test.ts). */
import { diffWords, type DiffToken } from '../lib/wordDiff'

export type OverlayPhase = 'idle' | 'recording' | 'cleaning' | 'revealing' | 'done' | 'error'

export interface OverlayState {
  phase: OverlayPhase
  /**
   * While recording: the microphone is delivering audio, so speech is being captured. False from key-down until the first
   * chunk, which is when the ready tone plays (see useOverlayPushToTalk); the pill shows red only once this is true.
   */
  live: boolean
  liveText: string
  finalText: string
  /** Word-diff of raw -> cleaned text, populated once cleanup finishes; rendered only during 'revealing'. */
  diffTokens: DiffToken[]
  copied: boolean
  pasted: boolean
  pasteMessage: string | null
  /** True when `finalText` is the raw transcript because cleanup failed - the badge says so instead of claiming a cleaned result. */
  cleanupFailed: boolean
  /** True when `finalText` is what a failed final pass left behind - most of the dictation, not all of it. The badge says so instead of a plain "Pasted". */
  incomplete: boolean
  /** Set (with phase 'error') when the dictation attempt failed - see useOverlayPushToTalk. */
  errorMessage: string | null
}

export const initialOverlayState: OverlayState = {
  phase: 'idle',
  live: false,
  liveText: '',
  finalText: '',
  diffTokens: [],
  copied: false,
  pasted: false,
  pasteMessage: null,
  cleanupFailed: false,
  incomplete: false,
  errorMessage: null
}

export type OverlayAction =
  | { type: 'start' }
  /** The first audio of this hold arrived: the microphone is capturing. */
  | { type: 'live' }
  | { type: 'partial'; text: string }
  | { type: 'stop' }
  | { type: 'cancel' }
  /** Cleanup finished - `raw` is the pre-cleanup transcript, used to compute the brief diff-reveal. `incomplete`: the final pass failed and `raw` is its fallback. */
  | { type: 'cleaned'; raw: string; text: string; incomplete?: boolean }
  /** Cleanup failed after transcription succeeded - show `raw` as it is, with no diff-reveal to play. `incomplete` as for 'cleaned'. */
  | { type: 'cleanup-failed'; raw: string; incomplete?: boolean }
  /** The diff-reveal window has elapsed - settle to the plain final text. */
  | { type: 'settle' }
  | { type: 'paste-status'; copied: boolean; pasted: boolean; message: string | null }
  /** The dictation attempt failed (mic capture, transcription, or cleanup). Message shown until reset. */
  | { type: 'failed'; message: string }
  | { type: 'reset' }

/** Transitions invalid for the current phase are no-ops, so a late partial or duplicate cancel can't wedge the pill. */
export function overlayReducer(state: OverlayState, action: OverlayAction): OverlayState {
  switch (action.type) {
    case 'start':
      return { ...initialOverlayState, phase: 'recording' }

    case 'live':
      return state.phase === 'recording' && !state.live ? { ...state, live: true } : state

    case 'partial':
      return state.phase === 'recording' ? { ...state, liveText: action.text } : state

    case 'stop':
      return state.phase === 'recording' ? { ...state, phase: 'cleaning' } : state

    case 'cleaned':
      return state.phase === 'cleaning'
        ? {
            ...state,
            phase: 'revealing',
            finalText: action.text,
            diffTokens: diffWords(action.raw, action.text),
            incomplete: action.incomplete === true
          }
        : state

    case 'cleanup-failed':
      return state.phase === 'cleaning'
        ? {
            ...state,
            phase: 'done',
            finalText: action.raw,
            cleanupFailed: true,
            incomplete: action.incomplete === true
          }
        : state

    case 'settle':
      return state.phase === 'revealing' ? { ...state, phase: 'done' } : state

    case 'paste-status':
      // Paste fires on cleanup completion, so its result can land while still 'revealing'. Never while recording or
      // cleaning: that is a newer hold's pill.
      return state.phase === 'done' || state.phase === 'revealing'
        ? {
            ...state,
            copied: action.copied,
            pasted: action.pasted,
            pasteMessage: action.message
          }
        : state

    case 'failed':
      // Any active phase: a transcription/cleanup rejection is as much a failed dictation as a dead mic.
      return state.phase === 'idle'
        ? state
        : { ...initialOverlayState, phase: 'error', errorMessage: action.message }

    case 'cancel':
      return state.phase === 'idle' ? state : { ...initialOverlayState }

    case 'reset':
      return state.phase === 'idle' ? state : { ...initialOverlayState }

    default:
      return state
  }
}

export interface PasteBadgeInput {
  copied: boolean
  pasted: boolean
  pasteMessage: string | null
  cleanupFailed: boolean
  incomplete: boolean
}

/**
 * What the badge under the final text says, and whether it is an error. Pure so the wording is testable.
 * Names raw-transcript and partial results (and drops the tick when incomplete) so "Pasted" never reads as cleaned or complete.
 */
export function pasteBadge({
  copied,
  pasted,
  pasteMessage,
  cleanupFailed,
  incomplete
}: PasteBadgeInput): {
  text: string
  isError: boolean
} {
  const tick = incomplete ? '' : ' ✓'
  const note = incomplete ? ' (incomplete)' : ''
  if (pasted) {
    return {
      text: cleanupFailed ? `Pasted without cleanup${note}` : `Pasted${tick}${note}`,
      isError: false
    }
  }
  if (pasteMessage?.startsWith('Paste failed')) {
    return { text: `${pasteMessage}${note}`, isError: true }
  }
  if (cleanupFailed && copied) return { text: `Copied without cleanup${note}`, isError: false }
  const text = pasteMessage ?? (copied ? `Copied${tick}` : '')
  return { text: text ? `${text}${note}` : '', isError: false }
}
