import { ipcMain } from 'electron'
import { IPC } from '../../shared/ipc-channels'
import type { PushToTalkSettings, Settings } from '../../shared/types'
import type { SettingsStore } from '../store/settingsStore'
import { log } from '../log'
import { persist } from './persist'
import { parseSettingsPatch } from './settingsPatch'

function backendRelevantFieldsChanged(prev: Settings, next: Settings): boolean {
  return prev.modelId !== next.modelId
}

function pushToTalkSettingsChanged(prev: Settings, next: Settings): boolean {
  return JSON.stringify(prev.pushToTalk) !== JSON.stringify(next.pushToTalk)
}

export function registerSettingsIpc(
  settingsStore: SettingsStore,
  applyHotkey: (accelerator: string) => boolean,
  /** Called when an update touches the model, so the backend can be rebuilt. */
  onBackendSettingsChanged: () => void,
  /** Called when an update touches `pushToTalk`. */
  onPushToTalkSettingsChanged: (settings: PushToTalkSettings) => void
): void {
  ipcMain.handle(IPC.settings.get, () => settingsStore.get())

  ipcMain.handle(IPC.settings.update, (_event, patch: unknown) => {
    let clean: Partial<Settings>
    try {
      clean = parseSettingsPatch(patch)
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      log.error(`settings: rejected update - ${reason}`)
      throw new Error(`Invalid settings update: ${reason}`)
    }
    const prev = settingsStore.get()
    const next = persist('settings.update', () => settingsStore.update(clean))
    if (backendRelevantFieldsChanged(prev, next)) {
      onBackendSettingsChanged()
    }
    if (pushToTalkSettingsChanged(prev, next)) {
      onPushToTalkSettingsChanged(next.pushToTalk)
    }
    return next
  })

  ipcMain.handle(IPC.settings.updateHotkey, (_event, accelerator: string) => {
    const previous = settingsStore.get().hotkey
    // A failed registration keeps the previous binding, so there is nothing to undo.
    if (!applyHotkey(accelerator)) return { ok: false }
    try {
      persist('settings.updateHotkey', () => settingsStore.update({ hotkey: accelerator }))
    } catch (err) {
      // Restore the binding so the live hotkey matches what Settings still says.
      applyHotkey(previous)
      throw err
    }
    return { ok: true }
  })
}
