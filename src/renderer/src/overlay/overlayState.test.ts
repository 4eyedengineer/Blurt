import { describe, expect, it } from 'vitest'
import { initialOverlayState, overlayReducer, pasteBadge, type OverlayState } from './overlayState'

describe('overlayReducer', () => {
  it('starts idle', () => {
    expect(initialOverlayState.phase).toBe('idle')
  })

  it('start always resets to a fresh recording state', () => {
    const dirty: OverlayState = {
      phase: 'done',
      live: true,
      liveText: 'stale',
      finalText: 'stale final',
      diffTokens: [{ op: 'equal', before: 'stale', after: 'stale' }],
      copied: true,
      pasted: true,
      pasteMessage: 'stale message',
      cleanupFailed: true,
      incomplete: true,
      errorMessage: null
    }
    const next = overlayReducer(dirty, { type: 'start' })
    expect(next).toEqual({ ...initialOverlayState, phase: 'recording' })
  })

  it('starts a hold not live, and goes live once while recording', () => {
    const recording = overlayReducer(initialOverlayState, { type: 'start' })
    expect(recording.live).toBe(false)
    const live = overlayReducer(recording, { type: 'live' })
    expect(live).toEqual({ ...recording, live: true })
    expect(overlayReducer(live, { type: 'live' })).toBe(live)
    expect(overlayReducer(overlayReducer(live, { type: 'stop' }), { type: 'start' }).live).toBe(
      false
    )
  })

  it('ignores live outside the recording phase', () => {
    expect(overlayReducer(initialOverlayState, { type: 'live' })).toBe(initialOverlayState)
  })

  it('applies partial transcripts while recording', () => {
    const recording = overlayReducer(initialOverlayState, { type: 'start' })
    const next = overlayReducer(recording, { type: 'partial', text: 'hello wor' })
    expect(next.phase).toBe('recording')
    expect(next.liveText).toBe('hello wor')
  })

  it('ignores partial transcripts outside the recording phase', () => {
    const next = overlayReducer(initialOverlayState, { type: 'partial', text: 'ignored' })
    expect(next).toBe(initialOverlayState)
  })

  it('moves recording -> cleaning on stop', () => {
    const recording = overlayReducer(initialOverlayState, { type: 'start' })
    const next = overlayReducer(recording, { type: 'stop' })
    expect(next.phase).toBe('cleaning')
  })

  it('ignores stop outside the recording phase', () => {
    const next = overlayReducer(initialOverlayState, { type: 'stop' })
    expect(next).toBe(initialOverlayState)
  })

  it('moves cleaning -> revealing on cleaned, storing the final text and a word diff', () => {
    let state = overlayReducer(initialOverlayState, { type: 'start' })
    state = overlayReducer(state, { type: 'stop' })
    state = overlayReducer(state, { type: 'cleaned', raw: 'um hello world', text: 'Hello world.' })
    expect(state.phase).toBe('revealing')
    expect(state.finalText).toBe('Hello world.')
    expect(state.diffTokens.length).toBeGreaterThan(0)
    expect(state.diffTokens.some((t) => t.op === 'delete' && t.before === 'um')).toBe(true)
  })

  it('ignores cleaned outside the cleaning phase', () => {
    const next = overlayReducer(initialOverlayState, {
      type: 'cleaned',
      raw: 'nope',
      text: 'nope'
    })
    expect(next).toBe(initialOverlayState)
  })

  it('moves revealing -> done on settle', () => {
    let state = overlayReducer(initialOverlayState, { type: 'start' })
    state = overlayReducer(state, { type: 'stop' })
    state = overlayReducer(state, { type: 'cleaned', raw: 'hello', text: 'Hello.' })
    const next = overlayReducer(state, { type: 'settle' })
    expect(next.phase).toBe('done')
    expect(next.finalText).toBe('Hello.')
  })

  it('ignores settle outside the revealing phase', () => {
    const next = overlayReducer(initialOverlayState, { type: 'settle' })
    expect(next).toBe(initialOverlayState)
  })

  it('applies paste-status during revealing or done, ignores it otherwise', () => {
    let state = overlayReducer(initialOverlayState, { type: 'start' })
    state = overlayReducer(state, { type: 'stop' })
    state = overlayReducer(state, { type: 'cleaned', raw: 'text', text: 'Text.' })
    expect(state.phase).toBe('revealing')

    const duringReveal = overlayReducer(state, {
      type: 'paste-status',
      copied: true,
      pasted: true,
      message: 'Copied and pasted.'
    })
    expect(duringReveal.copied).toBe(true)
    expect(duringReveal.pasted).toBe(true)
    expect(duringReveal.pasteMessage).toBe('Copied and pasted.')

    const settled = overlayReducer(duringReveal, { type: 'settle' })
    const afterSettle = overlayReducer(settled, {
      type: 'paste-status',
      copied: true,
      pasted: false,
      message: 'Copied only.'
    })
    expect(afterSettle.pasteMessage).toBe('Copied only.')

    const ignored = overlayReducer(initialOverlayState, {
      type: 'paste-status',
      copied: true,
      pasted: true,
      message: 'should be ignored'
    })
    expect(ignored).toBe(initialOverlayState)
  })

  it('failed moves an active phase -> error with the failure message, ignored when idle', () => {
    const recording = overlayReducer(initialOverlayState, { type: 'start' })
    const next = overlayReducer(recording, {
      type: 'failed',
      message: 'Microphone capture failed: denied'
    })
    expect(next.phase).toBe('error')
    expect(next.errorMessage).toBe('Microphone capture failed: denied')

    const ignored = overlayReducer(initialOverlayState, {
      type: 'failed',
      message: 'should be ignored'
    })
    expect(ignored).toBe(initialOverlayState)
  })

  it('cancel resets to idle from any non-idle phase', () => {
    const recording = overlayReducer(initialOverlayState, { type: 'start' })
    const next = overlayReducer(recording, { type: 'cancel' })
    expect(next).toEqual(initialOverlayState)
  })

  it('cancel on an already-idle state returns the same reference (no-op)', () => {
    const next = overlayReducer(initialOverlayState, { type: 'cancel' })
    expect(next).toBe(initialOverlayState)
  })

  it('reset resets to idle from any non-idle phase, and no-ops when already idle', () => {
    let state = overlayReducer(initialOverlayState, { type: 'start' })
    state = overlayReducer(state, { type: 'stop' })
    state = overlayReducer(state, { type: 'cleaned', raw: 'text', text: 'Text.' })
    const next = overlayReducer(state, { type: 'reset' })
    expect(next).toEqual(initialOverlayState)

    const noop = overlayReducer(initialOverlayState, { type: 'reset' })
    expect(noop).toBe(initialOverlayState)
  })
})

