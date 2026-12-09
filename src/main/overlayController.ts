import type { BrowserWindow, IpcMain, IpcMainEvent } from 'electron'
import { clipboard } from 'electron'
import { IPC } from '../shared/ipc-channels'
import type { SettingsStore } from './store/settingsStore'
import type { PushToTalkController } from './pushToTalk/pushToTalkController'
import { showOverlayWindow } from './overlay'
import { copyAndPaste } from './paste'
import { log } from './log'
import { computeStats } from '../shared/stats'
import type { HistoryStore } from './store/historyStore'

const AUTO_HIDE_MS = 2500
/** Accidental taps have nothing to read, so hide sooner. */
const CANCEL_HIDE_MS = 350
/** Ceiling on the pill staying up awaiting a result; only fires if a request never settles (hung sidecar). */
const STUCK_HIDE_MS = 30_000

interface OverlayResultPayload {
  rawTranscript: string
  cleanedText: string
  /** Measured from the first captured PCM chunk, not the keypress - see useOverlayPushToTalk. */
  durationMs: number
  /**
   * Set when the dictation failed. With no `rawTranscript` nothing was captured; with one
   * (and an empty `cleanedText`) only cleanup failed and the raw words are used.
   */
  error?: string
}

function isResultPayload(value: unknown): value is OverlayResultPayload {
  if (typeof value !== 'object' || value === null) return false
  const v = value as Record<string, unknown>
  return (
    typeof v.rawTranscript === 'string' &&
    typeof v.cleanedText === 'string' &&
    typeof v.durationMs === 'number' &&
    (v.error === undefined || typeof v.error === 'string')
  )
}

/**
 * Turns PushToTalkController hold events into overlay IPC. Thin: the overlay renderer drives
 * the dictation session itself; this shows/hides the window and handles clipboard and paste
 * when the result comes back over IPC.overlay.result.
 */
export class OverlayController {
  private hideTimer: ReturnType<typeof setTimeout> | null = null
  /** Bumped on every hold-start; a result is judged against it (see `handleResult`). */
  private holdSeq = 0
  /** True from hold-start until the key comes up again. */
  private holdActive = false
  /**
   * Holds whose key is up but whose result hasn't arrived. Counted, not matched: results
   * name no hold and can arrive out of order. The pill is the result's to touch only at zero.
   */
  private awaiting = 0
  /** The active hold's start failed with the key still down, so its release owes no result. */
  private activeHoldReported = false

  constructor(
    private readonly pushToTalk: PushToTalkController,
    private readonly getOverlayWindow: () => BrowserWindow | null,
    private readonly settingsStore: SettingsStore,
    /** Overlay dictations share the Dictate screen's history. */
    private readonly historyStore: HistoryStore,
    /** Tells the main window to re-read history. */
    private readonly notifyHistoryChanged: () => void,
    ipcMain: IpcMain
  ) {
    this.pushToTalk.on('hold-start', () => this.handleHoldStart())
    this.pushToTalk.on('hold-end', () => this.handleHoldEnd())
    this.pushToTalk.on('accidental-tap', () => this.handleAccidentalTap())

    ipcMain.on(IPC.overlay.result, (event: IpcMainEvent, payload: unknown) => {
      // The preload exposes sendResult to every window, but a result pastes into the user's
      // focused app: only the overlay may send one.
      const overlay = this.getOverlayWindow()
      if (!overlay || overlay.isDestroyed() || event.sender !== overlay.webContents) {
        log.warn('overlay: dropped an overlay result that did not come from the overlay window')
        return
      }
      if (!isResultPayload(payload)) {
        log.warn('overlay: dropped a malformed overlay result')
        return
      }
      this.handleResult(payload).catch((err: unknown) => {
        log.error(
          `overlay: failed to handle a result: ${err instanceof Error ? err.message : String(err)}`
        )
      })
    })
  }

  private send(channel: string, ...args: unknown[]): void {
    const window = this.getOverlayWindow()
    if (window && !window.isDestroyed()) window.webContents.send(channel, ...args)
  }

  private clearHideTimer(): void {
    if (this.hideTimer) {
      clearTimeout(this.hideTimer)
      this.hideTimer = null
    }
  }

  private handleHoldStart(): void {
    this.holdSeq++
    this.holdActive = true
    this.activeHoldReported = false
    this.clearHideTimer()
    const window = this.getOverlayWindow()
    if (window) showOverlayWindow(window)
    this.send(IPC.overlay.pttStart)
  }

