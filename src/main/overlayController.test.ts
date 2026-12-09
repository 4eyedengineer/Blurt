import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// overlayController imports `clipboard` from electron at module scope, and
// calls into the real overlay window / paste-injection modules - none of
// which exist outside a running Electron app. Mocked here so the
// controller's own decision logic can be tested as the pure state machine
// it is.
vi.mock('electron', () => ({ clipboard: { writeText: vi.fn() } }))
vi.mock('./overlay', () => ({ showOverlayWindow: vi.fn() }))
vi.mock('./log', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}))

const copyAndPaste = vi.fn()
vi.mock('./paste', () => ({
  copyAndPaste: (...args: unknown[]) => copyAndPaste(...args)
}))

import { OverlayController } from './overlayController'
import { IPC } from '../shared/ipc-channels'
import { log } from './log'

interface ResultPayload {
  rawTranscript: string
  cleanedText: string
  durationMs: number
  error?: string
}

/**
 * Builds a controller wired to fakes, and returns the handler registered for
 * IPC.overlay.result so a test can deliver a result payload exactly the way
 * the overlay renderer does - plus the push-to-talk events and a record of
 * everything the controller sent to (or did to) the overlay window.
 */
function makeController(
  pushToTalkSettings: { autoPaste: boolean; trailingSpace: boolean } = {
    autoPaste: true,
    trailingSpace: false
  }
): {
  deliverResult: (payload: ResultPayload, sender?: unknown) => Promise<void>
  /** Sends the result without letting microtasks run, for tests that hold copyAndPaste open. */
  sendResult: (payload: ResultPayload) => void
  emitPtt: (event: 'hold-start' | 'hold-end' | 'accidental-tap') => void
  /** Channels sent to the overlay window, in order. */
  sent: string[]
  hides: () => number
  overlaySender: unknown
  historySaves: unknown[]
  historyChangedCount: () => number
} {
  const pttHandlers = new Map<string, () => void>()
  const pushToTalk = { on: (event: string, handler: () => void) => pttHandlers.set(event, handler) }
  const historySaves: unknown[] = []
  const historyStore = {
    save: (entry: unknown) => {
      historySaves.push(entry)
      return { id: 'entry-1' }
    }
  }
  let historyChanged = 0

  const sent: string[] = []
  let hideCount = 0
  const overlayWebContents = { send: (channel: string) => sent.push(channel) }
  const overlayWindow = {
    webContents: overlayWebContents,
    isDestroyed: () => false,
    hide: () => {
      hideCount++
    }
  }

  let resultHandler: ((event: unknown, payload: ResultPayload) => void) | null = null
  const ipcMain = {
    on: (channel: string, handler: (event: unknown, payload: ResultPayload) => void) => {
      if (channel === IPC.overlay.result) resultHandler = handler
    }
  }

  new OverlayController(
    pushToTalk as never,
    () => overlayWindow as never,
    { get: () => ({ pushToTalk: pushToTalkSettings }) } as never,
    historyStore as never,
    () => {
      historyChanged++
    },
    ipcMain as never
  )

  const sendResult = (payload: ResultPayload, sender: unknown = overlayWebContents): void => {
    if (!resultHandler) throw new Error('IPC.overlay.result handler was never registered')
    resultHandler({ sender }, payload)
  }

  return {
    deliverResult: async (payload, sender = overlayWebContents) => {
      sendResult(payload, sender)
      // handleResult is async and fired with `void` - let its microtasks run.
      await Promise.resolve()
      await Promise.resolve()
    },
    sendResult: (payload) => sendResult(payload),
    emitPtt: (event) => {
      const handler = pttHandlers.get(event)
      if (!handler) throw new Error(`no handler registered for ${event}`)
      handler()
    },
    sent,
    hides: () => hideCount,
    overlaySender: overlayWebContents,
    historySaves,
    historyChangedCount: () => historyChanged
  }
}

