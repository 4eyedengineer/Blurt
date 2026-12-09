import { contextBridge, ipcRenderer } from 'electron'
import { IPC } from '../shared/ipc-channels'
import type {
  BackendError,
  BackendStatus,
  TransformMode,
  AudioChunkPayload
} from '../shared/backend'
import type {
  ModelId,
  NewDictationEntry,
  PasteOutcome,
  PushToTalkStatus,
  Settings
} from '../shared/types'
import type { InstalledModelInfo, ModelDownloadProgress } from '../shared/models'
import type { HardwareProbeResult } from '../shared/hardware'
import type { UpdateStatus } from '../shared/updater'

/**
 * Subscribes `listener` to a main -> renderer channel, passing it the event's
 * arguments without the IPC event itself. Returns the unsubscribe function.
 */
function subscribe<Args extends unknown[]>(
  channel: string,
  listener: (...args: Args) => void
): () => void {
  const handler = (_event: Electron.IpcRendererEvent, ...args: unknown[]): void =>
    listener(...(args as Args))
  ipcRenderer.on(channel, handler)
  return () => ipcRenderer.removeListener(channel, handler)
}

/** The renderer-facing API: every method forwards to a typed IPC channel handled in src/main/ipc. */
const dictationApi = {
  startSession: (): Promise<string> => ipcRenderer.invoke(IPC.backend.startSession),

  pushAudio: (sessionId: string, payload: AudioChunkPayload): void => {
    ipcRenderer.send(IPC.backend.pushAudio, sessionId, payload)
  },

  endSession: (sessionId: string): Promise<string> =>
    ipcRenderer.invoke(IPC.backend.endSession, sessionId),

  cleanup: (text: string, operationId?: string): Promise<string> =>
    ipcRenderer.invoke(IPC.backend.cleanup, text, operationId),

  transform: (text: string, mode: TransformMode, operationId?: string): Promise<string> =>
    ipcRenderer.invoke(IPC.backend.transform, text, mode, operationId),

  voiceEdit: (text: string, command: string, operationId?: string): Promise<string> =>
    ipcRenderer.invoke(IPC.backend.voiceEdit, text, command, operationId),

  onPartialTranscript: (listener: (sessionId: string, text: string) => void): (() => void) =>
    subscribe(IPC.backend.partialTranscript, listener),

  onTextStreamProgress: (listener: (operationId: string, text: string) => void): (() => void) =>
    subscribe(IPC.backend.textStreamProgress, listener),

  onSessionError: (listener: (sessionId: string, error: BackendError) => void): (() => void) =>
    subscribe(IPC.backend.sessionError, listener),

  getStatus: (): Promise<BackendStatus> => ipcRenderer.invoke(IPC.backend.getStatus),

  onStatusChanged: (listener: (status: BackendStatus) => void): (() => void) =>
    subscribe(IPC.backend.statusChanged, listener)
}

const historyApi = {
  list: () => ipcRenderer.invoke(IPC.history.list),
  search: (query: string) => ipcRenderer.invoke(IPC.history.search, query),
  save: (entry: NewDictationEntry & { id?: string }) => ipcRenderer.invoke(IPC.history.save, entry),
  remove: (id: string) => ipcRenderer.invoke(IPC.history.remove, id),
  onChanged: (listener: () => void): (() => void) => subscribe(IPC.history.changed, listener)
}

const settingsApi = {
  get: (): Promise<Settings> => ipcRenderer.invoke(IPC.settings.get),
  update: (patch: Partial<Settings>): Promise<Settings> =>
    ipcRenderer.invoke(IPC.settings.update, patch),
  updateHotkey: (accelerator: string): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke(IPC.settings.updateHotkey, accelerator)
}

const hotkeyApi = {
  onToggleRecording: (listener: () => void): (() => void) =>
    subscribe(IPC.hotkey.toggleRecording, listener)
}

