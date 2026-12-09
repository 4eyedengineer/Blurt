import { describe, expect, it } from 'vitest'
import { errorMessage } from './errorMessage'

describe('errorMessage', () => {
  it('strips the prefix Electron puts on a rejected invoke', () => {
    const err = new Error(
      "Error invoking remote method 'backend:endSession': Error: The recogniser timed out"
    )
    expect(errorMessage(err)).toBe('The recogniser timed out')
  })

  it('strips a typed error name too', () => {
    const err = new Error("Error invoking remote method 'settings:update': TypeError: bad port")
    expect(errorMessage(err)).toBe('bad port')
  })

  it('leaves an ordinary message alone', () => {
    expect(errorMessage(new Error('Permission denied'))).toBe('Permission denied')
  })

  it('handles a thrown non-Error', () => {
    expect(errorMessage('plain string')).toBe('plain string')
  })
})
