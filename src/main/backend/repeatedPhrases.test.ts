import { describe, expect, it } from 'vitest'
import { collapseRepeatedPhrases } from './repeatedPhrases'

describe('collapseRepeatedPhrases', () => {
  /**
   * The real dictation. Cleanup turned it into "fix the existing test
   * issues" - the opposite request.
   */
  it('keeps one whole copy of a repeated two-word phrase', () => {
    expect(
      collapseRepeatedPhrases(
        'Can you fix the pre existing pre existing test issues with the offline sync module?'
      )
    ).toBe('Can you fix the pre existing test issues with the offline sync module?')
  })

  it('collapses a longer repeated run (another real one)', () => {
    expect(
      collapseRepeatedPhrases(
        "I'm looking for the I'm looking for the fastest configuration with the largest context we can support."
      )
    ).toBe("I'm looking for the fastest configuration with the largest context we can support.")
  })

  it('leaves single-word repeats to the model, since English has legitimate ones', () => {
    expect(collapseRepeatedPhrases('I know that that is true')).toBe('I know that that is true')
    expect(collapseRepeatedPhrases('We are still still hosting')).toBe('We are still still hosting')
    expect(collapseRepeatedPhrases('a small yet yet yet powerful model')).toBe(
      'a small yet yet yet powerful model'
    )
  })

  it('ignores case and punctuation when matching, and keeps the first copy', () => {
    expect(collapseRepeatedPhrases('the Pre existing, pre existing tests')).toBe(
      'the Pre existing, tests'
    )
  })

  it('collapses a phrase said three times down to one', () => {
    expect(collapseRepeatedPhrases('we need to we need to we need to check')).toBe(
      'we need to check'
    )
  })

  it('does not touch a phrase that merely recurs later in the text', () => {
    expect(collapseRepeatedPhrases('open the file, then close the file')).toBe(
      'open the file, then close the file'
    )
  })

  it('does not see a repeat inside "step by step"', () => {
    expect(collapseRepeatedPhrases('do it step by step')).toBe('do it step by step')
  })

  /** Accepted: the nearest legitimate English construction loses one repeat. */
  it('trims "again and again and again" by one, which is the documented trade', () => {
    expect(collapseRepeatedPhrases('it happened again and again and again')).toBe(
      'it happened again and again'
    )
  })

  it('preserves original whitespace and returns short or empty input unchanged', () => {
    expect(collapseRepeatedPhrases('one\ntwo  three')).toBe('one\ntwo  three')
    expect(collapseRepeatedPhrases('')).toBe('')
    expect(collapseRepeatedPhrases('word')).toBe('word')
  })
})
