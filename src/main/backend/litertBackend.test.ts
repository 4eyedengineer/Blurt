import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../log', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}))

import { log } from '../log'
import {
  DEFAULT_PARTIAL_INTERVAL_MS,
  DEFAULT_PARTIAL_WINDOW_MS,
  DEFAULT_PARTIAL_WINDOW_OVERLAP_MS,
  FINAL_PASS_SEGMENT_MS,
  LitertBackend
} from './litertBackend'
import { MAX_CLEANUP_CHARS } from './textChunker'
import { PCM_SAMPLE_RATE } from '../../shared/backend'

/** Encodes one OpenAI-style `chat.completion.chunk` SSE event carrying `delta`. */
function sseChunk(delta: string): string {
  return `data: ${JSON.stringify({ choices: [{ delta: { content: delta } }] })}\n\n`
}

/**
 * A fake streaming `text/event-stream` Response that yields `tokens` one at
 * a time, `delayMs` apart, then `[DONE]` - close enough to the real
 * sidecar's SSE shape (see litertWire.ts) to exercise LitertBackend's
 * `readSSEStream` for real, without a live server.
 */
function makeStreamingResponse(tokens: string[], delayMs = 5): Response {
  const encoder = new TextEncoder()
  let i = 0
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (i < tokens.length) {
        await new Promise((r) => setTimeout(r, delayMs))
        controller.enqueue(encoder.encode(sseChunk(tokens[i])))
        i++
      } else {
        controller.enqueue(encoder.encode('data: [DONE]\n\n'))
        controller.close()
      }
    }
  })
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' }
  })
}

/** `ms` milliseconds of non-silent PCM16 (a constant tone) - clears the RMS silence guard. */
function tone(ms: number): Int16Array {
  return new Int16Array(Math.round((ms * PCM_SAMPLE_RATE) / 1000)).fill(5000)
}

/**
 * A response from the speech-recognition route (see resources/asr.py and
 * LitertBackend.transcribeAudio). Transcription no longer goes through
 * chat-completions at all - the recogniser answers with one plain JSON
 * object rather than an SSE token stream.
 */
function makeTranscriptResponse(text: string): Response {
  return new Response(JSON.stringify({ text }), {
    status: 200,
    headers: { 'content-type': 'application/json' }
  })
}

/**
 * A transcription response that takes `delayMs` to arrive, for the tests
 * that need a tick still in flight when endSession is called. The delay is
 * in the body stream rather than around the fetch itself, so the request is
 * genuinely issued and pending - which is the condition under test.
 */
function makeSlowTranscriptResponse(text: string, delayMs: number): Response {
  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    async start(controller) {
      await new Promise((r) => setTimeout(r, delayMs))
      controller.enqueue(encoder.encode(JSON.stringify({ text })))
      controller.close()
    }
  })
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'application/json' }
  })
}

/** Extracts the ms-duration of the WAV a captured transcription call sent. */
function audioMsFromFetchCall(call: unknown[]): number {
  const init = call[1] as RequestInit
  const body = JSON.parse(init.body as string) as { wav?: string }
  if (!body.wav) throw new Error('no wav in transcription request body')
  const wavBytes = Buffer.from(body.wav, 'base64').length
  const pcmBytes = wavBytes - 44
  return (pcmBytes / 2 / PCM_SAMPLE_RATE) * 1000
}

