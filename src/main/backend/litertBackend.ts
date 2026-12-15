import { randomUUID } from 'crypto'
import { EventEmitter } from 'events'
import { promises as fsPromises } from 'fs'
import path from 'path'
import {
  PCM_SAMPLE_RATE,
  type AudioChunk,
  type BackendError,
  type BackendErrorSource,
  type InferenceBackend,
  type TransformMode
} from '../../shared/backend'
import {
  buildCleanupRequest,
  buildTransformRequest,
  buildVoiceEditRequest,
  buildWarmupRequest,
  computeRms,
  concatInt16,
  extractContentFromChatCompletionResponse,
  extractDeltaFromChatCompletionChunk,
  isStreamDone,
  parseSSEBuffer,
  pcm16ToWavBase64,
  pcm16ToWavBuffer,
  safeJsonParse,
  sliceTrailingWindow,
  stripModelPreamble,
  type ChatCompletionRequestBody
} from './litertWire'
import { applyVocabularyCorrections, parseVocabulary } from '../../shared/vocabulary'
import { shouldLaunchPartialTick } from './partialTickScheduler'
import { ThrottledTextEmitter } from './streamThrottle'
import { stitchTranscript } from './transcriptStitcher'
import { MAX_CLEANUP_CHARS, splitForCleanup } from './textChunker'
import { holdToContract, stripFillerSounds } from './cleanupContract'
import { log } from '../log'

/**
 * Ms of *new* audio (not wall-clock) between partial ticks. The effective cadence is
 * `max(interval, tickCost + minIdleGap)`, so a lower value only queues ticks.
 * 700 ms: a tick costs ~440 ms early in a dictation (557 ms at a 3 s window, RTX 3060).
 */
export const DEFAULT_PARTIAL_INTERVAL_MS = 700
/**
 * Trailing audio a partial tick re-transcribes. 60 s covers 95% of dictations, and small windows
 * gave visibly worse live text (a call is ~430 ms fixed + ~16 ms per second of audio). Still a
 * bound: the recogniser's cost jumps ~3x past ~165 s.
 */
export const DEFAULT_PARTIAL_WINDOW_MS = 60_000
/** Committed audio a partial window reaches back into, so a word cut at the boundary is heard whole; `stitchTranscript` dedupes the seam. */
export const DEFAULT_PARTIAL_WINDOW_OVERLAP_MS = 800
/**
 * Longest slice `endSession`'s final pass sends in one request. Attention is quadratic in audio
 * length: a 19 min buffer failed outright on DirectML, and oversized requests degrade later
 * decodes and can take the GPU down (see `isDeviceLostLine`). 60 s costs ~1.4 s a segment.
 */
export const FINAL_PASS_SEGMENT_MS = 60_000
/** Extra ms kept in `recentChunks` beyond window + overlap so ms rounding never prunes audio a tick still needs. */
const RECENT_CHUNKS_PRUNE_SLACK_MS = 500
/**
 * Minimum real ms between a tick completing and the next launching. `msSinceLastPartial` keeps
 * accruing while a tick runs, so without this a slow tick is followed at once by another.
 */
const DEFAULT_MIN_PARTIAL_IDLE_GAP_MS = 150
/** How often (ms) streamed partial/cleanup/transform/voiceEdit text is allowed to reach the renderer - see ThrottledTextEmitter. */
const DEFAULT_STREAM_THROTTLE_MS = 100
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000
/** How much silence `warmup` sends to load the recogniser. The route decodes any length; this is only long enough to run the model end to end. */
const RECOGNIZER_WARMUP_MS = 500
/** Least share of the audio a fallback transcript must cover to be returned after a failed final pass; below that it is a fragment (see `endSession`). */
const MIN_FALLBACK_COVERAGE = 0.5
/**
 * RMS (int16 units) below which a buffer counts as silent. Conservative: a broken capture path
 * reads ~0, and even a quiet room on a live mic reads well above this.
 */
const SILENCE_RMS_THRESHOLD = 40
/** Gates `maybeDumpDebugWav`. */
const DEBUG_AUDIO_ENV_VAR = 'BLURT_DEBUG_AUDIO'

/**
 * Whether there is nothing to rewrite. A model handed an empty message under a rewrite prompt
 * invents plausible text rather than returning '', so callers must never make the call.
 */
function isBlank(text: string): boolean {
  return text.trim().length === 0
}

/**
 * `reply` held to the cleanup rules as a cleanup of `chunk` (see cleanupContract.ts): passages
 * that change what was said are put back as transcribed. Logs counts and lengths, never the text:
 * it is the user's dictation.
 */
