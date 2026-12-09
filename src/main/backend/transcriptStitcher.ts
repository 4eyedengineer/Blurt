/**
 * Joins `LitertBackend`'s rolling-window partial ticks. Each window starts
 * `DEFAULT_PARTIAL_WINDOW_OVERLAP_MS` before the committed text ends, so its transcript usually
 * re-says the committed tail; `stitchTranscript` finds that repeat (by word, since the two decodes
 * may disagree on punctuation and case at the seam) and drops it. A live-display approximation:
 * the seam is not guaranteed clean.
 */

/** Strips leading/trailing non-alphanumeric characters and lowercases, for tolerant word-boundary comparison. */
function normalizeWord(word: string): string {
  return word.toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9]+$/gi, '')
}

function splitWords(text: string): string[] {
  const trimmed = text.trim()
  return trimmed.length === 0 ? [] : trimmed.split(/\s+/)
}

/**
 * Merges `committedText` with `windowText` (the current window's transcript, which re-covers a
 * little committed audio) into the full display text, not something to append. Drops the longest run
 * of words at the end of `committedText` that also starts `windowText` (ignoring case and
 * punctuation), else concatenates. If committed's last word is a truncated prefix of the window's
 * first (cut mid-word), the window's version wins.
 */
export function stitchTranscript(committedText: string, windowText: string): string {
  const committed = committedText.trim()
  const window = windowText.trim()
  if (!committed) return window
  if (!window) return committed

  const committedWords = splitWords(committed)
  const windowWords = splitWords(window)

  const maxOverlap = Math.min(committedWords.length, windowWords.length)
  let overlap = 0
  for (let k = maxOverlap; k >= 1; k--) {
    let matches = true
    for (let i = 0; i < k; i++) {
      const committedWord = normalizeWord(committedWords[committedWords.length - k + i])
      const windowWord = normalizeWord(windowWords[i])
      if (committedWord !== windowWord) {
        matches = false
        break
      }
    }
    if (matches) {
      overlap = k
      break
    }
  }

  if (overlap === 0) {
    // No whole-word overlap: committed's last word may be a mid-word cut that is a prefix of the
    // window's first, now complete, word; prefer the window's version rather than show both.
    const lastCommitted = normalizeWord(committedWords[committedWords.length - 1] ?? '')
    const firstWindow = normalizeWord(windowWords[0] ?? '')
    if (
      // Require 2+ characters so short real words ("a", "I", "to") are not mistaken for truncated cuts.
      lastCommitted.length > 1 &&
      firstWindow.length > lastCommitted.length &&
      firstWindow.startsWith(lastCommitted)
    ) {
      const withoutTruncatedWord = committedWords.slice(0, -1).join(' ')
      const rest = windowWords.join(' ')
      return withoutTruncatedWord ? `${withoutTruncatedWord} ${rest}` : rest
    }

    return `${committedWords.join(' ')} ${windowWords.join(' ')}`
  }

  const committedJoined = committedWords.join(' ')
  const remainder = windowWords.slice(overlap).join(' ')
  return remainder ? `${committedJoined} ${remainder}` : committedJoined
}
