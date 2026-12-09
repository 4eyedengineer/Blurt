import type { TransformMode } from './backend'

export type ModelId = 'gemma-4-e2b' | 'gemma-4-e4b' | 'gemma-4-12b'

/**
 * The backend the engine actually ended up on. Observed, never requested:
 * serve_gpu.py tries the GPU, falls back to CPU itself, and reports the result
 * on stdout (`BackendStatus.effectiveAccelerator`).
 */
export type Accelerator = 'cpu' | 'gpu'

/** Push-to-talk key. Stable ids rather than raw OS keycodes, so it is safe to persist and use in the renderer. */
export type PushToTalkKeyId = 'AltRight' | 'ControlRight' | 'F9'

/** Keys Settings offers, in display order. Ids only: labels are platform-dependent, so they come from `pttKeyLabel`. */
export const PTT_KEY_OPTIONS: PushToTalkKeyId[] = ['ControlRight', 'AltRight', 'F9']

/**
 * Platform-correct label for a key id (Mac keyboards say Control/Option).
 * `platform` is a parameter because this also runs in the renderer. The switch
 * has no `default` on purpose, so a new key id fails the typecheck here.
 */
export function pttKeyLabel(id: PushToTalkKeyId, platform: string): string {
  switch (id) {
    case 'ControlRight':
      return platform === 'darwin' ? 'Right Control' : 'Right Ctrl'
    case 'AltRight':
      return platform === 'darwin' ? 'Right Option' : 'Right Alt'
    case 'F9':
      return 'F9'
  }
}

export interface PushToTalkSettings {
  /** Master switch for global hold-to-talk. No-op if the native key hook failed to load (see PushToTalkStatus). */
  enabled: boolean
  key: PushToTalkKeyId
  /** Simulate the paste keystroke into the previously focused app after cleanup (the clipboard is always written). */
  autoPaste: boolean
  /**
   * Append one trailing space to the clipboard text so consecutive dictations
   * don't run together. Applies to manual pastes too; history stays unpadded.
   */
  trailingSpace: boolean
}

/**
 * Right Ctrl, not Right Alt: Windows treats a lone Alt press and release as
 * "activate the menu bar", which steals focus from the target field, and the
 * uiohook-napi hook is observational so cannot suppress it.
 */
export const DEFAULT_PUSH_TO_TALK_SETTINGS: PushToTalkSettings = {
  enabled: true,
  key: 'ControlRight',
  autoPaste: true,
  trailingSpace: true
}

/** Lets Settings explain why push-to-talk isn't working (see PushToTalkController.getAvailability()). */
export interface PushToTalkStatus {
  /** False if the uiohook-napi native module failed to load on this machine (see `reason`). */
  available: boolean
  reason: string | null
  platform: string
  /** True when /proc/version mentions "microsoft" (WSL) - see src/main/wsl.ts. */
  isWSL: boolean
  /** Only meaningful on linux; null elsewhere (paste injection there uses a different mechanism). */
  xdotoolAvailable: boolean | null
  /**
   * macOS Accessibility permission. The hook must not start without it
   * (it can crash Electron, SnosMe/uiohook-napi#24). Tri-state: `null` on
   * every platform but darwin, so Settings doesn't ask for a permission the OS lacks.
   */
  accessibilityGranted: boolean | null
}

/** Outcome of a clipboard write plus paste injection (src/main/paste.ts). */
export interface PasteOutcome {
  copied: boolean
  pasted: boolean
  message: string
}

export interface Settings {
  modelId: ModelId
  autoCopyOnCleanup: boolean
  customVocabulary: string[]
  /** Electron accelerator string, e.g. "Ctrl+Shift+Space". */
  hotkey: string
  pushToTalk: PushToTalkSettings
  /** Closing the main window keeps Blurt in the tray (on by default: push-to-talk needs the process alive). */
  runInBackground: boolean
  /** Whether the one-time "still running in the tray" hint has been shown. Not user-facing. */
  hasSeenTrayHint: boolean
  /**
   * Microphone `MediaDeviceInfo.deviceId`; empty means the system default.
   * Pinning matters: a vanished mic can silently fall back to a virtual device
   * that records silence, whereas a pinned device fails loudly.
   */
  inputDeviceId: string
}

export const DEFAULT_SETTINGS: Settings = {
  modelId: 'gemma-4-e2b',
  autoCopyOnCleanup: false,
  customVocabulary: [],
  hotkey: 'Ctrl+Shift+Space',
  pushToTalk: DEFAULT_PUSH_TO_TALK_SETTINGS,
  runInBackground: true,
  hasSeenTrayHint: false,
  inputDeviceId: ''
}

export type DictationDisplayMode = TransformMode | 'none'

export interface DictationEntry {
  id: string
  createdAt: number
  /** Raw ASR output, before the cleanup pass. */
  rawTranscript: string
  /** Cleaned transcript (filler words stripped, casing fixed). */
  cleanedText: string
  /** Whatever is currently shown for this entry (cleaned or transformed). */
  displayText: string
  /** Which transform (if any) produced displayText. */
  displayMode: DictationDisplayMode
  wordCount: number
  durationMs: number
  wpm: number
}

export type NewDictationEntry = Omit<DictationEntry, 'id' | 'createdAt'>