function keepToContract(chunk: string, reply: string, spellings: readonly string[]): string {
  const held = holdToContract(chunk, reply, spellings)
  if (held.refused > 0) {
    log.warn(
      `litertBackend: cleanup changed what was said in ${held.refused} place(s) - keeping ` +
        `those as transcribed (input ${chunk.length} chars, reply ${reply.length} chars)`
    )
  }
  return held.text
}

interface LitertSession {
  id: string
  /** Full archive of every chunk pushed, never pruned. Read only by the final pass and the debug WAV dump. */
  chunks: Int16Array[]
  /**
   * Only the trailing `partialWindowMs + partialWindowOverlapMs + slack` ms, pruned on each push
   * (`pruneRecentChunks`), so a tick's slicing cost does not grow with session length.
   */
  recentChunks: Int16Array[]
  /** Total ms of audio currently represented by `recentChunks` (sum of its chunks' durations). */
  recentChunksMs: number
  /** Cumulative ms of all audio pushed (monotonic); the position `chunks`/`recentChunks` end at. */
  totalAudioMs: number
  /** Text from earlier rolling windows: fixed, never re-decoded. Empty until audio first exceeds one window. */
  committedText: string
  /** Audio-ms boundary `committedText` covers. 0 = no commit yet, so every tick has covered the whole buffer. */
  committedAudioMs: number
  /**
   * Merged display text of the last completed tick. Promoted into `committedText` (with
   * `lastTickAudioMs` into `committedAudioMs`) when the next window can no longer reach back to the commit boundary.
   */
  lastTickMergedText: string
  /** `totalAudioMs` as of the most recently completed tick's dispatch - see `lastTickMergedText`. */
  lastTickAudioMs: number
  /** Clock time the last tick finished, or null if none has; feeds the idle-gap guard. */
  lastPartialCompletionAtMs: number | null
  msSinceLastPartial: number
  hasAudio: boolean
  partialInFlight: boolean
  lastTranscript: string
  ended: boolean
  /** Errors already logged this session, by code and message, so a tick every few hundred ms does not repeat them. See `emitError`. */
  loggedErrors: Set<string>
}

export interface LitertBackendOptions {
  /** Resolved lazily on every request so a sidecar restart (which gets a new port) is picked up transparently. Null while no engine is up to talk to. */
  getBaseUrl: () => string | null
  /** Sent as the `model` field on every request; the sidecar has one model loaded regardless. */
  modelId: string
  getVocabulary?: () => string[]
  partialIntervalMs?: number
  /** Bounds a partial tick's re-transcribed audio window - see `DEFAULT_PARTIAL_WINDOW_MS`. Mainly a test seam. */
  partialWindowMs?: number
  /** Overlap into already-committed audio a partial tick's window includes - see `DEFAULT_PARTIAL_WINDOW_OVERLAP_MS`. Mainly a test seam. */
  partialWindowOverlapMs?: number
  /** Minimum idle gap enforced between a tick completing and the next launching - see `DEFAULT_MIN_PARTIAL_IDLE_GAP_MS`. Mainly a test seam. */
  minPartialIdleGapMs?: number
  requestTimeoutMs?: number
  /** How often (ms) streamed text is allowed to reach the renderer - see ThrottledTextEmitter. Mainly a test seam. */
  streamThrottleMs?: number
  /** Injectable wall clock (ms since epoch), for deterministic idle-gap tests. Defaults to `Date.now`. */
  now?: () => number
  /** Directory for each session's final WAV (`session-<n>.wav`); written only when BLURT_DEBUG_AUDIO=1. */
  debugAudioDir?: string
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * `InferenceBackend` backed by the sidecar's HTTP server (`litert-lm serve`, OpenAI-compatible,
 * plus the recogniser route). Request/response shapes live in litertWire.ts.
 */
export class LitertBackend implements InferenceBackend, BackendErrorSource {
  private sessions = new Map<string, LitertSession>()
  private emitter = new EventEmitter()
  private readonly partialIntervalMs: number
  private readonly partialWindowMs: number
  private readonly partialWindowOverlapMs: number
  private readonly minPartialIdleGapMs: number
  private readonly requestTimeoutMs: number
  private readonly streamThrottleMs: number
  private readonly now: () => number
  /**
   * The sidecar's server handles one request at a time (a second blocks on accept), so every
   * request goes through this chain; otherwise queued requests would race their own timeouts.
   */
  private requestQueue: Promise<void> = Promise.resolve()
  /** Incremented per session that gets debug-dumped, to name session-<n>.wav files. Only touched when BLURT_DEBUG_AUDIO=1. */
  private debugSessionCounter = 0

