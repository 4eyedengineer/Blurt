import { EventEmitter } from 'events'
import { systemPreferences } from 'electron'
import type { PushToTalkKeyId, PushToTalkSettings } from '../../shared/types'
import { PTT_KEYCODES, isAccidentalTap } from './keyMap'
import { loadUiohook, type UiohookInstanceLike } from './uiohookLoader'
import { log } from '../log'

export interface PushToTalkAvailability {
  available: boolean
  reason: string | null
}

export interface PushToTalkControllerDeps {
  /** Overridable for tests - defaults to the real (native-module-backed) loader. */
  load?: () => ReturnType<typeof loadUiohook>
  /** Overridable for tests; only called on darwin (default: the non-prompting `isTrustedAccessibilityClient(false)`). */
  checkAccessibilityGranted?: () => boolean
}

export interface CanStartGlobalHookParams {
  platform: NodeJS.Platform
  /** Ignored on every platform but darwin - see PushToTalkStatus.accessibilityGranted. */
  accessibilityGranted: boolean | null
}

/**
 * Whether it is safe to call `uIOhook.start()`. Only darwin gates: its CGEventTap needs the
 * Accessibility permission and starting without it can crash Electron (SnosMe/uiohook-napi#24),
 * so check before start(). `null` (unknown) is treated as not granted. Pure, for tests.
 */
export function canStartGlobalHook({
  platform,
  accessibilityGranted
}: CanStartGlobalHookParams): boolean {
  if (platform !== 'darwin') return true
  return accessibilityGranted === true
}

/**
 * Wraps uiohook-napi's key stream into 'hold-start'/'hold-end' for a held key and
 * 'accidental-tap' for a release under PTT_DEBOUNCE_MS. OS key-repeat is collapsed by `isDown`.
 *
 * Entirely optional: if the native module fails to load, `getAvailability().available` is false
 * and `applySettings` is a no-op. On darwin the hook also refuses to start without Accessibility
 * permission (`canStartGlobalHook`). The darwin path is unverified on real hardware.
 */
export class PushToTalkController extends EventEmitter {
  private readonly availability: PushToTalkAvailability
  private readonly uiohook: UiohookInstanceLike | null
  private readonly checkAccessibilityGranted: () => boolean

  private keyId: PushToTalkKeyId
  private enabled = false
  private hookRunning = false
  private isDown = false
  private downAt = 0
  /** Cached tri-state permission (null off darwin), so transitions are logged once instead of per query. */
  private accessibilityGranted: boolean | null = null

  private readonly keydownHandler = (e: { keycode: number }): void => {
    if (!this.enabled) return
    if (e.keycode !== PTT_KEYCODES[this.keyId]) return
    if (this.isDown) return // OS key-repeat - already tracking this press
    this.isDown = true
    this.downAt = Date.now()
    this.emit('hold-start')
  }

  private readonly keyupHandler = (e: { keycode: number }): void => {
    if (e.keycode !== PTT_KEYCODES[this.keyId]) return
    if (!this.isDown) return
    this.isDown = false
    const holdMs = Date.now() - this.downAt
    if (isAccidentalTap(holdMs)) {
      this.emit('accidental-tap', holdMs)
    } else {
      this.emit('hold-end', holdMs)
    }
  }

  constructor(initialKeyId: PushToTalkKeyId, deps: PushToTalkControllerDeps = {}) {
    super()
    this.keyId = initialKeyId
    const load = deps.load ?? loadUiohook
    this.checkAccessibilityGranted =
      deps.checkAccessibilityGranted ??
      ((): boolean => systemPreferences.isTrustedAccessibilityClient(false))
    const result = load()
    if (result.ok) {
      this.availability = { available: true, reason: null }
      this.uiohook = result.module.uIOhook
      log.info('push-to-talk: uiohook-napi loaded')
    } else {
      this.availability = { available: false, reason: result.error }
      this.uiohook = null
      log.warn(`push-to-talk: uiohook-napi unavailable, feature disabled: ${result.error}`)
    }
    this.accessibilityGranted = this.queryAccessibility()
    if (process.platform === 'darwin') {
      log.info(
        `push-to-talk: macOS Accessibility permission currently ${this.accessibilityGranted ? 'granted' : 'not granted'}`
      )
    }
  }