describe('LitertBackend - endSession reusing an in-flight partial tick', () => {
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  /**
   * endSession once reused an in-flight tick's result for short recordings,
   * to avoid a second identical request. That was removed when ticks and the
   * final pass briefly ran on different models, and is deliberately left
   * removed now they share one again: the recogniser answers in ~330ms, so
   * the redundant call this saved is no longer worth the coupling between
   * endSession and whatever a tick happens to have in flight.
   */
  it('runs its own final pass rather than reusing an in-flight tick', async () => {
    fetchMock.mockResolvedValue(makeTranscriptResponse('The history'))

    const partials: string[] = []
    const backend = new LitertBackend({
      getBaseUrl: () => 'http://test-sidecar',
      modelId: 'e2b',
      partialIntervalMs: 50,
      streamThrottleMs: 1,
      requestTimeoutMs: 5000
    })
    backend.onPartialTranscript((_sid, text) => partials.push(text))

    const sessionId = await backend.startSession()

    // One chunk representing 60ms of audio (> partialIntervalMs=50) fires a
    // tick synchronously (its fetch() call has been issued, but the fake
    // stream above hasn't resolved any tokens yet - see the delay).
    backend.pushAudio(sessionId, tone(60))

    // No further pushAudio calls - endSession is called with the exact same
    // buffer the in-flight tick already snapshotted.
    const final = await backend.endSession(sessionId)

    expect(final).toBe('The history')
    expect(partials).toContain('The history')

    // The tick, then a distinct final request - not one reused for both.
    expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2)
    for (const call of fetchMock.mock.calls) {
      expect(String(call[0])).toBe('http://test-sidecar/blurt/transcribe')
    }
  })

  it('still emits the in-flight tick even though the session is already ended (no silent suppression)', async () => {
    fetchMock.mockResolvedValue(makeTranscriptResponse('Hello world'))

    const partials: string[] = []
    const backend = new LitertBackend({
      getBaseUrl: () => 'http://test-sidecar',
      modelId: 'e2b',
      partialIntervalMs: 50,
      streamThrottleMs: 1,
      requestTimeoutMs: 5000
    })
    backend.onPartialTranscript((_sid, text) => partials.push(text))

    const sessionId = await backend.startSession()
    backend.pushAudio(sessionId, tone(60))

    await backend.endSession(sessionId)

    // The guarded behaviour: a tick that was still in flight when the
    // session ended must still deliver its result, rather than being
    // dropped by the `!session.ended` check that used to sit here.
    //
    // This used to assert progressive emissions ("Hello" arriving before
    // " world"), which was a property of streaming an SSE token feed from
    // the chat model. The recogniser answers with a whole window at a time
    // (see LitertBackend.transcribeAudio), so one tick is one emission by
    // construction and the old assertion could only ever fail. What it was
    // really protecting - that the emission happens at all after `ended` -
    // is unchanged and is what is asserted now.
    expect(partials).toContain('Hello world')
  })

  it('falls back to a fresh final re-transcription when more audio arrives after the in-flight tick snapshot', async () => {
    let call = 0
    fetchMock.mockImplementation(async () => {
      call++
      return call === 1
        ? makeSlowTranscriptResponse('Hello', 30)
        : makeTranscriptResponse('Hello world')
    })

    const backend = new LitertBackend({
      getBaseUrl: () => 'http://test-sidecar',
      modelId: 'e2b',
      partialIntervalMs: 50,
      streamThrottleMs: 1,
      requestTimeoutMs: 5000
    })

    const sessionId = await backend.startSession()
    backend.pushAudio(sessionId, tone(60)) // fires tick #1 (slow, 30ms/token)
    backend.pushAudio(sessionId, tone(20)) // more audio arrives before endSession

    const final = await backend.endSession(sessionId)

    expect(final).toBe('Hello world')
    // Correctness requires a second request here (the first tick's snapshot
    // didn't include the second chunk) - two fetches is expected/correct in
    // this case, unlike the no-new-audio case above.
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})

describe('LitertBackend - rolling-window partial ticks', () => {
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  /**
   * Regression test for the "unbounded per-tick cost" finding: before the
   * rolling-window fix, every partial tick re-transcribed the ENTIRE session
   * buffer, so the audio
   * sent to the model grew linearly with session length. Feeds a session
   * far longer than one window's worth of audio and asserts every request's
   * WAV payload stays bounded by `partialWindowMs`, never approaching the
   * full session length.
   */
  it("keeps every partial tick's request audio bounded by partialWindowMs, regardless of total session length", async () => {
    fetchMock.mockImplementation(async () => makeTranscriptResponse('word'))

    const partialWindowMs = 1000
    const backend = new LitertBackend({
      getBaseUrl: () => 'http://test-sidecar',
      modelId: 'e2b',
      partialIntervalMs: 300,
      partialWindowMs,
      partialWindowOverlapMs: 200,
      minPartialIdleGapMs: 0,
      streamThrottleMs: 1,
      requestTimeoutMs: 5000
    })

    const sessionId = await backend.startSession()
    const chunkMs = 300

    // 10 pushes x 300ms = 3000ms of audio total - 3x the window size.
    for (let i = 0; i < 10; i++) {
      backend.pushAudio(sessionId, tone(chunkMs))
      await new Promise((r) => setTimeout(r, 20))
    }

    expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(9)

    const audioMsPerCall = fetchMock.mock.calls.map((call) => audioMsFromFetchCall(call))
    for (const ms of audioMsPerCall) {
      // A little rounding slack; must never approach the 3000ms total.
      expect(ms).toBeLessThanOrEqual(partialWindowMs + 5)
    }

    // The whole point: window size does not grow with session length - the
    // last tick's window is not meaningfully bigger than an earlier one
    // taken once the window has already kicked in.
    const laterCalls = audioMsPerCall.slice(3)
    for (const ms of laterCalls) {
      expect(ms).toBeLessThanOrEqual(partialWindowMs + 5)
    }
  })

  /**
   * End-to-end check that committed text from earlier windows survives
   * across ticks and gets correctly stitched with each new window's raw
   * transcript (see transcriptStitcher.ts) - i.e. the live displayed text is
   * always the full transcript-so-far, not just whatever the current
   * (bounded) window covers.
   */
  it("stitches committed text from earlier windows with each new window's transcript", async () => {
    // One word per 20ms of audio: hello[0,20) world[20,40) how[40,60)
    // are[60,80) you[80,100) doing[100,120) today[120,140) please[140,160)
    // continue[160,180) now[180,200). Each entry below is what a recogniser
    // handed that tick's window would say.
    const rawPerTick = [
      'hello world', // tick1: window [0,40)
      'hello world how are', // tick2: window [0,80)
      'are you doing', // tick3: window [60,120)
      'are you doing today please', // tick4: window [60,160)
      'please continue now' // tick5: window [140,200)
    ]
    let call = 0
    fetchMock.mockImplementation(async () => makeTranscriptResponse(rawPerTick[call++]))

    const backend = new LitertBackend({
      getBaseUrl: () => 'http://test-sidecar',
      modelId: 'e2b',
      partialIntervalMs: 40,
      partialWindowMs: 100,
      partialWindowOverlapMs: 20,
      minPartialIdleGapMs: 0,
      streamThrottleMs: 1,
      requestTimeoutMs: 5000
    })

    const partials: string[] = []
    const sessionId = await backend.startSession()
    backend.onPartialTranscript((_sid, text) => partials.push(text))

    for (let i = 0; i < 5; i++) {
      backend.pushAudio(sessionId, tone(40))
      await new Promise((r) => setTimeout(r, 20))
    }

    expect(fetchMock).toHaveBeenCalledTimes(5)
    // Each raw window transcript naturally re-says the tail of what's
    // already committed (since the windows overlap in audio) -
    // stitchTranscript should dedupe that overlap every time, so the final
    // displayed text reads as one continuous transcript with no repeats.
    expect(partials[partials.length - 1]).toBe(
      'hello world how are you doing today please continue now'
    )
  })

  /**
   * A window that decodes to nothing used to cost the live transcript
   * everything since the last commit, permanently.
   *
   * `stitchTranscript(committed, '')` returns `committed`, so an empty window
   * transcript was stored as the commit candidate (dropping every word the
   * uncommitted region had already shown) while `lastTickAudioMs` still
   * advanced to that tick's audio position. The next commit promoted the two
   * together: a boundary saying "final up to here" attached to text that
   * stopped up to a whole window earlier. Committed text is never re-decoded,
   * so those words were gone.
   *
   * The recogniser returns '' for any window it cannot make out - a pause, a
   * breath, a cough - none of which the RMS silence guard catches, so this is
   * an ordinary event rather than an edge case.
   */
  it('does not lose committed words when one window decodes to nothing', async () => {
    // Same 20ms-per-word audio as the test above. Tick 3's window decodes to
    // nothing; ticks 4 and 5 then have to carry on as if it had never fired.
    const rawPerTick = [
      'hello world', // tick1: window [0,40)
      'hello world how are', // tick2: window [0,80)
      '', // tick3: window [60,120) - undecodable
      'are you doing today please', // tick4: window [60,160)
      'please continue now' // tick5: window [140,200)
    ]
    let call = 0
    fetchMock.mockImplementation(async () => makeTranscriptResponse(rawPerTick[call++]))

    const backend = new LitertBackend({
      getBaseUrl: () => 'http://test-sidecar',
      modelId: 'e2b',
      partialIntervalMs: 40,
      partialWindowMs: 100,
      partialWindowOverlapMs: 20,
      minPartialIdleGapMs: 0,
      streamThrottleMs: 1,
      requestTimeoutMs: 5000
    })

    const partials: string[] = []
    const sessionId = await backend.startSession()
    backend.onPartialTranscript((_sid, text) => partials.push(text))

    for (let i = 0; i < 5; i++) {
      backend.pushAudio(sessionId, tone(40))
      await new Promise((r) => setTimeout(r, 20))
    }

    expect(fetchMock).toHaveBeenCalledTimes(5)
    // Previously: 'hello world doing today please continue now' - "how are
    // you" deleted by the empty tick, three words the speaker actually said.
    expect(partials[partials.length - 1]).toBe(
      'hello world how are you doing today please continue now'
    )
    // The empty tick must not reach the renderer either: shown on its own it
    // would rewind the teleprompter to the last commit boundary and then jump
    // forward again on the next tick. Five ticks, four updates.
    expect(partials).toHaveLength(4)
    expect(partials.every((p, i) => i === 0 || p.length >= partials[i - 1].length)).toBe(true)
  })

  /**
   * The opening seconds of a dictation used to be decided by the tick that
   * knew least about them, and then kept.
   *
   * Committing means "never decoded again", and the only thing that can force
   * it is audio scrolling out of the window. The old rule did not check that:
   * with the window still covering the whole session, `plainWindowStartMs` is
   * 0 and `0 + overlap > committedAudioMs` is true on the very first tick, so
   * whatever the recogniser made of the first few hundred milliseconds was
   * frozen and carried through the rest of the dictation. Replaying two real
   * captures through it produced a leading "Process." and a leading "Yeah."
   * that were never said, each from tick one, each permanent.
   *
   * A later tick hearing the same audio with seconds of context around it must
   * be allowed to overrule an earlier one.
   */
  it('lets a later tick overrule the first tick, while the window still covers the session', async () => {
    // Tick 1 hears 40ms on its own and guesses wrong. Every later window
    // still starts at 0, so it re-decodes that same audio with more context
    // and gets it right - which must be what the renderer ends up showing.
    const rawPerTick = [
      'process', // tick1: window [0,40) - a word that was never said
      'hello world how are', // tick2: window [0,80)
      'hello world how are you doing' // tick3: window [0,120)
    ]
    let call = 0
    fetchMock.mockImplementation(async () => makeTranscriptResponse(rawPerTick[call++]))

    const backend = new LitertBackend({
      getBaseUrl: () => 'http://test-sidecar',
      modelId: 'e2b',
      partialIntervalMs: 40,
      // Comfortably longer than the whole session, as the shipped 60s is for
      // 95% of real dictations.
      partialWindowMs: 10_000,
      partialWindowOverlapMs: 20,
      minPartialIdleGapMs: 0,
      streamThrottleMs: 1,
      requestTimeoutMs: 5000
    })

    const partials: string[] = []
    const sessionId = await backend.startSession()
    backend.onPartialTranscript((_sid, text) => partials.push(text))

    for (let i = 0; i < 3; i++) {
      backend.pushAudio(sessionId, tone(40))
      await new Promise((r) => setTimeout(r, 20))
    }

    expect(fetchMock).toHaveBeenCalledTimes(3)
    // Previously 'process hello world how are you doing' - tick 1's guess
    // committed, and then stitched in front of every later window forever.
    expect(partials[partials.length - 1]).toBe('hello world how are you doing')
    // Every tick saw the session from the start, so nothing was ever stitched.
    const windowMs = fetchMock.mock.calls.map((call) => audioMsFromFetchCall(call))
    expect(windowMs).toEqual([40, 80, 120])
  })

  /**
   * `partialWindowOverlapMs` exists so a word cut off at the commit boundary
   * is heard whole by the next window, and `stitchTranscript` has repeated
   * words to align the seam on. Both depend on the window genuinely reaching
   * back past the boundary.
   *
   * It did not, once per commit cycle. The window is anchored to "now" while
   * the overlap is measured back from the commit boundary, so as audio
   * accrued between commits the `partialWindowMs` cap ate into the overlap
   * from the front - by the tick before each commit it had shrunk from 800ms
   * to 200ms at the shipped constants. Committing a window's-worth of audio
   * earlier keeps the window pinned to `boundary - overlap` instead.
   *
   * Asserted through the one externally visible consequence: a tick whose
   * window has been clipped to exactly `partialWindowMs` is a tick that lost
   * overlap, because the cap is the only thing that clips it.
   */
  it('never lets the window cap eat into the overlap', async () => {
    fetchMock.mockImplementation(async () => makeTranscriptResponse('word'))

    // Scaled 1:10 from the shipped 700/3000/800 so the ratios that produce
    // the squeeze are preserved.
    const partialWindowMs = 300
    const backend = new LitertBackend({
      getBaseUrl: () => 'http://test-sidecar',
      modelId: 'e2b',
      partialIntervalMs: 70,
      partialWindowMs,
      partialWindowOverlapMs: 80,
      minPartialIdleGapMs: 0,
      streamThrottleMs: 1,
      requestTimeoutMs: 5000
    })

    const sessionId = await backend.startSession()
    for (let i = 0; i < 10; i++) {
      backend.pushAudio(sessionId, tone(70))
      await new Promise((r) => setTimeout(r, 20))
    }

    expect(fetchMock).toHaveBeenCalledTimes(10)
    const windowMs = fetchMock.mock.calls.map((call) => audioMsFromFetchCall(call))
    // Previously [70, 140, 210, 280, 150, 220, 290, 300, 150, 220] - the 300
    // is the clipped tick, and it is the one whose overlap had collapsed.
    //
    // The first four ticks now grow freely (70, 140, 210, 280) because no
    // audio has scrolled out of the window yet, so there is nothing to commit
    // and nothing to clip against - see `anyAudioScrolledOut`.
    expect(windowMs).toEqual([70, 140, 210, 280, 150, 220, 290, 150, 220, 290])
    for (const ms of windowMs) {
      expect(ms).toBeLessThan(partialWindowMs)
    }
  })
})

describe('LitertBackend - custom vocabulary', () => {
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function backendWithVocabulary(vocabulary: string[]): LitertBackend {
    return new LitertBackend({
      getBaseUrl: () => 'http://test-sidecar',
      modelId: 'e2b',
      getVocabulary: () => vocabulary,
      partialIntervalMs: 40,
      partialWindowMs: 100,
      partialWindowOverlapMs: 20,
      minPartialIdleGapMs: 0,
      streamThrottleMs: 1,
      requestTimeoutMs: 5000
    })
  }

  /**
   * Corrections are applied where audio becomes text, so the live transcript
   * carries them too. Fixing them only in the cleanup pass would leave the
   * term visibly wrong on screen for the whole utterance.
   */
  it('corrects the live transcript, not just the final text', async () => {
    fetchMock.mockImplementation(async () => makeTranscriptResponse('we tried Quin 30B today'))
    const backend = backendWithVocabulary(['Quin -> Qwen'])

    const partials: string[] = []
    const sessionId = await backend.startSession()
    backend.onPartialTranscript((_sid, text) => partials.push(text))

    backend.pushAudio(sessionId, tone(40))
    await new Promise((r) => setTimeout(r, 30))

    expect(partials[partials.length - 1]).toBe('we tried Qwen 30B today')
    await expect(backend.endSession(sessionId)).resolves.toBe('we tried Qwen 30B today')
  })

  /**
   * A correction has already been applied to the transcript by the time
   * cleanup runs, so repeating it in the prompt would spend budget asking the
   * model to fix something that is no longer there. Only plain spellings are
   * worth the tokens.
   */
  it('sends spellings to the cleanup prompt and keeps corrections out of it', async () => {
    fetchMock.mockImplementation(async () => makeStreamingResponse(['ok']))
    const backend = backendWithVocabulary(['Kubernetes', 'Quin -> Qwen'])

    await backend.cleanup('some text')

    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string) as {
      messages: Array<{ content: string }>
    }
    // Asserted on the hint line rather than the whole prompt: the prompt's
    // own number examples contain "->", so its absence proves nothing.
    const system = body.messages[0].content
    expect(system).toContain('Spell these terms this way wherever they appear: Kubernetes.')
    expect(system).not.toContain('Qwen')
    expect(system).not.toContain('Quin')
  })
})