  constructor(private readonly options: LitertBackendOptions) {
    this.partialIntervalMs = options.partialIntervalMs ?? DEFAULT_PARTIAL_INTERVAL_MS
    this.partialWindowMs = options.partialWindowMs ?? DEFAULT_PARTIAL_WINDOW_MS
    this.partialWindowOverlapMs =
      options.partialWindowOverlapMs ?? DEFAULT_PARTIAL_WINDOW_OVERLAP_MS
    this.minPartialIdleGapMs = options.minPartialIdleGapMs ?? DEFAULT_MIN_PARTIAL_IDLE_GAP_MS
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    this.streamThrottleMs = options.streamThrottleMs ?? DEFAULT_STREAM_THROTTLE_MS
    this.now = options.now ?? Date.now
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.requestQueue.then(fn, fn)
    this.requestQueue = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }

  /**
   * Best-effort: loads both models through the serial queue so the first dictation does not pay
   * for it. The recogniser goes first (~5 s on an RTX 3060, and its load would land on the first
   * utterance), awaited separately so a dictation starting mid-warmup slots in between. Never
   * fails startup; the recogniser's result is logged because a failure there is a missing live transcript.
   */
  async warmup(): Promise<void> {
    const startedAt = Date.now()
    try {
      const silence = new Int16Array((PCM_SAMPLE_RATE * RECOGNIZER_WARMUP_MS) / 1000)
      await this.enqueue(() => this.transcribeAudio(pcm16ToWavBase64(silence)))
      log.info(`litertBackend: recognizer warmup ok in ${Date.now() - startedAt}ms`)
    } catch (err) {
      log.warn(
        `litertBackend: recognizer warmup failed after ${Date.now() - startedAt}ms: ` +
          `${err instanceof Error ? err.message : String(err)}`
      )
    }
    try {
      await this.enqueue(() => this.chatCompletion(buildWarmupRequest(this.options.modelId)))
    } catch {
      // A failed chat warmup just means the first cleanup pays the cold-start
      // cost instead of this one.
    }
  }

  async startSession(): Promise<string> {
    const id = randomUUID()
    this.sessions.set(id, {
      id,
      chunks: [],
      recentChunks: [],
      recentChunksMs: 0,
      totalAudioMs: 0,
      committedText: '',
      committedAudioMs: 0,
      lastTickMergedText: '',
      lastTickAudioMs: 0,
      lastPartialCompletionAtMs: null,
      msSinceLastPartial: 0,
      hasAudio: false,
      partialInFlight: false,
      lastTranscript: '',
      ended: false,
      loggedErrors: new Set()
    })
    return id
  }

  pushAudio(sessionId: string, chunk: AudioChunk): void {
    const session = this.sessions.get(sessionId)
    if (!session || session.ended) return

    const chunkMs = (chunk.length / PCM_SAMPLE_RATE) * 1000
    session.chunks.push(chunk)
    session.recentChunks.push(chunk)
    session.recentChunksMs += chunkMs
    this.pruneRecentChunks(session)
    session.totalAudioMs += chunkMs
    session.hasAudio = true
    session.msSinceLastPartial += chunkMs

    if (
      shouldLaunchPartialTick(
        {
          msSinceSnapshot: session.msSinceLastPartial,
          tickInFlight: session.partialInFlight,
          lastCompletionAtMs: session.lastPartialCompletionAtMs
        },
        {
          intervalMs: this.partialIntervalMs,
          minIdleGapMs: this.minPartialIdleGapMs,
          nowMs: this.now()
        }
      )
    ) {
      session.msSinceLastPartial = 0
      void this.runPartialTranscription(session)
    }
  }

  /** Drops chunks from the front of `recentChunks` once older than any tick window can need. `chunks` is untouched. */
  private pruneRecentChunks(session: LitertSession): void {
    const keepMs = this.partialWindowMs + this.partialWindowOverlapMs + RECENT_CHUNKS_PRUNE_SLACK_MS
    while (session.recentChunks.length > 1) {
      const front = session.recentChunks[0]
      const frontMs = (front.length / PCM_SAMPLE_RATE) * 1000
      if (session.recentChunksMs - frontMs < keepMs) break
      session.recentChunks.shift()
      session.recentChunksMs -= frontMs
    }
  }

  /**
   * Transcribes `samples` and reports the text via `onStreamText`. Every call replaces what was
   * shown before rather than appending. Shared by partial ticks and the final pass.
   */
  private async transcribeSamplesStreaming(
    samples: Int16Array,
    onStreamText: (text: string) => void
  ): Promise<string> {
    const wavBase64 = pcm16ToWavBase64(samples)
    // The one place audio becomes text. The recogniser returns a window's whole transcript in
    // one response, so there is nothing to throttle. `stripModelPreamble` is deliberately not
    // applied: it exists for chat models answering conversationally, and on a recogniser it could
    // only damage a transcript that happens to start with a matching phrase.
    const raw = await this.enqueue(() => this.transcribeAudio(wavBase64))
    // Vocabulary corrections apply here, not in the cleanup prompt (see shared/vocabulary.ts),
    // so the live transcript shows them too.
    const text = applyVocabularyCorrections(raw, this.vocabulary().corrections)
    onStreamText(text)
    return text
  }

