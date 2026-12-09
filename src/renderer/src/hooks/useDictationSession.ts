import { useCallback, useEffect, useRef, useState } from 'react'
import type { AudioChunkPayload, TransformMode } from '@shared/backend'
import type { DictationDisplayMode, DictationEntry, NewDictationEntry } from '@shared/types'
import { useSettings } from '../context/SettingsContext'
import { useAudioCapture } from './useAudioCapture'
import { computeStats, type SessionStats } from '../lib/format'
import { copyToClipboard } from '../lib/clipboard'
import { diffWords, type DiffToken } from '../lib/wordDiff'
import { errorMessage } from '../lib/errorMessage'

export type DictationPhase =
  | 'idle'
  | 'recording'
  /** Between "recording stopped" and "final transcript obtained" - the final re-transcription still streams in via liveText. */
  | 'finalizing'
  | 'cleaning'
  | 'ready'
  | 'transforming'
  /** Capturing a spoken edit instruction rather than dictation: same capture path, but the text becomes voiceEdit's `command`. */
  | 'command-recording'
  /** Applying an edit instruction to the transcript - streams like 'transforming'. */
  | 'editing'

/** How long the inline word-diff view stays up after a cleanup pass before settling to the plain cleaned text. */
const CLEANUP_REVEAL_MS = 2000
/** Shorter for voice-edit, but must outlast the DiffReveal fade-and-collapse (see DiffReveal.css) or the unmount cuts it off. */
const VOICE_EDIT_REVEAL_MS = 1500

export interface CanRevertParams {
  phase: DictationPhase
  displayText: string
  cleanedText: string
}

/**
 * True once the dictation has settled ('ready'), cleanup produced a cleaned original, and the shown text has diverged from it.
 * Named apart from HistoryScreen's `canRevertToCleaned` (saved entry, no `phase`) so the two don't shadow each other in search.
 */
export function computeCanRevert({ phase, displayText, cleanedText }: CanRevertParams): boolean {
  return phase === 'ready' && cleanedText !== '' && displayText !== cleanedText
}

export interface CanShowOriginalParams {
  rawTranscript: string
  displayText: string
}

/**
 * Whether "show original" is worth offering: a raw transcript that differs from `displayText`. Compares against `displayText`,
 * not what is on screen, so the toggle stays offered (and can be turned back off) while `showingRaw` is true.
 */
export function canShowOriginal({ rawTranscript, displayText }: CanShowOriginalParams): boolean {
  return rawTranscript !== '' && rawTranscript !== displayText
}

/**
 * Audio being captured, or the model still working on it. 'ready' doesn't count: the transcript is already saved.
 * Holds back the Settings "Restart now" button; reachable there because the global hotkey starts a dictation from any tab.
 */
export function isDictationInProgress(phase: DictationPhase): boolean {
  return phase !== 'idle' && phase !== 'ready'
}

export interface UseDictationSession {
  phase: DictationPhase
  liveText: string
  displayText: string
  cleanedText: string
  rawTranscript: string
  displayMode: DictationDisplayMode
  stats: SessionStats | null
  copyFlash: boolean
  sessionError: string | null
  /** Normalized 0-1 live mic input level - see useAudioCapture. */
  micLevel: number
  /** Growing preview text for an in-flight cleanup/transform streamed rewrite - see `phase` ('cleaning' | 'transforming'). Empty once settled. */
  streamPreview: string
  /** Non-null while the brief inline diff-reveal (raw -> cleaned, or pre- -> post-voice-edit) is showing; render this instead of `displayText` when set. */
  reveal: DiffToken[] | null
  /** The spoken edit instruction as recognized so far (live during 'command-recording'); the edit bar mirrors it so the user can correct it before applying. */
  spokenCommand: string
  /** True when displayText has diverged from cleanedText and there's a cleaned original to go back to - see computeCanRevert. */
  canRevert: boolean
  /** True while the transcript panel is showing rawTranscript in place of displayText - a pure view toggle, see toggleShowRaw. */
  showingRaw: boolean
  toggleRecording: () => void
  /** Starts/stops capturing a spoken edit instruction. No-op unless there is a transcript to edit. */
  toggleCommandRecording: () => void
  applyTransform: (mode: TransformMode) => Promise<void>
  applyVoiceEdit: (command: string) => Promise<void>
  /** Restores displayText to cleanedText. A local state restore only - never re-runs the model. No-op unless canRevert. */
  revertToCleaned: () => Promise<void>
  /** Flips `showingRaw`. Never mutates displayText, persists anything, or calls the model. */
  toggleShowRaw: () => void
  /** Copies whatever the transcript panel currently shows - rawTranscript while showingRaw, displayText otherwise. */
  copyShownText: () => Promise<boolean>
  loadFromHistory: (entry: DictationEntry) => void
  startNew: () => void
}

