/**
 * Splits text into pieces small enough for the language model to actually
 * accept, for `LitertBackend.cleanup`.
 *
 * Gemma 4 E2B's context is 4096 tokens and it holds the prompt, the text and
 * the reply at once. Cleanup's reply is about as long as its input, so a
 * single request can only ever carry something under half the context - and
 * nothing anywhere enforced that. A real 19m34s dictation reached it:
 *
 *     RuntimeError: INVALID_ARGUMENT: Input token ids are too long.
 *     Exceeding the maximum number of tokens allowed: 4840 >= 4096
 *
 * That request carried 19041 characters of transcript, which puts the ratio
 * at ~4.1 characters per token on real dictated English - the measurement
 * `MAX_CLEANUP_CHARS` is derived from.
 *
 * Splitting is the right answer rather than a concession, because cleanup is
 * a local operation. It removes fillers, drops false starts and writes
 * numbers as digits, and every one of those decisions is made from the
 * sentence it is in. Nothing it does needs to see the other end of a
 * twenty-minute dictation.
 *
 * Run against that same 19041-character transcript: 4 chunks, 69.1s, 18660
 * characters back, reading as one continuous document.
 */

/**
 * Largest number of characters of user text `cleanup` will put in one
 * request.
 *
 * Derived rather than guessed: 4096 tokens of context, less ~200 for the
 * system prompt, less an equal-sized reply, leaves ~1900 tokens of input.
 * 1500 is taken instead, because the ~4.1 chars/token measured above is an
 * average over ordinary prose and text dense with numbers or unusual words
 * tokenizes worse - and the cost of being wrong is the request failing
 * outright rather than merely being tight. 1500 tokens at 4.1 is ~6150
 * characters, so 6000.
 *
 * That is roughly six minutes of speech, so ordinary dictations are one
 * chunk and unaffected.
 */
export const MAX_CLEANUP_CHARS = 6000

/** Ends of sentences, kept with the sentence they close. */
const SENTENCE_BOUNDARY = /(?<=[.!?])\s+/

/**
 * Greedily packs `pieces` into chunks of at most `maxChars`, joining with
 * `separator`. A single piece longer than the limit is passed through whole -
 * the caller is responsible for having split it further first.
 */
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
 * Splits `text` into chunks of at most `maxChars`, preferring sentence
 * boundaries and falling back to word boundaries for a sentence that is
 * itself too long. Never splits inside a word: cleanup is asked to keep the
 * speaker's own words, and handing it half of one guarantees it cannot.
 *
 * Returns a single-element array for text that already fits, so the caller
 * has one path rather than two.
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
    // One sentence longer than a whole request - dictation without a full
    // stop in it, which is exactly what an unpunctuated recogniser output
    // looks like. Words are the next boundary down.
    withinLimit.push(...pack(sentence.split(/\s+/), maxChars, ' '))
  }

  return pack(withinLimit, maxChars, ' ')
}