/**
 * A hold that captured no speech is a non-event, not an outcome: the pill
 * goes straight back to idle with nothing shown, exactly as if the hold had
 * never happened. There is deliberately no phase (and no message) for it -
 * telling someone "no speech detected" is narrating their own silence back
 * at them.
 */
describe('overlayReducer - a hold that captured no speech', () => {
  it('resets to a completely clean state, keeping no trace of the discarded live text', () => {
    let state = overlayReducer(initialOverlayState, { type: 'start' })
    state = overlayReducer(state, { type: 'partial', text: 'partial that turned out to be noise' })
    state = overlayReducer(state, { type: 'stop' })

    const next = overlayReducer(state, { type: 'reset' })

    expect(next).toEqual(initialOverlayState)
    expect(next.phase).toBe('idle')
    expect(next.errorMessage).toBeNull()
    // The provisional guess the final pass overruled must not survive.
    expect(next.liveText).toBe('')
    expect(next.finalText).toBe('')
  })
})

/**
 * A paste outcome belongs to a result, and a result can arrive after the next
 * hold has started (see OverlayController.handleResult). The pill is showing
 * that newer hold by then, so the outcome must not land on it.
 */
describe('overlayReducer - paste-status during a newer hold', () => {
  const status = {
    type: 'paste-status',
    copied: true,
    pasted: true,
    message: 'Copied and pasted.'
  } as const

  it('is ignored while recording', () => {
    const recording = overlayReducer(initialOverlayState, { type: 'start' })
    expect(overlayReducer(recording, status)).toBe(recording)
  })

  it('is ignored while cleaning', () => {
    let state = overlayReducer(initialOverlayState, { type: 'start' })
    state = overlayReducer(state, { type: 'stop' })
    expect(overlayReducer(state, status)).toBe(state)
  })

  it('is ignored on an error pill', () => {
    let state = overlayReducer(initialOverlayState, { type: 'start' })
    state = overlayReducer(state, { type: 'failed', message: 'boom' })
    expect(overlayReducer(state, status)).toBe(state)
  })
})

