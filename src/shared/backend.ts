/**
 * The InferenceBackend contract: the seam between the app and whatever does speech recognition
 * and text generation (`LitertBackend`, or `UnavailableBackend` as an error placeholder).
 * It runs in the main process only; the renderer goes through the IPC bridge on `window.api`.
 */

import type { Accelerator } from './types'

/** Sample rate of every PCM chunk, from capture to the recogniser, which accepts nothing else. */
export const PCM_SAMPLE_RATE = 16000

/** A single 16-bit PCM audio chunk, mono, at `PCM_SAMPLE_RATE`. */
export type AudioChunk = Int16Array

/**
 * Audio chunk wire format across renderer -> main IPC: a plain ArrayBuffer, because a
 * TypedArray's type isn't guaranteed to survive structured cloning. Always raw PCM16.
 */
export interface AudioChunkPayload {
  buffer: ArrayBuffer
}

export type TransformMode = 'keypoints' | 'formal' | 'short' | 'long'

/** Connectivity state shown as the header pill: starting -> ready, or error if the sidecar fails to spawn, never answers, or dies. */
export type BackendStatusState = 'starting' | 'ready' | 'error'

export interface BackendStatus {
  state: BackendStatusState
  /**
   * Short user-facing reason, set when state is 'error' (or while retrying). A few words,
   * shown beside the disabled record button; engine diagnostics belong in `detail`.
   */
  message?: string
  /** The underlying failure behind `message` (stderr tail, sidecar exit); logged and shown as the pill's hover title. */
  detail?: string
  /**
   * The accelerator the engine actually ended up on, from serve_gpu.py's `BLURT_EFFECTIVE_BACKEND`
   * marker; undefined until observed. GPU is always requested but can fall back to CPU.
   */
  effectiveAccelerator?: Accelerator
}

/**
 * An error surfaced out-of-band (no Promise to reject), e.g. a partial transcription failing
 * mid-recording. Emitted via the optional `onError` some backends implement.
 */
export interface BackendError {
  code:
    | 'sidecar_unreachable'
    | 'request_failed'
    | 'timeout'
    | 'parse_error'
    | 'unknown'
    /** The audio was empty or near-silent, so the model call was skipped rather than risk a hallucinated transcript. */
    | 'no_audio'
  message: string
}

/** Optional extra surface for out-of-band session errors; backendIpc.ts checks for it before use. */
export interface BackendErrorSource {
  onError(listener: (sessionId: string, error: BackendError) => void): () => void
}

/**
 * A live speech-to-text + text-processing backend. One dictation: `startSession()`, repeated
 * `pushAudio()` (partials stream via `onPartialTranscript`), `endSession()` for the raw
 * transcript, `cleanup()`, then optionally `transform()` / `voiceEdit()`.
 */
export interface InferenceBackend {
  /** Begin a new dictation session. Returns an opaque session id. */
  startSession(): Promise<string>

  /** Feed the next chunk of captured microphone audio for a session. */
  pushAudio(sessionId: string, chunk: AudioChunk): void

  /**
   * Finish a session and resolve with the final raw transcript. Rejects when
   * the final pass fails and nothing recovered from it or the live ticks
   * covers at least half of the audio; if something does, resolves with that
   * text and reports the failure via `onError`.
   */
  endSession(sessionId: string): Promise<string>

  /** Subscribe to streaming partial-transcript updates. Returns an unsubscribe fn. */
  onPartialTranscript(listener: (sessionId: string, text: string) => void): () => void

  /**
   * Polish a raw transcript: strip filler words, fix capitalization/punctuation. With an
   * `operationId`, progress streams via `onTextStreamProgress`.
   */
  cleanup(text: string, operationId?: string): Promise<string>

  /** Re-derive the text in a particular style. Streams progress the same way as `cleanup` when `operationId` is given. */
  transform(text: string, mode: TransformMode, operationId?: string): Promise<string>

  /** Apply a free-form spoken/typed edit command to the text. Streams progress the same way as `cleanup` when `operationId` is given. */
  voiceEdit(text: string, command: string, operationId?: string): Promise<string>

  /**
   * Subscribe to incremental text for a `cleanup`/`transform`/`voiceEdit` call made with an
   * `operationId`. These calls have no session id, so the caller mints one. Returns an unsubscribe fn.
   */
  onTextStreamProgress(listener: (operationId: string, text: string) => void): () => void
}
