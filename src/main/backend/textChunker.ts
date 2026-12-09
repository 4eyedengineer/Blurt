/**
 * Splits text into pieces the language model can accept, for `LitertBackend.cleanup`. Gemma 4 E2B's
 * 4096-token context holds the prompt, the text and the reply together, and cleanup's reply is about
 * as long as its input, so one request can carry under half of it (a 19-minute dictation failed
 * with "Input token ids are too long"). Splitting is safe: cleanup's decisions are local to a sentence.
 */

/**
 * Most characters of user text `cleanup` puts in one request: ~1500 tokens at ~4.1 chars/token
 * (measured on real dictation), under the ~1900 the context leaves after the prompt and an
 * equal-sized reply. Conservative because dense text tokenizes worse and a miss fails the request
 * outright. About six minutes of speech, so ordinary dictations are one chunk.
 */
export const MAX_CLEANUP_CHARS = 6000

/** Ends of sentences, kept with the sentence they close. */
const SENTENCE_BOUNDARY = /(?<=[.!?])\s+/

/** Greedily packs `pieces` into chunks of at most `maxChars`; a piece longer than the limit passes through whole (the caller splits it first). */
function pack(pieces: string[], maxChars: number, separator: string): string[] {
  const chunks: string[] = []
  let current = ''
  for (const piece of pieces) {
    if (!current) {
      current = piece
      continue
    }
    if (current.length + separator.length + piece.length <= maxChars) {
      current += separator + piece
    } else {
      chunks.push(current)
      current = piece
    }
  }
  if (current) chunks.push(current)
  return chunks
}

/**
 * Splits `text` into chunks of at most `maxChars` at sentence boundaries, falling back to word
 * boundaries for an over-long sentence. Never splits inside a word: cleanup must keep the speaker's
 * own words. Returns one element for text that already fits, so callers have one path.
 */
export function splitForCleanup(text: string, maxChars = MAX_CLEANUP_CHARS): string[] {
  const trimmed = text.trim()
  if (trimmed.length <= maxChars) return trimmed ? [trimmed] : []

  const sentences = trimmed.split(SENTENCE_BOUNDARY)
  const withinLimit: string[] = []
  for (const sentence of sentences) {
    if (sentence.length <= maxChars) {
      withinLimit.push(sentence)
      continue
    }
    // One sentence longer than a whole request (unpunctuated recogniser output); words are the
    // next boundary down.
    withinLimit.push(...pack(sentence.split(/\s+/), maxChars, ' '))
  }

  return pack(withinLimit, maxChars, ' ')
}
