/**
 * Pure word-level diff for the inline diff-reveal (see DiffReveal.tsx); no DOM/React, so unit-testable (wordDiff.test.ts).
 *
 * LCS over whitespace-split words, matched on `coreKey` (case- and punctuation-insensitive) so a re-punctuated or re-cased word
 * aligns instead of showing as delete+insert. Aligned pairs are 'equal' if identical ignoring case (capitalization fixes aren't
 * content changes), else 'replace' (punctuation-only). Unaligned tokens are 'delete'/'insert', so a real word swap is an adjacent pair.
 */
export type DiffOp = 'equal' | 'delete' | 'insert' | 'replace'

export interface DiffToken {
  op: DiffOp
  /** Original-cased token from `before` - present for 'equal' | 'delete' | 'replace'. */
  before?: string
  /** Original-cased token from `after` - present for 'equal' | 'insert' | 'replace'. */
  after?: string
}

function tokenize(text: string): string[] {
  const trimmed = text.trim()
  return trimmed.length === 0 ? [] : trimmed.split(/\s+/)
}

/** Lowercased, punctuation-stripped comparison key used to align tokens across the two texts. */
function coreKey(word: string): string {
  return word.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
}

/** Word-level diff of `before` -> `after`: tokens in reading order that reconstruct both texts. */
export function diffWords(before: string, after: string): DiffToken[] {
  const beforeWords = tokenize(before)
  const afterWords = tokenize(after)
  const n = beforeWords.length
  const m = afterWords.length

  if (n === 0 && m === 0) return []

  const beforeKeys = beforeWords.map(coreKey)
  const afterKeys = afterWords.map(coreKey)

  // dp[i][j] = length of the LCS (by coreKey equality) of beforeWords[i:] and afterWords[j:].
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0))
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] =
        beforeKeys[i] === afterKeys[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
    }
  }

  const tokens: DiffToken[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (beforeKeys[i] === afterKeys[j]) {
      const b = beforeWords[i]
      const a = afterWords[j]
      tokens.push(
        b.toLowerCase() === a.toLowerCase()
          ? { op: 'equal', before: b, after: a }
          : { op: 'replace', before: b, after: a }
      )
      i++
      j++
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      tokens.push({ op: 'delete', before: beforeWords[i] })
      i++
    } else {
      tokens.push({ op: 'insert', after: afterWords[j] })
      j++
    }
  }
  while (i < n) {
    tokens.push({ op: 'delete', before: beforeWords[i] })
    i++
  }
  while (j < m) {
    tokens.push({ op: 'insert', after: afterWords[j] })
    j++
  }

  return tokens
}
