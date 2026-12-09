import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('react', async () => (await import('../test/fakeReact')).fakeReact)

import { renderHook } from '../test/fakeReact'
import { describeMediaError, useAudioCapture, type UseAudioCapture } from './useAudioCapture'

/**
 * Web Audio in miniature: just enough surface for the capture pipeline to be
 * built, observed and torn down, with the slow steps (opening the device,
 * loading the worklet module, resuming the context) held open by the test so a
 * stop() can be fired into exactly the window that used to leak a live mic.
 */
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

class FakeTrack {
  stopped = false
  label = 'Test mic'
  readyState = 'live'
  muted = false
  enabled = true
  stop(): void {
    this.stopped = true
  }
}

class FakeStream {
  track = new FakeTrack()
  getTracks(): FakeTrack[] {
    return [this.track]
  }
  getAudioTracks(): FakeTrack[] {
    return [this.track]
  }
}

class FakeNode {
  closed = false
  disconnected = false
  /** When set, the worklet answers a flush by delivering this chunk and then 'flushed'. */
  static flushReply: { chunk?: ArrayBuffer; answer: boolean } = { answer: true }
  port = {
    onmessage: null as ((event: { data: unknown }) => void) | null,
    posted: [] as unknown[],
    postMessage: (data: unknown) => {
      this.port.posted.push(data)
      if (data !== 'flush' || !FakeNode.flushReply.answer) return
      queueMicrotask(() => {
        if (this.closed) return
        if (FakeNode.flushReply.chunk) this.port.onmessage?.({ data: FakeNode.flushReply.chunk })
        this.port.onmessage?.({ data: 'flushed' })
      })
    },
    close: () => {
      this.closed = true
    }
  }
  connect(): void {
    // graph wiring is not under test
  }
  disconnect(): void {
    this.disconnected = true
  }
}

class FakeContext {
  static instances: FakeContext[] = []
  static addModuleGate: Promise<void> | null = null
  static resumeGate: Promise<void> | null = null
  static initialState: 'running' | 'suspended' = 'running'
  state: string = FakeContext.initialState
  audioWorklet = {
    addModule: async (): Promise<void> => {
      await FakeContext.addModuleGate
    }
  }
  destination = {}
  sampleRate = 16000
  nodes: FakeNode[] = []
  constructor() {
    FakeContext.instances.push(this)
  }
  createMediaStreamSource(): { connect(): void } {
    return { connect: () => undefined }
  }
  createGain(): { gain: { value: number }; connect(): void; disconnect(): void } {
    return { gain: { value: 1 }, connect: () => undefined, disconnect: () => undefined }
  }
  async resume(): Promise<void> {
    await FakeContext.resumeGate
    this.state = 'running'
  }
  async close(): Promise<void> {
    this.state = 'closed'
  }
}

class FakeWorkletNode extends FakeNode {
  static instances: FakeWorkletNode[] = []
  constructor(context: FakeContext) {
    super()
    context.nodes.push(this)
    FakeWorkletNode.instances.push(this)
  }
}

const streams: FakeStream[] = []
let getUserMediaGate: Promise<void> | null = null
let getUserMediaError: Error | null = null
const logged = { errors: [] as string[], infos: [] as string[] }

