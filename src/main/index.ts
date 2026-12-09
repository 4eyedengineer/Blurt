import { app, BrowserWindow, globalShortcut, ipcMain, type Tray } from 'electron'
import { join } from 'path'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import icon from '../../resources/icon.png?asset'
import { IPC } from '../shared/ipc-channels'
import { BackendController } from './backend/backendController'
import { ModelManager } from './backend/modelManager'
import { RecognizerManager } from './backend/recognizerManager'
import { HistoryStore } from './store/historyStore'
import { SettingsStore } from './store/settingsStore'
import { registerBackendIpc } from './ipc/backendIpc'
import { registerHistoryIpc } from './ipc/historyIpc'
import { registerSettingsIpc } from './ipc/settingsIpc'
import { registerModelManagerIpc } from './ipc/modelManagerIpc'
import { registerPushToTalkIpc } from './ipc/pushToTalkIpc'
import { registerLogIpc } from './ipc/logIpc'
import { registerUpdaterIpc } from './ipc/updaterIpc'
import { UpdateController } from './updater'
import { applyGlobalShortcut } from './hotkey'
import { createOverlayWindow } from './overlay'
import { OverlayController } from './overlayController'
import { PushToTalkController } from './pushToTalk/pushToTalkController'
import { createTray, shouldHideOnClose, showTrayHint } from './tray'
import { initLog, log } from './log'
import {
  getRuntimeBaseDir,
  isRuntimeManagedPlatform,
  isVenvHealthy,
  resolveDevPython,
  venvPathsFor
} from './runtime/venvResolver'
import { runFirstRunSetup, SETUP_STEPS } from './runtime/firstRunSetup'
import { SetupWindow } from './runtime/setupWindow'
import { lockWebContents } from './windowGuards'

let mainWindow: BrowserWindow | null = null
let overlayWindow: BrowserWindow | null = null
let pushToTalkController: PushToTalkController | null = null
let backendController: BackendController | null = null
let updateController: UpdateController | null = null
let tray: Tray | null = null
/** Set once a real quit is under way, so the close handler stops hiding the window to the tray. */
let isQuitting = false

// One instance only: two would each load the models onto the same GPU and share settings/history.
const isPrimaryInstance = app.requestSingleInstanceLock()
if (!isPrimaryInstance) app.quit()

initLog(app.getPath('userData'), is.dev)
const historyStore = new HistoryStore(app.getPath('userData'))
const settingsStore = new SettingsStore(app.getPath('userData'))
const modelManager = new ModelManager(app.getPath('userData'))
const recognizerManager = new RecognizerManager(app.getPath('userData'))

/**
 * Ensures the runtime venv exists (win32/darwin only; elsewhere the dev
 * interpreter is used as-is). Returns the interpreter path, or `undefined` if
 * setup failed, in which case the fatal-error screen has already been closed
 * and the caller must quit.
 */
async function ensureRuntime(): Promise<string | undefined> {
  if (!isRuntimeManagedPlatform()) return resolveDevPython(app.getAppPath())

  const venv = venvPathsFor(join(getRuntimeBaseDir(), 'venv'), process.platform)
  if (isVenvHealthy(venv)) {
    log.info(`runtime: venv healthy, reusing ${venv.venvDir}`)
    return venv.pythonExe
  }

  log.info(`runtime: no healthy venv at ${venv.venvDir} - running first-run setup`)
  const setupWindow = new SetupWindow(SETUP_STEPS)

  try {
    await runFirstRunSetup(venv, {
      onStepStart: (id) => void setupWindow.setStepState(id, 'active'),
      onStepDone: (id) => void setupWindow.setStepState(id, 'done'),
      onLine: (line) => {
        log.info(`runtime-setup: ${line}`)
        void setupWindow.appendLog(line)
      }
    })
    log.info(`runtime: first-run setup complete (${venv.venvDir})`)
    setupWindow.close()
    return venv.pythonExe
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    log.error(`runtime: first-run setup failed: ${message}`)
    await setupWindow.showFatalError(message)
    // The error screen's only action is closing it; wait for that, then let the caller quit.
    await new Promise<void>((resolve) => setupWindow.onClosed(resolve))
    return undefined
  }
}

function createWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: 1000,
    height: 720,
    minWidth: 720,
    minHeight: 560,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: '#111318',
    ...(process.platform === 'linux' ? { icon } : {}),
    webPreferences: {
      // The preload requires nothing but 'electron', so it runs sandboxed.
      preload: join(__dirname, '../preload/index.js'),
      sandbox: true
    }
  })

  window.on('ready-to-show', () => {
    window.show()
  })

  lockWebContents(window.webContents, 'main', true)

  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    window.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    window.loadFile(join(__dirname, '../renderer/index.html'))
  }

  return window
}

/** Brings the main window back from minimized, tray-hidden or buried. Shared by tray, hotkey and second launch. */
function showMainWindow(): void {
  if (!mainWindow) return
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
}