const modelsApi = {
  list: (): Promise<{ installed: InstalledModelInfo[]; progress: ModelDownloadProgress[] }> =>
    ipcRenderer.invoke(IPC.models.list),
  download: (modelId: ModelId): Promise<void> => ipcRenderer.invoke(IPC.models.download, modelId),
  cancelDownload: (modelId: ModelId): Promise<void> =>
    ipcRenderer.invoke(IPC.models.cancelDownload, modelId),
  remove: (modelId: ModelId): Promise<void> => ipcRenderer.invoke(IPC.models.remove, modelId),
  getHardware: (): Promise<HardwareProbeResult> => ipcRenderer.invoke(IPC.models.hardware),
  onProgress: (listener: (progress: ModelDownloadProgress) => void): (() => void) =>
    subscribe(IPC.models.progress, listener)
}

const pushToTalkApi = {
  getStatus: (): Promise<PushToTalkStatus> => ipcRenderer.invoke(IPC.pushToTalk.getStatus),
  /** macOS only in effect: raises the Accessibility prompt, re-checks and returns the status. */
  requestAccessibility: (): Promise<PushToTalkStatus> =>
    ipcRenderer.invoke(IPC.pushToTalk.requestAccessibility)
}

const updateApi = {
  getStatus: (): Promise<UpdateStatus> => ipcRenderer.invoke(IPC.update.getStatus),
  onStatusChanged: (listener: (status: UpdateStatus) => void): (() => void) =>
    subscribe(IPC.update.statusChanged, listener),
  /** Quits and installs a downloaded update. Resolves false if there was nothing ready to install. */
  restartToInstall: (): Promise<boolean> => ipcRenderer.invoke(IPC.update.restartToInstall)
}

const logApi = {
  /** Reports a renderer-side failure (e.g. audio capture) into main.log. */
  rendererError: (line: string): void => {
    ipcRenderer.send(IPC.log.rendererError, line)
  },
  /** Notable non-failure renderer facts into main.log. */
  rendererInfo: (line: string): void => {
    ipcRenderer.send(IPC.log.rendererInfo, line)
  },
  openFolder: (): Promise<void> => ipcRenderer.invoke(IPC.log.openFolder)
}

/** Bridge for the overlay window's renderer only: commands from OverlayController, and its result back. */
const overlayApi = {
  onPttStart: (listener: () => void): (() => void) => subscribe(IPC.overlay.pttStart, listener),
  onPttStop: (listener: () => void): (() => void) => subscribe(IPC.overlay.pttStop, listener),
  onPttCancel: (listener: () => void): (() => void) => subscribe(IPC.overlay.pttCancel, listener),
  onReset: (listener: () => void): (() => void) => subscribe(IPC.overlay.reset, listener),
  onPasteStatus: (listener: (status: PasteOutcome) => void): (() => void) =>
    subscribe(IPC.overlay.pasteStatus, listener),
  sendResult: (payload: {
    rawTranscript: string
    cleanedText: string
    durationMs: number
    error?: string
  }): void => {
    ipcRenderer.send(IPC.overlay.result, payload)
  }
}

const api = {
  dictation: dictationApi,
  history: historyApi,
  settings: settingsApi,
  hotkey: hotkeyApi,
  models: modelsApi,
  pushToTalk: pushToTalkApi,
  overlay: overlayApi,
  update: updateApi,
  log: logApi
}

export type Api = typeof api

/**
 * The only thing read off `window.electron`. Deliberately not the raw `ipcRenderer` wrapper
 * (the template's `electronAPI`), which would expose every channel main listens on.
 */
const electronInfo = { process: { platform: process.platform } }

export type ElectronInfo = typeof electronInfo

if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('electron', electronInfo)
    contextBridge.exposeInMainWorld('api', api)
  } catch (error) {
    console.error(error)
  }
} else {
  // @ts-ignore (define in dts)
  window.electron = electronInfo
  // @ts-ignore (define in dts)
  window.api = api
}
