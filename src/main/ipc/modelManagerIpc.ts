import { BrowserWindow, ipcMain } from 'electron'
import { IPC } from '../../shared/ipc-channels'
import type { ModelId } from '../../shared/types'
import type { HardwareProbeResult } from '../../shared/hardware'
import type { ModelManager } from '../backend/modelManager'
import { probeHardware } from '../hardware/hardwareProbe'
import { log } from '../log'

/**
 * Wires the ModelManager (download/list/cancel/remove) up to IPC, forwarding
 * progress events to the renderer for the Settings screen's progress bars.
 */
export function registerModelManagerIpc(
  modelManager: ModelManager,
  getWindow: () => BrowserWindow | null,
  /** Releases the model files the running engine holds open, then rebuilds it. Optional so tests need no backend. */
  backend?: { releaseModelFiles: () => Promise<void>; rebuild: () => Promise<void> }
): void {
  ipcMain.handle(IPC.models.list, () => ({
    installed: modelManager.listInstalled(),
    progress: modelManager.getAllProgress()
  }))

  // Fire-and-forget: progress and completion, failures included, arrive via the 'progress' event.
  ipcMain.handle(IPC.models.download, (_event, modelId: ModelId) => {
    void modelManager.download(modelId)
  })

  ipcMain.handle(IPC.models.cancelDownload, (_event, modelId: ModelId) => {
    modelManager.cancelDownload(modelId)
  })

  ipcMain.handle(IPC.models.remove, async (_event, modelId: ModelId) => {
    // The engine memory-maps the model and Windows won't delete a mapped file, so release it first.
    // Both awaits are load-bearing: `remove` retries while the handle closes and the rebuild must
    // follow it. The rebuild is in `finally` because releaseModelFiles leaves an "Updating models"
    // backend that only a rebuild replaces, even when `remove` throws.
    try {
      await backend?.releaseModelFiles()
      await modelManager.remove(modelId)
    } catch (err) {
      log.error(
        `model: remove ${modelId} failed: ${err instanceof Error ? err.message : String(err)}`
      )
      throw err
    } finally {
      if (backend) await backend.rebuild()
    }
  })

  // Raw facts only; the renderer applies the same shared/modelRequirements.ts policy as download().
  // Not cached: free disk space changes.
  ipcMain.handle(IPC.models.hardware, (): Promise<HardwareProbeResult> =>
    probeHardware(modelManager.getModelsDir())
  )

  modelManager.on('progress', (progress) => {
    getWindow()?.webContents.send(IPC.models.progress, progress)
  })
}
