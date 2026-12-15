import { useCallback, useEffect, useReducer, useRef } from 'react'
import type { AudioChunkPayload } from '@shared/backend'
import { useAudioCapture } from '../hooks/useAudioCapture'
import {
  initialOverlayState,
  overlayReducer,
  type OverlayAction,
  type OverlayPhase
} from './overlayState'
import type { DiffToken } from '../lib/wordDiff'
import { playReadyTone } from '../lib/readyTone'
import { errorMessage } from '../lib/errorMessage'

/** How long the compact inline diff-reveal stays up in the pill before settling to the plain final text. */
const REVEAL_SETTLE_MS = 1500

export interface UseOverlayPushToTalk {
  phase: OverlayPhase
  /** The microphone is capturing (see OverlayState.live). */
  live: boolean
  liveText: string
  finalText: string
  diffTokens: DiffToken[]
  micLevel: number
  copied: boolean
  pasted: boolean
  pasteMessage: string | null
  /** The pasted text is the raw transcript - cleanup failed. See overlayState.pasteBadge. */
  cleanupFailed: boolean
  /** The pasted text is only part of the dictation - the final pass failed. See overlayState.pasteBadge. */
  incomplete: boolean
  errorMessage: string | null
}

/**
 * Drives the overlay's dictation session from main-process 'ptt-*' IPC events (see overlayController.ts).
 *
 * Every hold is an "epoch": start, stop and cancel each bump it, and every await re-checks it. A short hold's key-up
 * routinely lands mid-`start()`, and a slow cleanup outlives the next key-down; the interrupted one must tidy up
 * after itself and leave the pill to the newer hold.
 */
