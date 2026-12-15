/**
 * All assumptions about the sidecar's wire protocol live in this file; every function is pure (no
 * fetch/spawn/fs) so it is easy to unit test and adjust. Verified against a real `litert-lm` 0.14.0:
 *   - `POST /v1/chat/completions` is OpenAI-compatible; `stream: true` gives SSE
 *     `chat.completion.chunk` events ending in `data: [DONE]`. `GET /v1/models` is the health check.
 *   - An `input_audio` content part needs a real RIFF/WAV container (headerless PCM16 silently
 *     returns `content: null` on HTTP 200). Nothing sends audio to the LLM any more.
 *   - No `usage`/token counts in any response.
 *   - The server is single-threaded: a second request blocks until the first completes.
 */
import { PCM_SAMPLE_RATE, type TransformMode } from '../../shared/backend'

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant'
  /** Always plain text (the multi-part array only existed to carry `input_audio`). */
  content: string
}

export interface ChatCompletionRequestBody {
  model: string
  messages: ChatMessage[]
  stream: boolean
  temperature?: number
}

/** Cleanup only sees text, so the hint is about spelling what is already written, not about listening. */
function vocabularyHint(vocabulary: string[] | undefined): string {
  const words = (vocabulary ?? []).map((w) => w.trim()).filter(Boolean)
  if (words.length === 0) return ''
  return `Spell these terms this way wherever they appear: ${words.join(', ')}.`
}

/**
 * Written for text the recogniser has ALREADY punctuated, so it lists things to leave alone rather
 * than giving a rewrite instruction: a model told it was cleaning "raw, unpunctuated" text invents
 * work (expanding contractions, swapping words, deleting hedges). Returning the input unchanged is
 * permitted for the same reason.
 *
 * Numbers are the stated exception: Parakeet spells quantities out, Gemma converts digits the other
 * way, nothing upstream can fix either, and under a blanket "change nothing else" the model
 * correctly left "three point six" alone.
 *
 * Self-corrections ("Mark, no wait, Sarah") are not removed: deciding which version was meant is
 * a guess about the speaker, and cleanupContract.ts refuses any reply that drops a word said.
 *
 * Keep the prompt itself instructional: every sentence in it is paid for on every dictation.
 */
const CLEANUP_SYSTEM_PROMPT = `Clean up dictated text.

Remove only:
- Filler sounds (um, uh, erm).
- Words repeated by accident.

Change nothing else:
- Keep contractions as spoken.
- Keep the speaker's own words. No synonyms. Do not add words.
- Keep hedges and qualifiers.
- Keep sentence structure, order and boundaries.
- Keep the existing punctuation and capitalization.
- A word or phrase that makes no sense stays exactly as written. Do not guess what was meant.

Write numbers as digits. Spoken "point" is a decimal point ("three point six" -> "3.6"); spoken "dot" separates version numbers ("one dot four dot two" -> "1.4.2"). Never spell a number out as words. Leave a number as a word only where it is not a quantity ("one of them", "no one").

If there is nothing to remove, return the input unchanged.

Output only the text. No preamble, explanation, quotation marks or markdown.`

export interface BuildCleanupRequestParams {
  model: string
  text: string
  vocabulary?: string[]
}

export function buildCleanupRequest(params: BuildCleanupRequestParams): ChatCompletionRequestBody {
  const vocab = vocabularyHint(params.vocabulary)
  return {
    model: params.model,
    stream: true,
    temperature: 0.2,
    messages: [
      { role: 'system', content: CLEANUP_SYSTEM_PROMPT + (vocab ? `\n\n${vocab.trim()}` : '') },
      { role: 'user', content: params.text }
    ]
  }
}

/** Each prompt says what to produce and stops; the text itself arrives as the user message. */
const TRANSFORM_PROMPTS: Record<TransformMode, string> = {
  keypoints:
    'Rewrite the text as a bullet-point summary of its key points, one point per bullet, using "- " as the marker. Output only the bullet list.',
  formal:
    'Rewrite the text in a formal, professional register: expand contractions, remove slang, tighten wording. Preserve the meaning. Output only the rewritten text.',
  short:
    'Rewrite the text to be significantly shorter, keeping only the essential meaning. Output only the shortened text.',
  long: 'Rewrite the text with more detail, expanding on its ideas while staying faithful to the meaning. Output only the expanded text.'
}

export interface BuildTransformRequestParams {
  model: string
  text: string
  mode: TransformMode
}

