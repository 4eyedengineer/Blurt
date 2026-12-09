import { execFile, type ExecFileOptions } from 'child_process'
import type { PasteOutcome } from '../shared/types'
import { log } from './log'

/**
 * The only part of Electron's `clipboard` used here, typed narrowly so tests can fake it.
 * It returns a Promise since Electron 44, and `void | Promise<void>` stops callers
 * dropping it and pasting before the clipboard holds the new text.
 */
export interface ClipboardLike {
  writeText(text: string): void | Promise<void>
}

export type { PasteOutcome }

/** Lets the push-to-talk key release settle before injecting the paste, so the app doesn't see Ctrl+Alt+V. */
export const PASTE_SETTLE_MS = 150

// --- Pure command/argument builders (unit-tested; the actual process spawn is not) ------------

/**
 * The user may still be releasing a held Alt/Ctrl, which the target would read as Ctrl+Alt+V.
 * Mitigations: `PASTE_SETTLE_MS`, a fresh `SendKeys` process on Windows, `--clearmodifiers` on
 * Linux. macOS has no equivalent flag, so it relies on `PASTE_SETTLE_MS` alone (a real gap).
 */
export function buildWindowsSendKeysCommand(): string {
  return "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait('^v')"
}

/**
 * Full powershell argv. `-WindowStyle Hidden` alone does not stop the console window
 * stealing focus from the paste target; the real fix is `windowsHide: true` (see getInjectPasteExecOptions).
 */
export function buildWindowsSendKeysArgs(): string[] {
  return [
    '-NoProfile',
    '-NonInteractive',
    '-WindowStyle',
    'Hidden',
    '-Command',
    buildWindowsSendKeysCommand()
  ]
}

/** `windowsHide: true` is load-bearing (see buildWindowsSendKeysArgs); a no-op off Windows, so not gated. */
export function getInjectPasteExecOptions(): ExecFileOptions {
  return { windowsHide: true }
}

/** --clearmodifiers so a still-physically-held modifier key doesn't get folded into the synthesized combo. */
export function buildLinuxXdotoolArgs(): string[] {
  return ['key', '--clearmodifiers', 'ctrl+v']
}

/** macOS pastes with Cmd+V via System Events. Unverified on real macOS hardware. */
export function buildMacosOsascriptArgs(): string[] {
  return ['-e', 'tell application "System Events" to keystroke "v" using command down']
}

// --- xdotool availability probe (checked once, cached) -----------------------------------------

let xdotoolAvailableCache: Promise<boolean> | null = null

function execFileAsync(
  command: string,
  args: string[],
  options: ExecFileOptions = {}
): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(command, args, options, (error) => {
      if (error) reject(error)
      else resolve()
    })
  })
}

/** Probes for `xdotool` on PATH once and caches the (resolved) result for the process lifetime. */
export function checkXdotoolAvailable(): Promise<boolean> {
  if (!xdotoolAvailableCache) {
    xdotoolAvailableCache = execFileAsync('which', ['xdotool']).then(
      () => true,
      () => false
    )
  }
  return xdotoolAvailableCache
}

// --- Paste injection dispatch ------------------------------------------------------------------

/** Attempts the injection without pre-probing; a missing tool just fails and is logged and reported. */
async function injectPasteReal(): Promise<void> {
  if (process.platform === 'win32') {
    await execFileAsync('powershell', buildWindowsSendKeysArgs(), getInjectPasteExecOptions())
    return
  }
  if (process.platform === 'linux') {
    await execFileAsync('xdotool', buildLinuxXdotoolArgs())
    return
  }
  if (process.platform === 'darwin') {
    await execFileAsync('osascript', buildMacosOsascriptArgs())
    return
  }
  throw new Error(`Unsupported platform for paste injection: ${process.platform}`)
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Describes the injection command actually attempted, for logging - see copyAndPaste. */
function describeInjectCommand(): string {
  if (process.platform === 'win32')
    return 'powershell -WindowStyle Hidden -Command SendKeys(^v) (windowsHide)'
  if (process.platform === 'linux') return `xdotool ${buildLinuxXdotoolArgs().join(' ')}`
  if (process.platform === 'darwin') return `osascript ${buildMacosOsascriptArgs().join(' ')}`
  return `unsupported platform: ${process.platform}`
}

const ASSISTIVE_ACCESS_SIGNATURE = /assistive access/i
const ASSISTIVE_ACCESS_ERROR_CODE = '-1719'

/** The one macOS failure a user can actually act on - see describePasteFailure. */
const MACOS_ACCESSIBILITY_MESSAGE =
  'Paste failed. Grant Blurt Accessibility access in System Settings > Privacy & ' +
  'Security > Accessibility - the text is on your clipboard.'

/**
 * Turns an injection failure into the user-facing string. The one actionable case is macOS
 * without Accessibility permission (osascript reports "assistive access" / -1719), matched
 * loosely because it is unverified on real hardware; anything else gets the generic message.
 * `platform` is a parameter so it stays pure and testable.
 */
export function describePasteFailure(platform: NodeJS.Platform, reason: string): string {
  const isMacosAccessibilityFailure =
    platform === 'darwin' &&
    (ASSISTIVE_ACCESS_SIGNATURE.test(reason) || reason.includes(ASSISTIVE_ACCESS_ERROR_CODE))
  if (isMacosAccessibilityFailure) {
    return MACOS_ACCESSIBILITY_MESSAGE
  }
  return 'Paste failed. The text is on your clipboard.'
}

/** Message shown when auto-paste is off; the paste key is Cmd+V on darwin, else Ctrl+V. */
export function describeCopiedOnlyMessage(platform: NodeJS.Platform): string {
  if (platform === 'darwin') {
    return 'Copied. Press Cmd+V to paste.'
  }
  return 'Copied. Press Ctrl+V to paste.'
}

/**
 * Always copies first, then (if enabled) waits `PASTE_SETTLE_MS` and injects the paste into
 * the focused window (the overlay never takes focus). An injection failure is reported as a
 * failure, not downgraded to a clipboard-only success.
 */
export async function copyAndPaste(
  clipboard: ClipboardLike,
  text: string,
  autoPasteEnabled: boolean,
  injectPaste: () => Promise<void> = injectPasteReal
): Promise<PasteOutcome> {
  if (!text) {
    // Don't write the empty string: it would wipe the user's existing clipboard.
    return { copied: false, pasted: false, message: 'Nothing to copy.' }
  }
  // Awaited: the paste reads the clipboard, so Ctrl+V must not land first.
  await clipboard.writeText(text)
  if (!autoPasteEnabled) {
    return { copied: true, pasted: false, message: describeCopiedOnlyMessage(process.platform) }
  }
  await delay(PASTE_SETTLE_MS)
  const command = describeInjectCommand()
  try {
    await injectPaste()
    log.info(`paste: ok (${command})`)
    return { copied: true, pasted: true, message: 'Copied and pasted.' }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    log.error(`paste: failed (${command}): ${reason}`)
    return {
      copied: true,
      pasted: false,
      message: describePasteFailure(process.platform, reason)
    }
  }
}
