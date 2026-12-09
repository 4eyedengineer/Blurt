import { ipcMain, shell } from 'electron'
import { IPC } from '../../shared/ipc-channels'
import { getLogsDir, log } from '../log'

/** The one IPC hop for renderer-side failures (audio capture), which have no main-process call site. */
export function registerLogIpc(userDataDir: string): void {
  ipcMain.on(IPC.log.rendererError, (_event, line: string) => {
    log.error(`renderer: ${line}`)
  })

  ipcMain.on(IPC.log.rendererInfo, (_event, line: string) => {
    log.info(`renderer: ${line}`)
  })

  ipcMain.handle(IPC.log.openFolder, () => {
    void shell.openPath(getLogsDir(userDataDir))
  })
}