beforeEach(() => {
  FakeContext.instances = []
  FakeContext.addModuleGate = null
  FakeContext.resumeGate = null
  FakeContext.initialState = 'running'
  FakeWorkletNode.instances = []
  FakeNode.flushReply = { answer: true }
  streams.length = 0
  getUserMediaGate = null
  getUserMediaError = null
  logged.errors = []
  logged.infos = []
  vi.stubGlobal('AudioContext', FakeContext)
  vi.stubGlobal('AudioWorkletNode', FakeWorkletNode)
  vi.stubGlobal('navigator', {
    mediaDevices: {
      getUserMedia: async () => {
        await getUserMediaGate
        if (getUserMediaError) throw getUserMediaError
        const stream = new FakeStream()
        streams.push(stream)
        return stream
      }
    }
  })
  vi.stubGlobal('window', {
    api: {
      log: {
        rendererError: (line: string) => logged.errors.push(line),
        rendererInfo: (line: string) => logged.infos.push(line)
      }
    }
  })
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

function mount(onChunk: (payload: { buffer: ArrayBuffer }) => void = () => {}): {
  capture: () => UseAudioCapture
  rerender: () => UseAudioCapture
  unmount: () => void
} {
  const { result, rerender, unmount } = renderHook(() => useAudioCapture(onChunk))
  return { capture: result, rerender, unmount }
}

const chunkOf = (...samples: number[]): ArrayBuffer =>
  Int16Array.from(samples).buffer as ArrayBuffer
/** Lets the pending awaits inside start() run up to the next gate. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

describe('useAudioCapture - stable handles', () => {
  it('returns the same start and stop on every render, even as the level changes', async () => {
    const { capture, rerender } = mount()
    const first = capture()
    expect(await first.start()).toBe('started')
    // A chunk moves `level`, which is what used to hand callers a new object each render.
    FakeWorkletNode.instances[0].port.onmessage?.({ data: chunkOf(1000, -1000) })
    const second = rerender()
    expect(second.level).toBeGreaterThan(0)
    expect(second.start).toBe(first.start)
    expect(second.stop).toBe(first.stop)
  })
})

/**
 * The leak: start() awaits getUserMedia (a second or two on Windows) before it
 * has recorded anything stop() could find, so a short push-to-talk tap stopped
 * nothing, and start() then built a live pipeline nobody owned.
 */
describe('useAudioCapture - stop() while start() is still opening the mic', () => {
  it('releases the device that finishes opening after the stop, and reports cancelled', async () => {
    const gate = deferred()
    getUserMediaGate = gate.promise
    const { capture } = mount()

    const started = capture().start()
    await settle()
    await capture().stop()
    gate.resolve()

    expect(await started).toBe('cancelled')
    expect(streams).toHaveLength(1)
    expect(streams[0].track.stopped).toBe(true)
    expect(FakeContext.instances).toHaveLength(0)
    expect(FakeWorkletNode.instances).toHaveLength(0)
  })

  it('tears down a half-built pipeline when the stop lands while the worklet module loads', async () => {
    const gate = deferred()
    FakeContext.addModuleGate = gate.promise
    const { capture } = mount()

    const started = capture().start()
    await settle()
    await capture().stop()
    gate.resolve()

    expect(await started).toBe('cancelled')
    expect(streams[0].track.stopped).toBe(true)
    expect(FakeContext.instances[0].state).toBe('closed')
    expect(FakeWorkletNode.instances).toHaveLength(0)
  })

  it('tears down when the stop lands while a suspended context resumes', async () => {
    const gate = deferred()
    FakeContext.initialState = 'suspended'
    FakeContext.resumeGate = gate.promise
    const { capture } = mount()

    const started = capture().start()
    await settle()
    await capture().stop()
    gate.resolve()

    expect(await started).toBe('cancelled')
    expect(streams[0].track.stopped).toBe(true)
    expect(FakeContext.instances[0].state).toBe('closed')
    expect(FakeWorkletNode.instances).toHaveLength(0)
  })

  it('never forwards audio from a cancelled start', async () => {
    const onChunk = vi.fn()
    const gate = deferred()
    FakeContext.addModuleGate = gate.promise
    const { capture } = mount(onChunk)

    const started = capture().start()
    await settle()
    await capture().stop()
    gate.resolve()
    await started

    expect(onChunk).not.toHaveBeenCalled()
  })

  it('logs a cancelled start as information, not as a capture failure', async () => {
    const gate = deferred()
    getUserMediaGate = gate.promise
    const { capture } = mount()
    const started = capture().start()
    await settle()
    await capture().stop()
    gate.resolve()
    await started
    expect(logged.errors).toEqual([])
    expect(logged.infos.some((line) => line.includes('cancelled'))).toBe(true)
  })

  it('a stale start cannot clobber the start that replaced it', async () => {
    const gate = deferred()
    getUserMediaGate = gate.promise
    const { capture } = mount()

    const first = capture().start()
    await settle()
    await capture().stop()
    getUserMediaGate = null
    expect(await capture().start()).toBe('started')
    gate.resolve()

    expect(await first).toBe('cancelled')
    // The second start's device opened first, the stale one's afterwards: the
    // stale stream is released, the live one is still owned.
    const [live, stale] = streams
    expect(stale.track.stopped).toBe(true)
    expect(live.track.stopped).toBe(false)
    await capture().stop()
    expect(live.track.stopped).toBe(true)
  })

  it('a device error after the stop is not surfaced - nobody is left to show it to', async () => {
    const gate = deferred()
    getUserMediaGate = gate.promise
    getUserMediaError = new Error('NotAllowedError')
    const { capture } = mount()
    const started = capture().start()
    await settle()
    await capture().stop()
    gate.resolve()
    expect(await started).toBe('cancelled')
    // Still written to the log.
    expect(logged.errors.some((line) => line.includes('NotAllowedError'))).toBe(true)
  })
})

describe('useAudioCapture - start()', () => {
  it('rejects, logging why, when the device cannot be opened', async () => {
    getUserMediaError = new Error('NotFoundError')
    const { capture } = mount()
    await expect(capture().start()).rejects.toThrow('NotFoundError')
    expect(logged.errors[0]).toContain('NotFoundError')
  })

  it('rejects and releases everything when the worklet module fails to load', async () => {
    FakeContext.addModuleGate = Promise.reject(new Error('module 404'))
    FakeContext.addModuleGate.catch(() => {})
    const { capture } = mount()
    await expect(capture().start()).rejects.toThrow('module 404')
    expect(streams[0].track.stopped).toBe(true)
    expect(FakeContext.instances[0].state).toBe('closed')
  })

  it('tears down a pipeline that was never stopped before building the next one', async () => {
    const { capture } = mount()
    await capture().start()
    await capture().start()
    expect(streams[0].track.stopped).toBe(true)
    expect(FakeWorkletNode.instances[0].closed).toBe(true)
    expect(FakeContext.instances[0].state).toBe('closed')
    expect(streams[1].track.stopped).toBe(false)
  })

  it('forwards worklet chunks and reports their level', async () => {
    const onChunk = vi.fn()
    const { capture, rerender } = mount(onChunk)
    await capture().start()
    const buffer = chunkOf(16384, -16384)
    FakeWorkletNode.instances[0].port.onmessage?.({ data: buffer })
    expect(onChunk).toHaveBeenCalledWith({ buffer })
    expect(rerender().level).toBeCloseTo(0.5, 2)
  })
})

/**
 * The worklet only posts whole 2048-sample chunks, so the last <128ms of a
 * recording - the final word - sat in its buffer when stop() closed the port.
 */
describe('useAudioCapture - stop() flushes before it tears down', () => {
  it("delivers the worklet's last partial chunk to onChunk before resolving", async () => {
    const onChunk = vi.fn()
    const { capture } = mount(onChunk)
    await capture().start()
    const tail = chunkOf(5, 6, 7)
    FakeNode.flushReply = { chunk: tail, answer: true }

    await capture().stop()

    expect(FakeWorkletNode.instances[0].port.posted).toEqual(['flush'])
    expect(onChunk).toHaveBeenCalledTimes(1)
    expect(onChunk.mock.calls[0][0].buffer).toBe(tail)
  })

  it('tears down only after the flush has been answered', async () => {
    const { capture } = mount()
    await capture().start()
    const node = FakeWorkletNode.instances[0]
    const stopping = capture().stop()
    // The flush is posted synchronously, but nothing is closed yet.
    expect(node.port.posted).toEqual(['flush'])
    expect(node.closed).toBe(false)
    expect(streams[0].track.stopped).toBe(false)
    await stopping
    expect(node.closed).toBe(true)
    expect(streams[0].track.stopped).toBe(true)
    expect(FakeContext.instances[0].state).toBe('closed')
  })

  it('gives up on a worklet that never answers, logging it, and still releases the mic', async () => {
    vi.useFakeTimers()
    const { capture } = mount()
    await capture().start()
    FakeNode.flushReply = { answer: false }

    const stopping = capture().stop()
    await vi.advanceTimersByTimeAsync(149)
    expect(streams[0].track.stopped).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await stopping

    expect(streams[0].track.stopped).toBe(true)
    expect(logged.errors.some((line) => line.includes('flush'))).toBe(true)
  })

  it('resets the level and is harmless when nothing is capturing', async () => {
    const { capture, rerender } = mount()
    await capture().start()
    FakeWorkletNode.instances[0].port.onmessage?.({ data: chunkOf(20000) })
    await capture().stop()
    expect(rerender().level).toBe(0)
    await expect(capture().stop()).resolves.toBeUndefined()
  })
})

describe('useAudioCapture - unmount', () => {
  it('releases a running pipeline', async () => {
    const { capture, unmount } = mount()
    await capture().start()
    unmount()
    expect(streams[0].track.stopped).toBe(true)
  })

  it('cancels a start that is still opening the mic', async () => {
    const gate = deferred()
    getUserMediaGate = gate.promise
    const { capture, unmount } = mount()
    const started = capture().start()
    await settle()
    unmount()
    gate.resolve()
    expect(await started).toBe('cancelled')
    expect(streams[0].track.stopped).toBe(true)
  })
})

describe('describeMediaError', () => {
  it('names a DOMException that came with an empty message', () => {
    const err = new DOMException('', 'NotReadableError')
    expect(describeMediaError(err)).toEqual({
      logged: 'NotReadableError',
      shown: 'the device could not be opened'
    })
  })

  it('keeps the message in the log line when there is one', () => {
    const err = new DOMException('Requested device not found', 'NotFoundError')
    expect(describeMediaError(err)).toEqual({
      logged: 'NotFoundError: Requested device not found',
      shown: 'no microphone found'
    })
  })

  it('shows the message of an error it has no wording for', () => {
    expect(describeMediaError(new Error('boom')).shown).toBe('boom')
  })
})
