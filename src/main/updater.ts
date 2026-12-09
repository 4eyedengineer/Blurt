import { EventEmitter } from 'events'
import { autoUpdater } from 'electron-updater'
import { describeUpdateSupport, type UpdateStatus } from '../shared/updater'
import { log } from './log'

/** Re-check interval after the startup check: Blurt runs for weeks in the tray, so startup-only checks would go stale. */
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000

export interface UpdateControllerDeps {
  platform: NodeJS.Platform
  /** `app.isPackaged`. */
  isPackaged: boolean
}

/**
 * Owns self-update: checks GitHub Releases, downloads in the background, emits 'status'.
 * Updates install on quit (`autoInstallOnAppQuit`); nothing restarts the app unprompted,
 * since Blurt may be mid-dictation, so only the user triggers `restartToInstall`. The sidecar
 * needs no handling: its parent watchdog exits it when the installer quits this process.
 */
export class UpdateController extends EventEmitter {
  private status: UpdateStatus
  private checkTimer: ReturnType<typeof setInterval> | null = null
  /** Kept across events so a 'download-progress' tick can name the version it is fetching. */
  private pendingVersion: string | undefined

  constructor(deps: UpdateControllerDeps) {
    super()
    const support = describeUpdateSupport(deps)
    if (!support.supported) {
      this.status = { state: 'unsupported', detail: support.reason }
      log.info(`updater: self-update unavailable - ${support.reason}`)
      return
    }
    // 'checking', not 'idle': idle reads as "up to date", a claim before anything was checked.
    this.status = { state: 'checking' }
    this.wireAutoUpdater()
  }

  getStatus(): UpdateStatus {
    return this.status
  }

  /** Begins checking. No-op on a build that cannot self-update. */
  start(): void {
    if (this.status.state === 'unsupported') return
    this.check()
    this.checkTimer = setInterval(() => this.check(), CHECK_INTERVAL_MS)
  }

  /**
   * Quits and runs the downloaded installer; reports and does nothing unless 'ready'. The quit
   * fires `before-quit`, so `isQuitting` is set and the tray logic lets the window close.
   */
  restartToInstall(): boolean {
    if (this.status.state !== 'ready') {
      log.warn(`updater: restartToInstall ignored - no update ready (state=${this.status.state})`)
      return false
    }
    log.info(`updater: restarting to install ${this.status.version ?? 'update'}`)
    autoUpdater.quitAndInstall()
    return true
  }

  dispose(): void {
    this.stopChecking()
  }

  private stopChecking(): void {
    if (this.checkTimer) clearInterval(this.checkTimer)
    this.checkTimer = null
  }

  private check(): void {
    // Rejections already surface via the 'error' event; the catch only avoids an unhandled rejection.
    autoUpdater.checkForUpdates().catch(() => {})
  }

  private wireAutoUpdater(): void {
    // Route electron-updater's logs to main.log; nothing reads the console in a packaged build.
    autoUpdater.logger = {
      info: (message?: unknown) => log.info(`updater: ${String(message)}`),
      warn: (message?: unknown) => log.warn(`updater: ${String(message)}`),
      error: (message?: unknown) => log.error(`updater: ${String(message)}`)
    }
    // Download without asking (there is nothing to decline; the blockmap keeps updates a few MB).
    autoUpdater.autoDownload = true
    autoUpdater.autoInstallOnAppQuit = true
    // Blurt ships a regular NSIS installer, not a web installer; electron-updater warns on every update unless told.
    autoUpdater.disableWebInstaller = true

    autoUpdater.on('checking-for-update', () => this.setStatus({ state: 'checking' }))

    autoUpdater.on('update-available', (info: { version: string }) => {
      this.pendingVersion = info.version
      log.info(`updater: ${info.version} available, downloading`)
      this.setStatus({ state: 'downloading', version: info.version, percent: 0 })
    })

    autoUpdater.on('update-not-available', () => {
      this.pendingVersion = undefined
      this.setStatus({ state: 'idle' })
    })

    autoUpdater.on('download-progress', (progress: { percent: number }) => {
      this.setStatus({
        state: 'downloading',
        version: this.pendingVersion,
        percent: Math.round(progress.percent)
      })
    })

    autoUpdater.on('update-downloaded', (info: { version: string }) => {
      this.pendingVersion = info.version
      log.info(`updater: ${info.version} downloaded and verified - installs on quit`)
      this.setStatus({ state: 'ready', version: info.version })
      // Stop checking: another check would walk 'ready' back through 'checking'/'error' and hide Restart.
      this.stopChecking()
    })

    autoUpdater.on('error', (err: Error) => {
      // Precise text to the log, one plain sentence to the screen; it must not read as dictation being broken.
      log.error(`updater: ${err.message}`)
      this.setStatus({ state: 'error', detail: 'Could not check for updates.' })
    })
  }

  private setStatus(status: UpdateStatus): void {
    // 'ready' is only replaced by another 'ready', even by a check already in flight.
    if (this.status.state === 'ready' && status.state !== 'ready') {
      log.info(`updater: ignoring '${status.state}' - ${this.status.version} is already staged`)
      return
    }
    this.status = status
    this.emit('status', status)
  }
}