describe('LitertBackend - spiral guard (minPartialIdleGapMs)', () => {
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  /**
   * Regression test for the "divergent spiral" finding: `msSinceLastPartial`
   * keeps accruing new audio ms while a tick is in flight (by design, see
   * partialTickScheduler.ts's doc comment), so the instant a tick completes
   * the backlog is often already far over the interval threshold - without
   * an idle-gap guard, the very next `pushAudio` call would launch another
   * tick immediately, with zero breathing room. Uses an injectable clock to
   * deterministically control "wall-clock time" independent of the fake
   * fetch's real async resolution.
   */
  it('does not launch the next tick until minPartialIdleGapMs has elapsed since the last completion', async () => {
    fetchMock.mockImplementation(async () => makeTranscriptResponse('word'))

    let currentNow = 1_000_000
    const backend = new LitertBackend({
      getBaseUrl: () => 'http://test-sidecar',
      modelId: 'e2b',
      partialIntervalMs: 50,
      minPartialIdleGapMs: 300,
      streamThrottleMs: 1,
      requestTimeoutMs: 5000,
      now: () => currentNow
    })

    const sessionId = await backend.startSession()

    // First tick: nothing has ever completed, so it launches immediately.
    backend.pushAudio(sessionId, tone(60))
    await new Promise((r) => setTimeout(r, 20))
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // A large backlog of "new" audio arrives, but the clock hasn't moved -
    // the idle gap since the first tick's completion is 0ms (< 300ms), so
    // this must NOT launch a second tick yet.
    backend.pushAudio(sessionId, tone(600))
    await new Promise((r) => setTimeout(r, 20))
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // Advance the clock past the idle gap and push a little more audio -
    // NOW the backlog is allowed to launch.
    currentNow += 300
    backend.pushAudio(sessionId, tone(60))
    await new Promise((r) => setTimeout(r, 20))
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})

describe('LitertBackend - endSession on a longer (multi-window) session', () => {
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  /**
   * Once a session has grown past one window's worth of audio (i.e.
   * `committedAudioMs > 0`), an in-flight partial tick's result only covers
   * the *current window*, not the whole buffer - reusing it the way short
   * sessions do (see the other describe block above) would silently skip
   * the "one accurate full-buffer final pass" `endSession` is supposed to
   * do for longer sessions. This asserts that extra full-buffer request
   * still happens, on top of (not instead of) the in-flight tick.
   */
  it('pays for one extra full-buffer final request rather than reusing an in-flight window tick', async () => {
    let call = 0
    fetchMock.mockImplementation(async () => {
      call++
      // The 4th call (the tick still in flight when endSession is invoked)
      // is deliberately slow, so it's still pending when we call endSession
      // right after triggering it.
      if (call === 4) return makeSlowTranscriptResponse('slow', 50)
      return makeTranscriptResponse(`word${call}`)
    })

    const backend = new LitertBackend({
      getBaseUrl: () => 'http://test-sidecar',
      modelId: 'e2b',
      partialIntervalMs: 40,
      partialWindowMs: 100,
      partialWindowOverlapMs: 20,
      minPartialIdleGapMs: 0,
      streamThrottleMs: 1,
      requestTimeoutMs: 5000
    })

    const sessionId = await backend.startSession()

    // 3 ticks complete normally (each awaited out before the next push).
    for (let i = 0; i < 3; i++) {
      backend.pushAudio(sessionId, tone(40))
      await new Promise((r) => setTimeout(r, 20))
    }
    expect(fetchMock).toHaveBeenCalledTimes(3)

    // By now the session has exceeded partialWindowMs (120ms > 100ms), so a
    // commit has happened and committedAudioMs > 0 - this is the "longer
    // session" case. Trigger tick #4 (slow) and immediately call endSession
    // with no further audio - the pre-fix code would have reused tick #4's
    // in-flight promise here; the fix must not.
    backend.pushAudio(sessionId, tone(40))
    const final = await backend.endSession(sessionId)

    expect(fetchMock).toHaveBeenCalledTimes(5) // 3 + the in-flight tick + one extra full pass
    expect(final).toBe('word5')
  })

  /**
   * The final pass used to be one request for the whole session however long
   * it was, and on a real 19m34s dictation the recogniser did not degrade, it
   * failed: `RUNTIME_EXCEPTION ... '/layers.0/self_attn/Add_2' ... 80070057
   * The parameter is incorrect`, from DirectML, on an attention matrix that
   * is quadratic in audio length. `endSession` fell back to the live
   * transcript, cleanup then blew Gemma's context on it, and twenty minutes
   * of speech produced nothing at all.
   *
   * So a buffer past `FINAL_PASS_SEGMENT_MS` is decoded in segments of that
   * length and stitched, exactly as the live path stitches its windows.
   */
  it('decodes a session longer than one segment in overlapping segments, and joins them', async () => {
    const perSegment = [
      'alpha bravo charlie',
      'charlie delta echo',
      'echo foxtrot golf',
      'golf hotel'
    ]
    let call = 0
    fetchMock.mockImplementation(async () => makeTranscriptResponse(perSegment[call++]))

    const backend = new LitertBackend({
      getBaseUrl: () => 'http://test-sidecar',
      modelId: 'e2b',
      // Far beyond the audio pushed below, so no partial tick ever fires and
      // every request counted here belongs to the final pass.
      partialIntervalMs: 10_000_000,
      partialWindowOverlapMs: 800,
      minPartialIdleGapMs: 0,
      streamThrottleMs: 1,
      requestTimeoutMs: 5000
    })

    const sessionId = await backend.startSession()
    // 200s of audio: three full segments and a short remainder.
    backend.pushAudio(sessionId, tone(200_000))
    const final = await backend.endSession(sessionId)

    expect(fetchMock).toHaveBeenCalledTimes(4)
    const segmentMs = fetchMock.mock.calls.map((call) => audioMsFromFetchCall(call))
    // Each segment is capped, and each after the first starts 800ms back
    // inside its predecessor so a word on the boundary is heard whole.
    expect(segmentMs).toEqual([60_000, 60_000, 60_000, 22_400])
    for (const ms of segmentMs) {
      expect(ms).toBeLessThanOrEqual(FINAL_PASS_SEGMENT_MS)
    }
    // The repeated word at each seam is deduped, not shown twice.
    expect(final).toBe('alpha bravo charlie delta echo foxtrot golf hotel')
  })

  /** A session that fits in one segment must still be one request. */
  it('sends a session shorter than one segment as a single request', async () => {
    fetchMock.mockImplementation(async () => makeTranscriptResponse('short and sweet'))

    const backend = new LitertBackend({
      getBaseUrl: () => 'http://test-sidecar',
      modelId: 'e2b',
      partialIntervalMs: 10_000_000,
      minPartialIdleGapMs: 0,
      streamThrottleMs: 1,
      requestTimeoutMs: 5000
    })

    const sessionId = await backend.startSession()
    backend.pushAudio(sessionId, tone(30_000))
    const final = await backend.endSession(sessionId)

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(final).toBe('short and sweet')
  })
})

/**
 * Regression tests for the invented-dictation bug.
 *
 * A real user's history.json contained two entries with an empty
 * `rawTranscript` (the transcription pass had correctly found no speech)
 * and `cleanedText: "I want to go to the store."` - a sentence nobody said,
 * manufactured by the cleanup pass when it was handed that empty string,
 * then copied to the clipboard and saved as a genuine dictation. The
 * rewrite prompts all say "clean up / rewrite the user's text", and a
 * generative model given an empty user message under that instruction
 * writes a plausible example rather than returning nothing.
 *
 * These assert on `fetch` not being called at all, not merely on the return
 * value: the fix is to never make the request. Asserting only on `''` would
 * still pass if the model were called and happened to return nothing that
 * run, which is exactly the non-determinism that made this bug intermittent
 * in the first place.
 */
/**
 * A 19m34s dictation reached the model with 19041 characters of transcript
 * in one request and was rejected outright - `Input token ids are too long.
 * Exceeding the maximum number of tokens allowed: 4840 >= 4096` - so twenty
 * minutes of speech cleaned to nothing at all. The context holds the prompt,
 * the text and the reply together, so the input has to be kept under half of
 * it (see textChunker.ts).
 */
describe('LitertBackend - cleanup splits text too long for one request', () => {
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function makeBackend(): LitertBackend {
    return new LitertBackend({
      getBaseUrl: () => 'http://test-sidecar',
      modelId: 'e2b',
      streamThrottleMs: 1,
      requestTimeoutMs: 5000
    })
  }

  /** The user text of a captured chat-completions call. */
  function userTextFromCall(call: unknown[]): string {
    const body = JSON.parse((call[1] as { body: string }).body)
    return body.messages.find((m: { role: string }) => m.role === 'user').content
  }

  /** A reply a model that cleans properly could give for `text`: capitals fixed, so it differs from the input. */
  function cleanedLikeTheModel(text: string): string {
    return text.replaceAll('this is', 'This is')
  }

  /** Filler sounds are removed in code, so the model is never relied on to catch them all. */
  it('removes filler sounds before the model sees the text', async () => {
    fetchMock.mockImplementation(async () =>
      makeStreamingResponse(['So the meeting got moved to Thursday.'])
    )

    await makeBackend().cleanup('Um so uh the meeting got moved to Thursday.')

    expect(userTextFromCall(fetchMock.mock.calls[0])).toBe('So the meeting got moved to Thursday.')
  })

  it('makes no request for a dictation of nothing but filler sounds', async () => {
    await expect(makeBackend().cleanup('Um, uh.')).resolves.toBe('')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('sends an ordinary dictation as exactly one request', async () => {
    fetchMock.mockImplementation(async () => makeStreamingResponse(['A short dictation.']))

    const result = await makeBackend().cleanup('Um, a short dictation.')

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(result).toBe('A short dictation.')
  })

  it('splits a dictation longer than the limit and joins the cleaned pieces', async () => {
    fetchMock.mockImplementation(async (...call: unknown[]) =>
      makeStreamingResponse([cleanedLikeTheModel(userTextFromCall(call))])
    )

    // Comfortably over the limit, with sentence boundaries to split on.
    const sentence = 'this is one sentence of an extremely long dictation. '
    const text = sentence.repeat(Math.ceil((MAX_CLEANUP_CHARS * 2.5) / sentence.length))
    const result = await makeBackend().cleanup(text)

    expect(fetchMock.mock.calls.length).toBeGreaterThan(1)
    for (const call of fetchMock.mock.calls) {
      expect(userTextFromCall(call).length).toBeLessThanOrEqual(MAX_CLEANUP_CHARS)
    }
    // Every request's reply is kept, in order - nothing is dropped on the
    // floor, which is what an unsplit request did with the whole dictation.
    const expected = fetchMock.mock.calls
      .map((call) => cleanedLikeTheModel(userTextFromCall(call)))
      .join(' ')
    expect(result).toBe(expected)
  })

  /**
   * A split cleanup still has to look like one operation to whoever is
   * watching it stream, or the screen would blank and restart at every chunk
   * boundary - showing only the piece in flight, not the document so far.
   */
  it('streams each chunk on top of the chunks already finished', async () => {
    fetchMock.mockImplementation(async (...call: unknown[]) =>
      makeStreamingResponse([cleanedLikeTheModel(userTextFromCall(call))])
    )

    const sentence = 'this is one sentence of an extremely long dictation. '
    const text = sentence.repeat(Math.ceil((MAX_CLEANUP_CHARS * 2.5) / sentence.length))

    const backend = makeBackend()
    const streamed: string[] = []
    backend.onTextStreamProgress((_id, progress) => streamed.push(progress))
    const result = await backend.cleanup(text, 'op-1')

    expect(streamed.length).toBeGreaterThan(1)
    // Never goes backwards, and ends on the whole thing.
    expect(streamed.every((s, i) => i === 0 || s.length >= streamed[i - 1].length)).toBe(true)
    expect(streamed[streamed.length - 1]).toBe(result)
  })
})

/**
 * Cleanup replies are held to the cleanup rules (cleanupContract.ts). The model sometimes answers a
 * dictated question instead of cleaning it ("Can you web search for ..." came back as "I cannot web
 * search for information."), and auto-paste then put the answer in the user's app; it also "fixes"
 * grammar and drops words. A sentence that changes what was said is put back as transcribed;
 * transform and voiceEdit rewrite on purpose and are left alone.
 */
describe('LitertBackend - cleanup keeps what was said', () => {
  let fetchMock: ReturnType<typeof vi.fn>

  const QUESTION =
    'I got some more details about what the model is. Can you web search for Gemma 4 200M USM 75M?'
  const REFUSAL = 'I cannot web search for information.'

  beforeEach(() => {
    fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    vi.mocked(log.warn).mockClear()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function makeBackend(): LitertBackend {
    return new LitertBackend({
      getBaseUrl: () => 'http://test-sidecar',
      modelId: 'e2b',
      streamThrottleMs: 1,
      requestTimeoutMs: 5000
    })
  }

  /** `text` as the model would stream it: a word per event. */
  function streamed(text: string): Response {
    return makeStreamingResponse(
      text.split(' ').map((word, i) => (i === 0 ? word : ` ${word}`)),
      1
    )
  }

  function replyWith(text: string): void {
    fetchMock.mockImplementation(async () => streamed(text))
  }

  function userTextFromCall(call: unknown[]): string {
    const body = JSON.parse((call[1] as { body: string }).body)
    return body.messages.find((m: { role: string }) => m.role === 'user').content
  }

  function warnings(): string[] {
    return vi.mocked(log.warn).mock.calls.map((c) => String(c[0]))
  }

  it('returns the transcript when the model answers a dictated question', async () => {
    replyWith(REFUSAL)

    await expect(makeBackend().cleanup(QUESTION)).resolves.toBe(QUESTION)
  })

  it('returns the transcript when the answer is empty', async () => {
    fetchMock.mockImplementation(async () => makeStreamingResponse([]))

    await expect(makeBackend().cleanup(QUESTION)).resolves.toBe(QUESTION)
  })

  it('streams the transcript, not the answer, as the final progress', async () => {
    replyWith(REFUSAL)
    const backend = makeBackend()
    const progress: string[] = []
    backend.onTextStreamProgress((_id, text) => progress.push(text))

    const result = await backend.cleanup(QUESTION, 'op-1')

    expect(result).toBe(QUESTION)
    expect(progress.length).toBeGreaterThan(0)
    expect(progress[progress.length - 1]).toBe(QUESTION)
  })

  it('passes a genuine cleanup through unchanged, silently', async () => {
    replyWith('So we should ship the beta on Tuesday.')
    const backend = makeBackend()
    const progress: string[] = []
    backend.onTextStreamProgress((_id, text) => progress.push(text))

    const result = await backend.cleanup('um so we should uh ship the beta on tuesday', 'op-1')

    expect(result).toBe('So we should ship the beta on Tuesday.')
    expect(progress[progress.length - 1]).toBe('So we should ship the beta on Tuesday.')
    expect(warnings()).toEqual([])
  })

  it('refuses only the chunk whose reply is not a cleanup, in a dictation split into several', async () => {
    let call = 0
    fetchMock.mockImplementation(async (...args: unknown[]) => {
      call++
      const chunk = userTextFromCall(args)
      // One event per reply: a word at a time would take seconds over thousands of words.
      return makeStreamingResponse([call === 2 ? REFUSAL : chunk.replaceAll('this is', 'This is')])
    })

    const sentence = 'this is one sentence of an extremely long dictation. '
    const text = sentence.repeat(Math.ceil((MAX_CLEANUP_CHARS * 2.5) / sentence.length))
    const backend = makeBackend()
    const progress: string[] = []
    backend.onTextStreamProgress((_id, p) => progress.push(p))
    const result = await backend.cleanup(text, 'op-1')

    const chunks = fetchMock.mock.calls.map(userTextFromCall)
    expect(chunks.length).toBeGreaterThan(2)
    const expected = chunks
      .map((chunk, i) => (i === 1 ? chunk : chunk.replaceAll('this is', 'This is')))
      .join(' ')
    expect(result).toBe(expected)
    // What the user watched ends on what was returned, the refused chunk included.
    expect(progress[progress.length - 1]).toBe(result)
    expect(warnings()).toHaveLength(1)
  })

  /** A grammar "fix" in one sentence costs only that sentence; the rest of the cleanup stands. */
  it('puts back only the sentence whose words were changed', async () => {
    replyWith('I tested it. There have been some models. We should ship it.')

    const result = await makeBackend().cleanup(
      'i tested it. There has been some models. we should ship it.'
    )

    expect(result).toBe('I tested it. There has been some models. We should ship it.')
    expect(warnings()).toHaveLength(1)
    expect(warnings()[0]).toMatch(/in 1 place/)
  })

  it('writes one warning with counts and lengths and none of the text', async () => {
    replyWith(REFUSAL)

    await makeBackend().cleanup(QUESTION, 'op-1')

    const lines = warnings()
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(
      new RegExp(`in \\d+ place.*input ${QUESTION.length} chars, reply ${REFUSAL.length} chars`)
    )
    for (const word of ['Gemma', 'cannot', 'search', 'details', 'information', 'USM']) {
      expect(lines[0]).not.toContain(word)
    }
  })

  it('leaves transform alone: a rewrite that shares few words with its input is the point', async () => {
    const rewrite = 'Would you kindly forward the document at your earliest convenience?'
    replyWith(rewrite)
    const backend = makeBackend()
    const progress: string[] = []
    backend.onTextStreamProgress((_id, text) => progress.push(text))

    const result = await backend.transform(
      'hey can you send me that file real quick',
      'formal',
      'op-1'
    )

    expect(result).toBe(rewrite)
    expect(progress[progress.length - 1]).toBe(rewrite)
    expect(warnings()).toEqual([])
  })

  it('leaves voiceEdit alone', async () => {
    const edited = 'I am sorry for the delay with everything.'
    replyWith(edited)
    const backend = makeBackend()
    const progress: string[] = []
    backend.onTextStreamProgress((_id, text) => progress.push(text))

    const result = await backend.voiceEdit(
      'send the report to john tomorrow morning',
      'rewrite this as an apology',
      'op-1'
    )

    expect(result).toBe(edited)
    expect(progress[progress.length - 1]).toBe(edited)
    expect(warnings()).toEqual([])
  })
})

describe('LitertBackend - blank input is never sent to a rewrite model', () => {
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function makeBackend(): LitertBackend {
    return new LitertBackend({
      getBaseUrl: () => 'http://test-sidecar',
      modelId: 'e2b',
      requestTimeoutMs: 5000
    })
  }

  // Whitespace-only counts as blank: an empty transcript that picked up a
  // stray newline somewhere in the wire/stitching layer is still nothing
  // said, and would hallucinate exactly the same way.
  const blanks: Array<[string, string]> = [
    ['empty string', ''],
    ['spaces', '   '],
    ['newline', '\n'],
    ['mixed whitespace', ' \t\r\n ']
  ]

  for (const [label, blank] of blanks) {
    it(`cleanup returns '' without any model call for ${label}`, async () => {
      const backend = makeBackend()
      await expect(backend.cleanup(blank)).resolves.toBe('')
      expect(fetchMock).not.toHaveBeenCalled()
    })
  }

  it("transform returns '' without any model call for blank input", async () => {
    const backend = makeBackend()
    await expect(backend.transform('   ', 'formal')).resolves.toBe('')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("voiceEdit returns '' without any model call for blank input", async () => {
    const backend = makeBackend()
    await expect(backend.voiceEdit('', 'replace foo with bar')).resolves.toBe('')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('still calls the model when there is real text to rewrite', async () => {
    fetchMock.mockResolvedValue(makeStreamingResponse(['Hello', ' there.'], 1))
    const backend = makeBackend()
    await expect(backend.cleanup('hello there')).resolves.toBe('Hello there.')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

/**
 * Transcription moved off the language model and onto a dedicated
 * recogniser (see resources/asr.py). What these pin down is the split
 * itself: audio must reach the recogniser's route and nothing else, and the
 * language model must keep every job that is not turning audio into words.
 */
describe('LitertBackend - transcription goes to the recogniser, not the LLM', () => {
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
  })

  function urlOf(call: unknown[]): string {
    return String(call[0])
  }

  it('sends audio to /blurt/transcribe and never to chat completions', async () => {
    fetchMock.mockResolvedValue(makeTranscriptResponse('hello world'))
    const backend = new LitertBackend({
      getBaseUrl: () => 'http://test-sidecar',
      modelId: 'e2b',
      partialIntervalMs: 100_000, // no partial ticks; just the final pass
      streamThrottleMs: 1,
      requestTimeoutMs: 5000
    })

    const sessionId = await backend.startSession()
    backend.pushAudio(sessionId, tone(500))
    await expect(backend.endSession(sessionId)).resolves.toBe('hello world')

    const urls = fetchMock.mock.calls.map(urlOf)
    expect(urls).toContain('http://test-sidecar/blurt/transcribe')
    expect(urls.some((u) => u.includes('/v1/chat/completions'))).toBe(false)
  })

  it('still sends cleanup to the language model', async () => {
    fetchMock.mockResolvedValue(makeStreamingResponse(['Hello', ' world.'], 1))
    const backend = new LitertBackend({
      getBaseUrl: () => 'http://test-sidecar',
      modelId: 'e2b',
      streamThrottleMs: 1,
      requestTimeoutMs: 5000
    })
    await expect(backend.cleanup('hello world')).resolves.toBe('Hello world.')
    expect(urlOf(fetchMock.mock.calls[0])).toBe('http://test-sidecar/v1/chat/completions')
  })

  /**
   * The recogniser answers 503 when its model files are missing (see
   * serve_gpu.py's transcribe route). Two things have to hold. The failure
   * has to reach the user: with no live text to fall back on, `endSession`
   * rejects, because an empty string would read as "nobody spoke" - nothing
   * on screen and nothing in the log. And the audio must not then be handed
   * to the language model instead: a silent fallback would restore exactly
   * the worse transcription this change exists to remove, and hide that it
   * had happened.
   */
  it('rejects when the recogniser is missing and never falls back to the language model', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ error: 'The speech recognition model is not installed.' }), {
        status: 503,
        headers: { 'content-type': 'application/json' }
      })
    )
    const backend = new LitertBackend({
      getBaseUrl: () => 'http://test-sidecar',
      modelId: 'e2b',
      partialIntervalMs: 100_000,
      streamThrottleMs: 1,
      requestTimeoutMs: 5000
    })

    const sessionId = await backend.startSession()
    backend.pushAudio(sessionId, tone(500))
    await expect(backend.endSession(sessionId)).rejects.toThrow(/not installed/)

    expect(fetchMock.mock.calls.every((c) => !urlOf(c).includes('/v1/chat/completions'))).toBe(true)
  })

  it('rejects on a response with no transcript in it rather than treating it as silence', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ unexpected: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    )
    const backend = new LitertBackend({
      getBaseUrl: () => 'http://test-sidecar',
      modelId: 'e2b',
      partialIntervalMs: 100_000,
      streamThrottleMs: 1,
      requestTimeoutMs: 5000
    })

    const sessionId = await backend.startSession()
    backend.pushAudio(sessionId, tone(500))
    await expect(backend.endSession(sessionId)).rejects.toThrow(/no transcript/i)
  })
})

/**
 * The engine restarts on a new port after a crash (every spawn gets a fresh
 * one), so the backend is only told where the engine is at the moment of each
 * request. A session spanning a restart must follow it, and must not aim at
 * an address when there is no engine behind one - that port is free for any
 * other program on the machine to take, and the request carries the audio.
 */
describe('LitertBackend - the engine moves between requests', () => {
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function makeBackend(getBaseUrl: () => string | null): LitertBackend {
    return new LitertBackend({
      getBaseUrl,
      modelId: 'e2b',
      partialIntervalMs: 100_000,
      streamThrottleMs: 1,
      requestTimeoutMs: 5000
    })
  }

  it('sends each request to wherever the engine is now', async () => {
    fetchMock.mockImplementation(async () => makeStreamingResponse(['Hello.'], 1))
    let baseUrl: string | null = 'http://127.0.0.1:40001'
    const backend = makeBackend(() => baseUrl)

    await backend.cleanup('hello')
    baseUrl = 'http://127.0.0.1:40002' // the engine crashed and came back on a new port
    await backend.cleanup('hello again')

    expect(fetchMock.mock.calls.map((c) => String(c[0]))).toEqual([
      'http://127.0.0.1:40001/v1/chat/completions',
      'http://127.0.0.1:40002/v1/chat/completions'
    ])
  })

  it('sends the recogniser audio to the new address too', async () => {
    fetchMock.mockImplementation(async () => makeTranscriptResponse('hello'))
    let baseUrl: string | null = 'http://127.0.0.1:40001'
    const backend = makeBackend(() => baseUrl)
    const sessionId = await backend.startSession()
    backend.pushAudio(sessionId, tone(500))

    baseUrl = 'http://127.0.0.1:40002'
    await backend.endSession(sessionId)

    expect(fetchMock.mock.calls.map((c) => String(c[0]))).toEqual([
      'http://127.0.0.1:40002/blurt/transcribe'
    ])
  })

  it('sends nothing, and says why, while there is no engine', async () => {
    const backend = makeBackend(() => null)

    await expect(backend.cleanup('hello')).rejects.toThrow('The engine is not running.')

    const sessionId = await backend.startSession()
    backend.pushAudio(sessionId, tone(500))
    await expect(backend.endSession(sessionId)).rejects.toThrow('The engine is not running.')

    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('LitertBackend - a failed final pass is never silent', () => {
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    vi.mocked(log.error).mockClear()
    vi.mocked(log.warn).mockClear()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function failing(status = 500, error = 'engine fell over'): Response {
    return new Response(JSON.stringify({ error }), {
      status,
      headers: { 'content-type': 'application/json' }
    })
  }

  function loggedLines(fn: typeof log.error | typeof log.warn): string[] {
    return vi.mocked(fn).mock.calls.map((c) => String(c[0]))
  }

  it('rejects, and writes one log line naming the cause, when there is no live transcript to return', async () => {
    fetchMock.mockImplementation(async () => failing(500, 'engine fell over'))
    const backend = new LitertBackend({
      getBaseUrl: () => 'http://test-sidecar',
      modelId: 'e2b',
      partialIntervalMs: 100_000,
      requestTimeoutMs: 5000
    })
    const errors: string[] = []
    backend.onError((_sid, err) => errors.push(err.message))

    const sessionId = await backend.startSession()
    backend.pushAudio(sessionId, tone(500))
    await expect(backend.endSession(sessionId)).rejects.toThrow('engine fell over')

    const lines = loggedLines(log.error).filter((l) => l.includes(sessionId))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('engine fell over')
    expect(lines[0]).toContain('request_failed')
    // Rejecting is the report; a second one on the event channel would show
    // the same failure twice.
    expect(errors).toEqual([])
  })

  it('returns the last live transcript, emits the error, and logs a warning, when there is one', async () => {
    // The first request is a live tick that succeeds; everything after it
    // - the final pass - fails.
    fetchMock
      .mockResolvedValueOnce(makeTranscriptResponse('hello there'))
      .mockImplementation(async () => failing(500, 'engine fell over'))
    const backend = new LitertBackend({
      getBaseUrl: () => 'http://test-sidecar',
      modelId: 'e2b',
      partialIntervalMs: 50,
      streamThrottleMs: 1,
      requestTimeoutMs: 5000
    })
    const errors: Array<{ code: string; message: string }> = []
    backend.onError((_sid, err) => errors.push(err))

    const sessionId = await backend.startSession()
    backend.pushAudio(sessionId, tone(60)) // fires the one tick that succeeds
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    await new Promise((r) => setTimeout(r, 20)) // let its result land in lastTranscript

    await expect(backend.endSession(sessionId)).resolves.toBe('hello there')

    expect(errors).toHaveLength(1)
    expect(errors[0]).toMatchObject({ code: 'request_failed' })
    expect(errors[0].message).toContain('engine fell over')
    const warnings = loggedLines(log.warn).filter((l) => l.includes(sessionId))
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toMatch(/final pass failed.*returning the live transcript/)
  })

  /**
   * Past one segment the final pass streams a cumulative transcript per
   * finished segment, so a failure on segment 3 of 5 leaves segments 1-2 as
   * the pass's only output. That used to overwrite the live transcript and be
   * returned as "the last live transcript" - most of a five-minute dictation
   * dropped, and described as something it was not.
   *
   * 251_000ms of audio is five 60s segments.
   */
  describe('when the final pass is several segments and fails partway', () => {
    function makeBackend(): LitertBackend {
      return new LitertBackend({
        getBaseUrl: () => 'http://test-sidecar',
        modelId: 'e2b',
        partialIntervalMs: 50,
        minPartialIdleGapMs: 0,
        streamThrottleMs: 1,
        requestTimeoutMs: 5000
      })
    }

    it('returns the live transcript when it covers more of the dictation, even if the partial final text is longer', async () => {
      let call = 0
      fetchMock.mockImplementation(async () => {
        call++
        if (call === 1) return makeTranscriptResponse('tick one')
        if (call === 2) return makeTranscriptResponse('tick two')
        // The final pass: two segments decode, the third fails.
        if (call === 3) return makeTranscriptResponse('the quick brown fox jumps over the lazy dog')
        if (call === 4) return makeTranscriptResponse('pack my box with five dozen liquor jugs')
        return failing(500, 'engine fell over')
      })
      const backend = makeBackend()
      const partials: string[] = []
      backend.onPartialTranscript((_sid, text) => partials.push(text))
      const errors: Array<{ code: string; message: string }> = []
      backend.onError((_sid, err) => errors.push(err))

      const sessionId = await backend.startSession()
      backend.pushAudio(sessionId, tone(1000))
      await vi.waitFor(() => expect(partials).toEqual(['tick one']))
      backend.pushAudio(sessionId, tone(250_000)) // tick two covers the rest
      await vi.waitFor(() => expect(partials).toHaveLength(2))
      const live = partials[1]
      expect(live).toContain('tick two')

      const final = await backend.endSession(sessionId)

      // The final pass got through two segments before call 5 failed...
      expect(fetchMock).toHaveBeenCalledTimes(5)
      expect(partials.at(-1)).toContain('liquor jugs')
      // ...and that text is the longer of the two, but speaks for 119s of 251s.
      expect(partials.at(-1)!.length).toBeGreaterThan(live.length)
      expect(final).toBe(live)

      expect(errors).toHaveLength(1)
      expect(errors[0]).toMatchObject({ code: 'request_failed' })
      const warnings = loggedLines(log.warn).filter((l) => l.includes(sessionId))
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toMatch(
        /final pass failed \(request_failed\) - returning the live transcript \(\d+ chars, covers 251\.0s of 251\.0s\) because the partial final-pass transcript covers only 119\.2s/
      )
    })

    it('returns the segments the final pass finished when the live ticks got less far', async () => {
      let call = 0
      fetchMock.mockImplementation(async () => {
        call++
        if (call === 1) return makeTranscriptResponse('early words')
        // Tick two fails - the recogniser was struggling during the dictation.
        if (call === 2) return failing(503, 'recogniser is busy')
        if (call === 3) return makeTranscriptResponse('alpha bravo')
        if (call === 4) return makeTranscriptResponse('charlie delta')
        if (call === 5) return makeTranscriptResponse('echo foxtrot')
        return failing(500, 'engine fell over')
      })
      const backend = makeBackend()
      const partials: string[] = []
      backend.onPartialTranscript((_sid, text) => partials.push(text))

      const sessionId = await backend.startSession()
      backend.pushAudio(sessionId, tone(600))
      await vi.waitFor(() => expect(partials).toEqual(['early words']))
      backend.pushAudio(sessionId, tone(250_400))

      const final = await backend.endSession(sessionId)

      expect(fetchMock).toHaveBeenCalledTimes(6)
      expect(final).toBe('alpha bravo charlie delta echo foxtrot')
      const warnings = loggedLines(log.warn).filter((l) => l.includes(sessionId))
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toMatch(
        /returning the partial final-pass transcript \(\d+ chars, covers 178\.4s of 251\.0s\) because the live transcript covers only 0\.6s/
      )
    })

    it('returns the finished segments, and says the live ticks had nothing, when no tick produced text', async () => {
      let call = 0
      fetchMock.mockImplementation(async () => {
        call++
        if (call === 1) return makeTranscriptResponse('alpha bravo')
        if (call === 2) return makeTranscriptResponse('charlie delta')
        if (call === 3) return makeTranscriptResponse('echo foxtrot')
        return failing(500, 'engine fell over')
      })
      const backend = new LitertBackend({
        getBaseUrl: () => 'http://test-sidecar',
        modelId: 'e2b',
        partialIntervalMs: 10_000_000, // no ticks: every request is the final pass
        streamThrottleMs: 1,
        requestTimeoutMs: 5000
      })

      const sessionId = await backend.startSession()
      backend.pushAudio(sessionId, tone(250_000))

      await expect(backend.endSession(sessionId)).resolves.toBe(
        'alpha bravo charlie delta echo foxtrot'
      )
      const warnings = loggedLines(log.warn).filter((l) => l.includes(sessionId))
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toMatch(
        /returning the partial final-pass transcript.*the live ticks had produced no text/
      )
    })

    it('rejects when the first segment fails and no tick produced text', async () => {
      fetchMock.mockImplementation(async () => failing(500, 'engine fell over'))
      const backend = new LitertBackend({
        getBaseUrl: () => 'http://test-sidecar',
        modelId: 'e2b',
        partialIntervalMs: 10_000_000,
        requestTimeoutMs: 5000
      })

      const sessionId = await backend.startSession()
      backend.pushAudio(sessionId, tone(250_000))

      await expect(backend.endSession(sessionId)).rejects.toThrow('engine fell over')
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })
  })

  /**
   * Observed on real hardware: a 103s dictation whose final pass failed
   * resolved with "Uh..." - the one live tick that ever decoded, covering
   * 0.8s. It was cleaned up, saved, and pasted at the cursor as the whole
   * dictation, with only a warn line to say otherwise. A fallback that
   * covers a sliver of the audio is not a degraded result, it is a wrong one.
   */
  describe('when the best fallback covers too little of the dictation', () => {
    function makeBackend(): LitertBackend {
      return new LitertBackend({
        getBaseUrl: () => 'http://test-sidecar',
        modelId: 'e2b',
        partialIntervalMs: 50,
        minPartialIdleGapMs: 0,
        streamThrottleMs: 1,
        requestTimeoutMs: 5000
      })
    }

    let lastSessionId = ''

    /**
     * One tick decodes `firstMs` of audio to `text`; the next tick and the
     * final pass then fail.
     */
    async function dictate(
      backend: LitertBackend,
      text: string,
      firstMs: number,
      totalMs: number
    ): Promise<string> {
      let call = 0
      fetchMock.mockImplementation(async () => {
        call++
        return call === 1 ? makeTranscriptResponse(text) : failing(500, 'engine fell over')
      })
      const partials: string[] = []
      backend.onPartialTranscript((_sid, t) => partials.push(t))
      const sessionId = await backend.startSession()
      backend.pushAudio(sessionId, tone(firstMs))
      await vi.waitFor(() => expect(partials).toEqual([text]))
      await new Promise((r) => setTimeout(r, 20)) // let it land in lastTranscript
      backend.pushAudio(sessionId, tone(totalMs - firstMs)) // its tick fails
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
      lastSessionId = sessionId
      return backend.endSession(sessionId)
    }

    it('rejects with the cause rather than resolve a 0.8s scrap of a 103s dictation', async () => {
      const backend = makeBackend()
      const errors: unknown[] = []
      backend.onError((_sid, err) => errors.push(err))

      await expect(dictate(backend, 'Uh...', 800, 103_000)).rejects.toThrow('engine fell over')

      // One line, at error level, saying which case applied - and the
      // rejection is the report, so the final pass emits nothing beside it.
      // (The one error here is the second tick's, during recording.)
      const lines = loggedLines(log.error).filter((l) => l.includes(lastSessionId))
      const final = lines.filter((l) => l.includes('final transcription failed'))
      expect(final).toHaveLength(1)
      expect(final[0]).toMatch(/the live transcript, covers only 0\.8s of 103\.0s \(under 50%\)/)
      expect(loggedLines(log.warn).filter((l) => l.includes('returning the'))).toEqual([])
      expect(errors).toHaveLength(1)
    })

    it('names the partial final pass when that was the better of the two', async () => {
      let call = 0
      fetchMock.mockImplementation(async () => {
        call++
        // A first segment (60s of a 251s dictation) decodes, the second fails.
        return call === 1 ? makeTranscriptResponse('alpha bravo') : failing(500, 'engine fell over')
      })
      const backend = new LitertBackend({
        getBaseUrl: () => 'http://test-sidecar',
        modelId: 'e2b',
        partialIntervalMs: 10_000_000, // no ticks: every request is the final pass
        streamThrottleMs: 1,
        requestTimeoutMs: 5000
      })

      const sessionId = await backend.startSession()
      backend.pushAudio(sessionId, tone(250_000))

      await expect(backend.endSession(sessionId)).rejects.toThrow('engine fell over')
      const lines = loggedLines(log.error).filter((l) => l.includes(sessionId))
      expect(lines).toHaveLength(1)
      expect(lines[0]).toMatch(/the partial final-pass transcript, covers only 60\.0s of 250\.0s/)
    })

    it('still returns a fallback that covers exactly half', async () => {
      const backend = makeBackend()
      await expect(dictate(backend, 'first half', 500, 1000)).resolves.toBe('first half')
    })

    it('rejects a fallback one sample under half', async () => {
      const backend = makeBackend()
      await expect(dictate(backend, 'nearly half', 499, 1000)).rejects.toThrow('engine fell over')
    })
  })

  /**
   * The overlay marks a result incomplete when a session error arrives while
   * `endSession` is running (see useOverlayPushToTalk). A tick that was
   * already in flight when it was called, and fails, is not that: the final
   * pass replaces it, and succeeds.
   */
  it('logs but does not announce a tick that fails after endSession was called, when the final pass succeeds', async () => {
    let call = 0
    fetchMock.mockImplementation(async () => {
      call++
      if (call > 1) return makeTranscriptResponse('hello there')
      const encoder = new TextEncoder()
      return new Response(
        new ReadableStream({
          async start(controller) {
            await new Promise((r) => setTimeout(r, 80))
            controller.enqueue(encoder.encode(JSON.stringify({ error: 'recogniser hiccup' })))
            controller.close()
          }
        }),
        { status: 503, headers: { 'content-type': 'application/json' } }
      )
    })
    const backend = new LitertBackend({
      getBaseUrl: () => 'http://test-sidecar',
      modelId: 'e2b',
      partialIntervalMs: 50,
      streamThrottleMs: 1,
      requestTimeoutMs: 5000
    })
    const errors: unknown[] = []
    backend.onError((_sid, err) => errors.push(err))

    const sessionId = await backend.startSession()
    backend.pushAudio(sessionId, tone(60)) // the tick that is about to fail
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))

    await expect(backend.endSession(sessionId)).resolves.toBe('hello there')

    expect(errors).toEqual([])
    const lines = loggedLines(log.error).filter((l) => l.includes(sessionId))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('recogniser hiccup')
  })

  it('still announces a tick failure during recording', async () => {
    fetchMock.mockImplementation(async () => failing(503, 'recogniser is down'))
    const backend = new LitertBackend({
      getBaseUrl: () => 'http://test-sidecar',
      modelId: 'e2b',
      partialIntervalMs: 50,
      streamThrottleMs: 1,
      requestTimeoutMs: 5000
    })
    const errors: unknown[] = []
    backend.onError((_sid, err) => errors.push(err))

    const sessionId = await backend.startSession()
    backend.pushAudio(sessionId, tone(60))

    await vi.waitFor(() => expect(errors).toHaveLength(1))
  })

  it('logs a repeating tick failure once per session while still emitting every one', async () => {
    fetchMock.mockImplementation(async () => failing(503, 'recogniser is down'))
    const backend = new LitertBackend({
      getBaseUrl: () => 'http://test-sidecar',
      modelId: 'e2b',
      partialIntervalMs: 50,
      minPartialIdleGapMs: 0,
      requestTimeoutMs: 5000
    })
    let emitted = 0
    backend.onError(() => emitted++)

    const sessionId = await backend.startSession()
    // A tick per push, each failing: the shape of a recogniser that is down
    // for the whole dictation.
    for (let i = 0; i < 4; i++) {
      backend.pushAudio(sessionId, tone(60))
      await vi.waitFor(() => expect(emitted).toBe(i + 1))
    }

    const lines = loggedLines(log.error).filter((l) => l.includes(sessionId))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('recogniser is down')
  })

  it('logs a different tick failure in the same session separately', async () => {
    fetchMock
      .mockImplementationOnce(async () => failing(503, 'recogniser is down'))
      .mockImplementation(async () => failing(500, 'out of memory'))
    const backend = new LitertBackend({
      getBaseUrl: () => 'http://test-sidecar',
      modelId: 'e2b',
      partialIntervalMs: 50,
      minPartialIdleGapMs: 0,
      requestTimeoutMs: 5000
    })
    let emitted = 0
    backend.onError(() => emitted++)

    const sessionId = await backend.startSession()
    for (let i = 0; i < 3; i++) {
      backend.pushAudio(sessionId, tone(60))
      await vi.waitFor(() => expect(emitted).toBe(i + 1))
    }

    const lines = loggedLines(log.error).filter((l) => l.includes(sessionId))
    expect(lines).toHaveLength(2)
  })
})

/**
 * A response whose body streams `tokens` `delayMs` apart and, unlike the
 * plain helper above, errors out when the request's AbortSignal fires - the
 * behaviour of a real fetch body, and the only reason a timeout test means
 * anything: a fake that ignores the signal passes whether or not the code
 * ever aborted.
 */
function makeAbortableStreamingResponse(
  tokens: string[],
  delayMs: number,
  signal: AbortSignal,
  opts: { hangAfter?: boolean } = {}
): Response {
  const encoder = new TextEncoder()
  let i = 0
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      signal.addEventListener('abort', () =>
        controller.error(new DOMException('The operation was aborted.', 'AbortError'))
      )
    },
    async pull(controller) {
      if (i < tokens.length) {
        await new Promise((r) => setTimeout(r, delayMs))
        if (signal.aborted) return
        controller.enqueue(encoder.encode(sseChunk(tokens[i])))
        i++
      } else if (opts.hangAfter) {
        await new Promise(() => {}) // never resolves; only the abort ends it
      } else {
        controller.enqueue(encoder.encode('data: [DONE]\n\n'))
        controller.close()
      }
    }
  })
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

describe('LitertBackend - request timeout bounds silence, not the whole response', () => {
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  /**
   * On CPU a long cleanup streams for far longer than the timeout while the
   * server is demonstrably still producing. Here the whole reply takes ~360ms
   * against a 150ms timeout, with no gap between tokens longer than 60ms.
   */
  it('lets a reply that outlasts the timeout finish while chunks keep arriving', async () => {
    fetchMock.mockImplementation(async (_url: string, init: RequestInit) =>
      makeAbortableStreamingResponse(
        ['S', 'o', 'me', ' t', 'ex', 't.'],
        60,
        init.signal as AbortSignal
      )
    )
    const backend = new LitertBackend({
      getBaseUrl: () => 'http://test-sidecar',
      modelId: 'e2b',
      streamThrottleMs: 1,
      requestTimeoutMs: 150
    })

    await expect(backend.cleanup('some text')).resolves.toBe('Some text.')
  })

  it('times out a stream that goes quiet partway, as a timeout rather than an unknown error', async () => {
    fetchMock.mockImplementation(async (_url: string, init: RequestInit) =>
      makeAbortableStreamingResponse(['a', 'b'], 10, init.signal as AbortSignal, {
        hangAfter: true
      })
    )
    const backend = new LitertBackend({
      getBaseUrl: () => 'http://test-sidecar',
      modelId: 'e2b',
      streamThrottleMs: 1,
      requestTimeoutMs: 100
    })

    const err = await backend.cleanup('some text').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).constructor.name).toBe('TimeoutBackendError')
    expect((err as Error).message).toMatch(/timed out/)
  })

  it('still times out a request that never produces a first byte', async () => {
    fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
      const signal = init.signal as AbortSignal
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () =>
          reject(new DOMException('The operation was aborted.', 'AbortError'))
        )
      })
    })
    const backend = new LitertBackend({
      getBaseUrl: () => 'http://test-sidecar',
      modelId: 'e2b',
      requestTimeoutMs: 80
    })

    const err = await backend.cleanup('some text').catch((e: unknown) => e)
    expect((err as Error).constructor.name).toBe('TimeoutBackendError')
  })

  it('reports an abort while the transcript body is arriving as a timeout, not a missing transcript', async () => {
    fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
      const signal = init.signal as AbortSignal
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          signal.addEventListener('abort', () =>
            controller.error(new DOMException('The operation was aborted.', 'AbortError'))
          )
        }
      })
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    })
    const backend = new LitertBackend({
      getBaseUrl: () => 'http://test-sidecar',
      modelId: 'e2b',
      partialIntervalMs: 100_000,
      requestTimeoutMs: 80
    })

    const sessionId = await backend.startSession()
    backend.pushAudio(sessionId, tone(500))
    await expect(backend.endSession(sessionId)).rejects.toThrow(/Speech recognition timed out/)
  })

  it('does not let a failed stream emit progress after the failure', async () => {
    // Two quick chunks - the second lands inside the throttle window and
    // schedules a trailing emit - then the connection drops.
    fetchMock.mockImplementation(async () => {
      const encoder = new TextEncoder()
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(sseChunk('a')))
          controller.enqueue(encoder.encode(sseChunk('b')))
          setTimeout(() => controller.error(new TypeError('terminated')), 20)
        }
      })
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' }
      })
    })
    const backend = new LitertBackend({
      getBaseUrl: () => 'http://test-sidecar',
      modelId: 'e2b',
      streamThrottleMs: 150,
      requestTimeoutMs: 5000
    })
    const progress: string[] = []
    backend.onTextStreamProgress((_op, text) => progress.push(text))

    await expect(backend.cleanup('some text', 'op-1')).rejects.toThrow()
    const seenAtFailure = progress.length

    await new Promise((r) => setTimeout(r, 250))
    expect(progress).toHaveLength(seenAtFailure)
  })
})