  getAvailability(): PushToTalkAvailability {
    return this.availability
  }

  /**
   * Accessibility permission for Settings. Freshly queried, since the user can change it
   * outside the app. Never starts the hook: a status read must not arm a global key hook.
   */
  getAccessibilityStatus(): boolean | null {
    this.setAccessibilityGranted(this.queryAccessibility())
    return this.accessibilityGranted
  }

  /**
   * Re-queries the permission and starts the hook if now allowed: granting it in System Settings
   * doesn't re-arm a hook that was refused. Called after the prompt in pushToTalkIpc.ts. Reports
   * state only, off darwin.
   */
  recheckAccessibility(): boolean | null {
    if (process.platform !== 'darwin') return this.accessibilityGranted
    if (this.enabled && !this.hookRunning) {
      this.startHook() // re-queries internally and starts if now allowed
    } else {
      this.setAccessibilityGranted(this.queryAccessibility())
    }
    return this.accessibilityGranted
  }

  /**
   * Applies settings, starting or stopping the OS hook as needed. Takes only the two fields it
   * uses, so new `PushToTalkSettings` fields don't break this signature.
   */
  applySettings(settings: Pick<PushToTalkSettings, 'enabled' | 'key'>): void {
    this.keyId = settings.key
    const nextEnabled = settings.enabled && this.availability.available
    if (nextEnabled && !this.hookRunning) {
      this.startHook()
    } else if (!nextEnabled && this.hookRunning) {
      this.stopHook()
    }
    this.enabled = nextEnabled
  }

  /** Live, non-prompting permission query; null off darwin. */
  private queryAccessibility(): boolean | null {
    if (process.platform !== 'darwin') return null
    try {
      return this.checkAccessibilityGranted()
    } catch (err) {
      // Push-to-talk must never take the app down, and this runs unguarded from the constructor
      // (Electron's `systemPreferences` is platform-conditional). Return null (unknown, not
      // denied): `canStartGlobalHook` refuses to start on null, so this fails safe.
      log.warn(
        `push-to-talk: could not query macOS Accessibility permission, treating as unknown: ${err instanceof Error ? err.message : String(err)}`
      )
      return null
    }
  }

  /** Updates the cached permission, logging only on a change. */
  private setAccessibilityGranted(next: boolean | null): void {
    if (next === this.accessibilityGranted) return
    log.info(
      `push-to-talk: macOS Accessibility permission changed: ${String(this.accessibilityGranted)} -> ${String(next)}`
    )
    this.accessibilityGranted = next
  }

  private startHook(): void {
    if (!this.uiohook) return
    this.setAccessibilityGranted(this.queryAccessibility())
    const canStart = canStartGlobalHook({
      platform: process.platform,
      accessibilityGranted: this.accessibilityGranted
    })
    if (!canStart) {
      log.warn(
        'push-to-talk: hook not started - macOS Accessibility permission not granted (System Settings > Privacy & Security > Accessibility). Use "Open System Settings" in Settings > Push to talk to grant it and retry.'
      )
      return
    }
    // start() before attaching listeners: if it throws, `hookRunning` stays false so stopHook/
    // dispose never remove them, and a retry would add duplicates (EventEmitter doesn't dedupe),
    // firing 'hold-start' once per failed attempt.
    try {
      this.uiohook.start()
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      log.error(`push-to-talk: failed to start hook: ${message}`)
      return
    }
    this.uiohook.on('keydown', this.keydownHandler)
    this.uiohook.on('keyup', this.keyupHandler)
    this.hookRunning = true
    log.info(`push-to-talk: hook started (key=${this.keyId})`)
  }

  private stopHook(): void {
    if (!this.uiohook) return
    try {
      this.uiohook.stop()
      log.info('push-to-talk: hook stopped')
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      log.error(`push-to-talk: failed to stop hook: ${message}`)
    }
    this.uiohook.removeListener('keydown', this.keydownHandler)
    this.uiohook.removeListener('keyup', this.keyupHandler)
    this.hookRunning = false
    this.isDown = false
  }

  /** Call on app quit. */
  dispose(): void {
    if (this.hookRunning) this.stopHook()
  }
}