  /**
   * `endSession`'s final pass over the whole buffer, in segments of at most `FINAL_PASS_SEGMENT_MS`.
   * Segments overlap by `partialWindowOverlapMs` and are joined with `stitchTranscript`. Streamed
   * text is cumulative and comes with `coveredMs` (how much of the buffer it accounts for), so a
   * caller left with a partial result after a later segment fails knows how much it covers.
   */
  private async transcribeWholeBuffer(
    samples: Int16Array,
    onStreamText: (text: string, coveredMs: number) => void
  ): Promise<string> {
    const msOf = (sampleCount: number): number => (sampleCount / PCM_SAMPLE_RATE) * 1000
    const segmentLength = Math.floor((FINAL_PASS_SEGMENT_MS * PCM_SAMPLE_RATE) / 1000)
    if (samples.length <= segmentLength) {
      return this.transcribeSamplesStreaming(samples, (text) =>
        onStreamText(text, msOf(samples.length))
      )
    }

    const overlapLength = Math.floor((this.partialWindowOverlapMs * PCM_SAMPLE_RATE) / 1000)
    let joined = ''
    let start = 0
    while (start < samples.length) {
      const end = Math.min(samples.length, start + segmentLength)
      const soFar = joined
      const segmentText = await this.transcribeSamplesStreaming(
        samples.subarray(start, end),
        (streamed) => {
          // A segment that decoded to nothing is no update; stitching '' would return `soFar` as news.
          if (!streamed) return
          onStreamText(stitchTranscript(soFar, streamed), msOf(end))
        }
      )
      if (segmentText) joined = stitchTranscript(soFar, segmentText)
      if (end >= samples.length) break
      // Step back by the overlap, never past this segment's start, so the loop cannot stall.
      start = Math.max(start + 1, end - overlapLength)
    }
    onStreamText(joined, msOf(samples.length))
    return joined
  }

  private vocabulary(): ReturnType<typeof parseVocabulary> {
    return parseVocabulary(this.options.getVocabulary?.())
  }

  /** Where the engine is right now. Throws when there is none (it is restarting or gone), rather than aim at a port that may no longer be ours. */
  private currentBaseUrl(): string {
    const baseUrl = this.options.getBaseUrl()
    if (baseUrl === null) throw new SidecarUnreachableError('The engine is not running.')
    return baseUrl
  }

