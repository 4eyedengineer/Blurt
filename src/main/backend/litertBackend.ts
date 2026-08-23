import { randomUUID } from 'crypto'
import { EventEmitter } from 'events'
import { promises as fsPromises } from 'fs'
import path from 'path'
import type {
  AudioChunk,
  BackendError,
  BackendErrorSource,
  InferenceBackend,
  StartSessionOptions,
  TransformMode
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
import { collapseRepeatedPhrases } from './repeatedPhrases'
import { log } from '../log'

/**
 * How often (ms of *new* audio, not wall-clock time) to fire a partial
 * re-transcription tick.
 *
 * This is what sets the live transcript's cadence, and it is a budget
 * rather than a preference: the effective cadence is
 * `max(interval, tickCost + minIdleGap)`, so setting it below what a tick
 * actually costs buys nothing and just leaves ticks queueing.
 *
 * Was 1500ms, chosen when a tick meant a call into the 2.5 GB language
 * model. Transcription now runs on a dedicated recogniser (see
 * resources/asr.py), and a tick got roughly three times cheaper - measured
 * on a real Windows machine, warm, against the window sizes below:
 *
 *     window   1s     2s     3s     4s
 *     cost   335ms  405ms  557ms  731ms
 *
 * Note how little the cost falls with a shorter window: most of a tick is
 * fixed overhead and only the rest scales with how much was actually said.
 * That is why `DEFAULT_PARTIAL_WINDOW_MS` no longer tries to keep the window
 * small, and it changes what this number means. A tick now costs about
 * 440ms early in a dictation and about 1.3s a minute in, so the cadence is
 * interval-bound at first and cost-bound later: the effective rate is
 * `max(interval, tickCost + minIdleGap)` throughout.
 *
 * 700ms is therefore a floor rather than a target. It is left where it is
 * because it is the right rate for the short dictations that make up most
 * of them, and because lowering the ceiling instead - by shrinking the
 * window - is what made the live transcript wrong. `partialInFlight` skips
 * a tick outright if the previous one hasn't finished, so a long dictation,
 * or slow hardware, degrades to its own natural rate instead of queueing.
 */
export const DEFAULT_PARTIAL_INTERVAL_MS = 700
/**
 * Bound on how much trailing audio a *partial* tick re-transcribes (see
 * `runPartialTranscription`'s window/commit logic), instead of the whole
 * session buffer. This is what keeps a tick's cost bounded no matter how
 * long the session has been running.
 *
 * 60s, up from 3s. The small window was the right answer for a transcriber
 * whose cost was dominated by how much audio it was handed, and that has
 * not been true since transcription moved to the recogniser (resources/
 * asr.py). Measured on this machine against the live sidecar, best of three,
 * warm:
 *
 *     audio     1s     5s    10s    20s    30s    60s   120s   160s   170s
 *     cost   438ms  464ms  514ms  686ms  828ms  1283ms 2371ms 3405ms 10799ms
 *
 * ~430ms of every call is fixed and only ~16ms is spent per second of audio,
 * so a 3s window cost 510ms to a whole 60s session's 1283ms. The window was
 * saving about half a second a tick and paying for it with the entire
 * quality of the live transcript, because 3s is far less context than the
 * recogniser is built to use. Replayed against the real captures in
 * `debug/`, a 26.8s dictation came back through 3s windows as "Process.
 * Okay. you can go ahead and stop collecting audio. scripts as I think you
 * have enough..." and, at 60s, exactly as the final pass renders it.
 *
 * So the window is now sized to cover a whole dictation rather than a
 * phrase: 95% of 251 real dictations ran under 60s, and those now decode
 * from the start of the session on every tick, with `committedText` never
 * used and `stitchTranscript` never asked to join anything. What the
 * teleprompter shows is what the final pass will produce.
 *
 * It stays a bound, for two reasons. Past 60s the cost is real (a tick then
 * takes longer than `DEFAULT_PARTIAL_INTERVAL_MS`, so the live transcript
 * updates at roughly its own speed - see that comment). And the recogniser
 * has a cliff at ~165s where cost jumps 3x, which nothing should ever be
 * allowed to walk into on a per-tick path.
 *
 * `endSession`'s final pass still covers the *entire* buffer, for accuracy,
 * in segments of `FINAL_PASS_SEGMENT_MS` (see its doc comment).
 */
export const DEFAULT_PARTIAL_WINDOW_MS = 60_000
/**
 * How much already-committed audio a partial tick's window reaches back
 * into, so a word cut off right at the committed boundary gets a full
 * second chance to be heard whole. `stitchTranscript` (transcriptStitcher.ts)
 * then dedupes the resulting repeated words at the seam.
 */
export const DEFAULT_PARTIAL_WINDOW_OVERLAP_MS = 800
/**
 * Largest slice of audio `endSession`'s final pass will ask the recogniser
 * to decode in one request. Longer buffers are decoded in successive
 * segments of this length and stitched (see `transcribeWholeBuffer`).
 *
 * The final pass used to be one request for the whole session, however long
 * it was, and that is a promise the recogniser cannot keep. Self-attention
 * is quadratic in audio length, and on a real 19m34s dictation it did not
 * degrade, it failed outright:
 *
 *     [serve_gpu] transcription failed: RUNTIME_EXCEPTION : Non-zero status
 *     code returned while running Add node. Name:'/layers.0/self_attn/Add_2'
 *     ... DmlExecutionProvider ... 80070057 The parameter is incorrect.
 *
 * The failure has a run-up rather than an edge. Measured on this machine,
 * cost tracks ~16ms per second of audio up to 160s (3405ms) and then breaks
 * step at 170s (10799ms) - already 3x, well before the size that kills it.
 *
 * The run-up is also cumulative, which is the part worth being careful
 * about. Sending oversized buffers does not just fail one request at a time:
 * repeating it degraded every subsequent decode roughly 4x (a 60s segment
 * going from ~1.4s to ~5.7s) and eventually took the GPU device down
 * altogether, killing the language model along with the recogniser. See
 * `isDeviceLostLine` in sidecar.ts for what happens then.
 *
 * 60s therefore, matching `DEFAULT_PARTIAL_WINDOW_MS`: it costs a measured
 * ~1.4s, it sits far below the first sign of trouble rather than close to
 * it, and it is a size every partial tick of every long dictation already
 * exercises in production. Measured end to end on a 19.6-minute buffer: 20
 * segments, no failures, 28.9s of decoding, mean 1444ms and flat from the
 * first segment to the last.
 */
export const FINAL_PASS_SEGMENT_MS = 60_000
/**
 * Extra ms of audio kept in `LitertSession.recentChunks` beyond
 * `partialWindowMs + partialWindowOverlapMs`, so normal ms-rounding/jitter
 * never prunes audio a tick's window still needs before the next push.
 */
const RECENT_CHUNKS_PRUNE_SLACK_MS = 500
/**
 * Minimum real-world ms required between a partial tick completing and the
 * next one launching - the "spiral guard" from the divergent-spiral finding:
 * without this, `msSinceLastPartial` (which keeps accruing new-audio ms
 * while a tick is in flight, by design - see `shouldLaunchPartialTick`'s doc
 * comment) is often already over threshold the instant a slow tick
 * completes, so the next tick used to launch immediately, back-to-back, with
 * no breathing room. Rolling windows (above) already bound each tick's own
 * cost, but this still matters on CPU-only hardware where a tick can take
 * longer than the interval - it makes such hardware degrade to a slower,
 * stable cadence instead of pegging the CPU with zero-gap requests.
 *
 * Halved from 300ms alongside the cadence itself. It is pure overhead added
 * to every tick, and at a 700ms interval a 300ms floor would have been most
 * of the reduction this retune was for. 150ms still leaves real breathing
 * room between requests on hardware slow enough to need it.
 */
const DEFAULT_MIN_PARTIAL_IDLE_GAP_MS = 150
/** How often (ms) streamed partial/cleanup/transform/voiceEdit text is allowed to reach the renderer - see ThrottledTextEmitter. */
const DEFAULT_STREAM_THROTTLE_MS = 100
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000
const DEFAULT_SAMPLE_RATE = 16000
/**
 * RMS (raw int16 units, 0..~32767) below which an accumulated audio buffer
 * is treated as empty/silent rather than sent to the model. Deliberately
 * conservative - true digital silence (a dropped/broken capture path) sits
 * at or near 0; even a quiet room with a live mic reads well above this.
 */
const SILENCE_RMS_THRESHOLD = 40
/** Env var gate for LitertBackend.maybeDumpDebugWav - see README/task notes. */
const DEBUG_AUDIO_ENV_VAR = 'BLURT_DEBUG_AUDIO'

/**
 * Whether a piece of text is nothing at all, for the purposes of "is there
 * anything here to rewrite".
 *
 * This tiny predicate guards a real, user-visible data-integrity bug. The
 * cleanup/transform/voiceEdit prompts all mean "rewrite the user's text",
 * and a generative model handed an *empty* user message under that
 * instruction does not return an empty string - it writes a plausible
 * example of the thing it was asked to clean up. Observed verbatim in a
 * real user's history.json: two entries with `rawTranscript: ""` (the
 * transcription pass had correctly reported no speech) and
 * `cleanedText: "I want to go to the store."` - a sentence nobody ever
 * said, invented downstream, copied to the clipboard, and filed into
 * history as if it were a dictation.
 *
 * So the empty transcript was never the failure. It was the *correct
 * answer*, destroyed one step later. Nothing about that is fixable by
 * tuning audio thresholds, and no prompt wording reliably fixes it either
 * (the transcription prompt's own "output nothing if silent" instruction
 * worked exactly as intended - it's the cleanup pass that has no way to
 * distinguish "nothing was said" from "clean up this empty text"). The only
 * robust fix is to never make the call.
 */
function isBlank(text: string): boolean {
  return text.trim().length === 0
}

interface LitertSession {
  id: string
  sampleRate: number
  /**
   * The FULL archive of every chunk pushed this session, in order - never
   * pruned. Only read from in `endSession`'s longer-session path (one final
   * full-buffer transcription for accuracy) and the debug-WAV dump; partial
   * ticks read from `recentChunks` instead so their cost never scales with
   * how long the session has been running.
   */
  chunks: Int16Array[]
  /**
   * Rolling buffer holding only the trailing `partialWindowMs +
   * partialWindowOverlapMs + slack` ms of audio - kept in sync with
   * `chunks` (same chunks pushed to both) but pruned from the front on every
   * push (see `pruneRecentChunks`). Lets a partial tick slice out its bounded
   * window in time proportional to the window size, not total session
   * length.
   */
  recentChunks: Int16Array[]
  /** Total ms of audio currently represented by `recentChunks` (sum of its chunks' durations). */
  recentChunksMs: number
  /** Cumulative ms of ALL audio ever pushed this session - monotonic, never reset; the audio-time position `chunks`/`recentChunks` currently end at. */
  totalAudioMs: number
  /**
   * Text committed from earlier rolling windows - fixed, never re-decoded
   * again. Empty until the session's audio first exceeds one window's worth
   * (`committedAudioMs` stays 0 until then) - see `runPartialTranscription`.
   */
  committedText: string
  /**
   * Audio-ms boundary up to which `committedText` is considered fixed. 0
   * means "no commit has ever happened" - i.e. every partial tick so far has
   * had a window starting at sample 0, so it covered the *whole* buffer, the
   * same as the pre-rolling-window design (this is what lets `endSession`
   * reuse an in-flight tick's result for short sessions - see its doc
   * comment).
   */
  committedAudioMs: number
  /**
   * The full merged (`committedText` + that tick's stitched window) display
   * text produced by the most recently *completed* tick - the commit
   * candidate promoted into `committedText` (with `lastTickAudioMs`
   * promoted into `committedAudioMs`) the next time a tick's window would
   * otherwise have to reach further back than `committedAudioMs` covers.
   */
  lastTickMergedText: string
  /** `totalAudioMs` as of the most recently completed tick's dispatch - see `lastTickMergedText`. */
  lastTickAudioMs: number
  /**
   * Wall-clock time (per the injectable clock) the most recently completed
   * tick finished, or null if none ever has - spiral-guard idle-gap
   * enforcement, see `shouldLaunchPartialTick`.
   */
  lastPartialCompletionAtMs: number | null
  msSinceLastPartial: number
  hasAudio: boolean
  partialInFlight: boolean
  lastTranscript: string
  ended: boolean
}

export interface LitertBackendOptions {
  /** Resolved lazily on every request so a sidecar restart/port change is picked up transparently. */
  getBaseUrl: () => string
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
  /** Injectable wall clock (ms since epoch), for deterministic spiral-guard tests. Defaults to `Date.now`. */
  now?: () => number
  /**
   * Directory each session's final accumulated WAV is written to, as
   * `session-<n>.wav`, when the BLURT_DEBUG_AUDIO=1 env var is set.
   * No-op (and no directory created) if unset or if the env var isn't '1'.
   */
  debugAudioDir?: string
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * `InferenceBackend` implementation backed by a LiteRT-LM sidecar HTTP
 * server (`litert-lm serve`, OpenAI-compatible). See litertWire.ts for the
 * request/response shapes this assumes - keep those isolated there so
 * they're easy to adjust once verified against a real server.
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
   * The real `litert-lm serve` is a plain `http.server.HTTPServer` (not
   * `ThreadingHTTPServer`) - verified empirically that a second concurrent
   * request just blocks on the TCP accept until the first fully completes.
   * Every outgoing request
   * (transcription, cleanup, transform, voice-edit, warmup) is funneled
   * through this one promise chain so we never have two fetches in flight
   * at once, each racing its own timeout clock while actually queued
   * server-side.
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
   * Best-effort: sends a throwaway minimal request through the same serial
   * queue as real requests, to force the sidecar's lazy model load (measured
   * at ~5.6s cold vs ~1.4s warm for E2B on CPU) to happen right after the
   * sidecar comes up instead of blocking the user's first real utterance.
   * Failures are swallowed - a
   * failed warmup just means the first real request pays the cold-start
   * cost instead of this one.
   */
  async warmup(): Promise<void> {
    try {
      await this.enqueue(() => this.chatCompletion(buildWarmupRequest(this.options.modelId)))
    } catch {
      // Best-effort only - see doc comment above.
    }
  }

  async startSession(opts?: StartSessionOptions): Promise<string> {
    const id = randomUUID()
    this.sessions.set(id, {
      id,
      sampleRate: opts?.sampleRate ?? DEFAULT_SAMPLE_RATE,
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
      ended: false
    })
    return id
  }

  pushAudio(sessionId: string, chunk: AudioChunk): void {
    const session = this.sessions.get(sessionId)
    if (!session || session.ended) return

    const chunkMs = (chunk.length / session.sampleRate) * 1000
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

  /**
   * Drops chunks off the front of `session.recentChunks` once they've fallen
   * further back than any partial tick's window could ever need (bounded by
   * `partialWindowMs + partialWindowOverlapMs`, plus a slack margin for
   * ms-rounding) - keeps `recentChunks` a small, session-length-independent
   * rolling buffer. `session.chunks` (the full archive) is untouched.
   */
  private pruneRecentChunks(session: LitertSession): void {
    const keepMs = this.partialWindowMs + this.partialWindowOverlapMs + RECENT_CHUNKS_PRUNE_SLACK_MS
    while (session.recentChunks.length > 1) {
      const front = session.recentChunks[0]
      const frontMs = (front.length / session.sampleRate) * 1000
      if (session.recentChunksMs - frontMs < keepMs) break
      session.recentChunks.shift()
      session.recentChunksMs -= frontMs
    }
  }

  /**
   * Re-transcribes the whole accumulated buffer so far and streams the
   * result out via `onStreamText` as it arrives (throttled - see
   * ThrottledTextEmitter) instead of waiting for the full completion. Each
   * call streams the *entire* current buffer's transcript from scratch, so
   * every call to `onStreamText` should be treated as replacing whatever was
   * shown before, not appending to it - that's inherent to re-transcribing
   * the whole buffer on every tick rather than doing true incremental ASR.
   * Shared by `runPartialTranscription` (mid-recording ticks) and
   * `endSession` (the final tick), which differ only in what they do with
   * each streamed chunk and the final value.
   */
  private async transcribeSamplesStreaming(
    session: LitertSession,
    samples: Int16Array,
    onStreamText: (text: string) => void
  ): Promise<string> {
    const wavBase64 = pcm16ToWavBase64(samples, session.sampleRate)
    // The one place audio becomes text, so routing it here moves every
    // caller at once: mid-recording partial ticks, the final full-buffer
    // pass, and the spoken edit command. Cleanup, transforms and voice edit
    // are untouched and still run on the language model.
    //
    // No streaming to reproduce, and so nothing to throttle. The recogniser
    // returns the window's whole transcript in one response rather than
    // token by token, and every tick already replaces what was shown rather
    // than appending to it (see this method's doc comment), so one direct
    // call is the complete update. This used to route that single call
    // through a ThrottledTextEmitter constructed and immediately flushed,
    // which is the same thing with more moving parts.
    //
    // `stripModelPreamble` is deliberately not applied. It exists because a
    // chat model asked to transcribe sometimes answers conversationally
    // ("Sure, here is the transcription:"); a recogniser emits speech tokens
    // and nothing else, so running it here could only ever damage a genuine
    // transcript that happened to begin with a matching phrase.
    const raw = await this.enqueue(() => this.transcribeAudio(wavBase64))
    // Custom-vocabulary corrections land here rather than in the cleanup
    // prompt, for two measured reasons (see shared/vocabulary.ts): telling
    // the model the *correct* spelling fixes nothing, because the correct
    // spelling is exactly what is absent from the text, and telling it the
    // wrong one still left one of two occurrences unfixed. Applying them at
    // the one place audio becomes text also means the live transcript shows
    // them, instead of the term staying wrong on screen for the whole
    // utterance and only being fixed in the final paste.
    const text = applyVocabularyCorrections(raw, this.vocabulary().corrections)
    onStreamText(text)
    return text
  }

  /**
   * `endSession`'s final pass over the whole session buffer, in segments no
   * longer than `FINAL_PASS_SEGMENT_MS` (see that constant for the crash
   * this exists to prevent).
   *
   * Segments overlap by `partialWindowOverlapMs` and are joined with the same
   * `stitchTranscript` the live path uses, so a word falling on a boundary is
   * heard whole by the next segment and the repeat is deduped rather than
   * shown twice. Short sessions - almost all of them - take the single-request
   * path and are byte-for-byte unchanged.
   *
   * Text streams out segment by segment, so a long dictation shows its
   * transcript filling in rather than sitting on a frozen screen for the
   * half-minute the decode takes.
   */
  private async transcribeWholeBuffer(
    session: LitertSession,
    samples: Int16Array,
    onStreamText: (text: string) => void
  ): Promise<string> {
    const segmentLength = Math.floor((FINAL_PASS_SEGMENT_MS * session.sampleRate) / 1000)
    if (samples.length <= segmentLength) {
      return this.transcribeSamplesStreaming(session, samples, onStreamText)
    }

    const overlapLength = Math.floor((this.partialWindowOverlapMs * session.sampleRate) / 1000)
    let joined = ''
    let start = 0
    while (start < samples.length) {
      const end = Math.min(samples.length, start + segmentLength)
      const soFar = joined
      const segmentText = await this.transcribeSamplesStreaming(
        session,
        samples.subarray(start, end),
        (streamed) => {
          // Same rule as a partial tick: a segment that decoded to nothing is
          // an absence of an update, and `stitchTranscript(soFar, '')` would
          // hand back `soFar` as if it were news.
          if (!streamed) return
          onStreamText(stitchTranscript(soFar, streamed))
        }
      )
      if (segmentText) joined = stitchTranscript(soFar, segmentText)
      if (end >= samples.length) break
      // Step back by the overlap, never past where this segment began, so a
      // sample rate low enough to make the overlap the whole segment cannot
      // stall the loop.
      start = Math.max(start + 1, end - overlapLength)
    }
    onStreamText(joined)
    return joined
  }

  private vocabulary(): ReturnType<typeof parseVocabulary> {
    return parseVocabulary(this.options.getVocabulary?.())
  }

  /**
   * Posts one audio window to the sidecar's speech-recognition route (see
   * resources/serve_gpu.py's "Speech recognition" doc comment) and returns
   * the transcript.
   *
   * Failures are mapped onto the same typed errors the chat path uses, so
   * everything downstream - session error reporting, the status pill, the
   * retry logic - treats a recogniser problem exactly like an engine
   * problem. They are the same process, so in practice they usually are the
   * same problem.
   */
  private async transcribeAudio(wavBase64: string): Promise<string> {
    const baseUrl = this.options.getBaseUrl()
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
   * Fires one mid-recording re-transcription tick. Only re-transcribes a
   * bounded trailing *window* of audio (not the whole session, see
   * `DEFAULT_PARTIAL_WINDOW_MS`) - the direct fix for the "per-tick cost
   * grows with session length, falls behind the tick interval after ~4s on
   * CPU" finding.
   *
   * Window/commit bookkeeping: each tick first checks whether a *plain*
   * trailing window (ending "now", `partialWindowMs` long) would start
   * further forward than `session.committedAudioMs` - i.e. whether the next
   * window would no longer reach back far enough to still cover everything
   * `committedText` represents. If so, the previous tick's merged output
   * (`lastTickMergedText`/`lastTickAudioMs`) is promoted into
   * `committedText`/`committedAudioMs` right now, so it's never lost. The
   * window actually sent to the model then starts `partialWindowOverlapMs`
   * before that (possibly just-updated) commit boundary - giving a word cut
   * off right at the boundary a full second chance to be heard whole - but
   * never further back than the plain trailing window would allow, which is
   * what keeps every tick's cost bounded regardless of how far behind
   * committing has fallen (e.g. after a slow/delayed tick).
   *
   * Each streamed chunk is `stitchTranscript`'d against `committedText`
   * (transcriptStitcher.ts) before being shown, so the displayed text is
   * always the full transcript-so-far, not just the current window's -
   * exactly like the pre-rolling-window design from the renderer's point of
   * view. Streams out over the same 'partial' event throughout - including
   * after `endSession` has already been called for this session (no
   * `!session.ended` guard here, deliberately: see `endSession`'s doc
   * comment for why silencing this stream used to create a long visible
   * "frozen" gap right when recording stops, which is exactly when the user
   * is watching most closely).
   */
  private async runPartialTranscription(session: LitertSession): Promise<void> {
    session.partialInFlight = true
    const tickAudioMs = session.totalAudioMs

    try {
      const plainWindowStartMs = Math.max(0, tickAudioMs - this.partialWindowMs)
      // Commit as soon as the *overlap-preserving* window would breach
      // partialWindowMs, not once the plain window has already overrun the
      // commit boundary. The difference is one tick's worth of audio and it
      // decides whether `stitchTranscript` has anything to work with.
      //
      // Under the old condition (`plainWindowStartMs > committedAudioMs`)
      // the window is anchored to "now" while the overlap is measured back
      // from `committedAudioMs`, so as audio accrues between commits the
      // partialWindowMs cap eats the overlap first: the tick immediately
      // before a commit had a windowStartMs that had crept all the way up to
      // committedAudioMs itself, i.e. ZERO overlap. With no repeated words at
      // the seam, stitchTranscript finds no match and falls back to plain
      // concatenation - which is how a word ends up duplicated or a
      // half-decoded fragment ends up spliced into the live transcript, once
      // every commit cycle.
      //
      // Committing `partialWindowOverlapMs` of audio earlier keeps
      // windowStartMs pinned at `committedAudioMs - overlap` instead, so
      // every tick carries the full overlap it was designed to. The
      // `Math.max` below is unchanged and still caps the window, so a tick
      // that ran long is bounded exactly as before.
      //
      // Nothing is committed while the window still reaches back to the start
      // of the session (`plainWindowStartMs === 0`). Committing means "this
      // text is final, it will never be decoded again", and it is only ever
      // forced on us by audio scrolling out of the window. With no audio
      // scrolled out there is nothing to preserve, and freezing anyway
      // preserves the *worst* reading there will ever be: the first tick of a
      // session sees a few hundred ms of speech, and whatever it guessed from
      // that used to be committed immediately and then carried, uncorrectable,
      // through the entire dictation. Two real captures replayed through the
      // old rule opened with a "Process." and a "Yeah." that were never said,
      // both of them tick one, both permanent.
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
        session.sampleRate,
        windowStartMs,
        tickAudioMs
      )

      if (this.isSilentBuffer(samples)) {
        // Don't waste a model call (and risk a hallucinated "transcript")
        // on a buffer that's empty or near-silent - almost always means the
        // capture path isn't actually delivering mic audio (see
        // useAudioCapture / pcm-worklet-processor.js). Tell the renderer
        // instead of just going quiet.
        this.emitError(
          session.id,
          new NoAudioError('No audio detected - the microphone signal is silent.')
        )
        return
      }

      const committedTextAtStart = session.committedText
      const windowText = await this.transcribeSamplesStreaming(session, samples, (streamed) => {
        // An empty window transcript is not an update, it is an absence of
        // one, and `stitchTranscript(committed, '')` returns `committed` -
        // so showing it would rewind the live transcript to the last commit
        // boundary, visibly deleting every word since. The recogniser
        // returns '' for any window it cannot decode (a pause, a cough, a
        // breath), all of which pass the RMS silence guard above.
        if (!streamed) return
        const merged = stitchTranscript(committedTextAtStart, streamed)
        session.lastTranscript = merged
        this.emitter.emit('partial', session.id, merged)
      })
      // Same reason, and this half is the one that did lasting damage: on an
      // empty window this used to set `lastTickMergedText` to the committed
      // text alone while still advancing `lastTickAudioMs` to `tickAudioMs`.
      // The next commit then promoted that pair together - a boundary that
      // says "text up to here is final" attached to text that stops up to a
      // whole window earlier. Everything in between was dropped from the
      // teleprompter permanently, because committed text is never re-decoded.
      //
      // A window that decoded to nothing teaches us nothing about where the
      // transcript has got to, so it leaves the commit candidate alone.
      if (windowText) {
        session.lastTickMergedText = stitchTranscript(committedTextAtStart, windowText)
        session.lastTickAudioMs = tickAudioMs
      }
    } catch (err) {
      this.emitError(session.id, err)
    } finally {
      session.partialInFlight = false
      session.lastPartialCompletionAtMs = this.now()
    }
  }

  private isSilentBuffer(samples: Int16Array): boolean {
    return samples.length === 0 || computeRms(samples) < SILENCE_RMS_THRESHOLD
  }

  /**
   * Best-effort: writes the session's fully accumulated PCM as a WAV file
   * to `debugAudioDir`, gated on BLURT_DEBUG_AUDIO=1. Lets a human check
   * exactly what audio the model was (or wasn't) asked to transcribe -
   * cheap enough to always compile in, and a no-op unless explicitly
   * enabled.
   */
  private async maybeDumpDebugWav(samples: Int16Array, sampleRate: number): Promise<void> {
    const dir = this.options.debugAudioDir
    if (process.env[DEBUG_AUDIO_ENV_VAR] !== '1' || !dir) return
    try {
      await fsPromises.mkdir(dir, { recursive: true })
      const n = ++this.debugSessionCounter
      const filePath = path.join(dir, `session-${n}.wav`)
      await fsPromises.writeFile(filePath, pcm16ToWavBuffer(samples, sampleRate))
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

    // The two ways a session can end without the model ever being called
    // look identical from outside (an empty transcript) but mean completely
    // different things, so they are logged apart. This one: not a single
    // PCM chunk was ever pushed, so capture never delivered anything.
    if (!session.hasAudio) {
      log.warn(`litertBackend: session ${sessionId} ended with no audio at all (no chunks pushed)`)
      return session.lastTranscript
    }

    // Wait for any in-flight partial tick to finish rather than racing it -
    // both would hit the same session-less sidecar endpoint concurrently
    // otherwise. Bounded by requestTimeoutMs so a stuck tick can't hang
    // endSession forever.
    //
    // Every session then pays for a fresh pass over the whole buffer below
    // (`transcribeWholeBuffer`, one request or several), including short
    // ones. There used to be a short-session shortcut that reused an
    // already-in-flight tick's result instead, on the grounds that it
    // covered the same audio a fresh pass would. That stopped being true
    // when ticks and the final pass stopped being the same model: a tick
    // sees only its rolling window (see runPartialTranscription), so reusing
    // one would hand back a window's worth of text as if it were the whole
    // dictation. Noted here because the shortcut is tempting on latency
    // grounds and the reason it is gone is not visible from the code.
    const deadline = Date.now() + this.requestTimeoutMs
    while (session.partialInFlight && Date.now() < deadline) {
      await sleep(50)
    }

    const samples = concatInt16(session.chunks)
    void this.maybeDumpDebugWav(samples, session.sampleRate)

    // ...and this one: audio arrived, but every sample of it was at or near
    // digital silence. Logging the measured RMS alongside the threshold is
    // what makes a "nothing happened" report diagnosable at all: an rms of
    // ~0 means the capture device is delivering silence (muted, or the
    // wrong input selected), while an rms comfortably above the threshold
    // would mean this guard is the thing that is wrong.
    if (this.isSilentBuffer(samples)) {
      log.warn(
        `litertBackend: session ${sessionId} buffer judged silent - skipping the model call ` +
          `(samples=${samples.length}, rms=${computeRms(samples).toFixed(1)}, threshold=${SILENCE_RMS_THRESHOLD})`
      )
      return ''
    }

    try {
      // Streams the final transcription in the exact same way (and over the
      // same 'partial' event) as a mid-recording tick - the session is
      // already marked `ended` so this is unambiguously the last update the
      // renderer will see for it, rather than needing a separate IPC event
      // just for "the final one is streaming too".
      return await this.transcribeWholeBuffer(session, samples, (text) => {
        session.lastTranscript = text
        this.emitter.emit('partial', session.id, text)
      })
    } catch (err) {
      this.emitError(sessionId, err)
      return session.lastTranscript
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

  private emitError(sessionId: string, err: unknown): void {
    this.emitter.emit('session-error', sessionId, toBackendError(err))
  }

  /**
   * Cleans dictated text, in as many requests as it takes.
   *
   * Long dictations do not fit in one: the model's context holds the prompt,
   * the text and the reply together, so past a few thousand characters a
   * single request is rejected outright and the whole dictation comes back
   * empty (see textChunker.ts for the measured failure). Text over the limit
   * is split at sentence boundaries and each piece cleaned on its own, which
   * cleanup can afford - every decision it makes is local to the sentence
   * it is in.
   */
  async cleanup(text: string, operationId?: string): Promise<string> {
    if (isBlank(text)) return this.refuseBlankRewrite('cleanup')

    // A repeated phrase is collapsed before the model sees it - see
    // repeatedPhrases.ts for the dictation that flipped meaning when the
    // model was left to do this itself.
    const chunks = splitForCleanup(collapseRepeatedPhrases(text))
    if (chunks.length > 1) {
      log.info(
        `litertBackend: cleanup input is ${text.length} chars - splitting into ` +
          `${chunks.length} requests (limit ${MAX_CLEANUP_CHARS} chars each)`
      )
    }

    const cleaned: string[] = []
    for (const chunk of chunks) {
      const request = buildCleanupRequest({
        model: this.options.modelId,
        text: chunk,
        // Spellings only. A `heard -> wanted` correction has already been
        // applied to the transcript by the time this runs, and putting it in
        // the prompt as well would spend budget telling the model to fix
        // something that is no longer there.
        vocabulary: this.vocabulary().spellings
      })
      // Each chunk streams on top of the ones already done, so a long
      // dictation fills the screen in as it is cleaned rather than showing
      // only the piece currently in flight.
      const done = cleaned.join(' ')
      const prefix = done ? `${done} ` : ''
      cleaned.push(await this.runStreamingRequest(request, operationId, prefix))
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

  /**
   * The shared "there is nothing to rewrite" exit for cleanup/transform/
   * voiceEdit. Returns '' - the only honest rewrite of nothing - and logs,
   * because a blank reaching here means an upstream caller should have
   * stopped earlier (see the guards in useDictationSession/
   * useOverlayPushToTalk) and that is worth seeing in main.log.
   */
  private refuseBlankRewrite(operation: string): string {
    // log.warn, not console.warn: this used to be the latter, which reaches
    // main.log only in dev (see log.ts's `mirrorToConsole`) and therefore
    // nowhere at all in a packaged build - i.e. exactly the builds where the
    // comment above's "worth seeing in main.log" mattered.
    log.warn(`litertBackend: ${operation} input was blank - returning '' without a model call`)
    return ''
  }

  /**
   * Runs a chat-completions request to completion, optionally streaming
   * throttled progress out via the 'text-stream-progress' event (see
   * `onTextStreamProgress`) as the response arrives - used by
   * cleanup/transform/voiceEdit, all of which share the same "rewrite this
   * text" shape. Skips the throttled emitter entirely when no
   * `operationId` is given (nothing is listening for it).
   *
   * `streamPrefix` is text already finished by an earlier request in the same
   * operation - prepended to everything streamed out, so a multi-request
   * cleanup reads as one growing document rather than restarting from blank
   * at each chunk. It is not part of the return value, which is only ever
   * this request's own reply.
   */
  private async runStreamingRequest(
    request: ChatCompletionRequestBody,
    operationId?: string,
    streamPrefix = ''
  ): Promise<string> {
    if (!operationId) {
      const raw = await this.enqueue(() => this.chatCompletion(request))
      return stripModelPreamble(raw)
    }

    const throttled = new ThrottledTextEmitter({
      intervalMs: this.streamThrottleMs,
      emit: (text) => this.emitter.emit('text-stream-progress', operationId, text)
    })
    const raw = await this.enqueue(() =>
      this.chatCompletion(request, (accumulated) =>
        throttled.push(streamPrefix + stripModelPreamble(accumulated))
      )
    )
    const text = stripModelPreamble(raw)
    throttled.flush(streamPrefix + text)
    return text
  }

  /**
   * Sends a chat-completions request and returns the full assistant reply.
   * Always requests `stream: true` (per the design's SSE-first approach)
   * but defensively falls back to parsing a plain JSON body if the server
   * doesn't actually stream (e.g. content-type isn't text/event-stream) -
   * see litertWire.ts's guards. `onProgress`, if given, is called with the
   * accumulated (not yet preamble-stripped) text after every SSE chunk -
   * a no-op when the server falls back to the non-streaming JSON path,
   * since there's nothing incremental to report there.
   */
  private async chatCompletion(
    body: ChatCompletionRequestBody,
    onProgress?: (accumulatedText: string) => void
  ): Promise<string> {
    const baseUrl = this.options.getBaseUrl()
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs)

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
      if (err instanceof Error && err.name === 'AbortError') {
        throw new TimeoutBackendError(`Sidecar request timed out after ${this.requestTimeoutMs}ms`)
      }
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

      return await this.readSSEStream(res, onProgress)
    } finally {
      clearTimeout(timer)
    }
  }

  private async readSSEStream(
    res: Response,
    onProgress?: (accumulatedText: string) => void
  ): Promise<string> {
    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    let buffered = ''
    let full = ''

    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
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