export function useOverlayPushToTalk(): UseOverlayPushToTalk {
  const [state, dispatch] = useReducer(overlayReducer, initialOverlayState)
  const sessionIdRef = useRef<string | null>(null)
  const unsubscribePartialRef = useRef<() => void>(() => {})
  const settleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const epochRef = useRef(0)
  /** Epoch of the `start()` still awaiting settings/session/mic, or null. */
  const startingEpochRef = useRef<number | null>(null)
  /** This hold's start failed and `failStart` has already reported it: the key release has nothing left to say. */
  const startFailedRef = useRef(false)
  /** The previous hold's `audio.stop()` - the next hold must not start until its last chunk has been delivered. */
  const audioStoppedRef = useRef<Promise<void>>(Promise.resolve())
  /** True from key-up until the next hold starts: a chunk arriving now is the flush of audio already captured. */
  const releasedRef = useRef(false)
  /** When the first PCM chunk of this hold arrived (capture genuinely live), else null. Fires the ready tone once and starts the duration clock, so device-open dead air doesn't understate WPM. */
  const captureLiveAtRef = useRef<number | null>(null)

  const clearSettleTimer = useCallback(() => {
    if (settleTimerRef.current) {
      clearTimeout(settleTimerRef.current)
      settleTimerRef.current = null
    }
  }, [])

  const handleChunk = useCallback((payload: AudioChunkPayload) => {
    const sessionId = sessionIdRef.current
    if (!sessionId) return
    // The first chunk is the only honest "you can talk now" signal (see readyTone.ts).
    if (captureLiveAtRef.current === null) {
      // After key-up it's only the flush of a hold that never went live: no tone, nothing worth transcribing.
      if (releasedRef.current) return
      captureLiveAtRef.current = Date.now()
      playReadyTone()
      // The pill turns red with the tone, so a missed tone still has an honest visual cue.
      dispatch({ type: 'live' })
    }
    window.api.dictation.pushAudio(sessionId, payload)
  }, [])

  const { start: startCapture, stop: stopCapture, level: micLevel } = useAudioCapture(handleChunk)

  /** Tears down a backend session whose result nobody wants. Logged if the backend objects. */
  const discardSession = useCallback((sessionId: string) => {
    window.api.dictation.endSession(sessionId).catch((err: unknown) => {
      const reason = errorMessage(err)
      window.api.log.rendererError(`overlay could not end a discarded session: ${reason}`)
    })
  }, [])

  /** Ends `sessionId` unless stop()/cancel() already took it, which they do by clearing the ref. */
  const releaseSessionIfOwned = useCallback(
    (sessionId: string) => {
      if (sessionIdRef.current !== sessionId) return
      sessionIdRef.current = null
      unsubscribePartialRef.current()
      unsubscribePartialRef.current = () => {}
      discardSession(sessionId)
    },
    [discardSession]
  )

  /** The hold could not begin: say why, let the pill settle away on its own, and report back so main hides the window. */
  const failStart = useCallback(
    (message: string) => {
      startFailedRef.current = true
      dispatch({ type: 'failed', message })
      clearSettleTimer()
      settleTimerRef.current = setTimeout(() => {
        dispatch({ type: 'reset' })
        settleTimerRef.current = null
      }, REVEAL_SETTLE_MS)
      window.api.overlay.sendResult({
        rawTranscript: '',
        cleanedText: '',
        durationMs: 0,
        error: message
      })
    },
    [clearSettleTimer]
  )

  const start = useCallback(async () => {
    const epoch = ++epochRef.current
    const interrupted = (): boolean => epochRef.current !== epoch
    startingEpochRef.current = epoch
    startFailedRef.current = false
    try {
      // The previous hold may still be handing over its last chunk, which handleChunk would route into this hold's session.
      await audioStoppedRef.current
      if (interrupted()) return

      clearSettleTimer()
      captureLiveAtRef.current = null
      releasedRef.current = false
      dispatch({ type: 'start' })
      // Settings are read fresh each hold (no SettingsProvider here; cheap main-process read) so a stale device is never used.
      // Guarded: the pill is already up and only a result takes it down, so an unusable backend rejecting here
      // would leave it floating undismissable. Treated like a mic failure: say why, report, let it settle.
      let inputDeviceId: string
      let sessionId: string
      try {
        ;({ inputDeviceId } = await window.api.settings.get())
        if (interrupted()) return
        sessionId = await window.api.dictation.startSession()
      } catch (err) {
        const reason = errorMessage(err)
        window.api.log.rendererError(`overlay could not start a dictation session: ${reason}`)
        // stop() or cancel() already handled the pill and reported back; it may now belong to a newer hold.
        if (interrupted()) return
        failStart(reason)
        return
      }
      if (interrupted()) {
        // Released while the backend was starting the session; nothing else knows it exists.
        discardSession(sessionId)
        return
      }
      sessionIdRef.current = sessionId
      unsubscribePartialRef.current = window.api.dictation.onPartialTranscript((sid, text) => {
        if (sid === sessionId) dispatch({ type: 'partial', text })
      })

      try {
        const outcome = await startCapture({ deviceId: inputDeviceId })
        // 'cancelled': key came up while the mic opened; stop() or cancel() already took the session.
        if (outcome === 'cancelled' || interrupted()) {
          releaseSessionIfOwned(sessionId)
          return
        }
      } catch (err) {
        const reason = errorMessage(err)
        window.api.log.rendererError(`overlay mic capture failed: ${reason}`)
        if (interrupted()) return
        releaseSessionIfOwned(sessionId)
        failStart(`Microphone capture failed: ${reason}`)
      }
    } finally {
      if (startingEpochRef.current === epoch) startingEpochRef.current = null
    }
  }, [startCapture, clearSettleTimer, discardSession, failStart, releaseSessionIfOwned])

  /**
   * Must report back to main exactly once per hold, success or failure (a failed start already did, in `failStart`):
   * the pill is only hidden in response (see overlayController.ts), so a silent return would leave it up forever.
   *
   * A result arriving after a newer hold started is still sent to main (pasted, recorded) but never dispatched into the pill.
   */
  const stop = useCallback(async () => {
    const startInFlight = startingEpochRef.current === epochRef.current
    const epoch = ++epochRef.current
    const show = (action: OverlayAction): void => {
      if (epochRef.current === epoch) dispatch(action)
    }
    const releasedAt = Date.now()
    const sessionId = sessionIdRef.current
    const liveAt = captureLiveAtRef.current
    releasedRef.current = true
    unsubscribePartialRef.current()
    unsubscribePartialRef.current = () => {}

    // The start already failed and was reported (main took the pill down); a second result would log a duplicate error.
    if (startFailedRef.current) {
      startFailedRef.current = false
      return
    }

    if (!sessionId) {
      // Released before the session existed: start() is still awaiting and will see the epoch change and bow out.
      if (startInFlight) show({ type: 'reset' })
      window.api.overlay.sendResult({
        rawTranscript: '',
        cleanedText: '',
        durationMs: 0,
        error: startInFlight
          ? 'the hold ended before the dictation session started'
          : 'No dictation session was running when the key was released.'
      })
      return
    }

    dispatch({ type: 'stop' })
    // Keep the session reachable until the last partial chunk has gone through handleChunk, or the final word is clipped.
    const stopped = stopCapture()
    audioStoppedRef.current = stopped
    await stopped
    if (sessionIdRef.current === sessionId) sessionIdRef.current = null
    captureLiveAtRef.current = null

    // Capture never went live: released before the mic opened, so no PCM chunk exists (endSession's `hasAudio` check skips
    // the model). Show nothing - the ready tone signals the device is open - but still end the session.
    if (liveAt === null) {
      show({ type: 'reset' })
      window.api.overlay.sendResult({
        rawTranscript: '',
        cleanedText: '',
        durationMs: 0,
        error: 'capture never went live - the hold ended before the microphone opened'
      })
      discardSession(sessionId)
      return
    }

    const durationMs = releasedAt - liveAt

    // endSession rejects when nothing was recovered: a plain failure. It can also resolve with a fallback (live transcript or
    // finished segments), signalled only by a session error emitted before it resolves; without this the pill reads
    // "Pasted" over a fragment. Listened for from here, not key-down: an error during recording is a failed tick the final pass replaces.
    let incomplete = false
    const stopListening = window.api.dictation.onSessionError((sid) => {
      if (sid === sessionId) incomplete = true
    })
    let raw: string
    try {
      raw = await window.api.dictation.endSession(sessionId)
    } catch (err) {
      const reason = errorMessage(err)
      window.api.log.rendererError(`overlay dictation failed: ${reason}`)
      show({ type: 'failed', message: reason })
      window.api.overlay.sendResult({
        rawTranscript: '',
        cleanedText: '',
        durationMs,
        error: reason
      })
      return
    } finally {
      stopListening()
    }

    // Nobody spoke: skip cleanup, which would invent a plausible dictation (see isBlank in litertBackend.ts) and paste it
    // into the user's window. Back to idle silently, but still report an empty result so the controller hides the
    // window and leaves clipboard and history untouched.
    if (!raw.trim()) {
      show({ type: 'reset' })
      window.api.overlay.sendResult({ rawTranscript: '', cleanedText: '', durationMs })
      return
    }

    // A cleanup failure must not cost the user their words: the raw transcript still goes to main, flagged by `error`.
    let cleaned: string
    try {
      cleaned = await window.api.dictation.cleanup(raw)
    } catch (err) {
      const reason = errorMessage(err)
      window.api.log.rendererError(`overlay cleanup failed, using the raw transcript: ${reason}`)
      show({ type: 'cleanup-failed', raw, incomplete })
      window.api.overlay.sendResult({
        rawTranscript: raw,
        cleanedText: '',
        durationMs,
        error: `cleanup failed: ${reason}`
      })
      return
    }

    show({ type: 'cleaned', raw, text: cleaned, incomplete })
    // Paste and history fire now; only the diff-reveal lingers (settled by the timer below).
    window.api.overlay.sendResult({ rawTranscript: raw, cleanedText: cleaned, durationMs })

    if (epochRef.current === epoch) {
      clearSettleTimer()
      settleTimerRef.current = setTimeout(() => {
        dispatch({ type: 'settle' })
        settleTimerRef.current = null
      }, REVEAL_SETTLE_MS)
    }
  }, [stopCapture, clearSettleTimer, discardSession])

  const cancel = useCallback(() => {
    epochRef.current++
    const sessionId = sessionIdRef.current
    sessionIdRef.current = null
    captureLiveAtRef.current = null
    releasedRef.current = true
    unsubscribePartialRef.current()
    unsubscribePartialRef.current = () => {}
    audioStoppedRef.current = stopCapture()
    clearSettleTimer()
    dispatch({ type: 'cancel' })
    // Accidental tap: still end the backend session, but discard the result (no cleanup/paste).
    if (sessionId) discardSession(sessionId)
  }, [stopCapture, clearSettleTimer, discardSession])

  // Subscribed once: start/stop/cancel are stable (refs, dispatch, stable callbacks). A re-run would fire the cleanup,
  // which clears the settle timer that moves the pill on to "Pasted".
  useEffect(() => {
    const offStart = window.api.overlay.onPttStart(() => void start())
    const offStop = window.api.overlay.onPttStop(() => void stop())
    const offCancel = window.api.overlay.onPttCancel(() => cancel())
    const offReset = window.api.overlay.onReset(() => {
      clearSettleTimer()
      dispatch({ type: 'reset' })
    })
    const offPaste = window.api.overlay.onPasteStatus((status) =>
      dispatch({
        type: 'paste-status',
        copied: status.copied,
        pasted: status.pasted,
        message: status.message
      })
    )
    return () => {
      offStart()
      offStop()
      offCancel()
      offReset()
      offPaste()
      clearSettleTimer()
    }
  }, [start, stop, cancel, clearSettleTimer])

  return {
    phase: state.phase,
    live: state.live,
    liveText: state.liveText,
    finalText: state.finalText,
    diffTokens: state.diffTokens,
    micLevel,
    copied: state.copied,
    pasted: state.pasted,
    pasteMessage: state.pasteMessage,
    cleanupFailed: state.cleanupFailed,
    incomplete: state.incomplete,
    errorMessage: state.errorMessage
  }
}