export function buildTransformRequest(
  params: BuildTransformRequestParams
): ChatCompletionRequestBody {
  return {
    model: params.model,
    stream: true,
    temperature: 0.3,
    messages: [
      { role: 'system', content: TRANSFORM_PROMPTS[params.mode] },
      { role: 'user', content: params.text }
    ]
  }
}

/**
 * A minimal non-streaming request that forces the sidecar's model load up front instead of on the
 * first real utterance (~5.6 s cold vs ~1.4 s warm for E2B on CPU). Text only: Gemma no longer
 * transcribes, so there is no audio submodel to warm.
 */
export function buildWarmupRequest(model: string): ChatCompletionRequestBody {
  return {
    model,
    stream: false,
    temperature: 0,
    messages: [{ role: 'user', content: 'Hi' }]
  }
}

export interface BuildVoiceEditRequestParams {
  model: string
  text: string
  command: string
}

export function buildVoiceEditRequest(
  params: BuildVoiceEditRequestParams
): ChatCompletionRequestBody {
  return {
    model: params.model,
    stream: true,
    temperature: 0,
    messages: [
      {
        role: 'system',
        content:
          'Apply the command to the text and return the result. Do exactly what the command asks and change nothing else. Output only the edited text. No preamble, explanation or quotation marks.'
      },
      { role: 'user', content: `Text:\n${params.text}\n\nCommand: ${params.command}` }
    ]
  }
}

export interface SSEEvent {
  event?: string
  data: string
}

/**
 * Splits a growing buffer into complete SSE events (blank-line separated) plus the incomplete tail.
 * Stateless: callers feed the remainder back in with the next chunk.
 */
export function parseSSEBuffer(buffer: string): { events: SSEEvent[]; remainder: string } {
  const normalized = buffer.replace(/\r\n/g, '\n')
  const parts = normalized.split('\n\n')
  const remainder = parts.pop() ?? ''
  const events: SSEEvent[] = []

  for (const part of parts) {
    if (!part.trim()) continue
    let event: string | undefined
    const dataLines: string[] = []
    for (const line of part.split('\n')) {
      if (line.startsWith('event:')) {
        event = line.slice('event:'.length).trim()
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice('data:'.length).replace(/^ /, ''))
      }
      // Other SSE fields (id:, retry:, comments) are ignored; not needed here.
    }
    if (dataLines.length > 0) {
      events.push({ event, data: dataLines.join('\n') })
    }
  }

  return { events, remainder }
}

export function isStreamDone(rawData: string): boolean {
  return rawData.trim() === '[DONE]'
}

