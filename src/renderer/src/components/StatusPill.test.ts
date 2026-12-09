import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { BackendStatus } from '@shared/backend'
import { StatusPill } from './StatusPill'

function label(status: BackendStatus): string {
  const markup = renderToStaticMarkup(createElement(StatusPill, { status }))
  return /status-pill__label">([^<]*)</.exec(markup)?.[1] ?? ''
}

describe('StatusPill', () => {
  it('shows startup progress, such as the speech-model download, on the pill itself', () => {
    expect(label({ state: 'starting', message: 'Getting speech model… 42%' })).toBe(
      'Getting speech model… 42%'
    )
  })

  it('says Starting… when there is no progress to show', () => {
    expect(label({ state: 'starting' })).toBe('Starting…')
  })

  it('keeps an error to one word, with the reason shown on the Dictate screen', () => {
    expect(label({ state: 'error', message: 'The engine runtime is missing.' })).toBe('Error')
  })
})
