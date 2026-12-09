import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('react', async () => (await import('../test/fakeReact')).fakeReact)

const capture = vi.hoisted(() => ({
  start: vi.fn(),
  stop: vi.fn(),
  onChunk: null as null | ((payload: { buffer: ArrayBuffer }) => void)
}))
vi.mock('./useAudioCapture', () => ({
  useAudioCapture: (onChunk: typeof capture.onChunk) => {
    capture.onChunk = onChunk
    return { start: capture.start, stop: capture.stop, level: 0 }
  }
}))
vi.mock('../context/SettingsContext', () => ({
  useSettings: () => ({ settings: { inputDeviceId: 'mic-1', autoCopyOnCleanup: false } })
}))
vi.mock('../lib/clipboard', () => ({ copyToClipboard: vi.fn().mockResolvedValue(true) }))

import { renderHook } from '../test/fakeReact'
import { useDictationSession, type UseDictationSession } from './useDictationSession'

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

let toggleHotkey: () => void = () => {}
const hotkeySubscriptions = { on: 0, off: 0 }
let sessionCounter = 0

const api = {
  dictation: {
    startSession: vi.fn(),
    pushAudio: vi.fn(),
    endSession: vi.fn(),
    cleanup: vi.fn(),
    transform: vi.fn(),
    voiceEdit: vi.fn(),
    onPartialTranscript: vi.fn(),
    onSessionError: vi.fn(),
    onTextStreamProgress: vi.fn()
  },
  history: { save: vi.fn() },
  hotkey: { onToggleRecording: vi.fn() },
  log: { rendererError: vi.fn(), rendererInfo: vi.fn() }
}

beforeEach(() => {
  sessionCounter = 0
  hotkeySubscriptions.on = 0
  hotkeySubscriptions.off = 0
  capture.start.mockReset().mockResolvedValue('started')
  capture.stop.mockReset().mockResolvedValue(undefined)
  api.dictation.startSession
    .mockReset()
    .mockImplementation(async () => `session-${++sessionCounter}`)
  api.dictation.pushAudio.mockReset()
  api.dictation.endSession.mockReset().mockResolvedValue('um hello world')
  api.dictation.cleanup.mockReset().mockResolvedValue('Hello world.')
  api.dictation.transform.mockReset().mockResolvedValue('- Hello world')
  api.dictation.voiceEdit.mockReset().mockResolvedValue('Hello there world.')
  api.dictation.onPartialTranscript.mockReset().mockReturnValue(() => {})
  api.dictation.onSessionError.mockReset().mockReturnValue(() => {})
  api.dictation.onTextStreamProgress.mockReset().mockReturnValue(() => {})
  api.history.save.mockReset().mockResolvedValue({ id: 'entry-1' })
  api.hotkey.onToggleRecording.mockReset().mockImplementation((cb: () => void) => {
    toggleHotkey = cb
    hotkeySubscriptions.on++
    return () => {
      hotkeySubscriptions.off++
    }
  })
  api.log.rendererError.mockReset()
  api.log.rendererInfo.mockReset()
  vi.stubGlobal('window', { api })
})
afterEach(() => {
  vi.unstubAllGlobals()
})

const settle = async (): Promise<void> => {
  for (let i = 0; i < 30; i++) await Promise.resolve()
}
const chunk = (): { buffer: ArrayBuffer } => ({ buffer: new ArrayBuffer(8) })

function mount(): { session: () => UseDictationSession; rerender: () => void } {
  const { result, rerender } = renderHook(() => useDictationSession())
  return { session: result, rerender: () => void rerender() }
}

/** Presses the global hotkey and lets the hook render what that did. */
async function toggle(m: ReturnType<typeof mount>): Promise<void> {
  m.rerender()
  toggleHotkey()
  await settle()
  m.rerender()
}