/**
 * Regression tests for the "invented dictation" bug's most destructive
 * consequence.
 *
 * When a push-to-talk hold captured no speech, the transcript came back
 * empty, the cleanup model invented a sentence to fill the void ("I want to
 * go to the store." - observed verbatim in a real user's history), and this
 * controller then copied that sentence to the clipboard and, with auto-paste
 * on, typed it into whatever window the user happened to be focused on.
 *
 * The upstream fix (never calling a rewrite model with blank input) means
 * the payload now arrives here empty instead of invented. This is the
 * backstop for that: an empty result must be inert. Note that on this path
 * "do nothing" is not merely a missed feature - `copyAndPaste` would
 * *overwrite* whatever the user already had on their clipboard with an
 * empty string, so a silent no-speech hold would silently cost them
 * unrelated data.
 */
describe('OverlayController - a hold that captured no speech is inert', () => {
  beforeEach(() => {
    copyAndPaste.mockReset()
    copyAndPaste.mockResolvedValue({ copied: true, pasted: true, message: null })
  })

  const empties = ['', '   ', '\n', ' \t\r\n ']

  for (const cleanedText of empties) {
    it(`does not touch the clipboard or history for ${JSON.stringify(cleanedText)}`, async () => {
      const { deliverResult, historySaves, historyChangedCount } = makeController()
      await deliverResult({ rawTranscript: '', cleanedText, durationMs: 1200 })

      expect(copyAndPaste).not.toHaveBeenCalled()
      expect(historySaves).toEqual([])
      expect(historyChangedCount()).toBe(0)
    })
  }

  it('still copies, pastes and records a real dictation', async () => {
    const { deliverResult, historySaves, historyChangedCount } = makeController()
    await deliverResult({
      rawTranscript: 'hello there',
      cleanedText: 'Hello there.',
      durationMs: 1200
    })

    expect(copyAndPaste).toHaveBeenCalledTimes(1)
    expect(copyAndPaste.mock.calls[0][1]).toBe('Hello there.')
    expect(historySaves).toHaveLength(1)
    expect(historyChangedCount()).toBe(1)
  })

  it('does not touch the clipboard or history when the dictation failed outright', async () => {
    const { deliverResult, historySaves } = makeController()
    await deliverResult({
      rawTranscript: '',
      cleanedText: '',
      durationMs: 0,
      error: 'Microphone capture failed: NotAllowedError'
    })

    expect(copyAndPaste).not.toHaveBeenCalled()
    expect(historySaves).toEqual([])
  })
})

/**
 * Dictating twice into the same field used to run the two together, because
 * nothing in a cleaned transcript ends in whitespace and the caret lands
 * flush against the last character. See PushToTalkSettings.trailingSpace.
 */
describe('OverlayController - trailing space', () => {
  beforeEach(() => {
    copyAndPaste.mockReset()
    copyAndPaste.mockResolvedValue({ copied: true, pasted: true, message: null })
  })

  const withSpace = { autoPaste: true, trailingSpace: true }

  it('appends one space to the copied text when enabled', async () => {
    const { deliverResult } = makeController(withSpace)
    await deliverResult({ rawTranscript: 'hi', cleanedText: 'Hello there.', durationMs: 1200 })
    expect(copyAndPaste.mock.calls[0][1]).toBe('Hello there. ')
  })

  it('appends exactly one, however the transcript already ended', async () => {
    for (const cleanedText of ['Hello there. ', 'Hello there.\n', 'Hello there.\t  ']) {
      copyAndPaste.mockClear()
      const { deliverResult } = makeController(withSpace)
      await deliverResult({ rawTranscript: 'hi', cleanedText, durationMs: 1200 })
      expect(copyAndPaste.mock.calls[0][1]).toBe('Hello there. ')
    }
  })

  it('leaves the text alone when disabled', async () => {
    const { deliverResult } = makeController({ autoPaste: true, trailingSpace: false })
    await deliverResult({ rawTranscript: 'hi', cleanedText: 'Hello there.', durationMs: 1200 })
    expect(copyAndPaste.mock.calls[0][1]).toBe('Hello there.')
  })

  /**
   * The space exists to separate this dictation from the next one in some
   * other app's text field. Storing it would put it in front of the user
   * every time they read the entry back, copy it, or transform it.
   */
  it('never reaches history', async () => {
    const { deliverResult, historySaves } = makeController(withSpace)
    await deliverResult({ rawTranscript: 'hi', cleanedText: 'Hello there.', durationMs: 1200 })
    expect(historySaves[0]).toMatchObject({
      cleanedText: 'Hello there.',
      displayText: 'Hello there.'
    })
  })

  it('still leaves a no-speech hold entirely inert', async () => {
    const { deliverResult, historySaves } = makeController(withSpace)
    await deliverResult({ rawTranscript: '', cleanedText: '   ', durationMs: 1200 })
    // The blank-result guard runs before the padding, so this can never
    // become a lone space written over the user's clipboard.
    expect(copyAndPaste).not.toHaveBeenCalled()
    expect(historySaves).toEqual([])
  })
})