/** Brings the app to the front and asks the renderer to toggle recording. */
function toggleRecordingFromHotkey(): void {
  if (!mainWindow) return
  showMainWindow()
  mainWindow.webContents.send(IPC.hotkey.toggleRecording)
}

app.whenReady().then(async () => {
  // The losing second instance is already quitting; don't build an app (or sidecar) on the way out.
  if (!isPrimaryInstance) return

  electronApp.setAppUserModelId('com.blurt.app')

  // This is also how a shortcut click "reopens" Blurt from the tray.
  app.on('second-instance', showMainWindow)

  app.on('before-quit', () => {
    isQuitting = true
  })

  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })

  const pythonPath = await ensureRuntime()
  if (!pythonPath) {
    // No usable app without a runtime venv.
    app.quit()
    return
  }

  // The only place that knows the concrete backend; IPC and the renderer see just InferenceBackend.
  backendController = new BackendController(
    settingsStore,
    modelManager,
    recognizerManager,
    pythonPath,
    join(app.getPath('userData'), 'debug')
  )
  // Non-null alias: TS can't narrow the outer `let` inside the closures below.
  const controller = backendController

  mainWindow = createWindow()

  // By default the close button hides to the tray: push-to-talk needs the process alive.
  mainWindow.on('close', (event) => {
    if (!shouldHideOnClose({ runInBackground: settingsStore.get().runInBackground, isQuitting })) {
      return
    }
    event.preventDefault()
    mainWindow?.hide()
    if (!settingsStore.get().hasSeenTrayHint) {
      showTrayHint(tray)
      // A failed write must not escape this event handler; the hint just shows again next time.
      try {
        settingsStore.update({ hasSeenTrayHint: true })
      } catch (err) {
        log.error(
          `tray: could not record that the hint was shown: ${err instanceof Error ? err.message : String(err)}`
        )
      }
    }
  })

  // Only reached when the close wasn't intercepted. The overlay window stays open, so
  // 'window-all-closed' never fires; quit here, keyed on `runInBackground` (not the
  // platform) so the setting is honoured on every OS.
  mainWindow.on('closed', () => {
    mainWindow = null
    if (!settingsStore.get().runInBackground) app.quit()
  })

  tray = createTray(icon, {
    onOpen: showMainWindow,
    onQuit: () => app.quit()
  })

  overlayWindow = createOverlayWindow()
  log.info('overlay: window created')

  pushToTalkController = new PushToTalkController(settingsStore.get().pushToTalk.key)
  pushToTalkController.applySettings(settingsStore.get().pushToTalk)
  new OverlayController(
    pushToTalkController,
    () => overlayWindow,
    settingsStore,
    historyStore,
    () => mainWindow?.webContents.send(IPC.history.changed),
    ipcMain
  )
  registerPushToTalkIpc(pushToTalkController)

  registerBackendIpc(controller, () => [mainWindow, overlayWindow])
  // Logs sidecar state and the effective accelerator without needing devtools.
  controller.on('status', (status) => log.info(`backend: status ${JSON.stringify(status)}`))
  registerHistoryIpc(historyStore)
  registerSettingsIpc(
    settingsStore,
    (accelerator) => applyGlobalShortcut(accelerator, toggleRecordingFromHotkey),
    () => void controller.rebuild(),
    (pushToTalkSettings) => pushToTalkController?.applySettings(pushToTalkSettings)
  )
  registerModelManagerIpc(modelManager, () => mainWindow, controller)
  registerLogIpc(app.getPath('userData'))

  // Started after the backend so update traffic doesn't compete with engine startup.
  updateController = new UpdateController({
    platform: process.platform,
    isPackaged: app.isPackaged
  })
  registerUpdaterIpc(updateController, () => mainWindow)
  updateController.start()

  // Retry automatically when the selected model finishes downloading while the backend is in error.
  modelManager.on('progress', (progress) => {
    if (
      progress.state === 'done' &&
      progress.modelId === settingsStore.get().modelId &&
      controller.getStatus().state === 'error'
    ) {
      void controller.rebuild()
    }
  })

  void controller.rebuild()
  applyGlobalShortcut(settingsStore.get().hotkey, toggleRecordingFromHotkey)

  app.on('activate', function () {
    if (BrowserWindow.getAllWindows().length === 0) mainWindow = createWindow()
  })
})

// Backstop only (the overlay window is always open). The darwin guard is load-bearing:
// it keeps push-to-talk alive on macOS with no window open.
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

// Graceful path only: a killed main process skips this, which is why serve_gpu.py has its own
// parent watchdog (`BLURT_PARENT_PID`).
app.on('will-quit', () => {
  globalShortcut.unregisterAll()
  // Otherwise the icon lingers in the notification area until hovered.
  tray?.destroy()
  tray = null
  // Null if the app quit before ensureRuntime() resolved.
  backendController?.dispose()
  pushToTalkController?.dispose()
  // Only stops the recurring check; a downloaded update installs via `autoInstallOnAppQuit`.
  updateController?.dispose()
})