describe('useDictationSession - hotkey listener', () => {
  /**
   * `toggleRecording` is rebuilt whenever the phase changes, and used to be the
   * effect's dependency: a fresh IPC subscription for each change, with a gap
   * between the old one going and the new one arriving.
   */
  it('subscribes once, however the hook re-renders or changes phase', async () => {
    const m = mount()
    await toggle(m) // idle -> recording
    await toggle(m) // recording -> idle
    for (let i = 0; i < 10; i++) m.rerender()
    expect(hotkeySubscriptions.on).toBe(1)
    expect(hotkeySubscriptions.off).toBe(0)
  })

  it('always runs the latest toggle, not the one from the first render', async () => {
    const m = mount()
    await toggle(m)
    expect(m.session().phase).toBe('recording')
    await toggle(m)
    expect(m.session().phase).toBe('ready')
    expect(capture.stop).toHaveBeenCalledTimes(1)
  })
})

/**
 * Stop pressed while Record is still opening the mic: there was no session to
 * stop yet, so the press did nothing and the start carried on into a recording.
 */
describe('useDictationSession - Stop during start', () => {
  it('while the backend session is starting: goes idle, ends the session, never opens the mic', async () => {
    const pending = deferred<string>()
    api.dictation.startSession.mockReturnValueOnce(pending.promise)
    const m = mount()

    await toggle(m)
    expect(m.session().phase).toBe('recording')
    await toggle(m)
    expect(m.session().phase).toBe('idle')

    pending.resolve('late-session')
    await settle()
    m.rerender()

    expect(api.dictation.endSession).toHaveBeenCalledWith('late-session')
    expect(capture.start).not.toHaveBeenCalled()
    expect(m.session().phase).toBe('idle')
    expect(m.session().sessionError).toBeNull()
  })

  it('while the mic is opening: stops capture, ends the session once, ends idle without an error', async () => {
    const opening = deferred<'started' | 'cancelled'>()
    capture.start.mockReturnValueOnce(opening.promise)
    api.dictation.endSession.mockResolvedValue('')
    const m = mount()

    await toggle(m)
    await toggle(m)
    opening.resolve('cancelled')
    await settle()
    m.rerender()

    expect(capture.stop).toHaveBeenCalledTimes(1)
    expect(api.dictation.endSession).toHaveBeenCalledTimes(1)
    expect(m.session().phase).toBe('idle')
    expect(m.session().sessionError).toBeNull()
    expect(api.log.rendererError).not.toHaveBeenCalled()
  })

  it('can record again afterwards', async () => {
    const pending = deferred<string>()
    api.dictation.startSession.mockReturnValueOnce(pending.promise)
    const m = mount()
    await toggle(m)
    await toggle(m)
    pending.resolve('late-session')
    await settle()

    await toggle(m)
    expect(m.session().phase).toBe('recording')
    expect(capture.start).toHaveBeenCalledTimes(1)
  })
})

