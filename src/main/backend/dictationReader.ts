/**
 * Reads a dictation, or a cleanup of one, into what it says: its words and numbers, in order.
 * Both a transcript and the model's reply are read the same way, so spoken and written forms of
 * one thing come out equal ("twenty eight" and "28" are both the number 28; "five dollars" and
 * "$5" are both 5 then "dollars"), and anything that differs is a change to what was said. Used by
 * cleanupContract.ts.
 *
 * A number is read as its digits, keeping a "." said ("point", "dot") or written between them.
 * Numbers with no word between them read as one, as cleanup writes them: "one two three" and
 * "1, 2, 3" are both 123; "twenty twenty six" is 2026; "three thirty" and "3:30" are both 330.
 * Separators that carry no value ("-", ":", ",", "/") are dropped for the same reason.
 */

const UNITS: Record<string, number> = {
  zero: 0,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9
}
const TEENS: Record<string, number> = {
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
  nineteen: 19
}
const TENS: Record<string, number> = {
  twenty: 20,
  thirty: 30,
  forty: 40,
  fifty: 50,
  sixty: 60,
  seventy: 70,
  eighty: 80,
  ninety: 90
}
/** Powers of ten, as the count of zeros. */
const SCALES: Record<string, number> = { hundred: 2, thousand: 3, million: 6, billion: 9 }
/** Ordinals read as the number they name, so "twenty first" and "21st" agree. */
const ORDINALS: Record<string, number> = {
  first: 1,
  second: 2,
  third: 3,
  fourth: 4,
  fifth: 5,
  sixth: 6,
  seventh: 7,
  eighth: 8,
  ninth: 9,
  tenth: 10,
  eleventh: 11,
  twelfth: 12,
  thirteenth: 13,
  fourteenth: 14,
  fifteenth: 15,
  sixteenth: 16,
  seventeenth: 17,
  eighteenth: 18,
  nineteenth: 19,
  twentieth: 20,
  thirtieth: 30,
  fortieth: 40,
  fiftieth: 50,
  sixtieth: 60,
  seventieth: 70,
  eightieth: 80,
  ninetieth: 90
}
const ORDINAL_SUFFIXES = new Set(['st', 'nd', 'rd', 'th'])

/** Sounds, not words: cleanup may always remove them. */
export const FILLER_SOUNDS = new Set(['um', 'umm', 'uh', 'uhh', 'uhm', 'erm'])
/** Skipped when reading: filler sounds, including ones too ambiguous to strip in code. */
const SKIPPED = new Set([...FILLER_SOUNDS, 'er', 'ah', 'hmm'])

/**
 * Spoken punctuation, which cleanup writes as a symbol ("claude dot ai" -> "claude.ai",
 * "four dash thirty five" -> "4-35"): part of a number inside one, skipped elsewhere.
 */
const SPOKEN_SYMBOLS = new Set(['dot', 'dash'])
/**
 * Words that are part of a number only between number words, and ordinary words elsewhere: a
 * decimal "point" ("I see your point" elsewhere), "and" after a scale ("one hundred and fifty"),
 * "oh" for zero ("four oh four") and "a" for one before a scale ("a hundred").
 */
const LINKS = new Set([...SPOKEN_SYMBOLS, 'point', 'and', 'oh', 'a'])
const DECIMAL_WORDS = new Set(['point', 'dot'])

/** A number token in a reading: this mark and its digits. */
const NUMBER_MARK = '#'

type Item =
  | { type: 'word'; word: string; beforeNumber?: boolean }
  | { type: 'spoken'; word: string }
  | { type: 'written'; digits: string }
  | { type: 'link'; word: string }

const TOKEN = /\d[\d.,:/]*(?:[-–]\d[\d.,:/]*)*\p{L}*|\p{L}+|[$%]/gu

