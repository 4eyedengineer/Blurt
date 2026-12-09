/**
 * Self-update types and pure decisions, shared by main (updater.ts) and Settings. Updates come
 * from the app's GitHub Releases (`latest.yml` plus a sha512 check), not a server Blurt controls.
 */

export type UpdateState =
  /** This build cannot update itself at all - see `describeUpdateSupport`. */
  | 'unsupported'
  /** A check completed and found nothing newer. */
  | 'idle'
  | 'checking'
  | 'downloading'
  /** Downloaded and verified; installs on quit, or immediately via `restartToInstall`. */
  | 'ready'
  | 'error'

export interface UpdateStatus {
  state: UpdateState
  /** The version being downloaded or waiting to install. Set for 'downloading' and 'ready' only. */
  version?: string
  /** 0-100 while downloading. */
  percent?: number
  /**
   * One sentence for the screen: why this build can't self-update, or what went wrong. The
   * underlying error goes to main.log (the `BackendStatus` message/detail split).
   */
  detail?: string
}

export interface UpdateSupportParams {
  platform: NodeJS.Platform
  /** `app.isPackaged` - false for `npm run dev` and for an unpacked build. */
  isPackaged: boolean
}

export type UpdateSupport = { supported: true } | { supported: false; reason: string }

/**
 * Whether this build can self-update, else why. Pure for testing. Checked in order: unpackaged
 * builds (electron-updater declines and would sit on 'checking'), macOS (Squirrel.Mac needs a
 * signed app and the mac build is unsigned), then anything but Windows (no published artifact).
 */
export function describeUpdateSupport({
  platform,
  isPackaged
}: UpdateSupportParams): UpdateSupport {
  if (!isPackaged) {
    return { supported: false, reason: 'Development builds do not update themselves.' }
  }
  if (platform === 'darwin') {
    return {
      supported: false,
      reason: 'Automatic updates need a signed app, and the macOS build is not signed yet.'
    }
  }
  if (platform !== 'win32') {
    return {
      supported: false,
      reason: 'Automatic updates are only available in the Windows build.'
    }
  }
  return { supported: true }
}

/**
 * The line Settings shows per update state. Pure so the wording is testable. Two sentences are
 * load-bearing: 'idle' may only follow a check that came back empty, and 'ready' must say the
 * update installs without action.
 */
export function describeUpdateStatus(status: UpdateStatus): string {
  switch (status.state) {
    case 'unsupported':
      return status.detail ?? 'This build does not update itself.'
    case 'checking':
      return 'Checking for updates…'
    case 'idle':
      return 'Blurt is up to date.'
    case 'downloading':
      return status.percent === undefined
        ? `Downloading ${status.version ?? 'an update'}…`
        : `Downloading ${status.version ?? 'an update'}… ${status.percent}%`
    case 'ready':
      return `Version ${status.version ?? 'update'} is ready. It installs when you quit Blurt.`
    case 'error':
      return status.detail ?? 'Could not check for updates.'
  }
}
