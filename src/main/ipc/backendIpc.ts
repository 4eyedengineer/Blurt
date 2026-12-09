import { BrowserWindow, ipcMain } from 'electron'
import { IPC } from '../../shared/ipc-channels'
import type {
  AudioChunkPayload,
  BackendErrorSource,
  InferenceBackend,
  TransformMode
} from '../../shared/backend'
import type { BackendController } from '../backend/backendController'

function hasErrorSource(
  backend: InferenceBackend
): backend is InferenceBackend & BackendErrorSource {
  return typeof (backend as Partial<BackendErrorSource>).onError === 'function'
}

/** Sends a main -> renderer event to every live window (the overlay drives its own dictation sessions too). */
function broadcast(
  getWindows: () => Array<BrowserWindow | null>,
  channel: string,
  ...args: unknown[]
): void {
  for (const window of getWindows()) {
    if (window && !window.isDestroyed()) window.webContents.send(channel, ...args)
  }
}

// Handlers call `controller.getBackend()` at call time so a rebuilt backend is picked up.
export function registerBackendIpc(
  controller: BackendController,
  getWindows: () => Array<BrowserWindow | null>
): void {
  ipcMain.handle(IPC.backend.startSession, () => controller.getBackend().startSession())

  ipcMain.on(IPC.backend.pushAudio, (_event, sessionId: string, payload: AudioChunkPayload) => {
    controller.getBackend().pushAudio(sessionId, new Int16Array(payload.buffer))
  })

  ipcMain.handle(IPC.backend.endSession, (_event, sessionId: string) =>
    controller.getBackend().endSession(sessionId)
  )

  ipcMain.handle(IPC.backend.cleanup, (_event, text: string, operationId?: string) =>
    controller.getBackend().cleanup(text, operationId)
  )

  ipcMain.handle(
    IPC.backend.transform,
    (_event, text: string, mode: TransformMode, operationId?: string) =>
      controller.getBackend().transform(text, mode, operationId)
  )

  ipcMain.handle(
    IPC.backend.voiceEdit,
    (_event, text: string, command: string, operationId?: string) =>
      controller.getBackend().voiceEdit(text, command, operationId)
  )

  ipcMain.handle(IPC.backend.getStatus, () => controller.getStatus())

  // Subscriptions are per backend instance, so re-attach whenever the backend is swapped.
  let unsubscribePartial: () => void = () => {}
  let unsubscribeError: () => void = () => {}
  let unsubscribeTextStream: () => void = () => {}

  function attachToBackend(backend: InferenceBackend): void {
    unsubscribePartial()
    unsubscribeError()
    unsubscribeTextStream()

    unsubscribePartial = backend.onPartialTranscript((sessionId, text) => {
      broadcast(getWindows, IPC.backend.partialTranscript, sessionId, text)
    })

    unsubscribeTextStream = backend.onTextStreamProgress((operationId, text) => {
      broadcast(getWindows, IPC.backend.textStreamProgress, operationId, text)
    })

    unsubscribeError = hasErrorSource(backend)
      ? backend.onError((sessionId, error) => {
          broadcast(getWindows, IPC.backend.sessionError, sessionId, error)
        })
      : () => {}
  }

  attachToBackend(controller.getBackend())
  controller.on('backend-changed', attachToBackend)

  controller.on('status', (status) => {
    broadcast(getWindows, IPC.backend.statusChanged, status)
  })
}
