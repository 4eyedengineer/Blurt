import { useCallback, useEffect, useRef, useState } from 'react'
import { PCM_SAMPLE_RATE, type AudioChunkPayload } from '@shared/backend'

// Static asset from src/renderer/public (addModule needs a real URL, not a bundled module).
const WORKLET_URL = `${import.meta.env.BASE_URL}pcm-worklet-processor.js`

/** Wait for the first PCM chunk before logging why it never came. Generous: opening the device on Windows can take a second or two. */
const NO_CHUNK_TIMEOUT_MS = 3000

/** How long `stop()` waits for the worklet's last partial chunk; a render quantum is ~3ms, so only a dead worklet reaches this. */
const FLUSH_TIMEOUT_MS = 150

export interface StartCaptureOptions {
  /** `MediaDeviceInfo.deviceId` to record from; empty/omitted means the system default input. */
  deviceId?: string | null
}

/** 'cancelled': `stop()` or a newer `start()` arrived while the mic was opening; already torn down, not a failure, show no error. */
export type CaptureStartResult = 'started' | 'cancelled'

export interface UseAudioCapture {
  /** Rejects (with a clear message) if mic access or the AudioWorklet pipeline fails - no fallback path, caller must handle this as a hard stop. */
  start: (options?: StartCaptureOptions) => Promise<CaptureStartResult>
  /** Resolves once the last buffered audio has been delivered to `onChunk` (or the flush timed out) and the mic is released. Await it before ending the session. */
  stop: () => Promise<void>
  /** Current normalized (0-1) mic input level, computed from the RMS of live PCM16 chunks. */
  level: number
}

/** Root-mean-square amplitude of a PCM16 sample buffer, normalized to 0-1. */
function computeNormalizedRms(int16: Int16Array): number {
  if (int16.length === 0) return 0
  let sumSquares = 0
  for (let i = 0; i < int16.length; i++) {
    sumSquares += int16[i] * int16[i]
  }
  return Math.min(1, Math.sqrt(sumSquares / int16.length) / 32768)
}

/** Reports a capture failure to main.log (see src/main/log.ts) via the one renderer -> main log IPC channel. */
function logCaptureFailure(reason: string): void {
  window.api.log.rendererError(`mic capture failed: ${reason}`)
}

/** What a getUserMedia failure means to the user, by DOMException name. Shown after "Microphone capture failed: ". */
const MEDIA_ERROR_TEXT: Record<string, string> = {
  NotAllowedError: 'access denied',
  SecurityError: 'access denied',
  NotFoundError: 'no microphone found',
  OverconstrainedError: 'selected microphone not found',
  NotReadableError: 'the device could not be opened',
  AbortError: 'the device could not be opened'
}

/** A getUserMedia rejection as `{ logged, shown }`. Chromium often rejects with an empty `message`, so the DOMException `name` carries the cause. */
export function describeMediaError(err: unknown): { logged: string; shown: string } {
  const name = err instanceof Error || err instanceof DOMException ? err.name : ''
  const message = err instanceof Error || err instanceof DOMException ? err.message : String(err)
  const logged = [name, message].filter(Boolean).join(': ') || 'unknown error'
  const shown = MEDIA_ERROR_TEXT[name] ?? (message || name || 'unknown error')
  return { logged, shown }
}

/** Everything one `start()` builds, so a teardown only ever touches its own pipeline. */
interface Pipeline {
  stream: MediaStream
  context: AudioContext | null
  node: AudioWorkletNode | null
  /** The muted node that keeps the worklet reachable from the destination - see start. */
  sink: GainNode | null
  noChunkTimer: ReturnType<typeof setTimeout> | null
  /** Set while a flush is waiting on the worklet's 'flushed' marker. */
  onFlushed: (() => void) | null
}

function teardownPipeline(pipeline: Pipeline): void {
  if (pipeline.noChunkTimer !== null) {
    clearTimeout(pipeline.noChunkTimer)
    pipeline.noChunkTimer = null
  }
  pipeline.node?.port.close()
  pipeline.node?.disconnect()
  pipeline.sink?.disconnect()
  if (pipeline.context && pipeline.context.state !== 'closed') {
    pipeline.context.close().catch(() => {})
  }
  pipeline.stream.getTracks().forEach((track) => track.stop())
}

/**
 * Asks the worklet for its buffered remainder and waits for the 'flushed' marker; the port is ordered, so every chunk
 * (including the partial one) has been delivered by then. Bounded so a dead worklet can't hold the mic open.
 */
function flushPipeline(pipeline: Pipeline): Promise<void> {
  const node = pipeline.node
  if (!node) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pipeline.onFlushed = null
      logCaptureFailure(
        `worklet did not confirm flush within ${FLUSH_TIMEOUT_MS}ms - the last audio may be clipped`
      )
      resolve()
    }, FLUSH_TIMEOUT_MS)
    pipeline.onFlushed = () => {
      clearTimeout(timer)
      pipeline.onFlushed = null
      resolve()
    }
    node.port.postMessage('flush')
  })
}

/**
 * Captures mic audio as fixed-size 16kHz mono PCM16 chunks via an AudioWorklet and hands them to `onChunk`. No fallback:
 * if mic access or the worklet fails, `start()` rejects and the caller must treat it as a hard stop.
 *
 * `start` and `stop` are stable, so callers should destructure them (the returned object is new every render because `level` is).
 */
