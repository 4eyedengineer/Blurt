import { EventEmitter } from 'events'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { openExternal } = vi.hoisted(() => ({ openExternal: vi.fn() }))

vi.mock('electron', () => ({ shell: { openExternal } }))
vi.mock('./log', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

import { log } from './log'
import { isExternalHttps, isSamePage, lockWebContents } from './windowGuards'

describe('isExternalHttps', () => {
  it('allows https only', () => {
    expect(isExternalHttps('https://github.com/garrett/blurt')).toBe(true)
    for (const url of [
      'http://example.com',
      'file:///C:/Windows/System32/calc.exe',
      'ms-msdt:/id PCWDiagnostic',
      'javascript:alert(1)',
      'data:text/html,hi',
      'not a url',
      ''
    ]) {
      expect(isExternalHttps(url)).toBe(false)
    }
  })
})

describe('isSamePage', () => {
  it('treats the dev server as one origin, whatever path or fragment', () => {
    expect(isSamePage('http://localhost:5173/', 'http://localhost:5173/#overlay')).toBe(true)
    expect(isSamePage('http://localhost:5173/index.html?x=1', 'http://localhost:5173/')).toBe(true)
    expect(isSamePage('http://localhost:5174/', 'http://localhost:5173/')).toBe(false)
    expect(isSamePage('https://localhost:5173/', 'http://localhost:5173/')).toBe(false)
    expect(isSamePage('https://evil.example/', 'http://localhost:5173/')).toBe(false)
  })

  it('treats a packaged page as that exact file, ignoring only the fragment', () => {
    const page = 'file:///C:/Program%20Files/Blurt/resources/app.asar/out/renderer/index.html'
    expect(isSamePage(page, `${page}#overlay`)).toBe(true)
    expect(isSamePage(`${page}#overlay`, page)).toBe(true)
    expect(isSamePage('file:///C:/Users/me/Downloads/other.html', page)).toBe(false)
    expect(isSamePage('https://example.com/', page)).toBe(false)
  })

  it('treats a data: page as itself only', () => {
    const page = 'data:text/html;charset=utf-8,%3Ch1%3Ehi%3C%2Fh1%3E'
    expect(isSamePage(page, page)).toBe(true)
    expect(isSamePage('data:text/html;charset=utf-8,%3Cscript%3E', page)).toBe(false)
  })

  it('refuses anything that is not a URL', () => {
    expect(isSamePage('nonsense', 'http://localhost:5173/')).toBe(false)
    expect(isSamePage('http://localhost:5173/', '')).toBe(false)
  })
})

describe('lockWebContents', () => {
  type OpenHandler = (details: { url: string }) => { action: string }

  /** Just the surface lockWebContents touches. */
  function fakeContents(currentUrl: string): {
    contents: Parameters<typeof lockWebContents>[0]
    open: (url: string) => { action: string }
    navigate: (url: string) => { defaultPrevented: boolean }
  } {
    const emitter = new EventEmitter()
    let handler: OpenHandler | undefined
    const contents = Object.assign(emitter, {
      getURL: () => currentUrl,
      setWindowOpenHandler: (fn: OpenHandler) => {
        handler = fn
      }
    }) as unknown as Parameters<typeof lockWebContents>[0]
    return {
      contents,
      open: (url) => handler!({ url }),
      navigate: (url) => {
        const event = {
          url,
          defaultPrevented: false,
          preventDefault: () => (event.defaultPrevented = true)
        }
        emitter.emit('will-navigate', event)
        return event
      }
    }
  }

  beforeEach(() => {
    openExternal.mockReset().mockResolvedValue(undefined)
    vi.mocked(log.warn).mockClear()
    vi.mocked(log.error).mockClear()
  })

  it('opens https links in the browser and always denies the window', () => {
    const { contents, open } = fakeContents('file:///app/index.html')
    lockWebContents(contents, 'main', true)

    expect(open('https://github.com/x')).toEqual({ action: 'deny' })
    expect(openExternal).toHaveBeenCalledExactlyOnceWith('https://github.com/x')
  })

  it('logs and denies every other scheme without opening it', () => {
    const { contents, open } = fakeContents('file:///app/index.html')
    lockWebContents(contents, 'main', true)

    for (const url of ['http://example.com', 'file:///C:/x.exe', 'ms-msdt:/id x', 'javascript:1']) {
      expect(open(url)).toEqual({ action: 'deny' })
    }
    expect(openExternal).not.toHaveBeenCalled()
    expect(log.warn).toHaveBeenCalledTimes(4)
  })

  it('opens nothing at all from a window that has no links to follow', () => {
    const { contents, open } = fakeContents('file:///app/index.html')
    lockWebContents(contents, 'overlay', false)

    expect(open('https://github.com/x')).toEqual({ action: 'deny' })
    expect(openExternal).not.toHaveBeenCalled()
  })

  it('logs a browser that fails to launch rather than dropping it', async () => {
    openExternal.mockRejectedValue(new Error('no handler'))
    const { contents, open } = fakeContents('file:///app/index.html')
    lockWebContents(contents, 'main', true)

    open('https://github.com/x')
    await Promise.resolve()
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('no handler'))
  })

  it('blocks navigation away from the page and allows a reload of it', () => {
    const { contents, navigate } = fakeContents('http://localhost:5173/#overlay')
    lockWebContents(contents, 'overlay', false)

    expect(navigate('https://evil.example/').defaultPrevented).toBe(true)
    expect(navigate('file:///C:/x.html').defaultPrevented).toBe(true)
    expect(navigate('http://localhost:5173/').defaultPrevented).toBe(false)
  })
})
