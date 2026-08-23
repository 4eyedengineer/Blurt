/**
 * Collapses an accidentally repeated phrase before cleanup ever sees it.
 *
 * Cleanup's prompt has always said to remove accidentally repeated words,
 * and the model does that reliably for a single word ("still still", "web
 * web", "me me"). Hand it a repeated *phrase* and it does something else. A
 * real dictation:
 *
 *     Can you fix the pre existing pre existing test issues ...
 *
 * came back as "Can you fix the existing test issues" - both copies of "pre"
 * gone, one copy of "existing" kept, and the request now means the opposite
 * of what was said. Two rewordings of the prompt rule, with and without a
 * worked example, changed nothing; the second also made an unrelated number
 * hallucination reappear. That is the shape of a job the model should not
 * be doing at all.
 *
 * So the collapse is done here, where it cannot be half-applied, and only
 * for phrases: a run of two or more words immediately followed by the same
 * run again. Single-word repeats are deliberately left to the model, both
 * because it handles them correctly and because English has legitimate
 * ones ("I know that that is true", "had had"). A repeated multi-word
 * phrase has no such reading - the nearest thing, "again and again and
 * again", loses one "and again" and nothing else.
 *
 * Comparison ignores case and surrounding punctuation ("Pre existing, pre
 * existing"), and the copy kept is the first, so whatever punctuation the
 * recogniser attached to the second is what gets dropped.
 */

/** Longest phrase, in words, that is checked for an adjacent repeat. */
const MAX_PHRASE_WORDS = 8

function normalizeWord(word: string): string {
  return word.toLowerCase().replace(/^[^a-z0-9']+|[^a-z0-9']+$/gi, '')
}

export function collapseRepeatedPhrases(text: string): string {
  const words = text.split(/(\s+)/)
  // Even indices are words, odd are the whitespace between them; keeping
  // both means the output preserves the original spacing and line breaks
  // exactly, minus the removed run.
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