/**
 * The preload hands `overlay.sendResult` to every window, and a result is
 * pasted into whatever the user is typing in. Only the overlay may send one.
 */
describe('OverlayController - who may send a result', () => {
  beforeEach(() => {
    copyAndPaste.mockReset()
    copyAndPaste.mockResolvedValue({ copied: true, pasted: true, message: null })
    vi.mocked(log.warn).mockClear()
  })

  const payload = { rawTranscript: 'hi', cleanedText: 'Hi.', durationMs: 1000 }

  it('drops a result from any other window, and says so', async () => {
    const { deliverResult, historySaves } = makeController()
    await deliverResult(payload, { id: 'main-window-webcontents' })

    expect(copyAndPaste).not.toHaveBeenCalled()
    expect(historySaves).toEqual([])
    expect(log.warn).toHaveBeenCalledTimes(1)
  })

  it('drops a result with no sender at all', async () => {
    const { deliverResult } = makeController()
    await deliverResult(payload, null)
    expect(copyAndPaste).not.toHaveBeenCalled()
  })

  it('accepts the overlay window', async () => {
    const { deliverResult } = makeController()
    await deliverResult(payload)
    expect(copyAndPaste).toHaveBeenCalledTimes(1)
  })

  it('drops a malformed payload from the overlay', async () => {
    const { deliverResult, historySaves } = makeController()
    await deliverResult({ rawTranscript: 'hi' } as never)
    await deliverResult(null as never)
    expect(copyAndPaste).not.toHaveBeenCalled()
    expect(historySaves).toEqual([])
    expect(log.warn).toHaveBeenCalled()
  })
})

/**
 * A slow cleanup can outlast the user's next key press. Its result carries no
 * hold id, so the controller judges it by whether a hold is active (or has
 * started since it arrived). Either way the words are still pasted and filed -
 * only the pill is off limits, because it now shows the newer hold.
 */