describe('useDictationSession - stopping a dictation', () => {
  /** The session was nulled before capture stopped, so the worklet's last chunk had nowhere to go. */
  it('delivers the flushed final chunk to the session before ending it', async () => {
    const m = mount()
    await toggle(m)
    const order: string[] = []
    capture.stop.mockImplementationOnce(async () => {
      capture.onChunk?.(chunk())
      order.push('flushed')
    })
    api.dictation.pushAudio.mockImplementation(() => order.push('pushed'))
    api.dictation.endSession.mockImplementationOnce(async () => {
      order.push('endSession')
      return 'hello'
    })

    await toggle(m)

    expect(order).toEqual(['pushed', 'flushed', 'endSession'])
    expect(api.dictation.pushAudio).toHaveBeenCalledWith('session-1', expect.anything())
  })

  it('stops pushing audio once capture has stopped', async () => {
    const m = mount()
    await toggle(m)
    await toggle(m)
    api.dictation.pushAudio.mockClear()
    capture.onChunk?.(chunk())
    expect(api.dictation.pushAudio).not.toHaveBeenCalled()
  })

  it('cleans, shows and files the transcript on the normal path', async () => {
    const m = mount()
    await toggle(m)
    await toggle(m)
    expect(m.session().phase).toBe('ready')
    expect(m.session().displayText).toBe('Hello world.')
    expect(api.history.save).toHaveBeenCalledWith(
      expect.objectContaining({
        rawTranscript: 'um hello world',
        cleanedText: 'Hello world.',
        displayText: 'Hello world.'
      })
    )
  })

  /**
   * endSession resolves with a fallback when the final pass fails but the live
   * ticks got most of the way, and reports the failure as a session error
   * beside it. The words are cleaned and filed as usual, and the error stays
   * up - it is the only sign they are not the whole dictation.
   */
  it('keeps the session error shown when endSession resolves with a fallback', async () => {
    let sessionErrorListener: (sessionId: string, error: unknown) => void = () => {}
    api.dictation.onSessionError.mockImplementation((listener) => {
      sessionErrorListener = listener
      return () => {}
    })
    api.dictation.endSession.mockImplementation(async (sessionId: string) => {
      sessionErrorListener(sessionId, { code: 'request_failed', message: 'engine fell over' })
      return 'um hello world'
    })
    const m = mount()
    await toggle(m)
    await toggle(m)

    expect(m.session().phase).toBe('ready')
    expect(m.session().displayText).toBe('Hello world.')
    expect(m.session().sessionError).toBe('engine fell over')
    expect(api.history.save).toHaveBeenCalledWith(
      expect.objectContaining({ rawTranscript: 'um hello world', cleanedText: 'Hello world.' })
    )
  })

  it('drops a live-update error once the final pass transcribes the whole recording', async () => {
    let sessionErrorListener: (sessionId: string, error: unknown) => void = () => {}
    api.dictation.onSessionError.mockImplementation((listener) => {
      sessionErrorListener = listener
      return () => {}
    })
    const m = mount()
    await toggle(m)
    const sid = await api.dictation.startSession.mock.results[0].value
    sessionErrorListener(sid, { code: 'request_failed', message: 'out of GPU memory' })
    await settle()
    m.rerender()
    expect(m.session().sessionError).toBe('out of GPU memory')
    await toggle(m)

    expect(m.session().phase).toBe('ready')
    expect(m.session().displayText).toBe('Hello world.')
    expect(m.session().sessionError).toBeNull()
  })

  it('shows, logs and leaves the phase when endSession rejects', async () => {
    api.dictation.endSession.mockRejectedValue(new Error('transcription failed'))
    const m = mount()
    await toggle(m)
    await toggle(m)

    expect(m.session().phase).toBe('idle')
    expect(m.session().sessionError).toBe('transcription failed')
    expect(api.log.rendererError).toHaveBeenCalledWith(
      expect.stringContaining('transcription failed')
    )
    expect(api.dictation.cleanup).not.toHaveBeenCalled()
    // ...and the record button works again.
    await toggle(m)
    expect(m.session().phase).toBe('recording')
  })
})

/**
 * Cleanup failing showed the raw text but never saved it: close the app and
 * the dictation was gone, though the words had been in hand the whole time.
 */
describe('useDictationSession - cleanup fails with the transcript in hand', () => {
  beforeEach(() => {
    api.dictation.cleanup.mockRejectedValue(new Error('engine died'))
  })

  it('shows the raw text and the error', async () => {
    const m = mount()
    await toggle(m)
    await toggle(m)
    expect(m.session().phase).toBe('ready')
    expect(m.session().displayText).toBe('um hello world')
    expect(m.session().sessionError).toBe('engine died')
    expect(api.log.rendererError).toHaveBeenCalledWith(expect.stringContaining('engine died'))
  })

  it('files it in history with an empty cleanedText', async () => {
    const m = mount()
    await toggle(m)
    await toggle(m)
    expect(api.history.save).toHaveBeenCalledTimes(1)
    expect(api.history.save).toHaveBeenCalledWith(
      expect.objectContaining({
        rawTranscript: 'um hello world',
        cleanedText: '',
        displayText: 'um hello world',
        displayMode: 'none',
        wordCount: 3
      })
    )
  })

  it('still shows the words, and says so, when the history write fails too', async () => {
    api.history.save.mockRejectedValue(new Error('disk full'))
    const m = mount()
    await toggle(m)
    await toggle(m)
    expect(m.session().displayText).toBe('um hello world')
    expect(m.session().sessionError).toContain('disk full')
    expect(api.log.rendererError).toHaveBeenCalledWith(expect.stringContaining('disk full'))
  })
})