/**
 * The live transcript's cadence is a budget, not a preference: what the user
 * sees is `max(interval, tickCost + minIdleGap)`. These constants were
 * retuned once already, after transcription moved off the language model
 * made a tick roughly three times cheaper, and the numbers only make sense
 * together. Pinned here so a later change to one of them has to be
 * deliberate.
 */
/**
 * The recogniser loads on its first request (see resources/asr.py), ~5s on
 * the RTX 3060. Left to the first dictation, speech starting at 2.6s got its
 * first partial at 6.7s - so warmup makes that first request itself, with
 * silence, as soon as the backend is up.
 */
describe('LitertBackend - warmup loads the recogniser, not just the chat model', () => {
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    vi.mocked(log.info).mockClear()
    vi.mocked(log.warn).mockClear()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function makeBackend(): LitertBackend {
    return new LitertBackend({
      getBaseUrl: () => 'http://test-sidecar',
      modelId: 'e2b',
      partialIntervalMs: 100_000,
      streamThrottleMs: 1,
      requestTimeoutMs: 5000
    })
  }

  function urlOf(call: unknown[]): string {
    return String(call[0])
  }

  function answerEverything(): void {
    fetchMock.mockImplementation(async (url: unknown) =>
      String(url).endsWith('/blurt/transcribe')
        ? makeTranscriptResponse('')
        : makeStreamingResponse(['ok'], 1)
    )
  }

  function logged(fn: typeof log.info | typeof log.warn): string[] {
    return vi.mocked(fn).mock.calls.map((c) => String(c[0]))
  }

  it('sends half a second of 16 kHz silence to the transcription route, ahead of the chat warmup', async () => {
    answerEverything()

    await makeBackend().warmup()

    expect(fetchMock.mock.calls.map(urlOf)).toEqual([
      'http://test-sidecar/blurt/transcribe',
      'http://test-sidecar/v1/chat/completions'
    ])
    const call = fetchMock.mock.calls[0]
    expect(audioMsFromFetchCall(call)).toBe(500)
    // Encoded as every real request is: a PCM16 WAV in base64, all silence.
    const wav = Buffer.from(
      (JSON.parse((call[1] as RequestInit).body as string) as { wav: string }).wav,
      'base64'
    )
    expect(wav.subarray(0, 4).toString()).toBe('RIFF')
    expect(wav.readUInt32LE(24)).toBe(16000)
    expect(wav.subarray(44).every((byte) => byte === 0)).toBe(true)
  })

  it('writes one line saying how long the recogniser took', async () => {
    answerEverything()

    await makeBackend().warmup()

    const lines = logged(log.info).filter((l) => l.includes('recognizer warmup'))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/recognizer warmup ok in \d+ms$/)
    expect(logged(log.warn).filter((l) => l.includes('recognizer warmup'))).toEqual([])
  })

  it('logs the reason and resolves when the recogniser fails, and still warms the chat model', async () => {
    fetchMock.mockImplementation(async (url: unknown) =>
      String(url).endsWith('/blurt/transcribe')
        ? new Response(
            JSON.stringify({ error: 'The speech recognition model is not installed.' }),
            {
              status: 503,
              headers: { 'content-type': 'application/json' }
            }
          )
        : makeStreamingResponse(['ok'], 1)
    )

    await expect(makeBackend().warmup()).resolves.toBeUndefined()

    const lines = logged(log.warn).filter((l) => l.includes('recognizer warmup'))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/recognizer warmup failed after \d+ms: .*not installed/)
    expect(logged(log.info).filter((l) => l.includes('recognizer warmup ok'))).toEqual([])
    expect(fetchMock.mock.calls.map(urlOf)).toContain('http://test-sidecar/v1/chat/completions')
  })

  it('logs and resolves when the sidecar cannot be reached at all', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'))

    await expect(makeBackend().warmup()).resolves.toBeUndefined()

    expect(logged(log.warn).some((l) => /recognizer warmup failed.*fetch failed/.test(l))).toBe(
      true
    )
  })

  /**
   * Requests are serialised, so a dictation started while the recogniser is
   * still loading waits for it - and must then run, not fail or be dropped.
   * It also goes ahead of the chat warmup, which is only awaited once the
   * recogniser's has finished.
   */
  it('lets a dictation started during warmup wait its turn and still work', async () => {
    let finishLoad: () => void = () => {}
    let transcribes = 0
    fetchMock.mockImplementation(async (url: unknown) => {
      if (!String(url).endsWith('/blurt/transcribe')) return makeStreamingResponse(['ok'], 1)
      transcribes++
      if (transcribes === 1) {
        await new Promise<void>((resolve) => (finishLoad = resolve))
        return makeTranscriptResponse('')
      }
      return makeTranscriptResponse('hello there')
    })
    const backend = makeBackend()

    const warming = backend.warmup()
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    const sessionId = await backend.startSession()
    backend.pushAudio(sessionId, tone(500))
    const ending = backend.endSession(sessionId)
    await new Promise((r) => setTimeout(r, 30))
    // Still loading: the dictation's request has not been sent past it.
    expect(fetchMock).toHaveBeenCalledTimes(1)

    finishLoad()

    await expect(ending).resolves.toBe('hello there')
    await warming
    expect(fetchMock.mock.calls.map(urlOf)).toEqual([
      'http://test-sidecar/blurt/transcribe',
      'http://test-sidecar/blurt/transcribe',
      'http://test-sidecar/v1/chat/completions'
    ])
  })
})