  private handleHoldEnd(): void {
    this.holdActive = false
    this.send(IPC.overlay.pttStop)
    // Already reported and hidden for; nothing is coming.
    if (this.activeHoldReported) return
    this.awaiting++
    this.scheduleHide(STUCK_HIDE_MS, { warnOnFire: true })
  }

  private handleAccidentalTap(): void {
    this.holdActive = false
    this.send(IPC.overlay.pttCancel)
    this.scheduleHide(CANCEL_HIDE_MS)
  }

  private async handleResult(payload: OverlayResultPayload): Promise<void> {
    const hasRaw = payload.rawTranscript.trim() !== ''
    // A result names no hold, and the renderer may still be cleaning up one dictation when the
    // next key goes down. Such a result is still pasted and recorded, but must not touch a pill
    // now showing a newer hold: only touch it while no hold is active or owed a result and none
    // started since. The one result arriving with the key down is a failed start (an error, no
    // words); it is the only thing that will take the pill down for that hold.
    const failedStart = this.holdActive && this.awaiting === 0 && !!payload.error && !hasRaw
    if (this.awaiting > 0) this.awaiting--
    else if (failedStart) this.activeHoldReported = true

    const seq = this.holdSeq
    const pillIsFree = (): boolean =>
      !this.holdActive && this.awaiting === 0 && this.holdSeq === seq
    const hideSoon = (ms: number): void => {
      if (pillIsFree() || failedStart) this.scheduleHide(ms)
    }

    if (payload.error) {
      log.error(`overlay: dictation failed: ${payload.error}`)
      // Nothing was captured, so nothing to paste.
      if (!hasRaw) {
        hideSoon(AUTO_HIDE_MS)
        return
      }
    }
    // Cleanup failed but transcription succeeded: use the raw words rather than dropping them.
    const text =
      payload.error && !payload.cleanedText.trim() ? payload.rawTranscript : payload.cleanedText
    // Nobody spoke. Everything below is destructive with no text (it would blank the clipboard
    // and fire Ctrl+V), so leave the machine as found; hide on the short timer as nothing is shown.
    if (!text.trim()) {
      log.info('overlay: no speech detected - skipping clipboard, paste and history')
      hideSoon(CANCEL_HIDE_MS)
      return
    }
    // Filed before anything that can fail on the way to the clipboard.
    this.recordHistory(payload, text)
    const { autoPaste, trailingSpace } = this.settingsStore.get().pushToTalk
    // Clipboard only: history stays unpadded. trimEnd so at most one space is added.
    const textToCopy = trailingSpace ? `${text.trimEnd()} ` : text
    const outcome = await copyAndPaste(clipboard, textToCopy, autoPaste)
    if (pillIsFree()) {
      this.send(IPC.overlay.pasteStatus, outcome)
      this.scheduleHide(AUTO_HIDE_MS)
    } else {
      log.info(
        'overlay: result arrived while the pill belongs to another hold - pasted, pill left alone'
      )
    }
  }

  /**
   * Files the dictation into history. Never throws, so a history failure can't cost the
   * paste. `text` is what was pasted; if cleanup failed `cleanedText` stays empty rather than
   * claiming a cleanup that never happened.
   */
  private recordHistory(payload: OverlayResultPayload, text: string): void {
    if (!text.trim()) return
    try {
      const stats = computeStats(text, payload.durationMs)
      this.historyStore.save({
        rawTranscript: payload.rawTranscript,
        cleanedText: payload.cleanedText,
        displayText: text,
        displayMode: 'none',
        wordCount: stats.wordCount,
        durationMs: stats.durationMs,
        wpm: stats.wpm
      })
      // An open History screen would otherwise show stale rows.
      this.notifyHistoryChanged()
    } catch (err) {
      log.error(
        `overlay: failed to save dictation to history: ${err instanceof Error ? err.message : String(err)}`
      )
    }
  }

  /**
   * `warnOnFire` marks the caller (`handleHoldEnd`) whose timer firing means something upstream
   * never finished. Explicit rather than inferred from `ms`, which breaks if durations coincide.
   */
  private scheduleHide(ms: number, { warnOnFire = false } = {}): void {
    this.clearHideTimer()
    this.hideTimer = setTimeout(() => {
      if (warnOnFire) {
        log.warn(`overlay: no result ${ms}ms after key release - hiding anyway`)
        // Write off what is owed, or one lost result would keep later ones from freeing the pill.
        this.awaiting = 0
      }
      this.getOverlayWindow()?.hide()
      this.send(IPC.overlay.reset)
      this.hideTimer = null
    }, ms)
  }
}
