import { BrowserWindow, screen } from 'electron'
import { join } from 'path'
import { is } from '@electron-toolkit/utils'
import { lockWebContents } from './windowGuards'

const OVERLAY_WIDTH = 600
// Fits the 3-line transcript area plus the level-bar/status row and padding (see OverlayApp.css).
const OVERLAY_HEIGHT = 136
const BOTTOM_MARGIN = 48

/**
 * Creates the always-on-top push-to-talk pill. It must stay unfocusable and be
 * shown via `showInactive()` so the target app keeps focus for the later paste.
 */
export function createOverlayWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: OVERLAY_WIDTH,
    height: OVERLAY_HEIGHT,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    skipTaskbar: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    focusable: false,
    alwaysOnTop: true,
    webPreferences: {
      // The preload requires nothing but 'electron', so it runs sandboxed.
      preload: join(__dirname, '../preload/index.js'),
      sandbox: true
    }
  })
  lockWebContents(window.webContents, 'overlay', false)

  // 'screen-saver' is the highest level, keeping the pill above other always-on-top windows.
  window.setAlwaysOnTop(true, 'screen-saver')
  window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  positionOverlayWindow(window)

  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    window.loadURL(`${process.env['ELECTRON_RENDERER_URL']}#overlay`)
  } else {
    window.loadFile(join(__dirname, '../renderer/index.html'), { hash: 'overlay' })
  }

  return window
}

/** Bottom-center of the primary display's work area (i.e. excluding the taskbar). */
function positionOverlayWindow(window: BrowserWindow): void {
  const { x, y, width, height } = screen.getPrimaryDisplay().workArea
  window.setBounds({
    x: Math.round(x + (width - OVERLAY_WIDTH) / 2),
    y: Math.round(y + height - OVERLAY_HEIGHT - BOTTOM_MARGIN),
    width: OVERLAY_WIDTH,
    height: OVERLAY_HEIGHT
  })
}

/** Re-positions (in case the display config changed) and shows without stealing focus. */
export function showOverlayWindow(window: BrowserWindow): void {
  positionOverlayWindow(window)
  window.showInactive()
}
