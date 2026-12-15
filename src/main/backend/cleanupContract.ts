/**
 * What cleanup may do to a dictation, checked in code on every reply instead of trusted to the
 * prompt. Cleanup may:
 *   - remove filler sounds (also stripped in code before the model sees the text, see
 *     `stripFillerSounds`);
 *   - remove a word or phrase repeated by accident: a copy that immediately repeats the words
 *     just before it, within one sentence ("I think we should I think we should ship it");
 *   - change punctuation and capitals;
 *   - write a spoken number in digits, or a written one in words, as long as it is the same number;
 *   - change spacing: words said apart written as one ("e mail" -> "email"), or the reverse;
 *   - spell a term from the user's custom vocabulary in place of what was heard, when it resembles
 *     it ("lighter" -> "LiteRT").
 * Everything else must survive: every word and number said, in the order said. Both
 * sides are read the same way (dictationReader.ts), so "twenty eight" and "28" agree and "two" and
 * "3" do not. Anything else changes what was said, whatever the cause: an answer to a dictated
 * question, a deleted aside, a grammar "fix", a guess at a misheard word, a reordered sentence, a
 * changed or invented number. A reply that does that is not used as it stands: it is lined up with
 * the dictation passage by passage (a passage is usually one sentence, more where the model merged
 * or split some), passages that keep to the rules are taken from the reply, and each that breaks
 * them is put back as transcribed.
 *
 * The rules are general on purpose. Rules written for the dictations that happened to go wrong
 * cover only those; this covers every way a reply can add, lose or reorder what was said.
 * Measured by replaying the owner's 388 stored dictations through the 0.20.1 model: about a dozen
 * harmful replies (answers, a deleted sentence, "blurt" -> "blur", an invented "1.0.0"), the rest
 * grammar fixes and guessed repairs of misheard words, which the owner also does not want.
 */
import { FILLER_SOUNDS, isNumberToken, readDictation } from './dictationReader'

/** The longest run of words, within one sentence, that can be repeated by accident and removed. */
export const MAX_REPEATED_RUN_WORDS = 8

/**
 * The most words one written word may stand for: a custom-vocabulary term in place of what was
 * heard ("light R T" -> "LiteRT"), or words said apart written as one ("e mail" -> "email").
 */
const WORDS_PER_TERM = 3

/**
 * How unlike what was heard a custom-vocabulary term may be, as edits per letter of the longer:
 * "lighter" -> "LiteRT" is 3 edits in 7. A term put in place of words it does not resemble is the
 * model inserting it, not spelling what was said.
 */
const MAX_SPELLING_DISTANCE = 0.6

/**
 * A reply longer than this many times its input, plus a flat allowance, is a different text. A
 * backstop: every word and number is compared, so this catches only a reply padded with symbols.
 */
const MAX_GROWTH = 2
const GROWTH_ALLOWANCE_CHARS = 10

const SENTENCE_BREAK = /(?<=[.!?]["'”’)\]]*)\s+/
/** A word that ends a sentence, or trails off ("so…"). */
const SENTENCE_END = /[.!?…]["'”’)\]]*$/

function splitSentences(text: string): string[] {
  return text
    .trim()
    .split(SENTENCE_BREAK)
    .filter((sentence) => sentence.length > 0)
}

/**
 * The words and numbers of `text`, read a sentence at a time, and for each whether it is a
 * repeated copy: part of a run of up to `MAX_REPEATED_RUN_WORDS` that immediately repeats the run
 * before it, within one sentence. Only the later copy is marked, so cleanup may remove a repeat but
 * never every copy.
 */
function readSaid(text: string): { tokens: string[]; repeated: boolean[] } {
  const tokens: string[] = []
  const repeated: boolean[] = []
  for (const sentence of splitSentences(text)) {
    const words = readDictation(sentence)
    const marks = new Array<boolean>(words.length).fill(false)
    for (let start = 1; start < words.length; start++) {
      for (let n = 1; n <= MAX_REPEATED_RUN_WORDS && n <= start && start + n <= words.length; n++) {
        let same = true
        for (let k = 0; k < n && same; k++) same = words[start - n + k] === words[start + k]
        if (same) for (let k = 0; k < n; k++) marks[start + k] = true
      }
    }
    tokens.push(...words)
    repeated.push(...marks)
  }
  return { tokens, repeated }
}

function readReply(text: string): string[] {
  return splitSentences(text).flatMap(readDictation)
}

/** Edit distance between two words, per letter of the longer. */
function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    const next = [i]
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    }
    row = next
  }
  return row[b.length] / Math.max(a.length, b.length, 1)
}