export function useAudioCapture(onChunk: (payload: AudioChunkPayload) => void): UseAudioCapture {
  const onChunkRef = useRef(onChunk)
  useEffect(() => {
    onChunkRef.current = onChunk
  }, [onChunk])

  const pipelineRef = useRef<Pipeline | null>(null)
  /** Bumped by every `start()` and `stop()`. `start()` holds its value across awaits, so a `stop()` while the device opens can't leave a live pipeline nobody owns. */
  const generationRef = useRef(0)
  const [level, setLevel] = useState(0)

  const stop = useCallback(async () => {
    generationRef.current++
    const pipeline = pipelineRef.current
    pipelineRef.current = null
    if (pipeline) {
      await flushPipeline(pipeline)
      teardownPipeline(pipeline)
    }
    setLevel(0)
  }, [])

  const start = useCallback(async (options?: StartCaptureOptions): Promise<CaptureStartResult> => {
    const generation = ++generationRef.current
    const cancelled = (): boolean => generationRef.current !== generation

    // A start with no stop before it: nothing else will release the old one.
    const previous = pipelineRef.current
    pipelineRef.current = null
    if (previous) teardownPipeline(previous)

    if (typeof AudioWorkletNode === 'undefined') {
      const reason = 'AudioWorklet is not supported in this environment'
      logCaptureFailure(reason)
      throw new Error(reason)
    }

    const constraints: MediaTrackConstraints = {
      channelCount: 1,
      sampleRate: PCM_SAMPLE_RATE,
      echoCancellation: true,
      noiseSuppression: true
    }
    // `exact`, so a pinned mic that has gone away fails here instead of silently yielding whatever Windows promoted in its place.
    if (options?.deviceId) constraints.deviceId = { exact: options.deviceId }

    let stream: MediaStream
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: constraints })
    } catch (err) {
      const { logged, shown } = describeMediaError(err)
      logCaptureFailure(`getUserMedia: ${logged}`)
      // Already logged; a cancelled start has no one to show the error to.
      if (cancelled()) return 'cancelled'
      throw new Error(shown)
    }
    if (cancelled()) {
      stream.getTracks().forEach((track) => track.stop())
      window.api.log.rendererInfo('mic: capture cancelled while the device was opening')
      return 'cancelled'
    }
    window.api.log.rendererInfo(
      `mic: capturing from "${stream.getAudioTracks()[0]?.label || 'unknown device'}"`
    )

    const pipeline: Pipeline = {
      stream,
      context: null,
      node: null,
      sink: null,
      noChunkTimer: null,
      onFlushed: null
    }
    // Undoes this start's work when a stop() or newer start() got in first (what the generation counter is for).
    const abandon = (): CaptureStartResult => {
      teardownPipeline(pipeline)
      window.api.log.rendererInfo('mic: capture cancelled while it was starting')
      return 'cancelled'
    }
    try {
      const audioContext = new AudioContext({ sampleRate: PCM_SAMPLE_RATE })
      pipeline.context = audioContext
      await audioContext.audioWorklet.addModule(WORKLET_URL)
      if (cancelled()) return abandon()

      // A new AudioContext can start 'suspended': it renders nothing, so no chunks and no error. The main window escapes
      // this because Record is a user gesture; the push-to-talk overlay gets none (non-focusable, global key hook).
      if (audioContext.state === 'suspended') {
        await audioContext.resume()
        if (cancelled()) return abandon()
      }

      const source = audioContext.createMediaStreamSource(stream)
      const workletNode = new AudioWorkletNode(audioContext, 'pcm-processor')
      pipeline.node = workletNode
      workletNode.port.onmessage = (event: MessageEvent<ArrayBuffer | 'flushed'>) => {
        if (event.data === 'flushed') {
          pipeline.onFlushed?.()
          return
        }
        if (pipeline.noChunkTimer !== null) {
          clearTimeout(pipeline.noChunkTimer)
          pipeline.noChunkTimer = null
        }
        const int16 = new Int16Array(event.data)
        setLevel(computeNormalizedRms(int16))
        onChunkRef.current({ buffer: event.data })
      }
      source.connect(workletNode)

      // The worklet must reach the destination: Chromium pulls the graph from there, and an unpulled worklet
      // produces no chunks and no error. A muted gain keeps it rendered without playing the mic through the speakers.
      const sink = audioContext.createGain()
      sink.gain.value = 0
      workletNode.connect(sink)
      sink.connect(audioContext.destination)
      pipeline.sink = sink

      // Both failures above are silent; without this the only evidence is an empty transcript, indistinguishable from "nobody spoke".
      pipeline.noChunkTimer = setTimeout(() => {
        pipeline.noChunkTimer = null
        const track = stream.getAudioTracks()[0]
        logCaptureFailure(
          `no PCM chunk ${NO_CHUNK_TIMEOUT_MS}ms after capture started. ` +
            `context.state=${audioContext.state} context.sampleRate=${audioContext.sampleRate} ` +
            `track=${track ? `${track.label || 'unnamed'} readyState=${track.readyState} muted=${track.muted} enabled=${track.enabled}` : 'none'}`
        )
      }, NO_CHUNK_TIMEOUT_MS)
    } catch (err) {
      // Full teardown, not just the stream: the AudioContext exists before addModule/resume can throw, and Chromium
      // caps live contexts per document, so leaking one per failure eventually breaks construction itself.
      teardownPipeline(pipeline)
      const reason = err instanceof Error ? err.message : String(err)
      logCaptureFailure(`AudioWorklet: ${reason}`)
      if (cancelled()) return 'cancelled'
      throw new Error(reason)
    }

    pipelineRef.current = pipeline
    return 'started'
  }, [])

  // Unmount abandons capture without a flush (nobody to consume it); the generation bump stops a start in flight from building a pipeline afterwards.
  useEffect(
    () => () => {
      generationRef.current++
      const pipeline = pipelineRef.current
      pipelineRef.current = null
      if (pipeline) teardownPipeline(pipeline)
    },
    []
  )

  return { start, stop, level }
}