describe('OverlayController - a result that outlives its hold', () => {
  const result = { rawTranscript: 'hello', cleanedText: 'Hello.', durationMs: 1000 }

  beforeEach(() => {
    vi.useFakeTimers()
    copyAndPaste.mockReset()
    copyAndPaste.mockResolvedValue({ copied: true, pasted: true, message: null })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('shows the paste status and hides the pill after a normal hold', async () => {
    const { emitPtt, deliverResult, sent, hides } = makeController()
    emitPtt('hold-start')
    emitPtt('hold-end')
    await deliverResult(result)

    expect(sent).toEqual([IPC.overlay.pttStart, IPC.overlay.pttStop, IPC.overlay.pasteStatus])
    vi.advanceTimersByTime(2500)
    expect(sent.at(-1)).toBe(IPC.overlay.reset)
    expect(hides()).toBe(1)
  })

  it('still pastes and records, but leaves the pill alone, when a newer hold is active', async () => {
    const { emitPtt, deliverResult, sent, hides, historySaves } = makeController()
    emitPtt('hold-start')
    emitPtt('hold-end')
    emitPtt('hold-start') // the next dictation begins while the first one is still cleaning up
    sent.length = 0

    await deliverResult(result)

    expect(copyAndPaste).toHaveBeenCalledTimes(1)
    expect(historySaves).toHaveLength(1)
    // Not the paste badge over the live recording...
    expect(sent).toEqual([])
    // ...and not a hide, or the `reset` that follows it, mid-dictation.
    vi.advanceTimersByTime(60_000)
    expect(sent).toEqual([])
    expect(hides()).toBe(0)
  })

  it('leaves the pill alone when the newer hold starts while the paste is in flight', async () => {
    const { emitPtt, sendResult, sent, hides, historySaves } = makeController()
    let finishPaste: (outcome: unknown) => void = () => {}
    copyAndPaste.mockReturnValue(new Promise((resolve) => (finishPaste = resolve)))

    emitPtt('hold-start')
    emitPtt('hold-end')
    sendResult(result)
    await Promise.resolve()
    expect(copyAndPaste).toHaveBeenCalledTimes(1)

    emitPtt('hold-start')
    sent.length = 0
    finishPaste({ copied: true, pasted: true, message: null })
    await Promise.resolve()
    await Promise.resolve()

    expect(historySaves).toHaveLength(1)
    expect(sent).toEqual([])
    vi.advanceTimersByTime(60_000)
    expect(sent).toEqual([])
    expect(hides()).toBe(0)
  })

  it('also leaves the pill alone when the newer hold already came and went before the paste finished', async () => {
    const { emitPtt, sendResult, sent, hides } = makeController()
    let finishPaste: (outcome: unknown) => void = () => {}
    copyAndPaste.mockReturnValue(new Promise((resolve) => (finishPaste = resolve)))

    emitPtt('hold-start')
    emitPtt('hold-end')
    sendResult(result)
    await Promise.resolve()
    emitPtt('hold-start')
    emitPtt('hold-end')
    sent.length = 0
    finishPaste({ copied: true, pasted: true, message: null })
    await Promise.resolve()
    await Promise.resolve()

    expect(sent).toEqual([])
    // The second hold's own stuck-result timer is the only one left running.
    vi.advanceTimersByTime(30_000)
    expect(sent).toEqual([IPC.overlay.reset])
    expect(hides()).toBe(1)
  })

  it('does not let an older failure hide a newer hold', async () => {
    const { emitPtt, deliverResult, sent, hides } = makeController()
    emitPtt('hold-start')
    emitPtt('hold-end')
    emitPtt('hold-start')
    sent.length = 0

    await deliverResult({ rawTranscript: '', cleanedText: '', durationMs: 0, error: 'boom' })
    await deliverResult({ rawTranscript: '', cleanedText: '', durationMs: 0 })
    vi.advanceTimersByTime(60_000)

    expect(sent).toEqual([])
    expect(hides()).toBe(0)
  })

  it('cancels the previous stuck-result timer when a new hold starts', () => {
    const { emitPtt, sent } = makeController()
    emitPtt('hold-start')
    emitPtt('hold-end')
    emitPtt('hold-start')
    vi.advanceTimersByTime(60_000)
    expect(sent).not.toContain(IPC.overlay.reset)
  })

  it('treats an accidental tap as the end of the hold, so the next result is shown', async () => {
    const { emitPtt, deliverResult, sent } = makeController()
    emitPtt('hold-start')
    emitPtt('accidental-tap')
    sent.length = 0
    await deliverResult(result)
    expect(sent).toEqual([IPC.overlay.pasteStatus])
  })
})

/**
 * Results name no hold and do not arrive in hold order, so the controller
 * counts the holds still owed one. The pill is only a result's to touch when
 * none are left - otherwise an old result's hide timer replaces the stuck
 * timer of a hold that is still being transcribed.
 */
describe('OverlayController - holds still awaiting their result', () => {
  const first = { rawTranscript: 'hello', cleanedText: 'Hello.', durationMs: 1000 }
  const second = { rawTranscript: 'again', cleanedText: 'Again.', durationMs: 1000 }

  beforeEach(() => {
    vi.useFakeTimers()
    copyAndPaste.mockReset()
    copyAndPaste.mockResolvedValue({ copied: true, pasted: true, message: null })
    vi.mocked(log.warn).mockClear()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  /** Hold 1 ended and is cleaning up; hold 2 started and ended before hold 1's result landed. */
  function twoEndedHolds(): ReturnType<typeof makeController> {
    const c = makeController()
    c.emitPtt('hold-start')
    c.emitPtt('hold-end')
    c.emitPtt('hold-start')
    c.emitPtt('hold-end')
    c.sent.length = 0
    return c
  }

  it('does not let hold 1 result hide the pill while hold 2 is still awaiting its own', async () => {
    const { deliverResult, sent, hides, historySaves } = twoEndedHolds()

    await deliverResult(first)

    // Hold 1 is still pasted and filed...
    expect(copyAndPaste).toHaveBeenCalledTimes(1)
    expect(historySaves).toHaveLength(1)
    // ...but it neither flashes its badge over hold 2's pill nor replaces
    // hold 2's stuck timer with a 2.5 s one.
    expect(sent).toEqual([])
    vi.advanceTimersByTime(2500 + 100)
    expect(sent).toEqual([])
    expect(hides()).toBe(0)
  })

  it('keeps hold 2 stuck-result timer running, and says so when it fires', async () => {
    const { deliverResult, sent, hides } = twoEndedHolds()
    await deliverResult(first)

    vi.advanceTimersByTime(30_000)

    expect(sent).toEqual([IPC.overlay.reset])
    expect(hides()).toBe(1)
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('no result'))
  })

  it('shows the paste status and hides once the last awaited result arrives', async () => {
    const { deliverResult, sent, hides } = twoEndedHolds()
    await deliverResult(first)
    await deliverResult(second)

    expect(sent).toEqual([IPC.overlay.pasteStatus])
    vi.advanceTimersByTime(2500)
    expect(sent.at(-1)).toBe(IPC.overlay.reset)
    expect(hides()).toBe(1)
    // The stuck timer was replaced, not left to fire a warning on top.
    vi.advanceTimersByTime(60_000)
    expect(hides()).toBe(1)
    expect(log.warn).not.toHaveBeenCalled()
  })

  it('does not mind which hold reports first', async () => {
    const { deliverResult, sent, hides } = twoEndedHolds()
    // Hold 2 never went live, so it reports at once, ahead of hold 1's slow cleanup.
    await deliverResult({ rawTranscript: '', cleanedText: '', durationMs: 0, error: 'no capture' })
    expect(sent).toEqual([])
    vi.advanceTimersByTime(5000)
    expect(hides()).toBe(0)

    await deliverResult(first)
    expect(sent).toEqual([IPC.overlay.pasteStatus])
  })

  it('writes off a result that never came, so the next dictation still frees the pill', async () => {
    const { emitPtt, deliverResult, sent } = makeController()
    emitPtt('hold-start')
    emitPtt('hold-end')
    vi.advanceTimersByTime(30_000)
    sent.length = 0

    emitPtt('hold-start')
    emitPtt('hold-end')
    await deliverResult(first)

    expect(sent).toContain(IPC.overlay.pasteStatus)
  })
})

/**
 * A start that fails with the key still down reports straight away, from
 * inside the hold - and nothing else is sent for that hold, release included.
 * That one result is what takes the pill down.
 */
describe('OverlayController - a start that failed while the key was held', () => {
  const failed = {
    rawTranscript: '',
    cleanedText: '',
    durationMs: 0,
    error: 'Microphone capture failed: NotAllowedError'
  }

  beforeEach(() => {
    vi.useFakeTimers()
    copyAndPaste.mockReset()
    copyAndPaste.mockResolvedValue({ copied: true, pasted: true, message: null })
    vi.mocked(log.warn).mockClear()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('hides the pill for the error even though the key is still down', async () => {
    const { emitPtt, deliverResult, sent, hides } = makeController()
    emitPtt('hold-start')
    sent.length = 0

    await deliverResult(failed)
    // No paste status: nothing was pasted.
    expect(sent).toEqual([])
    vi.advanceTimersByTime(2500)

    expect(sent).toEqual([IPC.overlay.reset])
    expect(hides()).toBe(1)
    expect(copyAndPaste).not.toHaveBeenCalled()
  })

  it('expects nothing more at the release, so no stuck-result warning follows', async () => {
    const { emitPtt, deliverResult, sent, hides } = makeController()
    emitPtt('hold-start')
    await deliverResult(failed)
    vi.advanceTimersByTime(2500)
    expect(hides()).toBe(1)

    emitPtt('hold-end')
    sent.length = 0
    vi.advanceTimersByTime(60_000)

    expect(sent).toEqual([])
    expect(hides()).toBe(1)
    expect(log.warn).not.toHaveBeenCalled()
  })

  it('leaves the next hold counted as normal', async () => {
    const { emitPtt, deliverResult, sent } = makeController()
    emitPtt('hold-start')
    await deliverResult(failed)
    emitPtt('hold-end')

    emitPtt('hold-start')
    emitPtt('hold-end')
    sent.length = 0
    await deliverResult({ rawTranscript: 'hello', cleanedText: 'Hello.', durationMs: 1000 })

    expect(sent).toEqual([IPC.overlay.pasteStatus])
  })

  it('does not hide a recording for an error that belongs to an earlier hold', async () => {
    const { emitPtt, deliverResult, sent, hides } = makeController()
    emitPtt('hold-start')
    emitPtt('hold-end') // hold 1, still cleaning up
    emitPtt('hold-start') // hold 2, recording
    sent.length = 0

    await deliverResult(failed) // hold 1's failure
    vi.advanceTimersByTime(60_000)

    expect(sent).toEqual([])
    expect(hides()).toBe(0)
  })

  it('still hides when the release gets in ahead of the error', async () => {
    const { emitPtt, deliverResult, sent, hides } = makeController()
    emitPtt('hold-start')
    emitPtt('hold-end')
    sent.length = 0

    await deliverResult(failed)
    vi.advanceTimersByTime(2500)

    expect(sent).toEqual([IPC.overlay.reset])
    expect(hides()).toBe(1)
  })
})

/**
 * Cleanup failing after transcription succeeded used to cost the user the
 * whole dictation: the renderer sent an empty transcript and main pasted and
 * recorded nothing. The raw words are now sent with the error.
 */
describe('OverlayController - cleanup failed but the transcript is in hand', () => {
  beforeEach(() => {
    copyAndPaste.mockReset()
    copyAndPaste.mockResolvedValue({ copied: true, pasted: true, message: null })
    vi.mocked(log.error).mockClear()
  })

  const cleanupFailed = {
    rawTranscript: 'um hello there',
    cleanedText: '',
    durationMs: 3000,
    error: 'cleanup failed: engine died'
  }

  it('pastes the raw transcript', async () => {
    const { deliverResult } = makeController()
    await deliverResult(cleanupFailed)
    expect(copyAndPaste).toHaveBeenCalledTimes(1)
    expect(copyAndPaste.mock.calls[0][1]).toBe('um hello there')
  })

  it('records it in history with an empty cleanedText, so nothing claims a cleanup', async () => {
    const { deliverResult, historySaves, historyChangedCount } = makeController()
    await deliverResult(cleanupFailed)
    expect(historySaves).toEqual([
      expect.objectContaining({
        rawTranscript: 'um hello there',
        cleanedText: '',
        displayText: 'um hello there',
        wordCount: 3
      })
    ])
    expect(historyChangedCount()).toBe(1)
  })

  it('logs the failure', async () => {
    const { deliverResult } = makeController()
    await deliverResult(cleanupFailed)
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('engine died'))
  })

  it('still applies the trailing space to the pasted raw text', async () => {
    const { deliverResult } = makeController({ autoPaste: true, trailingSpace: true })
    await deliverResult(cleanupFailed)
    expect(copyAndPaste.mock.calls[0][1]).toBe('um hello there ')
  })

  it('shows the paste status like any other result', async () => {
    const { emitPtt, deliverResult, sent } = makeController()
    emitPtt('hold-start')
    emitPtt('hold-end')
    await deliverResult(cleanupFailed)
    expect(sent).toContain(IPC.overlay.pasteStatus)
  })

  it('an error with no transcript at all still pastes and records nothing', async () => {
    const { deliverResult, historySaves } = makeController()
    await deliverResult({ rawTranscript: '', cleanedText: '', durationMs: 0, error: 'boom' })
    expect(copyAndPaste).not.toHaveBeenCalled()
    expect(historySaves).toEqual([])
  })

  it('files history before the clipboard is touched, so a failed paste cannot lose the words', async () => {
    const { deliverResult, historySaves } = makeController()
    copyAndPaste.mockRejectedValue(new Error('clipboard busy'))
    await deliverResult({ rawTranscript: 'hi', cleanedText: 'Hi.', durationMs: 1000 })
    expect(historySaves).toHaveLength(1)
    // ...and the failure is logged rather than left as an unhandled rejection.
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('clipboard busy'))
  })
})
