import { shell, type WebContents } from 'electron'
import { log } from './log'

/** Enough of a URL to recognise in main.log; a `data:` URL can be megabytes. */
function forLog(url: string): string {
  return url.length > 200 ? `${url.slice(0, 200)}...` : url
}

/** Only https may be handed to the OS: `shell.openExternal` will launch whatever handler a scheme has (file:, ms-msdt:, ...). */
export function isExternalHttps(url: string): boolean {
  try {
    return new URL(url).protocol === 'https:'
  } catch {
    return false
  }
}

/**
 * Whether `target` is the page `current` already is. http(s) compares by
 * origin (the dev server serves the app, and a reload may land on another
 * path); `file:` and `data:` pages compare as exact documents. The fragment
 * never counts - `#overlay` is how one page tells its two windows apart.
 */
export function isSamePage(target: string, current: string): boolean {
  let to: URL
  let from: URL
  try {
    to = new URL(target)
    from = new URL(current)
  } catch {
    return false
  }
  if (to.protocol !== from.protocol) return false
  if (to.protocol === 'http:' || to.protocol === 'https:') return to.host === from.host
  to.hash = ''
  from.hash = ''
  return to.href === from.href
}

/**
 * Pins a window to the page it was created with. The renderer never needs to
 * go anywhere else or open anything, and a page that can navigate or open
 * windows keeps its preload bridge (`window.api`) wherever it lands.
 *
 * `allowExternalLinks` lets a window's `target=_blank` / `window.open` links
 * open in the user's browser, https only; every other window opens nothing.
 */
export function lockWebContents(
  contents: WebContents,
  label: string,
  allowExternalLinks: boolean
): void {
  contents.setWindowOpenHandler(({ url }) => {
    if (allowExternalLinks && isExternalHttps(url)) {
      shell.openExternal(url).catch((err) => {
        log.error(
          `window(${label}): could not open ${forLog(url)}: ` +
            `${err instanceof Error ? err.message : String(err)}`
        )
      })
    } else {
      log.warn(`window(${label}): blocked window open of ${forLog(url)}`)
    }
    return { action: 'deny' }
  })

  contents.on('will-navigate', (event) => {
    if (isSamePage(event.url, contents.getURL())) return
    event.preventDefault()
    log.warn(`window(${label}): blocked navigation to ${forLog(event.url)}`)
  })
}
