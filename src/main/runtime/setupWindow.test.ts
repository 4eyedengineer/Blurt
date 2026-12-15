import { describe, expect, it, vi } from 'vitest'

// setupWindow imports electron for the window itself; only the page it renders is under test.
vi.mock('electron', () => ({ BrowserWindow: class {}, shell: {} }))
vi.mock('../log', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

import { SETUP_STEPS } from './firstRunSetup'
import { renderHtml } from './setupWindow'

describe('the setup page', () => {
  const html = renderHtml(SETUP_STEPS)

  it('lists every step, pending', () => {
    for (const step of SETUP_STEPS) {
      expect(html).toContain(`id="step-${step.id}" data-state="pending"`)
    }
  })

  it('offers Try again and Close when setup fails', () => {
    expect(html).toMatch(/<button id="retry"[^>]*>Try again<\/button>/)
    expect(html).toMatch(/<button id="close"[^>]*>Close<\/button>/)
    expect(html).not.toContain('Close this window to quit')
  })

  it('paints a failed step red, and the page can put every step back', () => {
    expect(html).toMatch(/li\[data-state="error"\] \.mark \{[^}]*#ef5350/)
    expect(html).toContain('window.__setStep')
    expect(html).toContain('window.__reset')
    expect(html).toContain('window.__waitForChoice')
  })
})
