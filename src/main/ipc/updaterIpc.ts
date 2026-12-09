import { BrowserWindow, ipcMain } from 'electron'
import { IPC } from '../../shared/ipc-channels'
import type { UpdateController } from '../updater'

/** Status goes to the main window only; the overlay shouldn't show it mid-dictation. */
export function registerUpdaterIpc(
  updater: UpdateController,
  getWindow: () => BrowserWindow | null
): void {
  ipcMain.handle(IPC.update.getStatus, () => updater.getStatus())
  ipcMain.handle(IPC.update.restartToInstall, () => updater.restartToInstall())

  updater.on('status', (status) => {
    const window = getWindow()
    if (window && !window.isDestroyed()) {
      window.webContents.send(IPC.update.statusChanged, status)
    }
  })
}
