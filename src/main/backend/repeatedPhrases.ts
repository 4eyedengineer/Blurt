/**
 * Collapses an accidentally repeated phrase before cleanup sees it. The model removes a repeated
 * single word reliably, but given "pre existing pre existing" it dropped both copies of "pre" and
 * kept one "existing", flipping the meaning; reworded prompts did not fix it, so it is done in code.
 * Only a run of two or more words immediately followed by the same run is collapsed: single-word
 * repeats stay with the model, since English has legitimate ones ("that that", "had had").
 * Comparison ignores case and surrounding punctuation; the first copy is kept.
 */

/** Longest phrase, in words, that is checked for an adjacent repeat. */
const MAX_PHRASE_WORDS = 8

function normalizeWord(word: string): string {
  return word.toLowerCase().replace(/^[^a-z0-9']+|[^a-z0-9']+$/gi, '')
}

export function collapseRepeatedPhrases(text: string): string {
  const words = text.split(/(\s+)/)
  // Even indices are words, odd the whitespace between them, so the output keeps the original spacing.
  const tokens = words.filter((_, i) => i % 2 === 0)
  const gaps = words.filter((_, i) => i % 2 === 1)
  const norm = tokens.map(normalizeWord)

  let i = 0
  const keptTokens: string[] = []
  const keptGaps: string[] = []
  while (i < tokens.length) {
    let collapsed = false
    for (let n = Math.min(MAX_PHRASE_WORDS, Math.floor((tokens.length - i) / 2)); n >= 2; n--) {
      let same = true
      for (let k = 0; k < n; k++) {
        if (!norm[i + k] || norm[i + k] !== norm[i + n + k]) {
          same = false
          break
        }
      }
      if (same) {
        // Keep the first copy, skip the second. Not advancing `i` past the
        // kept copy lets a phrase repeated three times collapse fully: the
        // kept copy is compared against the third on the next iteration.
        for (let k = 0; k < n; k++) {
          keptTokens.push(tokens[i + k])
          keptGaps.push(gaps[i + k] ?? '')
        }
        // Drop the gap that led into the removed copy, keep the one after it.
        keptGaps[keptGaps.length - 1] = gaps[i + 2 * n - 1] ?? ''
        // Re-check from the kept copy: splice tokens so the loop sees
        // [kept copy][rest] contiguously.
        tokens.splice(i, 2 * n, ...keptTokens.splice(keptTokens.length - n, n))
        gaps.splice(i, 2 * n, ...keptGaps.splice(keptGaps.length - n, n))
        norm.splice(i + n, n)
        collapsed = true
        break
      }
    }
    if (!collapsed) {
      keptTokens.push(tokens[i])
      keptGaps.push(gaps[i] ?? '')
      i++
    }
  }

  let out = ''
  for (let k = 0; k < keptTokens.length; k++) {
    out += keptTokens[k] + (k < keptTokens.length - 1 ? keptGaps[k] : '')
  }
  return out
}