function tokenize(text: string): Item[] {
  const items: Item[] = []
  for (const token of text.toLowerCase().replace(/['’]/g, '').match(TOKEN) ?? []) {
    if (/^\d/.test(token)) {
      const [, written, letters] = token.match(/^(.*?)(\p{L}*)$/u) ?? ['', token, '']
      items.push({ type: 'written', digits: written.replace(/[,:/\-–]/g, '').replace(/\.+$/, '') })
      if (letters && !ORDINAL_SUFFIXES.has(letters)) items.push({ type: 'word', word: letters })
    } else if (token === '$') {
      items.push({ type: 'word', word: 'dollars', beforeNumber: true })
    } else if (token === '%') {
      items.push({ type: 'word', word: 'percent' })
    } else if (SKIPPED.has(token)) {
      continue
    } else if (
      token in UNITS ||
      token in TEENS ||
      token in TENS ||
      token in SCALES ||
      token in ORDINALS
    ) {
      items.push({ type: 'spoken', word: token })
    } else if (LINKS.has(token)) {
      items.push({ type: 'link', word: token })
    } else {
      items.push({ type: 'word', word: token })
    }
  }
  return items
}

/** `literal` (digits, maybe with one ".") times ten to the `zeros`, without floating point. */
function scaleLiteral(literal: string, zeros: number): string {
  const [whole, fraction = ''] = literal.split('.')
  const padded = fraction.padEnd(zeros, '0')
  const rest = padded.slice(zeros)
  const digits = (whole + padded.slice(0, zeros)).replace(/^0+(?=\d)/, '')
  return rest ? `${digits}.${rest}` : digits
}

type Place = 'unit' | 'teen' | 'tens'

function placeOf(value: number): Place {
  if (value < 10) return 'unit'
  return value < 20 ? 'teen' : 'tens'
}

/** Writes one run of number items as digits (see the file comment). */
function writeNumber(run: Item[]): string {
  let out = ''
  // The number being spoken: `total` holds the part at or above the last thousand-or-larger
  // scale, `current` what has been said since; `open` whether any of it has been said.
  let total = 0
  let current = 0
  let open = false
  let last: Place | 'scale' | undefined
  const flush = (): void => {
    if (open) out += String(total + current)
    total = 0
    current = 0
    open = false
    last = undefined
  }
  /** Multiplies the number written last, if there is one, by the scale. */
  const scaleWritten = (zeros: number): boolean => {
    const literal = out.match(/\d+(?:\.\d+)?$/)?.[0]
    if (!literal) return false
    out = out.slice(0, -literal.length) + scaleLiteral(literal, zeros)
    return true
  }
  for (const item of run) {
    if (item.type === 'written') {
      flush()
      out += item.digits
    } else if (item.type === 'link') {
      // "and" inside a number adds nothing; "dash" separates two.
      if (item.word !== 'and') flush()
      if (DECIMAL_WORDS.has(item.word)) out += '.'
    } else if (item.type === 'spoken' && item.word in SCALES) {
      const zeros = SCALES[item.word]
      // A scale after a written number or a decimal multiplies it: "3 hundred", "1.5 million",
      // "one point five million".
      const afterDecimal = open && total === 0 && /\.\d*$/.test(out)
      if (afterDecimal) flush()
      if ((!open || afterDecimal) && scaleWritten(zeros)) continue
      if (zeros === 2) current = (current || 1) * 100
      else {
        total += (current || 1) * 10 ** zeros
        current = 0
      }
      open = true
      last = 'scale'
    } else if (item.type === 'spoken') {
      const value = UNITS[item.word] ?? TEENS[item.word] ?? TENS[item.word] ?? ORDINALS[item.word]
      const place = placeOf(value)
      // A word that cannot extend the number so far starts the next: "five five" is 55.
      const extendsNumber =
        last === undefined || last === 'scale' || (last === 'tens' && place === 'unit')
      if (!extendsNumber) flush()
      current += value
      open = true
      last = place
      if (item.word in ORDINALS) flush()
    }
  }
  flush()
  return out
}

/**
 * Reads `text` into its words, lowercased, and its numbers, each `#` and its digits, in the order
 * said. Filler sounds and spoken punctuation are left out.
 */
export function readDictation(text: string): string[] {
  const items = tokenize(text)
  const tokens: string[] = []
  let run: Item[] = []
  let afterRun: string[] = []
  const isNumber = (
    item: Item | undefined
  ): item is Extract<Item, { type: 'spoken' | 'written' }> =>
    item?.type === 'spoken' || item?.type === 'written'
  const endRun = (): void => {
    if (run.length > 0) tokens.push(NUMBER_MARK + writeNumber(run))
    run = []
    tokens.push(...afterRun)
    afterRun = []
  }
  items.forEach((item, i) => {
    const next = items[i + 1]
    if (isNumber(item)) {
      run.push(item)
      return
    }
    if (item.type === 'link') {
      const last = run[run.length - 1]
      const nextIsScale = next?.type === 'spoken' && next.word in SCALES
      const joins =
        item.word === 'a'
          ? nextIsScale
          : item.word === 'and'
            ? last?.type === 'spoken' && last.word in SCALES && next?.type === 'spoken'
            : run.length > 0 && isNumber(next)
      if (joins) {
        if (item.word === 'oh') run.push({ type: 'spoken', word: 'zero' })
        else if (item.word === 'a') run.push({ type: 'spoken', word: 'one' })
        else run.push(item)
        return
      }
      endRun()
      if (!SPOKEN_SYMBOLS.has(item.word)) tokens.push(item.word)
      return
    }
    if (item.type === 'word' && item.beforeNumber && isNumber(next)) {
      // "$5" is said "five dollars".
      endRun()
      afterRun.push(item.word)
      return
    }
    endRun()
    tokens.push(item.word)
  })
  endRun()
  return tokens
}

/** Whether a token of a reading is a number. */
export function isNumberToken(token: string): boolean {
  return token.startsWith(NUMBER_MARK)
}
