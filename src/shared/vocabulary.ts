/**
 * Custom vocabulary: two features in one settings field. A plain entry ("Kubernetes") is a
 * spelling hint for the cleanup model. A `heard -> wanted` entry is a literal correction applied
 * to the recogniser's output, in code, because the model half-applies corrections and a list of
 * correct spellings can't fix a word that never appears. Corrections run on raw output so the
 * live transcript shows them too. `findMisrecognitions` proposes the left-hand side from past
 * transcripts, since users can't predict recogniser errors.
 */

export interface VocabularyCorrection {
  /** What the recogniser writes. */
  from: string
  /** What it should say instead. */
  to: string
}

export interface ParsedVocabulary {
  /** Plain entries - spelling guidance for the cleanup prompt. */
  spellings: string[]
  /** `from -> to` entries - literal replacements applied to transcripts. */
  corrections: VocabularyCorrection[]
}

const CORRECTION_SEPARATOR = '->'

/**
 * Splits the flat `customVocabulary` list into its two kinds. Parsing at read time keeps the
 * stored shape a `string[]` (no migration). Entries with a blank side are dropped.
 */
export function parseVocabulary(entries: string[] | undefined): ParsedVocabulary {
  const spellings: string[] = []
  const corrections: VocabularyCorrection[] = []

  for (const raw of entries ?? []) {
    const entry = raw.trim()
    if (!entry) continue

    const at = entry.indexOf(CORRECTION_SEPARATOR)
    if (at === -1) {
      spellings.push(entry)
      continue
    }

    const from = entry.slice(0, at).trim()
    const to = entry.slice(at + CORRECTION_SEPARATOR.length).trim()
    if (from && to) corrections.push({ from, to })
  }

  return { spellings, corrections }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Applies every correction in a single pass, so `a -> b` and `b -> c` can't turn "a" into "c".
 * Longest `from` first so a specific term beats a prefix of it. Matching is case-insensitive and
 * word-bounded only on a side that ends in a word character (so "C++" still matches); the
 * replacement is used exactly as written.
 */
export function applyVocabularyCorrections(
  text: string,
  corrections: VocabularyCorrection[]
): string {
  if (!text || corrections.length === 0) return text

  const ordered = [...corrections].sort((a, b) => b.from.length - a.from.length)
  const lookup = new Map<string, string>()
  for (const { from, to } of ordered) {
    const key = from.toLowerCase()
    // First wins, so a duplicated `from` is predictable.
    if (!lookup.has(key)) lookup.set(key, to)
  }

  const pattern = ordered
    .map(({ from }) => {
      const prefix = /^\w/.test(from) ? '\\b' : ''
      const suffix = /\w$/.test(from) ? '\\b' : ''
      return `${prefix}${escapeRegExp(from)}${suffix}`
    })
    .join('|')

  return text.replace(
    new RegExp(pattern, 'gi'),
    (match) => lookup.get(match.toLowerCase()) ?? match
  )
}

// ---------------------------------------------------------------------------
// Finding what the recogniser actually wrote
// ---------------------------------------------------------------------------

/** Words shorter than this are too common and too easily coincidental to propose. */
const MIN_CANDIDATE_LENGTH = 3
/** Cap on how many misrecognitions one word can pull in, so a noisy match can't flood the list. */
const MAX_CANDIDATES = 6

/**
 * Soundex: a letter plus three digits, equal for words that sound alike. Edit distance can't
 * replace it (recogniser mistakes are phonetic: "Qwen" vs "quinn" is three edits but both are
 * Q500), and Metaphone is more precise but separates this exact case. Coarseness is fine since
 * candidates come only from words the user said and are removable.
 */
export function soundex(word: string): string {
  const letters = word.toUpperCase().replace(/[^A-Z]/g, '')
  if (!letters) return ''

  const code = (letter: string): string => {
    if ('BFPV'.includes(letter)) return '1'
    if ('CGJKQSXZ'.includes(letter)) return '2'
    if ('DT'.includes(letter)) return '3'
    if (letter === 'L') return '4'
    if ('MN'.includes(letter)) return '5'
    if (letter === 'R') return '6'
    return ''
  }

  let out = letters[0]
  let previous = code(letters[0])
  for (const letter of letters.slice(1)) {
    const digit = code(letter)
    // Same-coded letters collapse and H/W don't break the run, but a vowel does: "quinn" is Q5.
    if (digit && digit !== previous) out += digit
    if (!'HW'.includes(letter)) previous = digit
    if (out.length === 4) break
  }
  return out.padEnd(4, '0')
}

/** Levenshtein distance (single-row); complements soundex for letter-level slips. */
export function editDistance(a: string, b: string): number {
  const s = a.toLowerCase()
  const t = b.toLowerCase()
  let previous = Array.from({ length: t.length + 1 }, (_, i) => i)
  for (let i = 1; i <= s.length; i++) {
    const current = [i]
    for (let j = 1; j <= t.length; j++) {
      current[j] = Math.min(
        previous[j] + 1,
        current[j - 1] + 1,
        previous[j - 1] + (s[i - 1] === t[j - 1] ? 0 : 1)
      )
    }
    previous = current
  }
  return previous[t.length]
}

function tokenize(text: string): string[] {
  return text.toLowerCase().match(/[a-z][a-z'-]*/g) ?? []
}

/**
 * Distinct words in `transcripts` that look like the recogniser's attempt at `target`, most
 * frequent first. Must be RAW transcripts (cleanup reflows them). Deliberately generous (soundex
 * hit or small edit distance): a false match costs one click, a miss costs the feature.
 */
export function findMisrecognitions(target: string, transcripts: string[]): string[] {
  const wanted = target.trim().toLowerCase()
  if (wanted.length < MIN_CANDIDATE_LENGTH) return []

  const wantedSoundex = soundex(wanted)
  // Scaled to the word: two edits on a short word could reach an unrelated one.
  const maxEdits = Math.max(1, Math.floor(wanted.length / 4))

  const counts = new Map<string, number>()
  for (const transcript of transcripts) {
    for (const token of tokenize(transcript)) {
      if (token === wanted || token.length < MIN_CANDIDATE_LENGTH) continue
      const matches =
        (wantedSoundex !== '' && soundex(token) === wantedSoundex) ||
        editDistance(token, wanted) <= maxEdits
      if (matches) counts.set(token, (counts.get(token) ?? 0) + 1)
    }
  }

  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, MAX_CANDIDATES)
    .map(([token]) => token)
}

/**
 * One correction in the stored `string[]` form, so Settings shows exactly what is on disk and
 * suggested entries are deletable like typed ones. '' if either side is missing.
 */
export function formatCorrection(from: string, to: string): string {
  const heard = from.trim()
  const wanted = to.trim()
  if (!heard || !wanted) return ''
  return `${heard} ${CORRECTION_SEPARATOR} ${wanted}`
}

/** `entries` plus `entry` trimmed, or `entries` itself when `entry` is blank or already there in any casing. */
export function addVocabularyEntry(entries: string[], entry: string): string[] {
  const trimmed = entry.trim()
  const key = trimmed.toLowerCase()
  if (!trimmed || entries.some((e) => e.toLowerCase() === key)) return entries
  return [...entries, trimmed]
}

/** `entries` without `entry`, matched in any casing. */
export function removeVocabularyEntry(entries: string[], entry: string): string[] {
  const key = entry.toLowerCase()
  return entries.filter((e) => e.toLowerCase() !== key)
}

/**
 * Ceiling on the suggestion list, bounding the DOM. Keep it far above a realistic vocabulary:
 * it decides inclusion, and a low cap once dropped the very word the feature exists to fix.
 */
const MAX_SUGGESTIONS = 5000

/**
 * Distinct words from past transcripts, rarest first, to autocomplete the "Blurt writes" field.
 * Order is presentation only (jargon the recogniser mangles sorts above "the"); the cap decides
 * inclusion.
 */
export function historyWordSuggestions(transcripts: string[]): string[] {
  const counts = new Map<string, number>()
  for (const transcript of transcripts) {
    for (const token of tokenize(transcript)) {
      if (token.length < MIN_CANDIDATE_LENGTH) continue
      counts.set(token, (counts.get(token) ?? 0) + 1)
    }
  }

  return [...counts.entries()]
    .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]))
    .slice(0, MAX_SUGGESTIONS)
    .map(([token]) => token)
}