/**
 * Whether `reply` keeps the rules as a cleanup of `said` (see the file comment): whether the reply
 * can be read off what was said, in order, keeping each word and number, skipping repeated copies,
 * and writing up to `WORDS_PER_TERM` words as one (joined, or a vocabulary term that resembles
 * them) or one word as several.
 */
function keepsRules(said: string, reply: string, spellingWords: ReadonlySet<string>): boolean {
  const { tokens: heard, repeated } = readSaid(said)
  const written = readReply(reply)
  const width = written.length + 1
  const reached = new Uint8Array((heard.length + 1) * width)
  const reach = (i: number, j: number): void => {
    reached[i * width + j] = 1
  }
  reach(0, 0)
  // Every step reads at least one word said, so a pass in order of words said sees each state
  // after every state that leads to it.
  for (let i = 0; i < heard.length; i++) {
    for (let j = 0; j <= written.length; j++) {
      if (!reached[i * width + j]) continue
      if (repeated[i]) reach(i + 1, j)
      if (j < written.length && heard[i] === written[j]) reach(i + 1, j + 1)
      if (isNumberToken(heard[i])) continue
      // Several words said, written as one.
      let joined = ''
      for (let k = 1; k <= WORDS_PER_TERM && i + k <= heard.length; k++) {
        if (isNumberToken(heard[i + k - 1]) || j >= written.length) break
        joined += heard[i + k - 1]
        const term = written[j]
        const spelled = spellingWords.has(term) && distance(joined, term) <= MAX_SPELLING_DISTANCE
        if ((k > 1 && joined === term) || spelled) reach(i + k, j + 1)
      }
      // One word said, written as several.
      let split = ''
      for (let k = 1; k <= WORDS_PER_TERM && j + k <= written.length; k++) {
        if (isNumberToken(written[j + k - 1])) break
        split += written[j + k - 1]
        if (k > 1 && split === heard[i]) reach(i + 1, j + k)
      }
    }
  }
  return reached[heard.length * width + written.length] === 1
}

export interface HeldCleanup {
  /** The text to use: the reply, with any passage that broke the rules put back as transcribed. */
  text: string
  /** How many passages of the reply broke the rules (0 when the reply is used as it stands). */
  refused: number
}

/**
 * Holds `reply`, the model's cleanup of `input`, to the rules in the file comment. `spellings` is
 * the user's custom vocabulary, whose words a reply may put in place of what was heard.
 */
export function holdToContract(
  input: string,
  reply: string,
  spellings: readonly string[] = []
): HeldCleanup {
  const spellingWords = new Set(
    spellings.flatMap(readDictation).filter((token) => !isNumberToken(token))
  )
  if (reply.length > input.length * MAX_GROWTH + GROWTH_ALLOWANCE_CHARS) {
    return { text: input, refused: 1 }
  }
  if (keepsRules(input, reply, spellingWords)) return { text: reply, refused: 0 }

  // Judge the reply a passage at a time, so one changed sentence does not cost the whole chunk.
  const saidSentences = splitSentences(input)
  const replySentences = splitSentences(reply)
  let refused = 0
  const kept: string[] = []
  for (const passage of alignPassages(saidSentences, replySentences)) {
    const said = saidSentences.slice(passage.said[0], passage.said[1]).join(' ')
    const cleaned = replySentences.slice(passage.reply[0], passage.reply[1]).join(' ')
    if (keepsRules(said, cleaned, spellingWords)) {
      if (cleaned) kept.push(cleaned)
    } else {
      refused++
      if (said) kept.push(said)
    }
  }
  return { text: kept.join(' '), refused }
}

/** Sentences `said[0]` up to `said[1]` of the input and `reply[0]` up to `reply[1]` of the reply. */
interface Passage {
  said: [number, number]
  reply: [number, number]
}

/**
 * Pairs runs of input sentences with the runs of reply sentences that hold the same words, so the
 * model may merge or split sentences: words are matched in order (longest common subsequence),
 * and sentences joined by a match share a passage. Input sentences with no match in the reply
 * (deleted) and reply sentences with no match in the input (added) form passages of their own,
 * with whatever unmatched sentences sit across from them.
 */
