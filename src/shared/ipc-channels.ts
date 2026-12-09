/** IPC channel names shared by the preload script and the main-process handlers. */
export const IPC = {
  backend: {
    startSession: 'backend:start-session',
    pushAudio: 'backend:push-audio',
    endSession: 'backend:end-session',
    cleanup: 'backend:cleanup',
    transform: 'backend:transform',
    voiceEdit: 'backend:voice-edit',
    partialTranscript: 'backend:partial-transcript', // main -> renderer event
    sessionError: 'backend:session-error', // main -> renderer event
    getStatus: 'backend:get-status',
    statusChanged: 'backend:status-changed', // main -> renderer event
    /** main -> renderer event: incremental text for a cleanup/transform/voiceEdit call, keyed by its operationId. */
    textStreamProgress: 'backend:text-stream-progress'
  },
  history: {
    list: 'history:list',
    search: 'history:search',
    save: 'history:save',
    remove: 'history:remove',
    /** main -> renderer: history was written outside the Dictate screen (overlay), so re-read it. */
    changed: 'history:changed'
  },
  settings: {
    get: 'settings:get',
    update: 'settings:update',
    updateHotkey: 'settings:hotkey-update'
  },
  hotkey: {
    toggleRecording: 'hotkey:toggle-recording' // main -> renderer event
  },
  models: {
    list: 'models:list',
    download: 'models:download',
    cancelDownload: 'models:cancel-download',
    remove: 'models:remove',
    progress: 'models:progress', // main -> renderer event
    /** RAM/disk/GPU facts for this machine. */
    hardware: 'models:hardware'
  },
  pushToTalk: {
    getStatus: 'push-to-talk:get-status',
    /** Raises the macOS Accessibility prompt, then re-checks and starts the hook if granted. */
    requestAccessibility: 'push-to-talk:request-accessibility'
  },
  update: {
    getStatus: 'update:get-status',
    statusChanged: 'update:status-changed', // main -> renderer event
    /** Quits and runs the downloaded installer; user-initiated only. */
    restartToInstall: 'update:restart-to-install'
  },
  log: {
    /** renderer -> main: report a renderer-side failure to main.log. */
    rendererError: 'log:renderer-error',
    rendererInfo: 'log:renderer-info',
    openFolder: 'log:open-folder'
  },
  overlay: {
    pttStart: 'overlay:ptt-start', // main -> overlay renderer: key was pressed, start dictating
    pttStop: 'overlay:ptt-stop', // main -> overlay renderer: key was released, stop + clean up
    pttCancel: 'overlay:ptt-cancel', // main -> overlay renderer: accidental tap (<250ms), abort
    reset: 'overlay:reset', // main -> overlay renderer: auto-hide finished, go back to idle
    result: 'overlay:result', // overlay renderer -> main: cleaned text ready to copy/paste
    pasteStatus: 'overlay:paste-status' // main -> overlay renderer: clipboard/paste outcome
  }
} as const
