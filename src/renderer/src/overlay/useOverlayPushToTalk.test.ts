import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('react', async () => (await import('../test/fakeReact')).fakeReact)

// The real capture hook has its own suite (useAudioCapture.test.ts). Here it is
// a fake whose start/stop the test can hold open, so a key release can be fired
// into exactly the window where the microphone is still opening.
const capture = vi.hoisted(() => ({
  start: vi.fn(),
  stop: vi.fn(),
  onChunk: null as null | ((payload: { buffer: ArrayBuffer }) => void)
}))
vi.mock('../hooks/useAudioCapture', () => ({
  useAudioCapture: (onChunk: typeof capture.onChunk) => {
    capture.onChunk = onChunk
    return { start: capture.start, stop: capture.stop, level: 0 }
  }
}))
const playReadyTone = vi.hoisted(() => vi.fn())
vi.mock('../lib/readyTone', () => ({ playReadyTone }))

import { renderHook } from '../test/fakeReact'
import { pasteBadge } from './overlayState'
import { useOverlayPushToTalk, type UseOverlayPushToTalk } from './useOverlayPushToTalk'

function deferred<T = void>(): {
  promise: Promise<T>
  resolve: (v: T) => void
  reject: (e: unknown) => void
} {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const handlers: Record<'start' | 'stop' | 'cancel' | 'reset' | 'paste', (arg?: unknown) => void> = {
  start: () => {},
  stop: () => {},
  cancel: () => {},
  reset: () => {},
  paste: () => {}
}
const subscriptions = { on: 0, off: 0 }
let sessionCounter = 0
const sessionErrorListeners = new Set<(sessionId: string, error: unknown) => void>()
/** What the backend sends over the session-error channel - see LitertBackend.emitError. */
function emitSessionError(sessionId: string, message = 'engine fell over'): void {
  for (const listener of [...sessionErrorListeners]) {
    listener(sessionId, { code: 'request_failed', message })
  }
}

const api = {
  settings: { get: vi.fn() },
  dictation: {
    startSession: vi.fn(),
    pushAudio: vi.fn(),
    endSession: vi.fn(),
    cleanup: vi.fn(),
    onPartialTranscript: vi.fn(),
    onSessionError: vi.fn()
  },
  overlay: {
    onPttStart: vi.fn(),
    onPttStop: vi.fn(),
    onPttCancel: vi.fn(),
    onReset: vi.fn(),
    onPasteStatus: vi.fn(),
    sendResult: vi.fn()
  },
  log: { rendererError: vi.fn(), rendererInfo: vi.fn() }
}

function subscribe(name: keyof typeof handlers) {
  return (cb: (arg?: unknown) => void) => {
    handlers[name] = cb
    subscriptions.on++
    return () => {
      subscriptions.off++
    }
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  sessionCounter = 0
  subscriptions.on = 0
  subscriptions.off = 0
  capture.start.mockReset().mockResolvedValue('started')
  capture.stop.mockReset().mockResolvedValue(undefined)
  playReadyTone.mockReset()
  api.settings.get.mockReset().mockResolvedValue({ inputDeviceId: 'mic-1' })
  api.dictation.startSession
    .mockReset()
    .mockImplementation(async () => `session-${++sessionCounter}`)
  api.dictation.pushAudio.mockReset()
  api.dictation.endSession.mockReset().mockResolvedValue('hello world')
  api.dictation.cleanup.mockReset().mockResolvedValue('Hello world.')
  api.dictation.onPartialTranscript.mockReset().mockReturnValue(() => {})
  sessionErrorListeners.clear()
  api.dictation.onSessionError.mockReset().mockImplementation((listener) => {
    sessionErrorListeners.add(listener)
    return () => sessionErrorListeners.delete(listener)
  })
  api.overlay.onPttStart.mockReset().mockImplementation(subscribe('start'))
  api.overlay.onPttStop.mockReset().mockImplementation(subscribe('stop'))
  api.overlay.onPttCancel.mockReset().mockImplementation(subscribe('cancel'))
  api.overlay.onReset.mockReset().mockImplementation(subscribe('reset'))
  api.overlay.onPasteStatus.mockReset().mockImplementation(subscribe('paste'))
  api.overlay.sendResult.mockReset()
  api.log.rendererError.mockReset()
  api.log.rendererInfo.mockReset()
  vi.stubGlobal('window', { api })
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const settle = async (): Promise<void> => {
  for (let i = 0; i < 30; i++) await Promise.resolve()
}
const chunk = (): { buffer: ArrayBuffer } => ({ buffer: new ArrayBuffer(8) })

function mount(): { state: () => UseOverlayPushToTalk; rerender: () => void } {
  const { result, rerender } = renderHook(() => useOverlayPushToTalk())
  return { state: result, rerender: () => void rerender() }
}

/** A hold whose microphone opened: key down, first chunk arrives. */
async function startHold(m: ReturnType<typeof mount>): Promise<void> {
  handlers.start()
  await settle()
  capture.onChunk?.(chunk())
  m.rerender()
}

const results = (): Array<Record<string, unknown>> =>
  api.overlay.sendResult.mock.calls.map((call) => call[0])

describe('useOverlayPushToTalk - subscriptions', () => {
  it('subscribes to the five IPC events once, however often it re-renders', () => {
    const m = mount()
    expect(subscriptions.on).toBe(5)
    for (let i = 0; i < 10; i++) m.rerender()
    expect(subscriptions.on).toBe(5)
    expect(subscriptions.off).toBe(0)
  })

  /**
   * The pill never reached "Pasted": the effect that owns these listeners
   * re-ran on nearly every render (the mic level changes ~8x a second) and its
   * cleanup cancelled the timer that settles the diff-reveal into the done phase.
   */
  it('lets the settle timer reach the done phase, even with renders in between', async () => {
    const m = mount()
    await startHold(m)
    handlers.stop()
    await settle()
    m.rerender()
    expect(m.state().phase).toBe('revealing')

    for (let i = 0; i < 5; i++) {
      m.rerender()
      vi.advanceTimersByTime(200)
    }
    vi.advanceTimersByTime(1500)
    m.rerender()
    expect(m.state().phase).toBe('done')

    handlers.paste({ copied: true, pasted: true, message: 'Copied and pasted.' })
    m.rerender()
    expect(m.state().pasted).toBe(true)
  })
})

/**
 * The leak: a tap under 250ms, or a short hold, releases the key while start()
 * is still awaiting settings / the backend session / the microphone. Each of
 * those windows used to leave something running that nobody would stop.
 */
describe('useOverlayPushToTalk - a release before capture is live', () => {
  it('a tap while settings load never starts a session or opens the mic', async () => {
    const settings = deferred<{ inputDeviceId: string }>()
    api.settings.get.mockReturnValueOnce(settings.promise)
    const m = mount()

    handlers.start()
    await settle()
    handlers.cancel()
    settings.resolve({ inputDeviceId: 'mic-1' })
    await settle()
    m.rerender()

    expect(api.dictation.startSession).not.toHaveBeenCalled()
    expect(capture.start).not.toHaveBeenCalled()
    expect(m.state().phase).toBe('idle')
  })

  it('a tap while the backend session starts ends that session and never opens the mic', async () => {
    const session = deferred<string>()
    api.dictation.startSession.mockReturnValueOnce(session.promise)
    const m = mount()

    handlers.start()
    await settle()
    handlers.cancel()
    session.resolve('late-session')
    await settle()
    m.rerender()

    expect(api.dictation.endSession).toHaveBeenCalledWith('late-session')
    expect(capture.start).not.toHaveBeenCalled()
    expect(m.state().phase).toBe('idle')
  })

  it('a short hold while the session starts reports back to main and ends the session', async () => {
    const session = deferred<string>()
    api.dictation.startSession.mockReturnValueOnce(session.promise)
    const m = mount()

    handlers.start()
    await settle()
    handlers.stop()
    await settle()
    // Main is waiting on a result before it hides the pill.
    expect(results()).toHaveLength(1)
    expect(results()[0]).toMatchObject({ rawTranscript: '', cleanedText: '' })
    expect(results()[0].error).toEqual(expect.stringContaining('before the dictation session'))

    session.resolve('late-session')
    await settle()
    m.rerender()
    expect(api.dictation.endSession).toHaveBeenCalledWith('late-session')
    expect(capture.start).not.toHaveBeenCalled()
    expect(m.state().phase).toBe('idle')
    // Still just the one result - the abandoned start adds nothing.
    expect(results()).toHaveLength(1)
  })

  it('a release while the mic opens stops capture, ends the session and shows no error', async () => {
    const opening = deferred<'started' | 'cancelled'>()
    capture.start.mockReturnValueOnce(opening.promise)
    const m = mount()

    handlers.start()
    await settle()
    handlers.stop()
    await settle()
    opening.resolve('cancelled')
    await settle()
    m.rerender()

    expect(capture.stop).toHaveBeenCalledTimes(1)
    // Once, by stop() - not again by the start that was cancelled.
    expect(api.dictation.endSession).toHaveBeenCalledTimes(1)
    expect(api.dictation.endSession).toHaveBeenCalledWith('session-1')
    expect(m.state().phase).toBe('idle')
    expect(m.state().errorMessage).toBeNull()
    expect(results()).toHaveLength(1)
    expect(results()[0].error).toEqual(expect.stringContaining('capture never went live'))
    expect(api.log.rendererError).not.toHaveBeenCalled()
  })

  it('a cancel while the mic opens ends the session once, with no error pill', async () => {
    const opening = deferred<'started' | 'cancelled'>()
    capture.start.mockReturnValueOnce(opening.promise)
    const m = mount()

    handlers.start()
    await settle()
    handlers.cancel()
    opening.resolve('cancelled')
    await settle()
    m.rerender()

    expect(capture.stop).toHaveBeenCalledTimes(1)
    expect(api.dictation.endSession).toHaveBeenCalledTimes(1)
    expect(m.state().phase).toBe('idle')
    expect(results()).toEqual([])
  })

  it('a mic that opens right after the release does not fire the ready tone or feed the session', async () => {
    const opening = deferred<'started' | 'cancelled'>()
    capture.start.mockReturnValueOnce(opening.promise)
    mount()

    handlers.start()
    await settle()
    handlers.stop()
    await settle()
    // The worklet's flush of a hold that never went live.
    capture.onChunk?.(chunk())
    opening.resolve('cancelled')
    await settle()

    expect(playReadyTone).not.toHaveBeenCalled()
    expect(api.dictation.pushAudio).not.toHaveBeenCalled()
  })

  it('the next hold starts clean after one that was cut short', async () => {
    const opening = deferred<'started' | 'cancelled'>()
    capture.start.mockReturnValueOnce(opening.promise)
    const m = mount()

    handlers.start()
    await settle()
    handlers.cancel()
    opening.resolve('cancelled')
    await settle()

    await startHold(m)
    expect(m.state().phase).toBe('recording')
    expect(playReadyTone).toHaveBeenCalledTimes(1)
    expect(api.dictation.pushAudio).toHaveBeenCalledWith('session-2', expect.anything())
  })
})

describe('useOverlayPushToTalk - a normal hold', () => {
  it('shows the hold live only from the first chunk, with the ready tone', async () => {
    const m = mount()
    handlers.start()
    await settle()
    m.rerender()
    expect(m.state().phase).toBe('recording')
    expect(m.state().live).toBe(false)
    expect(playReadyTone).not.toHaveBeenCalled()

    capture.onChunk?.(chunk())
    m.rerender()
    expect(m.state().live).toBe(true)
    expect(playReadyTone).toHaveBeenCalledTimes(1)
  })

  it('feeds the live session and fires the ready tone once', async () => {
    const m = mount()
    await startHold(m)
    capture.onChunk?.(chunk())
    expect(playReadyTone).toHaveBeenCalledTimes(1)
    expect(api.dictation.pushAudio).toHaveBeenCalledTimes(2)
    expect(api.dictation.pushAudio).toHaveBeenCalledWith('session-1', expect.anything())
  })

  /**
   * stop() nulled the session before the capture hook had flushed, so the
   * last chunk - the end of the final word - was dropped on the floor.
   */
  it('delivers the flushed final chunk to the session, then ends it', async () => {
    const m = mount()
    await startHold(m)
    api.dictation.pushAudio.mockClear()
    const order: string[] = []
    capture.stop.mockImplementationOnce(async () => {
      capture.onChunk?.(chunk()) // the worklet's flush
      order.push('flushed')
    })
    api.dictation.pushAudio.mockImplementation(() => order.push('pushed'))
    api.dictation.endSession.mockImplementationOnce(async () => {
      order.push('endSession')
      return 'hello world'
    })

    handlers.stop()
    await settle()

    expect(order).toEqual(['pushed', 'flushed', 'endSession'])
    expect(api.dictation.pushAudio).toHaveBeenCalledWith('session-1', expect.anything())
  })

  it('does not replay the ready tone for the flushed chunk', async () => {
    const m = mount()
    await startHold(m)
    capture.stop.mockImplementationOnce(async () => capture.onChunk?.(chunk()))
    handlers.stop()
    await settle()
    expect(playReadyTone).toHaveBeenCalledTimes(1)
  })

  it('sends the cleaned text to main and settles to done', async () => {
    const m = mount()
    await startHold(m)
    handlers.stop()
    await settle()
    expect(results()).toEqual([
      expect.objectContaining({ rawTranscript: 'hello world', cleanedText: 'Hello world.' })
    ])
    expect(results()[0].error).toBeUndefined()
  })

  it('sends an empty result, and shows nothing, when nobody spoke', async () => {
    api.dictation.endSession.mockResolvedValue('   ')
    const m = mount()
    await startHold(m)
    handlers.stop()
    await settle()
    m.rerender()
    expect(api.dictation.cleanup).not.toHaveBeenCalled()
    expect(results()).toEqual([expect.objectContaining({ rawTranscript: '', cleanedText: '' })])
    expect(m.state().phase).toBe('idle')
  })

  it('shows an error and logs when the mic cannot be opened', async () => {
    capture.start.mockRejectedValueOnce(new Error('NotAllowedError'))
    const m = mount()
    handlers.start()
    await settle()
    m.rerender()
    expect(m.state().phase).toBe('error')
    expect(m.state().errorMessage).toContain('NotAllowedError')
    expect(api.log.rendererError).toHaveBeenCalledWith(expect.stringContaining('NotAllowedError'))
    expect(api.dictation.endSession).toHaveBeenCalledWith('session-1')
    expect(results()).toEqual([
      expect.objectContaining({ error: expect.stringContaining('NotAllowedError') })
    ])
  })
})

/**
 * A start that fails reports straight away, from inside the hold, so main can
 * take the pill down. The key release that follows used to report a second,
 * unrelated error ("No dictation session was running...") for the same hold.
 */
describe('useOverlayPushToTalk - a start that fails with the key still down', () => {
  it('reports the failure once, and the release adds nothing', async () => {
    api.dictation.startSession.mockRejectedValueOnce(new Error('no model installed'))
    const m = mount()

    handlers.start()
    await settle()
    m.rerender()
    expect(m.state().phase).toBe('error')
    expect(results()).toEqual([expect.objectContaining({ error: 'no model installed' })])

    handlers.stop() // the key comes up
    await settle()
    m.rerender()

    expect(results()).toHaveLength(1)
    expect(api.log.rendererError).toHaveBeenCalledTimes(1)
    expect(api.log.rendererError).toHaveBeenCalledWith(
      expect.stringContaining('no model installed')
    )
    // The error stays up for main's reset to clear; the release must not wipe it.
    expect(m.state().phase).toBe('error')
  })

  it('does the same when the microphone is what failed', async () => {
    capture.start.mockRejectedValueOnce(new Error('NotAllowedError'))
    const m = mount()

    handlers.start()
    await settle()
    handlers.stop()
    await settle()
    m.rerender()

    expect(results()).toEqual([
      expect.objectContaining({ error: expect.stringContaining('NotAllowedError') })
    ])
    expect(api.log.rendererError).toHaveBeenCalledTimes(1)
    // The session the failed start opened is ended once, by the failed start.
    expect(api.dictation.endSession).toHaveBeenCalledTimes(1)
  })

  it('does not carry over to the next hold, which reports as usual', async () => {
    api.dictation.startSession.mockRejectedValueOnce(new Error('no model installed'))
    const m = mount()
    handlers.start()
    await settle()
    handlers.stop()
    await settle()
    expect(results()).toHaveLength(1)

    await startHold(m)
    handlers.stop()
    await settle()

    expect(results()).toHaveLength(2)
    expect(results()[1]).toMatchObject({
      rawTranscript: 'hello world',
      cleanedText: 'Hello world.'
    })
  })

  it('still reports when the release is what interrupts a start that then fails', async () => {
    const session = deferred<string>()
    api.dictation.startSession.mockReturnValueOnce(session.promise)
    const m = mount()

    handlers.start()
    await settle()
    handlers.stop()
    await settle()
    session.reject(new Error('no model installed'))
    await settle()
    m.rerender()

    // One result, from the release: the interrupted start stays quiet.
    expect(results()).toEqual([
      expect.objectContaining({ error: expect.stringContaining('before the dictation session') })
    ])
  })
})

/**
 * Cleanup failing after transcription succeeded used to send an empty result,
 * so main pasted nothing and recorded nothing: the dictation was simply gone.
 */
describe('useOverlayPushToTalk - cleanup fails with the transcript in hand', () => {
  it('sends the raw transcript with the error, so main can paste and record it', async () => {
    api.dictation.cleanup.mockRejectedValue(new Error('engine died'))
    const m = mount()
    await startHold(m)
    handlers.stop()
    await settle()

    expect(results()).toEqual([
      {
        rawTranscript: 'hello world',
        cleanedText: '',
        durationMs: expect.any(Number),
        error: expect.stringContaining('engine died')
      }
    ])
  })

  it('logs it and tells the pill that cleanup was skipped', async () => {
    api.dictation.cleanup.mockRejectedValue(new Error('engine died'))
    const m = mount()
    await startHold(m)
    handlers.stop()
    await settle()
    m.rerender()

    expect(api.log.rendererError).toHaveBeenCalledWith(expect.stringContaining('engine died'))
    expect(m.state().phase).toBe('done')
    expect(m.state().cleanupFailed).toBe(true)
    expect(m.state().finalText).toBe('hello world')
  })
})

/**
 * The final pass failing leaves two outcomes: endSession rejects (above), or
 * it resolves with a fallback - the live transcript, or the segments the
 * pass finished - and reports the failure as a session error beside it. The
 * words still go to the cursor and into history, but the pill must not call
 * a fragment "Pasted ✓".
 */
describe('useOverlayPushToTalk - the final pass fails but a fallback comes back', () => {
  /** endSession answers the way a failed final pass does: the error first, then the fallback text. */
  function endSessionFallsBack(text = 'hello world'): void {
    api.dictation.endSession.mockImplementation(async (sessionId: string) => {
      emitSessionError(sessionId)
      return text
    })
  }

  it('marks the result incomplete, and still sends it to main to be pasted and recorded', async () => {
    endSessionFallsBack()
    const m = mount()
    await startHold(m)
    handlers.stop()
    await settle()
    m.rerender()

    expect(m.state().incomplete).toBe(true)
    expect(m.state().phase).toBe('revealing')
    // Same payload as any other dictation: main pastes and files it unchanged.
    expect(results()).toEqual([
      { rawTranscript: 'hello world', cleanedText: 'Hello world.', durationMs: expect.any(Number) }
    ])
  })

  it('has the badge say so once the paste lands', async () => {
    endSessionFallsBack()
    const m = mount()
    await startHold(m)
    handlers.stop()
    await settle()
    handlers.paste({ copied: true, pasted: true, message: 'Copied and pasted.' })
    vi.advanceTimersByTime(1500)
    m.rerender()

    expect(m.state().phase).toBe('done')
    expect(pasteBadge(m.state())).toEqual({ text: 'Pasted (incomplete)', isError: false })
  })

  it('says both when cleanup also failed', async () => {
    endSessionFallsBack()
    api.dictation.cleanup.mockRejectedValue(new Error('engine died'))
    const m = mount()
    await startHold(m)
    handlers.stop()
    await settle()
    handlers.paste({ copied: true, pasted: true, message: 'Copied and pasted.' })
    m.rerender()

    expect(m.state().cleanupFailed).toBe(true)
    expect(m.state().incomplete).toBe(true)
    expect(pasteBadge(m.state()).text).toBe('Pasted without cleanup (incomplete)')
  })

  it('does not count an error from recording - a tick fails and the final pass replaces it', async () => {
    const m = mount()
    await startHold(m)
    // Nobody is listening yet, and the listener is only added at key-up.
    expect(api.dictation.onSessionError).not.toHaveBeenCalled()
    emitSessionError('session-1', 'a tick failed')
    handlers.stop()
    await settle()
    m.rerender()

    expect(m.state().incomplete).toBe(false)
    handlers.paste({ copied: true, pasted: true, message: 'Copied and pasted.' })
    vi.advanceTimersByTime(1500)
    m.rerender()
    expect(pasteBadge(m.state()).text).toBe('Pasted ✓')
  })

  it("does not count another session's error", async () => {
    api.dictation.endSession.mockImplementation(async () => {
      emitSessionError('some-other-session')
      return 'hello world'
    })
    const m = mount()
    await startHold(m)
    handlers.stop()
    await settle()
    m.rerender()

    expect(m.state().incomplete).toBe(false)
  })

  it('stops listening once endSession has settled, whichever way', async () => {
    const m = mount()
    await startHold(m)
    handlers.stop()
    await settle()
    expect(sessionErrorListeners.size).toBe(0)

    api.dictation.endSession.mockRejectedValue(new Error('transcription failed'))
    await startHold(m)
    handlers.stop()
    await settle()
    expect(api.dictation.onSessionError).toHaveBeenCalledTimes(2)
    expect(sessionErrorListeners.size).toBe(0)
  })

  it('does not carry over to the next hold', async () => {
    endSessionFallsBack()
    const m = mount()
    await startHold(m)
    handlers.stop()
    await settle()
    m.rerender()
    expect(m.state().incomplete).toBe(true)

    api.dictation.endSession.mockResolvedValue('second one')
    await startHold(m)
    expect(m.state().incomplete).toBe(false)
    handlers.stop()
    await settle()
    m.rerender()
    expect(m.state().incomplete).toBe(false)
  })
})

/**
 * endSession now rejects when the final transcription fails and no earlier
 * pass produced text. Nothing is in hand then, so it is a plain failure - but
 * one that must still be shown, logged, reported to main, and leavable.
 */
describe('useOverlayPushToTalk - endSession rejects', () => {
  it('shows the error, logs it, and still reports back so main can hide the pill', async () => {
    api.dictation.endSession.mockRejectedValue(new Error('transcription failed'))
    const m = mount()
    await startHold(m)
    handlers.stop()
    await settle()
    m.rerender()

    expect(m.state().phase).toBe('error')
    expect(m.state().errorMessage).toBe('transcription failed')
    expect(api.log.rendererError).toHaveBeenCalledWith(
      expect.stringContaining('transcription failed')
    )
    expect(results()).toEqual([
      {
        rawTranscript: '',
        cleanedText: '',
        durationMs: expect.any(Number),
        error: 'transcription failed'
      }
    ])
    expect(api.dictation.cleanup).not.toHaveBeenCalled()

    // main's reset after its hide timer takes the pill out of the error phase
    handlers.reset()
    m.rerender()
    expect(m.state().phase).toBe('idle')
  })

  it('logs a rejection while discarding a cancelled hold instead of dropping it', async () => {
    api.dictation.endSession.mockRejectedValue(new Error('backend gone'))
    const m = mount()
    handlers.start()
    await settle()
    handlers.cancel()
    await settle()
    m.rerender()
    expect(api.log.rendererError).toHaveBeenCalledWith(expect.stringContaining('backend gone'))
  })
})

/**
 * A slow cleanup can outlast the next key press. Its outcome still goes to
 * main (to be pasted and recorded), but it must not rewrite the pill that now
 * belongs to the new recording.
 */
describe('useOverlayPushToTalk - a result that arrives during the next hold', () => {
  it('does not flip the new recording to an error pill', async () => {
    const ending = deferred<string>()
    api.dictation.endSession.mockReturnValueOnce(ending.promise)
    const m = mount()
    await startHold(m)
    handlers.stop() // hold 1 is now waiting on the transcription
    await settle()

    await startHold(m) // hold 2 begins
    expect(m.state().phase).toBe('recording')

    ending.reject(new Error('transcription failed'))
    await settle()
    m.rerender()

    expect(m.state().phase).toBe('recording')
    expect(m.state().errorMessage).toBeNull()
    // Hold 1's failure is still reported and logged.
    expect(results()).toEqual([expect.objectContaining({ error: 'transcription failed' })])
    expect(api.log.rendererError).toHaveBeenCalledWith(
      expect.stringContaining('transcription failed')
    )
  })

  it('still sends the cleaned text, and does not arm a settle timer over the new recording', async () => {
    const cleaning = deferred<string>()
    api.dictation.cleanup.mockReturnValueOnce(cleaning.promise)
    const m = mount()
    await startHold(m)
    handlers.stop()
    await settle()
    await startHold(m)

    cleaning.resolve('Hello world.')
    await settle()
    vi.advanceTimersByTime(5000)
    m.rerender()

    expect(results()).toEqual([expect.objectContaining({ cleanedText: 'Hello world.' })])
    expect(m.state().phase).toBe('recording')
  })

  it("does not let the old hold's flushed chunk reach the new hold's session", async () => {
    const m = mount()
    await startHold(m)
    const stopped = deferred()
    capture.stop.mockReturnValueOnce(stopped.promise)
    handlers.stop()
    await settle()

    // The next key goes down while the last hold's worklet is still flushing.
    handlers.start()
    await settle()
    // The new hold must wait for the old mic to be released before it begins.
    expect(api.dictation.startSession).toHaveBeenCalledTimes(1)

    stopped.resolve()
    await settle()
    expect(api.dictation.startSession).toHaveBeenCalledTimes(2)
    expect(capture.start).toHaveBeenCalledTimes(2)
    expect(api.dictation.endSession).toHaveBeenCalledWith('session-1')
    // session-1 was ended after being fed; session-2 is the live one.
    capture.onChunk?.(chunk())
    expect(api.dictation.pushAudio).toHaveBeenLastCalledWith('session-2', expect.anything())
  })
})
