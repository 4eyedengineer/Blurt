import { readFileSync } from 'fs'
import { join } from 'path'
import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { BackendStatus } from '@shared/backend'
import { StatusPill } from './StatusPill'

function markupOf(status: BackendStatus): string {
  return renderToStaticMarkup(createElement(StatusPill, { status }))
}

/** What the pill reads as: its label's text, tags dropped. */
function label(status: BackendStatus): string {
  const inner = /status-pill__label">(.*?)<\/span><\/div>/.exec(markupOf(status))?.[1] ?? ''
  return inner.replace(/<[^>]*>/g, '')
}

describe('StatusPill', () => {
  it('shows startup progress, such as the speech-model download, on the pill itself', () => {
    expect(label({ state: 'starting', message: 'Speech model… 42%' })).toBe('Speech model… 42%')
  })

  // The label is ~150px wide in the sidebar and ellipsizes. The percentage was what got cut
  // ("Getting language model… …"), and it is the part that says the download is moving.
  describe('the download percentage', () => {
    it('sits in a span of its own, apart from the text that may be clipped', () => {
      const markup = markupOf({ state: 'starting', message: 'Language model… 100%' })

      expect(markup).toContain('<span class="status-pill__text">Language model…</span>')
      expect(markup).toContain('<span class="status-pill__percent">100%</span>')
    })

    it('does not shrink, and the text beside it does', () => {
      const css = readFileSync(join(__dirname, 'StatusPill.css'), 'utf8')
      const rule = (selector: string): string =>
        new RegExp(`${selector.replace('.', '\\.')}\\s*{([^}]*)}`).exec(css)?.[1] ?? ''

      expect(rule('.status-pill__percent')).toMatch(/flex:\s*none/)
      expect(rule('.status-pill__text')).toMatch(/text-overflow:\s*ellipsis/)
      expect(rule('.status-pill__text')).toMatch(/min-width:\s*0/)
      expect(rule('.status-pill__label')).toMatch(/display:\s*flex/)
    })

    it('keeps a space between the text and the percentage, for copy and screen readers', () => {
      expect(label({ state: 'starting', message: 'Speech model… 7%' })).toBe('Speech model… 7%')
    })

    it.each(['Starting…', 'Speech model…', 'Ready'])('is absent when there is none: %s', (text) => {
      const status: BackendStatus =
        text === 'Ready' ? { state: 'ready' } : { state: 'starting', message: text }
      expect(markupOf(status)).not.toContain('status-pill__percent')
    })
  })

  it('says Starting… when there is no progress to show', () => {
    expect(label({ state: 'starting' })).toBe('Starting…')
  })

  it('keeps an error to one word, with the reason shown on the Dictate screen', () => {
    expect(label({ state: 'error', message: 'The engine runtime is missing.' })).toBe('Error')
  })
})