const emptyStats = (): SessionStats => ({ wordCount: 0, durationMs: 0, wpm: 0 })

export function useDictationSession(): UseDictationSession {
  const { settings } = useSettings()

  const [phase, setPhase] = useState<DictationPhase>('idle')
  const [liveText, setLiveText] = useState('')
  const [rawTranscript, setRawTranscript] = useState('')
  const [cleanedText, setCleanedText] = useState('')
  const [displayText, setDisplayText] = useState('')
  const [displayMode, setDisplayMode] = useState<DictationDisplayMode>('none')
  const [stats, setStats] = useState<SessionStats | null>(null)
  const [entryId, setEntryId] = useState<string | null>(null)
  const [copyFlash, setCopyFlash] = useState(false)
  const [sessionError, setSessionError] = useState<string | null>(null)
  /** The history-write failure last put in `sessionError`, so a later successful write can take back that line alone. */
  const saveErrorRef = useRef<string | null>(null)
  const [streamPreview, setStreamPreview] = useState('')
  const [reveal, setReveal] = useState<DiffToken[] | null>(null)
  const [spokenCommand, setSpokenCommand] = useState('')
  /** View-only toggle: renders rawTranscript instead of displayText when true. Never persisted - see toggleShowRaw. */
  const [showingRaw, setShowingRaw] = useState(false)

  /** The session this hook owns; cleared the moment a stop begins, which is what makes a second stop a no-op. */
  const sessionIdRef = useRef<string | null>(null)
  /** Where captured audio goes. Cleared only once capture has stopped, so the last chunk the worklet flushes on stop still reaches the session. */
  const chunkSessionIdRef = useRef<string | null>(null)
  /** Bumped by every start and stop. A start holds its value across awaits, so a Stop pressed while the mic opens cancels it instead of leaving a recording nothing can end. */
  const epochRef = useRef(0)
  const startTimeRef = useRef(0)
  const unsubscribePartialRef = useRef<() => void>(() => {})
  const revealTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  // Cleared on re-arm so a second copy inside the window gets a full beat, not the first one's remainder.
  const copyFlashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const flashCopy = useCallback(() => {
    setCopyFlash(true)
    if (copyFlashTimerRef.current) clearTimeout(copyFlashTimerRef.current)
    copyFlashTimerRef.current = setTimeout(() => {
      setCopyFlash(false)
      copyFlashTimerRef.current = null
    }, 1500)
  }, [])
  useEffect(
    () => () => {
      if (copyFlashTimerRef.current) clearTimeout(copyFlashTimerRef.current)
    },
    []
  )

  const clearRevealTimer = useCallback(() => {
    if (revealTimerRef.current) {
      clearTimeout(revealTimerRef.current)
      revealTimerRef.current = null
    }
  }, [])

  /** Shows an inline diff view for `durationMs`, replacing whatever's currently revealed (if anything). */
  const showReveal = useCallback(
    (tokens: DiffToken[], durationMs: number) => {
      clearRevealTimer()
      setReveal(tokens)
      revealTimerRef.current = setTimeout(() => {
        setReveal(null)
        revealTimerRef.current = null
      }, durationMs)
    },
    [clearRevealTimer]
  )

  useEffect(() => clearRevealTimer, [clearRevealTimer])

  /** Runs a cleanup/transform call, streaming progress into `streamPreview`; a fresh operation id keeps stale events from cross-talking. */
  const withStreamPreview = useCallback(
    async <T>(run: (operationId: string) => Promise<T>): Promise<T> => {
      const operationId = crypto.randomUUID()
      setStreamPreview('')
      const unsubscribe = window.api.dictation.onTextStreamProgress((opId, text) => {
        if (opId === operationId) setStreamPreview(text)
      })
      try {
        return await run(operationId)
      } finally {
        unsubscribe()
        setStreamPreview('')
      }
    },
    []
  )

  const handleChunk = useCallback((payload: AudioChunkPayload) => {
    if (chunkSessionIdRef.current) {
      window.api.dictation.pushAudio(chunkSessionIdRef.current, payload)
    }
  }, [])

  // Destructured so callers depend on the stable functions, not the returned object (new every render because `level` is).
  const { start: startCapture, stop: stopCapture, level: micLevel } = useAudioCapture(handleChunk)

  /** Tears down a session nobody will read. A backend that objects is logged, not dropped. */
  const discardSession = useCallback((sessionId: string) => {
    window.api.dictation.endSession(sessionId).catch((err: unknown) => {
      const reason = errorMessage(err)
      window.api.log.rendererError(`could not end a discarded dictation session: ${reason}`)
    })
  }, [])

  /**
   * Files an entry (new, or `id` to replace one) and remembers its id. A failed write is shown and logged; the line is
   * taken back by a later successful write, and only that line, not other session errors.
   */
  const saveToHistory = useCallback(async (entry: NewDictationEntry & { id?: string }) => {
    try {
      const saved = await window.api.history.save(entry)
      setEntryId(saved.id)
      setSessionError((shown) => (shown === saveErrorRef.current ? null : shown))
    } catch (err) {
      const reason = errorMessage(err)
      window.api.log.rendererError(`could not save the dictation to history: ${reason}`)
      saveErrorRef.current = `Could not save to history: ${reason}`
      setSessionError(saveErrorRef.current)
    }
  }, [])

  const startNew = useCallback(() => {
    clearRevealTimer()
    setPhase('idle')
    setLiveText('')
    setRawTranscript('')
    setCleanedText('')
    setDisplayText('')
    setDisplayMode('none')
    setStats(null)
    setEntryId(null)
    setStreamPreview('')
    setReveal(null)
    setSpokenCommand('')
    setShowingRaw(false)
  }, [clearRevealTimer])

  const startRecording = useCallback(async () => {
    const epoch = ++epochRef.current
    startNew()
    setSessionError(null)
    setPhase('recording')

    // startSession rejects when the backend is unusable (no model, sidecar down). `toggleRecording` calls this as a floating
    // promise, so an unguarded rejection left the phase stuck on 'recording'.
    let sessionId: string
    try {
      sessionId = await window.api.dictation.startSession()
    } catch (err) {
      const reason = errorMessage(err)
      window.api.log.rendererError(`could not start a dictation session: ${reason}`)
      // Stop was pressed meanwhile and has already put the UI back.
      if (epochRef.current !== epoch) return
      setPhase('idle')
      setSessionError(reason)
      return
    }
    // Stop was pressed while the backend was starting the session: nothing
    // else knows it exists.
    if (epochRef.current !== epoch) {
      discardSession(sessionId)
      return
    }
    sessionIdRef.current = sessionId
    chunkSessionIdRef.current = sessionId
    startTimeRef.current = Date.now()

    const unsubscribePartial = window.api.dictation.onPartialTranscript((sid, text) => {
      if (sid === sessionId) setLiveText(text)
    })
    const unsubscribeError = window.api.dictation.onSessionError((sid, error) => {
      if (sid === sessionId) setSessionError(error.message)
    })
    unsubscribePartialRef.current = () => {
      unsubscribePartial()
      unsubscribeError()
    }

    try {
      // 'cancelled' means Stop arrived while the mic was opening; the stop
      // has already taken the session and put the UI back.
      if ((await startCapture({ deviceId: settings.inputDeviceId })) === 'cancelled') return
    } catch (err) {
      const reason = errorMessage(err)
      if (epochRef.current !== epoch) return
      unsubscribePartialRef.current()
      sessionIdRef.current = null
      chunkSessionIdRef.current = null
      setPhase('idle')
      setSessionError(`Microphone capture failed: ${reason}`)
      discardSession(sessionId)
    }
  }, [startCapture, discardSession, settings.inputDeviceId, startNew])

  const stopRecording = useCallback(async () => {
    const sessionId = sessionIdRef.current
    epochRef.current++
    if (!sessionId) {
      // Stop while the session is still being created: the start in flight
      // sees the epoch change and backs out, so just release the button.
      setPhase('idle')
      return
    }
    sessionIdRef.current = null

    const durationMs = Date.now() - startTimeRef.current
    // 'finalizing': the final re-transcription still streams over the partial channel, so keep showing liveText
    // and don't unsubscribe until endSession resolves.
    setPhase('finalizing')

    // Stop capture (delivering its last chunk) before ending the session, or the tail of the final word is lost.
    await stopCapture()
    chunkSessionIdRef.current = null
    // A live update that failed while recording is moot once the final pass re-reads the whole recording:
    // if that fails too, or falls back to a partial transcript, it reports again below.
    setSessionError(null)

    // Rejects if the engine died mid-dictation or the final transcription failed with nothing to fall back on;
    // unguarded, the UI stuck on "Finishing up…". Nothing is recoverable, so report it and free the record button.
    let finalRaw: string
    try {
      finalRaw = await window.api.dictation.endSession(sessionId)
    } catch (err) {
      const reason = errorMessage(err)
      window.api.log.rendererError(`dictation failed: ${reason}`)
      unsubscribePartialRef.current()
      setPhase('idle')
      setSessionError(reason)
      return
    }
    unsubscribePartialRef.current()

    // Nothing said: stop before cleanup, which invents a plausible dictation from an empty string (see isBlank in
    // litertBackend.ts) that would then be copied and filed. Back to 'idle' with no message; the empty panel says it.
    if (!finalRaw.trim()) {
      setPhase('idle')
      return
    }

    setRawTranscript(finalRaw)
    setLiveText(finalRaw)
    setPhase('cleaning')

    // Same guard as above: an engine dying before cleanup would leave "Cleaning up…" forever. Show the raw transcript as-is
    // and leave `cleanedText` empty in history so it never claims a cleanup that didn't happen (see `bestText`).
    let cleaned: string
    try {
      cleaned = await withStreamPreview((operationId) =>
        window.api.dictation.cleanup(finalRaw, operationId)
      )
    } catch (err) {
      const reason = errorMessage(err)
      window.api.log.rendererError(
        `dictation cleanup failed, keeping the raw transcript: ${reason}`
      )
      const rawStats = computeStats(finalRaw, durationMs)
      setDisplayText(finalRaw)
      setStats(rawStats)
      setPhase('ready')
      setSessionError(reason)
      await saveToHistory({
        rawTranscript: finalRaw,
        cleanedText: '',
        displayText: finalRaw,
        displayMode: 'none',
        wordCount: rawStats.wordCount,
        durationMs: rawStats.durationMs,
        wpm: rawStats.wpm
      })
      return
    }
    setCleanedText(cleaned)
    setDisplayText(cleaned)
    setDisplayMode('none')

    const sessionStats = computeStats(cleaned, durationMs)
    setStats(sessionStats)
    setPhase('ready')
    // The diff-reveal is cosmetic and lingers; the data (displayText, clipboard, history) is final and must not wait on it.
    showReveal(diffWords(finalRaw, cleaned), CLEANUP_REVEAL_MS)

    if (settings.autoCopyOnCleanup) {
      const ok = await copyToClipboard(cleaned)
      if (ok) flashCopy()
    }

    await saveToHistory({
      rawTranscript: finalRaw,
      cleanedText: cleaned,
      displayText: cleaned,
      displayMode: 'none',
      wordCount: sessionStats.wordCount,
      durationMs: sessionStats.durationMs,
      wpm: sessionStats.wpm
    })
  }, [
    stopCapture,
    flashCopy,
    saveToHistory,
    settings.autoCopyOnCleanup,
    showReveal,
    withStreamPreview
  ])

  const toggleRecording = useCallback(() => {
    if (phase === 'recording') {
      void stopRecording()
    } else if (phase === 'idle' || phase === 'ready') {
      void startRecording()
    }
  }, [phase, startRecording, stopRecording])

  /**
   * Captures a spoken edit instruction through the dictation session/capture path.
   * Deliberately does NOT call startNew(): the transcript being edited must survive. It can't overlap dictation
   * (shared `sessionIdRef` and capture instance), which is fine since there is nothing to edit until one finishes.
   */
  const startCommandRecording = useCallback(async () => {
    const epoch = ++epochRef.current
    setSessionError(null)
    setSpokenCommand('')
    setPhase('command-recording')

    // Guarded like startRecording, or an unusable backend wedges the UI in 'command-recording'. Back to 'ready', not 'idle':
    // the transcript is still on screen and editable by typing.
    let sessionId: string
    try {
      sessionId = await window.api.dictation.startSession()
    } catch (err) {
      const reason = errorMessage(err)
      window.api.log.rendererError(`could not start a dictation session: ${reason}`)
      if (epochRef.current !== epoch) return
      setPhase('ready')
      setSessionError(reason)
      return
    }
    // See startRecording - Stop pressed while the session was being created.
    if (epochRef.current !== epoch) {
      discardSession(sessionId)
      return
    }
    sessionIdRef.current = sessionId
    chunkSessionIdRef.current = sessionId

    // Partials go straight into `spokenCommand` so the edit bar fills in live - the user's only sign the mic hears the instruction.
    const unsubscribePartial = window.api.dictation.onPartialTranscript((sid, text) => {
      if (sid === sessionId) setSpokenCommand(text)
    })
    const unsubscribeError = window.api.dictation.onSessionError((sid, error) => {
      if (sid === sessionId) setSessionError(error.message)
    })
    unsubscribePartialRef.current = () => {
      unsubscribePartial()
      unsubscribeError()
    }

    try {
      if ((await startCapture({ deviceId: settings.inputDeviceId })) === 'cancelled') return
    } catch (err) {
      const reason = errorMessage(err)
      if (epochRef.current !== epoch) return
      unsubscribePartialRef.current()
      sessionIdRef.current = null
      chunkSessionIdRef.current = null
      setPhase('ready')
      setSessionError(`Microphone capture failed: ${reason}`)
      discardSession(sessionId)
    }
  }, [startCapture, discardSession, settings.inputDeviceId])

  const stopCommandRecording = useCallback(async () => {
    const sessionId = sessionIdRef.current
    epochRef.current++
    if (!sessionId) {
      // See stopRecording: still creating the session. The transcript being edited is untouched.
      setPhase('ready')
      return
    }
    sessionIdRef.current = null

    setPhase('finalizing')
    await stopCapture()
    chunkSessionIdRef.current = null

    let finalCommand: string
    try {
      finalCommand = await window.api.dictation.endSession(sessionId)
    } catch (err) {
      const reason = errorMessage(err)
      window.api.log.rendererError(`spoken edit command failed: ${reason}`)
      unsubscribePartialRef.current()
      setPhase('ready')
      setSessionError(reason)
      return
    }
    unsubscribePartialRef.current()
    setPhase('ready')

    // Handed to the edit bar, not applied: a misheard instruction rewrites the text with no way back, so the user confirms
    // (and can correct) the wording first.
    setSpokenCommand(finalCommand.trim())
  }, [stopCapture])

  const toggleCommandRecording = useCallback(() => {
    if (phase === 'command-recording') {
      void stopCommandRecording()
    } else if (phase === 'ready' && displayText) {
      void startCommandRecording()
    }
  }, [phase, displayText, startCommandRecording, stopCommandRecording])

  const persistCurrent = useCallback(
    async (patch: Partial<Pick<DictationEntry, 'displayText' | 'displayMode'>>) => {
      if (!entryId) return
      const s = stats ?? emptyStats()
      // Through saveToHistory so a failed write is logged and shown, not an unhandled rejection with edited text on screen and old in history.
      await saveToHistory({
        id: entryId,
        rawTranscript,
        cleanedText,
        displayText: patch.displayText ?? displayText,
        displayMode: patch.displayMode ?? displayMode,
        wordCount: s.wordCount,
        durationMs: s.durationMs,
        wpm: s.wpm
      })
    },
    [entryId, rawTranscript, cleanedText, displayText, displayMode, stats, saveToHistory]
  )

  const applyTransform = useCallback(
    async (mode: TransformMode) => {
      const source = cleanedText || displayText
      if (!source) return
      setPhase('transforming')
      // Guarded like every model call, or the UI stays on "Transforming…" with every control disabled. A failed transform changed nothing.
      let transformed: string
      try {
        transformed = await withStreamPreview((operationId) =>
          window.api.dictation.transform(source, mode, operationId)
        )
      } catch (err) {
        setPhase('ready')
        setSessionError(errorMessage(err))
        return
      }
      setDisplayText(transformed)
      setDisplayMode(mode)
      // Leaving showingRaw on would hide this change behind the old raw transcript.
      setShowingRaw(false)
      setPhase('ready')
      await persistCurrent({ displayText: transformed, displayMode: mode })
    },
    [cleanedText, displayText, persistCurrent, withStreamPreview]
  )

  const applyVoiceEdit = useCallback(
    async (command: string) => {
      if (!displayText || !command.trim()) return
      const before = displayText
      // Phase-tracked and streamed like applyTransform: a full rewrite takes seconds, and 'editing' stops a second edit
      // being fired at text the first is still rewriting.
      setPhase('editing')
      // Guarded like applyTransform. The spoken command stays so a failed edit can be retried without re-speaking.
      let edited: string
      try {
        edited = await withStreamPreview((operationId) =>
          window.api.dictation.voiceEdit(displayText, command, operationId)
        )
      } catch (err) {
        setPhase('ready')
        setSessionError(errorMessage(err))
        return
      }
      setDisplayText(edited)
      // As in applyTransform; the reveal below diffs this edit, not the raw transcript.
      setShowingRaw(false)
      setPhase('ready')
      setSpokenCommand('')
      showReveal(diffWords(before, edited), VOICE_EDIT_REVEAL_MS)
      await persistCurrent({ displayText: edited })
    },
    [displayText, persistCurrent, showReveal, withStreamPreview]
  )

  /** Restores displayText to cleanedText. Local only: cleanedText is already in state and history, so no model or backend call. */
  const revertToCleaned = useCallback(async () => {
    if (!computeCanRevert({ phase, displayText, cleanedText })) return
    const before = displayText
    setDisplayText(cleanedText)
    setDisplayMode('none')
    setSpokenCommand('')
    setShowingRaw(false)
    showReveal(diffWords(before, cleanedText), VOICE_EDIT_REVEAL_MS)
    await persistCurrent({ displayText: cleanedText, displayMode: 'none' })
  }, [phase, displayText, cleanedText, showReveal, persistCurrent])

  /** Flips the transcript panel between displayText and rawTranscript. View-only; nothing but `showingRaw` changes. */
  const toggleShowRaw = useCallback(() => {
    setShowingRaw((prev) => !prev)
  }, [])

  /** Copies whatever the transcript panel is currently showing - rawTranscript while showingRaw, displayText otherwise. */
  const copyShownText = useCallback(async () => {
    const ok = await copyToClipboard(showingRaw ? rawTranscript : displayText)
    if (ok) flashCopy()
    return ok
  }, [showingRaw, rawTranscript, displayText, flashCopy])

  const loadFromHistory = useCallback(
    (entry: DictationEntry) => {
      clearRevealTimer()
      // Opening an entry mid-dictation abandons it; only forgetting the session left the mic open and the backend session undisposed.
      const abandoned = sessionIdRef.current
      epochRef.current++
      sessionIdRef.current = null
      chunkSessionIdRef.current = null
      if (abandoned) {
        unsubscribePartialRef.current()
        void stopCapture()
        discardSession(abandoned)
      }
      setPhase('ready')
      setLiveText('')
      setStreamPreview('')
      setReveal(null)
      setShowingRaw(false)
      setEntryId(entry.id)
      setRawTranscript(entry.rawTranscript)
      setCleanedText(entry.cleanedText)
      setDisplayText(entry.displayText)
      setDisplayMode(entry.displayMode)
      setStats({ wordCount: entry.wordCount, durationMs: entry.durationMs, wpm: entry.wpm })
    },
    [clearRevealTimer, stopCapture, discardSession]
  )

  // Global hotkey toggles recording from anywhere. Subscribed once via a ref: `toggleRecording` changes with the phase,
  // and re-subscribing on each change opened a gap where a press was lost.
  const toggleRecordingRef = useRef(toggleRecording)
  useEffect(() => {
    toggleRecordingRef.current = toggleRecording
  }, [toggleRecording])
  useEffect(() => window.api.hotkey.onToggleRecording(() => toggleRecordingRef.current()), [])

  const canRevert = computeCanRevert({ phase, displayText, cleanedText })

  return {
    phase,
    liveText,
    displayText,
    cleanedText,
    rawTranscript,
    displayMode,
    stats,
    copyFlash,
    sessionError,
    micLevel,
    streamPreview,
    reveal,
    spokenCommand,
    canRevert,
    showingRaw,
    toggleRecording,
    toggleCommandRecording,
    applyTransform,
    applyVoiceEdit,
    revertToCleaned,
    toggleShowRaw,
    copyShownText,
    loadFromHistory,
    startNew
  }
}