/**
 * Cleanup failed after transcription succeeded: the raw words are pasted, and
 * the pill must say so rather than present them as a cleaned result.
 */
describe('overlayReducer - cleanup failed', () => {
  it('goes straight from cleaning to done showing the raw transcript', () => {
    let state = overlayReducer(initialOverlayState, { type: 'start' })
    state = overlayReducer(state, { type: 'stop' })
    state = overlayReducer(state, { type: 'cleanup-failed', raw: 'um hello world' })
    expect(state.phase).toBe('done')
    expect(state.finalText).toBe('um hello world')
    expect(state.cleanupFailed).toBe(true)
    expect(state.diffTokens).toEqual([])
  })

  it('still takes the paste outcome once done', () => {
    let state = overlayReducer(initialOverlayState, { type: 'start' })
    state = overlayReducer(state, { type: 'stop' })
    state = overlayReducer(state, { type: 'cleanup-failed', raw: 'hello' })
    state = overlayReducer(state, {
      type: 'paste-status',
      copied: true,
      pasted: true,
      message: 'Copied and pasted.'
    })
    expect(pasteBadge(state)).toEqual({ text: 'Pasted without cleanup', isError: false })
  })

  it('is ignored outside the cleaning phase', () => {
    const recording = overlayReducer(initialOverlayState, { type: 'start' })
    expect(overlayReducer(recording, { type: 'cleanup-failed', raw: 'x' })).toBe(recording)
    expect(overlayReducer(initialOverlayState, { type: 'cleanup-failed', raw: 'x' })).toBe(
      initialOverlayState
    )
  })

  it('a new hold starts without it', () => {
    let state = overlayReducer(initialOverlayState, { type: 'start' })
    state = overlayReducer(state, { type: 'stop' })
    state = overlayReducer(state, { type: 'cleanup-failed', raw: 'x' })
    expect(overlayReducer(state, { type: 'start' }).cleanupFailed).toBe(false)
  })
})

describe('pasteBadge', () => {
  const base = {
    copied: false,
    pasted: false,
    pasteMessage: null,
    cleanupFailed: false,
    incomplete: false
  }

  it('says Pasted when pasted', () => {
    expect(pasteBadge({ ...base, copied: true, pasted: true })).toEqual({
      text: 'Pasted ✓',
      isError: false
    })
  })

  it('shows the copy-only message when auto-paste is off', () => {
    expect(pasteBadge({ ...base, copied: true, pasteMessage: 'Copied to clipboard.' })).toEqual({
      text: 'Copied to clipboard.',
      isError: false
    })
  })

  it('falls back to Copied when there is no message', () => {
    expect(pasteBadge({ ...base, copied: true })).toEqual({ text: 'Copied ✓', isError: false })
  })

  it('is blank until a paste outcome arrives', () => {
    expect(pasteBadge(base)).toEqual({ text: '', isError: false })
  })

  it('flags a failed paste as an error, with or without a skipped cleanup', () => {
    const failed = { ...base, copied: true, pasteMessage: 'Paste failed: no focus' }
    expect(pasteBadge(failed)).toEqual({ text: 'Paste failed: no focus', isError: true })
    expect(pasteBadge({ ...failed, cleanupFailed: true })).toEqual({
      text: 'Paste failed: no focus',
      isError: true
    })
  })

  it('names the skipped cleanup instead of claiming a cleaned paste or copy', () => {
    expect(pasteBadge({ ...base, copied: true, pasted: true, cleanupFailed: true }).text).toBe(
      'Pasted without cleanup'
    )
    expect(
      pasteBadge({ ...base, copied: true, pasteMessage: 'Copied.', cleanupFailed: true }).text
    ).toBe('Copied without cleanup')
  })
})