/**
 * A transform, voice edit or revert changes the text on screen and then
 * writes it to history. That write used to be unguarded: it rejected into the
 * caller, nothing said so, and the screen showed text history did not hold.
 */
describe('useDictationSession - editing a filed dictation', () => {
  /** A finished dictation, filed as entry-1, ready to be edited. */
  async function readyEntry(): Promise<ReturnType<typeof mount>> {
    const m = mount()
    await toggle(m)
    await toggle(m)
    expect(m.session().phase).toBe('ready')
    expect(m.session().sessionError).toBeNull()
    api.history.save.mockClear()
    return m
  }
  const run = async (m: ReturnType<typeof mount>, action: () => Promise<void>): Promise<void> => {
    await action()
    await settle()
    m.rerender()
  }

  it('files a transform over the same entry', async () => {
    const m = await readyEntry()
    await run(m, () => m.session().applyTransform('keypoints'))
    expect(api.history.save).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'entry-1',
        displayText: '- Hello world',
        displayMode: 'keypoints'
      })
    )
    expect(m.session().sessionError).toBeNull()
  })

  it('shows and logs a transform that could not be filed, and keeps the new text', async () => {
    const m = await readyEntry()
    api.history.save.mockRejectedValue(new Error('disk full'))
    await run(m, () => m.session().applyTransform('keypoints'))

    expect(m.session().displayText).toBe('- Hello world')
    expect(m.session().phase).toBe('ready')
    expect(m.session().sessionError).toBe('Could not save to history: disk full')
    expect(api.log.rendererError).toHaveBeenCalledTimes(1)
    expect(api.log.rendererError).toHaveBeenCalledWith(expect.stringContaining('disk full'))
  })

  it('shows a voice edit that could not be filed', async () => {
    const m = await readyEntry()
    api.history.save.mockRejectedValue(new Error('disk full'))
    await run(m, () => m.session().applyVoiceEdit('say there'))

    expect(m.session().displayText).toBe('Hello there world.')
    expect(m.session().sessionError).toBe('Could not save to history: disk full')
    expect(api.log.rendererError).toHaveBeenCalledTimes(1)
  })

  it('shows a revert that could not be filed', async () => {
    const m = await readyEntry()
    await run(m, () => m.session().applyTransform('keypoints'))
    api.history.save.mockRejectedValue(new Error('disk full'))
    await run(m, () => m.session().revertToCleaned())

    expect(m.session().displayText).toBe('Hello world.')
    expect(m.session().sessionError).toBe('Could not save to history: disk full')
  })

  it('takes that line back once a later edit is filed', async () => {
    const m = await readyEntry()
    api.history.save.mockRejectedValueOnce(new Error('disk full'))
    await run(m, () => m.session().applyTransform('keypoints'))
    expect(m.session().sessionError).not.toBeNull()

    await run(m, () => m.session().applyTransform('short'))
    expect(m.session().sessionError).toBeNull()
  })

  it('leaves a different error alone when a later edit is filed', async () => {
    const m = await readyEntry()
    api.dictation.transform.mockRejectedValueOnce(new Error('model is busy'))
    await run(m, () => m.session().applyTransform('keypoints'))
    expect(m.session().sessionError).toBe('model is busy')

    await run(m, () => m.session().applyVoiceEdit('say there'))
    expect(m.session().sessionError).toBe('model is busy')
  })
})
