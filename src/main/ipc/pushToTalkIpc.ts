import { ipcMain, systemPreferences } from 'electron'
import { IPC } from '../../shared/ipc-channels'
import type { PushToTalkStatus } from '../../shared/types'
import type { PushToTalkController } from '../pushToTalk/pushToTalkController'
import { checkXdotoolAvailable } from '../paste'
import { detectWSLReal } from '../wsl'

/** Shared by both handlers; callers holding a fresh `accessibilityGranted` pass it in to skip a second query. */
async function buildStatus(
  controller: PushToTalkController,
  accessibilityGranted: boolean | null = controller.getAccessibilityStatus()
): Promise<PushToTalkStatus> {
  const availability = controller.getAvailability()
  return {
    available: availability.available,
    reason: availability.reason,
    platform: process.platform,
    isWSL: detectWSLReal(),
    xdotoolAvailable: process.platform === 'linux' ? await checkXdotoolAvailable() : null,
    accessibilityGranted
  }
}

export function registerPushToTalkIpc(controller: PushToTalkController): void {
  ipcMain.handle(IPC.pushToTalk.getStatus, async (): Promise<PushToTalkStatus> =>
    buildStatus(controller)
  )

  // Darwin "grant then arm": the `true` argument prompts (getStatus must never do that), then the
  // re-check starts a previously refused hook at once. Non-darwin just returns fresh status.
  ipcMain.handle(IPC.pushToTalk.requestAccessibility, async (): Promise<PushToTalkStatus> => {
    if (process.platform === 'darwin') {
      systemPreferences.isTrustedAccessibilityClient(true)
    }
    return buildStatus(controller, controller.recheckAccessibility())
  })
}
