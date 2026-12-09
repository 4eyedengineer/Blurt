import { Menu, Notification, Tray, nativeImage } from 'electron'
import { log } from './log'

/**
 * Tray icon size at 1x: 16 on Windows (and as before elsewhere), 22 on macOS to match
 * the menu bar. The 512px mark is resized explicitly in createTray(), not left to the platform.
 */
export function trayIconSizeFor(platform: NodeJS.Platform): number {
  return platform === 'darwin' ? 22 : 16
}

/** Darwin only: marks the icon as a macOS template image (see createTray). */
export function shouldUseTemplateImage(platform: NodeJS.Platform): boolean {
  return platform === 'darwin'
}

/** Everywhere except macOS, where a Tray with a context menu shows it on any click, so `click` can't mean "open". */
export function shouldRegisterClickHandler(platform: NodeJS.Platform): boolean {
  return platform !== 'darwin'
}

export interface TrayHandlers {
  /** Open/focus the main window - the tray's primary action (menu item and click). */
  onOpen: () => void
  /** Really quit, as opposed to closing the window (which by default only hides it). */
  onQuit: () => void
}

/**
 * Whether closing the main window should hide it to the tray. Pure for tests. `isQuitting`
 * is load-bearing: once a real quit is under way, hiding would cancel it and strand the process.
 */
export function shouldHideOnClose(options: {
  runInBackground: boolean
  isQuitting: boolean
}): boolean {
  return options.runInBackground && !options.isQuitting
}

/**
 * Creates the tray icon and menu, unconditionally: Blurt holds global hooks even with no
 * window, so the tray is the honest indicator and a way to quit. Returns null (never throws)
 * if the platform refuses a tray.
 */
export function createTray(iconPath: string, handlers: TrayHandlers): Tray | null {
  try {
    const platform = process.platform
    const size = trayIconSizeFor(platform)
    const image = nativeImage.createFromPath(iconPath).resize({ width: size, height: size })
    if (image.isEmpty()) {
      // A failed image load resizes to an empty image that Tray accepts as an invisible icon; log it.
      log.warn(`tray: resized icon is empty, source may have failed to load (${iconPath})`)
    }
    if (shouldUseTemplateImage(platform)) {
      // Template image: macOS recolours the alpha silhouette for light/dark bars and highlighting.
      // Cost: the colour mark renders as a solid silhouette; unverified on real hardware.
      image.setTemplateImage(true)
    }
    const tray = new Tray(image)

    tray.setToolTip('Blurt')
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: 'Open Blurt', click: handlers.onOpen },
        { type: 'separator' },
        { label: 'Quit Blurt', click: handlers.onQuit }
      ])
    )
    if (shouldRegisterClickHandler(platform)) {
      // Windows convention: left-click opens the app, right-click shows the menu.
      tray.on('click', handlers.onOpen)
    }

    log.info('tray: created')
    return tray
  } catch (err) {
    log.warn(
      `tray: could not create tray icon: ${err instanceof Error ? err.message : String(err)}`
    )
    return null
  }
}

/**
 * One-time "still running" notification on the first close-to-tray. Best-effort: the OS can
 * suppress it, so callers never handle failure. The macOS path is unverified (unsigned dev
 * builds may show nothing); the log lines distinguish "ran" from "OS ate it".
 */
export function showTrayHint(tray: Tray | null): void {
  if (!tray) return
  const title = 'Blurt is still running'
  const body = 'Push to talk still works. Quit from the tray icon when you want it gone.'
  try {
    if (process.platform === 'win32') {
      tray.displayBalloon({ title, content: body })
      return
    }
    if (process.platform === 'darwin') {
      if (!Notification.isSupported()) {
        log.warn('tray: hint skipped, Notification.isSupported() returned false')
        return
      }
      const notification = new Notification({ title, body })
      // Since Electron 42 an unsigned app is refused via this event, not a throw, so listen for it.
      notification.on('failed', (_event, error) => {
        log.warn(`tray: hint notification failed (darwin): ${error}`)
      })
      notification.show()
      log.info(
        'tray: hint shown via Notification (darwin) - not yet confirmed visible on a real Mac'
      )
      return
    }
    // No hint on other platforms (e.g. Linux); the tray menu is still the way to quit.
  } catch (err) {
    log.warn(`tray: could not show hint: ${err instanceof Error ? err.message : String(err)}`)
  }
}