function alignPassages(saidSentences: string[], replySentences: string[]): Passage[] {
  const tag = (sentences: string[]): { word: string; sentence: number }[] =>
    sentences.flatMap((s, sentence) => readDictation(s).map((word) => ({ word, sentence })))
  const said = tag(saidSentences)
  const reply = tag(replySentences)

  // Longest common subsequence of the two word lists.
  const width = reply.length + 1
  const table = new Int32Array((said.length + 1) * width)
  for (let i = said.length - 1; i >= 0; i--) {
    for (let j = reply.length - 1; j >= 0; j--) {
      table[i * width + j] =
        said[i].word === reply[j].word
          ? table[(i + 1) * width + j + 1] + 1
          : Math.max(table[(i + 1) * width + j], table[i * width + j + 1])
    }
  }

  const passages: Passage[] = []
  let current: Passage | undefined
  const close = (saidEnd: number, replyEnd: number): void => {
    const saidStart = current ? current.said[1] : 0
    const replyStart = current ? current.reply[1] : 0
    if (current) passages.push(current)
    // The unmatched sentences between this passage and the next form one of their own.
    if (saidEnd > saidStart || replyEnd > replyStart) {
      passages.push({ said: [saidStart, saidEnd], reply: [replyStart, replyEnd] })
    }
  }
  for (let i = 0, j = 0; i < said.length && j < reply.length;) {
    if (said[i].word === reply[j].word) {
      const s = said[i].sentence
      const r = reply[j].sentence
      if (current && (s < current.said[1] || r < current.reply[1])) {
        current.said[1] = Math.max(current.said[1], s + 1)
        current.reply[1] = Math.max(current.reply[1], r + 1)
      } else {
        close(s, r)
        current = { said: [s, s + 1], reply: [r, r + 1] }
      }
      i++
      j++
    } else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) {
      i++
    } else {
      j++
    }
  }
  close(saidSentences.length, replySentences.length)
  return passages
}

/** A filler sound as written: lowercase or capitalised, never all caps ("UM" is an acronym). */
function isFillerSound(token: string): boolean {
  const core = token.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, '')
  const lower = core.toLowerCase()
  return (
    FILLER_SOUNDS.has(lower) && (core === lower || core === lower[0].toUpperCase() + lower.slice(1))
  )
}

/** `word` with its first letter capitalised, unless it is mixed case already ("iPhone"). */
function capitalize(word: string): string {
  const at = word.search(/\p{L}/u)
  if (at < 0 || /\p{Lu}/u.test(word.slice(at))) return word
  return word.slice(0, at) + word[at].toUpperCase() + word.slice(at + 1)
}

/**
 * Removes filler sounds ("um", "uh", "erm") before the model sees the text, so it does not depend
 * on the model to do it. A removed sound hands on what it carried: an opening quote or bracket to
 * the next word, a sentence end or trailing-off ("...") to the word before (unless that word ends
 * a sentence already), and a sentence's capital to the next word.
 */
export function stripFillerSounds(text: string): string {
  const parts = text.split(/(\s+)/)
  if (!parts.some((part, i) => i % 2 === 0 && isFillerSound(part))) return text

  const kept: string[] = []
  const gaps: string[] = []
  let capitalizeNext = false
  let carried = ''
  for (let i = 0; i < parts.length; i += 2) {
    const token = parts[i]
    if (!token) continue
    if (isFillerSound(token)) {
      const lead = token.match(/^[^\p{L}]*/u)?.[0] ?? ''
      const trail = token.match(/[^\p{L}]*$/u)?.[0].replace(/^[,;:]+/, '') ?? ''
      const last = kept.length - 1
      const startsSentence = last < 0 || SENTENCE_END.test(kept[last])
      if (startsSentence && /^\p{Lu}/u.test(token.slice(lead.length))) capitalizeNext = true
      carried += lead
      if (/[.!?…]/.test(trail) && last >= 0 && !SENTENCE_END.test(kept[last])) {
        kept[last] = kept[last].replace(/[,;:]+$/, '') + trail
      }
      continue
    }
    const word = carried + token
    kept.push(capitalizeNext ? capitalize(word) : word)
    gaps.push(parts[i + 1] ?? '')
    carried = ''
    capitalizeNext = false
  }
  return kept.map((token, k) => token + (k < kept.length - 1 ? gaps[k] : '')).join('')
}