/** Defensive JSON.parse - never throws, returns null on malformed input. */
export function safeJsonParse(raw: string): unknown | null {
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

interface ChatCompletionChunkShape {
  choices?: Array<{
    delta?: { content?: string | null }
    message?: { content?: string | null }
  }>
}

/**
 * Extracts the text delta from one `chat.completion.chunk` payload, falling back to
 * `choices[0].message.content` (some servers send the full message on the final chunk).
 */
export function extractDeltaFromChatCompletionChunk(json: unknown): string | null {
  const obj = json as ChatCompletionChunkShape
  const delta = obj?.choices?.[0]?.delta?.content
  if (typeof delta === 'string') return delta
  const full = obj?.choices?.[0]?.message?.content
  if (typeof full === 'string') return full
  return null
}

interface ChatCompletionResponseShape {
  choices?: Array<{ message?: { content?: string | null } }>
}

/** Extracts the full assistant reply from a non-streamed (single JSON body) chat-completions response. */
export function extractContentFromChatCompletionResponse(json: unknown): string | null {
  const obj = json as ChatCompletionResponseShape
  const content = obj?.choices?.[0]?.message?.content
  return typeof content === 'string' ? content : null
}

const PREAMBLE_LINE_PATTERN =
  /^(here('s| is)|sure[,!]?|certainly[,!]?|okay[,!]?|of course[,!]?)\b.*[:-]\s*$/i

/**
 * Best-effort cleanup of model output that ignores "output only the text": strips `<think>` blocks,
 * a wrapping code fence or quotes, and a leading "Here is the cleaned text:"-style line.
 */
export function stripModelPreamble(text: string): string {
  let out = text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim()

  const fenceMatch = out.match(/^```[a-zA-Z0-9]*\n([\s\S]*?)\n?```$/)
  if (fenceMatch) {
    out = fenceMatch[1].trim()
  }

  const lines = out.split('\n')
  if (lines.length > 1 && PREAMBLE_LINE_PATTERN.test(lines[0].trim())) {
    lines.shift()
    out = lines.join('\n').trim()
  }

  if (out.length >= 2 && out.startsWith('"') && out.endsWith('"')) {
    out = out.slice(1, -1).trim()
  }

  return out
}

/**
 * Root-mean-square amplitude of PCM16 samples, in raw int16 units (0 .. ~32767). Detects an empty or
 * near-silent buffer before a model call that would hallucinate (see LitertBackend's silence guard).
 */
export function computeRms(samples: Int16Array): number {
  if (samples.length === 0) return 0
  let sumSquares = 0
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i]
    sumSquares += s * s
  }
  return Math.sqrt(sumSquares / samples.length)
}

/** Concatenates PCM16 mono sample chunks (in push order) into one buffer. */
export function concatInt16(chunks: Int16Array[]): Int16Array {
  const total = chunks.reduce((sum, c) => sum + c.length, 0)
  const out = new Int16Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}

/**
 * Extracts `[startMs, endMs)` of audio-time from `chunks`, where `chunksStartMs` is the position of
 * `chunks[0]`'s first sample (the caller keeps only a trailing slice). Skips chunks outside the range
 * without copying, so cost follows the range, not the session length. Rounds ms to the nearest
 * sample and clamps `startMs` up to `chunksStartMs`.
 */
export function sliceTrailingWindow(
  chunks: Int16Array[],
  chunksStartMs: number,
  sampleRate: number,
  startMs: number,
  endMs: number
): Int16Array {
  const clampedStartMs = Math.max(startMs, chunksStartMs)
  const startSample = Math.max(
    0,
    Math.round(((clampedStartMs - chunksStartMs) / 1000) * sampleRate)
  )
  const endSample = Math.max(startSample, Math.round(((endMs - chunksStartMs) / 1000) * sampleRate))

  const out = new Int16Array(endSample - startSample)
  let chunkStartSample = 0
  let outOffset = 0

  for (const chunk of chunks) {
    const chunkEndSample = chunkStartSample + chunk.length
    const takeStart = Math.max(startSample, chunkStartSample)
    const takeEnd = Math.min(endSample, chunkEndSample)
    if (takeEnd > takeStart) {
      out.set(chunk.subarray(takeStart - chunkStartSample, takeEnd - chunkStartSample), outOffset)
      outOffset += takeEnd - takeStart
    }
    chunkStartSample = chunkEndSample
    if (chunkStartSample >= endSample) break
  }

  return outOffset === out.length ? out : out.subarray(0, outOffset)
}

/** Encodes mono PCM16 samples as a standard 44-byte-header WAV file. */
export function pcm16ToWavBuffer(samples: Int16Array, sampleRate = PCM_SAMPLE_RATE): Buffer {
  const numChannels = 1
  const bitsPerSample = 16
  const bytesPerSample = bitsPerSample / 8
  const blockAlign = numChannels * bytesPerSample
  const byteRate = sampleRate * blockAlign
  const dataSize = samples.length * bytesPerSample

  const buffer = Buffer.alloc(44 + dataSize)
  buffer.write('RIFF', 0, 'ascii')
  buffer.writeUInt32LE(36 + dataSize, 4)
  buffer.write('WAVE', 8, 'ascii')
  buffer.write('fmt ', 12, 'ascii')
  buffer.writeUInt32LE(16, 16) // fmt chunk size
  buffer.writeUInt16LE(1, 20) // audio format: 1 = PCM
  buffer.writeUInt16LE(numChannels, 22)
  buffer.writeUInt32LE(sampleRate, 24)
  buffer.writeUInt32LE(byteRate, 28)
  buffer.writeUInt16LE(blockAlign, 32)
  buffer.writeUInt16LE(bitsPerSample, 34)
  buffer.write('data', 36, 'ascii')
  buffer.writeUInt32LE(dataSize, 40)

  for (let i = 0; i < samples.length; i++) {
    buffer.writeInt16LE(samples[i], 44 + i * bytesPerSample)
  }

  return buffer
}

export function pcm16ToWavBase64(samples: Int16Array, sampleRate = PCM_SAMPLE_RATE): string {
  return pcm16ToWavBuffer(samples, sampleRate).toString('base64')
}
