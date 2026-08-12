import { describe, expect, it } from 'vitest'
import { MAX_CLEANUP_CHARS, splitForCleanup } from './textChunker'

describe('splitForCleanup', () => {
  it('leaves text that already fits as a single chunk', () => {
    expect(splitForCleanup('Just one sentence.', 100)).toEqual(['Just one sentence.'])
  })

  it('returns nothing for blank text', () => {
    expect(splitForCleanup('   ', 100)).toEqual([])
  })

  it('splits at sentence boundaries, keeping the terminator with its sentence', () => {
    const text = 'First one here. Second one here. Third one here. Fourth one here.'
    const chunks = splitForCleanup(text, 35)
    expect(chunks).toEqual(['First one here. Second one here.', 'Third one here. Fourth one here.'])
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(35)
  })

  it('handles question and exclamation marks as boundaries too', () => {
    const chunks = splitForCleanup('Is this right? It is! Good.', 16)
    expect(chunks).toEqual(['Is this right?', 'It is! Good.'])
  })

  /**
   * The recogniser can return long stretches with no terminator at all, so
   * "split at sentences" has to have somewhere to go when there are none.
   */
  it('falls back to word boundaries for a sentence longer than the limit', () => {
    const text = `${'word '.repeat(40).trim()}.`
    const chunks = splitForCleanup(text, 50)
    expect(chunks.length).toBeGreaterThan(1)
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(50)
    // Cleanup is told to keep the speaker's own words, which it cannot do
    // with half of one, so no chunk may start or end mid-word.
    expect(chunks.join(' ')).toBe(text)
  })

  it('never emits an empty chunk', () => {
    const chunks = splitForCleanup('One. Two. Three. Four. Five. Six.', 10)
    expect(chunks.every((chunk) => chunk.trim().length > 0)).toBe(true)
  })

  /**
   * The size that actually shipped, against the size of the dictation that
   * exposed the limit: 19041 characters, which failed as one request at
   * 4840 tokens against a 4096-token context.
   */
  it('splits the real 19041-character dictation into chunks the model can hold', () => {
    const text = `${'This is a sentence of ordinary dictated length. '.repeat(400)}`.slice(0, 19041)
    const chunks = splitForCleanup(text)
    expect(chunks.length).toBeGreaterThan(1)
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(MAX_CLEANUP_CHARS)
  })

  it('keeps the limit under half the context, so the reply fits alongside the input', () => {
    // 4096-token context, ~4.1 chars/token measured on real dictated English.
    const contextChars = 4096 * 4.1
    expect(MAX_CLEANUP_CHARS * 2).toBeLessThan(contextChars)
  })
})