/**
 * The final pass failed and the words that are pasted are what it, or the live
 * ticks, had got through - see LitertBackend.endSession. The pill must not say
 * "Pasted ✓" over part of what was said.
 */
describe('overlayReducer - incomplete result', () => {
  function toCleaning(): OverlayState {
    return overlayReducer(overlayReducer(initialOverlayState, { type: 'start' }), {
      type: 'stop'
    })
  }

  it('is carried by a cleaned result', () => {
    const state = overlayReducer(toCleaning(), {
      type: 'cleaned',
      raw: 'um hello',
      text: 'Hello.',
      incomplete: true
    })
    expect(state.incomplete).toBe(true)
    expect(state.cleanupFailed).toBe(false)
  })

  it('is carried by a result whose cleanup failed too', () => {
    const state = overlayReducer(toCleaning(), {
      type: 'cleanup-failed',
      raw: 'hello',
      incomplete: true
    })
    expect(state.incomplete).toBe(true)
    expect(state.cleanupFailed).toBe(true)
  })

  it('is false unless the result says so', () => {
    expect(
      overlayReducer(toCleaning(), { type: 'cleaned', raw: 'hello', text: 'Hello.' }).incomplete
    ).toBe(false)
    expect(overlayReducer(toCleaning(), { type: 'cleanup-failed', raw: 'hello' }).incomplete).toBe(
      false
    )
  })

  it('does not survive into the next hold', () => {
    let state = overlayReducer(toCleaning(), {
      type: 'cleaned',
      raw: 'hello',
      text: 'Hello.',
      incomplete: true
    })
    state = overlayReducer(state, { type: 'settle' })
    expect(overlayReducer(state, { type: 'start' }).incomplete).toBe(false)
  })

  it('shows on the badge once the paste outcome arrives', () => {
    let state = overlayReducer(toCleaning(), {
      type: 'cleaned',
      raw: 'hello',
      text: 'Hello.',
      incomplete: true
    })
    state = overlayReducer(state, {
      type: 'paste-status',
      copied: true,
      pasted: true,
      message: 'Copied and pasted.'
    })
    expect(pasteBadge(state)).toEqual({ text: 'Pasted (incomplete)', isError: false })
  })
})

describe('pasteBadge - incomplete', () => {
  const base = {
    copied: false,
    pasted: false,
    pasteMessage: null,
    cleanupFailed: false,
    incomplete: true
  }

  it('says Pasted (incomplete), without the tick', () => {
    expect(pasteBadge({ ...base, copied: true, pasted: true })).toEqual({
      text: 'Pasted (incomplete)',
      isError: false
    })
  })

  it('says so beside a skipped cleanup too', () => {
    expect(pasteBadge({ ...base, copied: true, pasted: true, cleanupFailed: true }).text).toBe(
      'Pasted without cleanup (incomplete)'
    )
    expect(pasteBadge({ ...base, copied: true, cleanupFailed: true }).text).toBe(
      'Copied without cleanup (incomplete)'
    )
  })

  it('says so on a copy, with or without the platform message', () => {
    expect(pasteBadge({ ...base, copied: true }).text).toBe('Copied (incomplete)')
    expect(
      pasteBadge({ ...base, copied: true, pasteMessage: 'Copied. Press Ctrl+V to paste.' }).text
    ).toBe('Copied. Press Ctrl+V to paste. (incomplete)')
  })

  it('keeps a failed paste an error, and still says so', () => {
    expect(pasteBadge({ ...base, copied: true, pasteMessage: 'Paste failed: no focus' })).toEqual({
      text: 'Paste failed: no focus (incomplete)',
      isError: true
    })
  })

  it('stays blank until there is an outcome to qualify', () => {
    expect(pasteBadge(base)).toEqual({ text: '', isError: false })
  })
})