  /**
   * Posts one audio window to the sidecar's recogniser route (resources/serve_gpu.py) and returns
   * the transcript. Failures map onto the same typed errors as the chat path.
   */
  private async transcribeAudio(wavBase64: string): Promise<string> {
    const baseUrl = this.currentBaseUrl()
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs)
    try {
      const res = await fetch(`${baseUrl}/blurt/transcribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ wav: wavBase64 }),
        signal: controller.signal
      })
      const payload = (await res.json().catch(() => null)) as {
        text?: string
        error?: string
      } | null
      // `.catch` above also swallows the abort, so a timeout landing mid-body would otherwise
      // read as a response with no transcript.
      if (controller.signal.aborted) {
        throw new TimeoutBackendError(
          `Speech recognition timed out after ${this.requestTimeoutMs}ms`
        )
      }
      if (!res.ok) {
        throw new RequestFailedError(
          payload?.error ?? `Speech recognition failed (HTTP ${res.status})`
        )
      }
      if (typeof payload?.text !== 'string') {
        throw new ParseErrorBackendError(
          'Speech recognition returned a response with no transcript in it.'
        )
      }
      return payload.text.trim()
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        throw new TimeoutBackendError(
          `Speech recognition timed out after ${this.requestTimeoutMs}ms`
        )
      }
      if (
        err instanceof RequestFailedError ||
        err instanceof ParseErrorBackendError ||
        err instanceof TimeoutBackendError
      ) {
        throw err
      }
      throw new SidecarUnreachableError(
        `Could not reach the speech recogniser at ${baseUrl}: ${
          err instanceof Error ? err.message : String(err)
        }`
      )
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * One mid-recording tick: re-transcribes a bounded trailing window (`DEFAULT_PARTIAL_WINDOW_MS`),
   * stitches it onto `committedText` and emits the transcript so far over 'partial'. No
   * `!session.ended` guard on purpose: the stream keeps running after `endSession` so the live
   * transcript does not freeze when recording stops.
   *
   * When the next window can no longer reach back to `committedAudioMs`, the previous tick's merged
   * output is promoted into `committedText`. The window then starts `partialWindowOverlapMs` before
   * the commit boundary, but never earlier than the plain trailing window, which bounds cost.
   */
  private async runPartialTranscription(session: LitertSession): Promise<void> {
    session.partialInFlight = true
    const tickAudioMs = session.totalAudioMs

    try {
      const plainWindowStartMs = Math.max(0, tickAudioMs - this.partialWindowMs)
      // Commit as soon as the overlap-preserving window would breach partialWindowMs, not once the
      // plain window has overrun the commit boundary; otherwise the tick just before a commit has
      // zero overlap and stitchTranscript cannot dedupe the seam.
      //
      // Never commit while nothing has scrolled out (plainWindowStartMs === 0): committed text is
      // never re-decoded, so the first tick's few hundred ms of speech would be frozen in for good.
      const anyAudioScrolledOut = plainWindowStartMs > 0
      if (
        anyAudioScrolledOut &&
        plainWindowStartMs + this.partialWindowOverlapMs > session.committedAudioMs
      ) {
        session.committedText = session.lastTickMergedText || session.committedText
        session.committedAudioMs = session.lastTickAudioMs
      }

      const windowStartMs = Math.max(
        plainWindowStartMs,
        Math.max(0, session.committedAudioMs - this.partialWindowOverlapMs)
      )
      const recentChunksStartMs = tickAudioMs - session.recentChunksMs
      const samples = sliceTrailingWindow(
        session.recentChunks,
        recentChunksStartMs,
        PCM_SAMPLE_RATE,
        windowStartMs,
        tickAudioMs
      )

      if (this.isSilentBuffer(samples)) {
        // No model call on an empty or near-silent buffer (it would hallucinate a transcript);
        // tell the renderer instead.
        this.emitError(
          session.id,
          new NoAudioError('No audio detected - the microphone signal is silent.'),
          session.loggedErrors
        )
        return
      }

      const committedTextAtStart = session.committedText
      const windowText = await this.transcribeSamplesStreaming(samples, (streamed) => {
        // An empty window is not an update: stitching '' returns `committed` and would rewind the
        // live transcript. The recogniser returns '' for pauses, coughs and breaths that pass the RMS guard.
        if (!streamed) return
        const merged = stitchTranscript(committedTextAtStart, streamed)
        session.lastTranscript = merged
        this.emitter.emit('partial', session.id, merged)
      })
      // Likewise an empty window must not advance `lastTickAudioMs`: the next commit would pair a
      // boundary with text that stops short of it, dropping everything between for good.
      if (windowText) {
        session.lastTickMergedText = stitchTranscript(committedTextAtStart, windowText)
        session.lastTickAudioMs = tickAudioMs
      }
    } catch (err) {
      // A tick failing after `endSession` is logged but not announced: the renderer would read it
      // as the final pass failing (see useOverlayPushToTalk).
      this.emitError(session.id, err, session.loggedErrors, !session.ended)
    } finally {
      session.partialInFlight = false
      session.lastPartialCompletionAtMs = this.now()
    }
  }

  private isSilentBuffer(samples: Int16Array): boolean {
    return samples.length === 0 || computeRms(samples) < SILENCE_RMS_THRESHOLD
  }

  /** Best-effort: writes the session's PCM to `debugAudioDir` as a WAV when BLURT_DEBUG_AUDIO=1; otherwise a no-op. */
  private async maybeDumpDebugWav(samples: Int16Array): Promise<void> {
    const dir = this.options.debugAudioDir
    if (process.env[DEBUG_AUDIO_ENV_VAR] !== '1' || !dir) return
    try {
      await fsPromises.mkdir(dir, { recursive: true })
      const n = ++this.debugSessionCounter
      const filePath = path.join(dir, `session-${n}.wav`)
      await fsPromises.writeFile(filePath, pcm16ToWavBuffer(samples))
      log.info(
        `litertBackend: ${DEBUG_AUDIO_ENV_VAR} wrote ${filePath} ` +
          `(${samples.length} samples, rms=${computeRms(samples).toFixed(1)})`
      )
    } catch (err) {
      log.warn(
        `litertBackend: ${DEBUG_AUDIO_ENV_VAR} failed to write debug WAV: ` +
          `${err instanceof Error ? err.message : String(err)}`
      )
    }
  }

  async endSession(sessionId: string): Promise<string> {
    const session = this.sessions.get(sessionId)
    if (!session) return ''
    session.ended = true
    this.sessions.delete(sessionId)

    // Logged apart from the silent-buffer case below: here no chunk was ever pushed.
    if (!session.hasAudio) {
      log.warn(`litertBackend: session ${sessionId} ended with no audio at all (no chunks pushed)`)
      return session.lastTranscript
    }

    // Wait for any in-flight tick rather than race it (bounded by requestTimeoutMs). Every session
    // then does a fresh whole-buffer pass, even short ones: reusing an in-flight tick's result would
    // return only its rolling window as if it were the whole dictation.
    const deadline = Date.now() + this.requestTimeoutMs
    while (session.partialInFlight && Date.now() < deadline) {
      await sleep(50)
    }

    const samples = concatInt16(session.chunks)
    void this.maybeDumpDebugWav(samples)

    // Audio arrived but was all near-silent. The logged RMS makes this diagnosable: ~0 means the
    // capture device is muted or the wrong input; well above the threshold would mean this guard is wrong.
    if (this.isSilentBuffer(samples)) {
      log.warn(
        `litertBackend: session ${sessionId} buffer judged silent - skipping the model call ` +
          `(samples=${samples.length}, rms=${computeRms(samples).toFixed(1)}, threshold=${SILENCE_RMS_THRESHOLD})`
      )
      return ''
    }

    // What the ticks produced and how much audio it covers, taken before the final pass runs: a
    // final pass that dies on segment 3 of 5 leaves only the first segments' text, whereas the ticks
    // run to the last tick. `lastTickAudioMs` moves in lockstep with `lastTranscript`.
    const live = { text: session.lastTranscript, coveredMs: session.lastTickAudioMs }
    const partialFinal = { text: '', coveredMs: 0 }

    try {
      // Streams over the same 'partial' event as a tick; the session is already `ended`, so this is
      // the renderer's last update for it.
      return await this.transcribeWholeBuffer(samples, (text, coveredMs) => {
        partialFinal.text = text
        partialFinal.coveredMs = coveredMs
        this.emitter.emit('partial', session.id, text)
      })
    } catch (err) {
      // A failed pass is a degraded result or no result. Return whichever of the final pass's
      // partial text and the ticks' text covers more audio (not text length; ties go to the final
      // pass), with the failure reported beside it. An empty transcript would read as "nobody
      // spoke", so that rejects; so does a fragment under MIN_FALLBACK_COVERAGE, since the caller
      // would paste it.
      const error = toBackendError(err)
      const useFinal = partialFinal.text !== '' && partialFinal.coveredMs >= live.coveredMs
      const returned = useFinal ? partialFinal : live
      const secs = (ms: number): string => `${(ms / 1000).toFixed(1)}s`
      const rejection = err instanceof Error ? err : new Error(error.message)
      if (!returned.text) {
        log.error(
          `litertBackend: session ${sessionId} final transcription failed (${error.code}): ` +
            `${error.message} - no transcript from the final pass or the live ticks to fall back on, rejecting`
        )
        throw rejection
      }
      if (returned.coveredMs < session.totalAudioMs * MIN_FALLBACK_COVERAGE) {
        log.error(
          `litertBackend: session ${sessionId} final transcription failed (${error.code}): ` +
            `${error.message} - the best fallback, the ${useFinal ? 'partial final-pass' : 'live'} ` +
            `transcript, covers only ${secs(returned.coveredMs)} of ${secs(session.totalAudioMs)} ` +
            `(under ${MIN_FALLBACK_COVERAGE * 100}%), rejecting rather than return a fragment`
        )
        throw rejection
      }
      this.emitError(sessionId, err)
      const other = useFinal ? live : partialFinal
      const reason = !other.text
        ? `the ${useFinal ? 'live ticks' : 'final pass'} had produced no text`
        : `the ${useFinal ? 'live' : 'partial final-pass'} transcript covers only ${secs(other.coveredMs)}`
      log.warn(
        `litertBackend: session ${sessionId} final pass failed (${error.code}) - returning the ` +
          `${useFinal ? 'partial final-pass' : 'live'} transcript (${returned.text.length} chars, ` +
          `covers ${secs(returned.coveredMs)} of ${secs(session.totalAudioMs)}) because ${reason}`
      )
      return returned.text
    }
  }

  onPartialTranscript(listener: (sessionId: string, text: string) => void): () => void {
    this.emitter.on('partial', listener)
    return () => this.emitter.off('partial', listener)
  }

  onTextStreamProgress(listener: (operationId: string, text: string) => void): () => void {
    this.emitter.on('text-stream-progress', listener)
    return () => this.emitter.off('text-stream-progress', listener)
  }

  onError(listener: (sessionId: string, error: BackendError) => void): () => void {
    this.emitter.on('session-error', listener)
    return () => this.emitter.off('session-error', listener)
  }

  /**
   * Reports a session failure to the renderer and main.log. The renderer hears every one; with
   * `alreadyLogged` the log gets each distinct failure once, since a tick retries every few
   * hundred ms. `notify: false` logs without emitting.
   */
  private emitError(
    sessionId: string,
    err: unknown,
    alreadyLogged?: Set<string>,
    notify = true
  ): void {
    const error = toBackendError(err)
    const key = `${error.code}: ${error.message}`
    if (!alreadyLogged?.has(key)) {
      alreadyLogged?.add(key)
      // Silence is routine mid-dictation (a pause before the first word); a
      // failed request is not.
      const write = error.code === 'no_audio' ? log.warn : log.error
      write(`litertBackend: session ${sessionId} error (${error.code}): ${error.message}`)
    }
    if (notify) this.emitter.emit('session-error', sessionId, error)
  }

  /**
   * Cleans dictated text in as many requests as it takes: the context holds prompt, text and reply,
   * so past a few thousand characters one request is rejected (see textChunker.ts). Over-limit text
   * is split at sentence boundaries and cleaned piecewise.
   *
   * Filler sounds are removed in code first. Each reply is then held to the cleanup rules (see
   * cleanupContract.ts): a sentence in which the model changed what was said (answered a dictated
   * question, dropped an aside, "fixed" grammar) is put back as transcribed, so it never reaches
   * the screen or the clipboard. Only cleanup is held to them: transform and voiceEdit exist to
   * rewrite.
   */
  async cleanup(text: string, operationId?: string): Promise<string> {
    if (isBlank(text)) return this.refuseBlankRewrite('cleanup')

    const prepared = stripFillerSounds(text)
    // Nothing but filler sounds: nothing was said, and an empty message invites invention.
    if (isBlank(prepared)) return ''
    const chunks = splitForCleanup(prepared)
    if (chunks.length > 1) {
      log.info(
        `litertBackend: cleanup input is ${text.length} chars - splitting into ` +
          `${chunks.length} requests (limit ${MAX_CLEANUP_CHARS} chars each)`
      )
    }

    // Spellings only: `heard -> wanted` corrections were already applied to the transcript.
    const spellings = this.vocabulary().spellings
    const cleaned: string[] = []
    for (const chunk of chunks) {
      const request = buildCleanupRequest({
        model: this.options.modelId,
        text: chunk,
        vocabulary: spellings
      })
      // Each chunk streams on top of the ones already done.
      const done = cleaned.join(' ')
      const prefix = done ? `${done} ` : ''
      cleaned.push(
        await this.runStreamingRequest(request, operationId, prefix, (reply) =>
          keepToContract(chunk, reply, spellings)
        )
      )
    }
    return cleaned.join(' ')
  }

  async transform(text: string, mode: TransformMode, operationId?: string): Promise<string> {
    if (isBlank(text)) return this.refuseBlankRewrite(`transform:${mode}`)
    const request = buildTransformRequest({ model: this.options.modelId, text, mode })
    return this.runStreamingRequest(request, operationId)
  }

  async voiceEdit(text: string, command: string, operationId?: string): Promise<string> {
    if (isBlank(text)) return this.refuseBlankRewrite('voiceEdit')
    const request = buildVoiceEditRequest({ model: this.options.modelId, text, command })
    return this.runStreamingRequest(request, operationId)
  }

  /** The shared exit for cleanup/transform/voiceEdit given nothing to rewrite: returns '' and logs, since an upstream guard should have stopped it. */
  private refuseBlankRewrite(operation: string): string {
    // log.warn, not console.warn: the latter reaches main.log only in dev.
    log.warn(`litertBackend: ${operation} input was blank - returning '' without a model call`)
    return ''
  }

  /**
   * Runs a chat-completions request, streaming throttled progress over 'text-stream-progress' when
   * `operationId` is given. `streamPrefix` is text already finished by earlier requests in the same
   * operation, prepended to what is streamed (not to the return value).
   *
   * `vet`, given the finished reply, returns the text to use in its place (or the reply itself).
   * It runs before the final stream emit, so the last text the renderer is shown is the text
   * returned. The partial emits while the reply is still arriving are the raw model output.
   */
  private async runStreamingRequest(
    request: ChatCompletionRequestBody,
    operationId?: string,
    streamPrefix = '',
    vet: (reply: string) => string = (reply) => reply
  ): Promise<string> {
    if (!operationId) {
      const raw = await this.enqueue(() => this.chatCompletion(request))
      return vet(stripModelPreamble(raw))
    }

    const throttled = new ThrottledTextEmitter({
      intervalMs: this.streamThrottleMs,
      emit: (text) => this.emitter.emit('text-stream-progress', operationId, text)
    })
    try {
      const raw = await this.enqueue(() =>
        this.chatCompletion(request, (accumulated) =>
          throttled.push(streamPrefix + stripModelPreamble(accumulated))
        )
      )
      const text = vet(stripModelPreamble(raw))
      throttled.flush(streamPrefix + text)
      return text
    } finally {
      // Cancels a trailing emit a failed request may have left scheduled; no-op after `flush`.
      throttled.cancel()
    }
  }

  /**
   * Sends a chat-completions request (`stream: true`, falling back to a plain JSON body if the
   * server does not stream) and returns the full reply. `onProgress` gets the accumulated,
   * not-yet-preamble-stripped text per SSE chunk.
   *
   * `requestTimeoutMs` bounds silence, not the whole response: it is re-armed on every chunk, so a
   * long cleanup on CPU (~16 tok/s) is not cut off while the server is still producing.
   */
  private async chatCompletion(
    body: ChatCompletionRequestBody,
    onProgress?: (accumulatedText: string) => void
  ): Promise<string> {
    const baseUrl = this.currentBaseUrl()
    const controller = new AbortController()
    const abort = (): void => controller.abort()
    let timer = setTimeout(abort, this.requestTimeoutMs)
    const rearmTimeout = (): void => {
      clearTimeout(timer)
      timer = setTimeout(abort, this.requestTimeoutMs)
    }
    const timedOut = (): TimeoutBackendError =>
      new TimeoutBackendError(`Sidecar request timed out after ${this.requestTimeoutMs}ms`)

    let res: Response
    try {
      res = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal
      })
    } catch (err) {
      clearTimeout(timer)
      if (err instanceof Error && err.name === 'AbortError') throw timedOut()
      throw new SidecarUnreachableError(
        `Could not reach the LiteRT-LM sidecar at ${baseUrl}: ${
          err instanceof Error ? err.message : String(err)
        }`
      )
    }

    try {
      if (!res.ok) {
        const errText = await safeText(res)
        throw new RequestFailedError(
          `Sidecar returned HTTP ${res.status}${errText ? `: ${errText.slice(0, 300)}` : ''}`
        )
      }

      const contentType = res.headers.get('content-type') ?? ''
      if (!contentType.includes('text/event-stream') || !res.body) {
        const json = safeJsonParse(await safeText(res))
        const content = json ? extractContentFromChatCompletionResponse(json) : null
        if (content === null) {
          throw new ParseErrorBackendError(
            'Could not parse sidecar response as chat completion JSON'
          )
        }
        return content
      }

      return await this.readSSEStream(res, onProgress, rearmTimeout)
    } catch (err) {
      // Only our timer aborts, so any abort is a timeout however it surfaced (a mid-body
      // AbortError, or `safeText` swallowing it into an empty body).
      if (controller.signal.aborted) throw timedOut()
      throw err
    } finally {
      clearTimeout(timer)
    }
  }

  private async readSSEStream(
    res: Response,
    onProgress?: (accumulatedText: string) => void,
    /** Called after every chunk read - see `chatCompletion`'s timeout note. */
    onActivity?: () => void
  ): Promise<string> {
    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    let buffered = ''
    let full = ''

    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      onActivity?.()
      buffered += decoder.decode(value, { stream: true })

      const { events, remainder } = parseSSEBuffer(buffered)
      buffered = remainder

      let changed = false
      for (const evt of events) {
        if (isStreamDone(evt.data)) continue
        const json = safeJsonParse(evt.data)
        if (json === null) continue // malformed chunk - skip, don't fail the whole stream
        const delta = extractDeltaFromChatCompletionChunk(json)
        if (delta) {
          full += delta
          changed = true
        }
      }
      if (changed) onProgress?.(full)
    }

    return full
  }
}

async function safeText(res: Response): Promise<string> {
  try {
    return await res.text()
  } catch {
    return ''
  }
}

class SidecarUnreachableError extends Error {}
class RequestFailedError extends Error {}
class TimeoutBackendError extends Error {}
class ParseErrorBackendError extends Error {}
class NoAudioError extends Error {}

function toBackendError(err: unknown): BackendError {
  const message = err instanceof Error ? err.message : String(err)
  if (err instanceof SidecarUnreachableError) return { code: 'sidecar_unreachable', message }
  if (err instanceof TimeoutBackendError) return { code: 'timeout', message }
  if (err instanceof ParseErrorBackendError) return { code: 'parse_error', message }
  if (err instanceof RequestFailedError) return { code: 'request_failed', message }
  if (err instanceof NoAudioError) return { code: 'no_audio', message }
  return { code: 'unknown', message }
}