describe('live transcript cadence constants', () => {
  it('keeps the commit boundary advancing (window must exceed its overlap)', () => {
    // windowStart reaches back `overlap` ms into already-committed audio, so
    // an overlap at or past the window size would leave each tick covering
    // no new ground and nothing would ever commit.
    expect(DEFAULT_PARTIAL_WINDOW_OVERLAP_MS).toBeLessThan(DEFAULT_PARTIAL_WINDOW_MS)
  })

  it('keeps consecutive ticks overlapping, so the shown text stays stable', () => {
    // A tick fires every `interval` ms of new audio and re-reads the trailing
    // `window` ms. With interval >= window, consecutive ticks would share no
    // audio at all and the transcript would visibly jump rather than settle.
    expect(DEFAULT_PARTIAL_INTERVAL_MS).toBeLessThan(DEFAULT_PARTIAL_WINDOW_MS)
  })

  /**
   * Measured on a real Windows machine, warm: a 3s window costs ~557ms.
   * The interval has to stay above that or the cadence stops being
   * interval-bound and becomes whatever the hardware manages, which is the
   * unpredictable behaviour the budget exists to avoid.
   */
  it('leaves the interval above the measured cost of one window', () => {
    const measuredThreeSecondWindowMs = 557
    expect(DEFAULT_PARTIAL_INTERVAL_MS).toBeGreaterThan(measuredThreeSecondWindowMs)
  })
})
