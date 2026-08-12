import { describe, expect, it } from 'vitest'
import { bestText, canRevertToCleaned } from './historyEntry'

describe('canRevertToCleaned', () => {
  it('is false when displayText already equals cleanedText - nothing to revert to', () => {
    expect(canRevertToCleaned({ displayText: 'hello world', cleanedText: 'hello world' })).toBe(
      false
    )
  })

  it('is true when displayText differs from cleanedText', () => {
    expect(canRevertToCleaned({ displayText: 'Hello, world.', cleanedText: 'hello world' })).toBe(
      true
    )
  })

  it('is false when cleanedText is empty - reverting would just blank the row', () => {
    expect(canRevertToCleaned({ displayText: 'hello world', cleanedText: '' })).toBe(false)
  })

  it('is true when a transform (e.g. Key Points) rewrote displayText away from cleanedText', () => {
    expect(
      canRevertToCleaned({
        displayText: '- hello\n- world',
        cleanedText: 'hello world'
      })
    ).toBe(true)
  })

  it('is false when both are empty - an entry with no cleaned text yet', () => {
    expect(canRevertToCleaned({ displayText: '', cleanedText: '' })).toBe(false)
  })
})

describe('bestText', () => {
  it('prefers displayText', () => {
    expect(bestText({ displayText: 'shown', cleanedText: 'cleaned', rawTranscript: 'raw' })).toBe(
      'shown'
    )
  })

  it('falls back to cleanedText when nothing was transformed', () => {
    expect(bestText({ displayText: '', cleanedText: 'cleaned', rawTranscript: 'raw' })).toBe(
      'cleaned'
    )
  })

  /**
   * The 19m34s dictation: transcription produced 19041 characters, cleanup
   * failed on its own, and the row rendered blank with a copy button that
   * copied nothing.
   */
  it('shows the raw transcript when cleanup produced nothing', () => {
    expect(bestText({ displayText: '', cleanedText: '', rawTranscript: 'raw' })).toBe('raw')
  })

  it('is empty only when the entry really holds no text', () => {
    expect(bestText({ displayText: '', cleanedText: '', rawTranscript: '' })).toBe('')
  })
})
