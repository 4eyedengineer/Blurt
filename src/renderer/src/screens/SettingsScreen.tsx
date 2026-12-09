import { useEffect, useMemo, useRef, useState } from 'react'
import type { ModelId, PushToTalkStatus } from '@shared/types'
import { PTT_KEY_OPTIONS, pttKeyLabel } from '@shared/types'
import type { ModelCatalogEntry, ModelDownloadState } from '@shared/models'
import { MODEL_CATALOG } from '@shared/models'
import type { HardwareProbeResult } from '@shared/hardware'
import { checkModelRequirements, requiredDiskBytes } from '@shared/modelRequirements'
import { describeUpdateStatus } from '@shared/updater'
import { useSettings } from '../context/SettingsContext'
import { useModelManager } from '../hooks/useModelManager'
import { useBackendStatus } from '../hooks/useBackendStatus'
import { useHardwareInfo } from '../hooks/useHardwareInfo'
import { useAudioInputDevices } from '../hooks/useAudioInputDevices'
import { useUpdateStatus } from '../hooks/useUpdateStatus'
import { findMisrecognitions, formatCorrection, historyWordSuggestions } from '@shared/vocabulary'
import { isDictationInProgress, type DictationPhase } from '../hooks/useDictationSession'
import { Toggle } from '../components/Toggle'
import { formatBytes } from '../lib/format'
import './SettingsScreen.css'

/** Which model to pick (UI guidance; names come from `MODEL_CATALOG`). A total Record, so a catalog model without a tagline is a compile error. */
const MODEL_TAGLINES: Record<ModelId, string> = {
  'gemma-4-e2b': 'fastest',
  'gemma-4-e4b': 'balanced',
  'gemma-4-12b': 'best quality and slowest'
}

type HotkeyStatus = 'idle' | 'saved' | 'error' | 'unsaved'

function modelStateLabel(state: ModelDownloadState): string {
  switch (state) {
    case 'idle':
      return 'Not downloaded'
    case 'resolving':
      return 'Looking up download…'
    case 'downloading':
      return 'Downloading…'
    case 'done':
      return 'Installed'
    case 'error':
      return 'Download failed'
    case 'cancelled':
      return 'Cancelled'
    default:
      return state
  }
}

interface ModelRowProps {
  entry: ModelCatalogEntry
  selected: boolean
  onSelect: () => void
  models: ReturnType<typeof useModelManager>
  hardware: HardwareProbeResult | null
}

function ModelRow({
  entry,
  selected,
  onSelect,
  models,
  hardware
}: ModelRowProps): React.JSX.Element {
  const installed = models.installed.some((m) => m.modelId === entry.id)
  const progress = models.progress[entry.id]
  const busy = progress?.state === 'downloading' || progress?.state === 'resolving'
  const pct =
    progress?.totalBytes && progress.totalBytes > 0
      ? Math.min(100, Math.round((progress.receivedBytes / progress.totalBytes) * 100))
      : null
  // Real disk cost is the download plus the engine's caches (see modelRequirements.ts).
  const totalDiskNeeded = requiredDiskBytes(entry.approxSizeBytes)
  // hardware === null means "still probing" (can take seconds on Windows): show nothing rather than a false all-clear.
  const requirements = hardware ? checkModelRequirements(entry, hardware, { installed }) : null
  const blocked = !installed && !busy && (requirements?.blockers.length ?? 0) > 0

  return (
    <label className="settings-screen__radio">
      <input type="radio" name="model" checked={selected} onChange={onSelect} />
      <div className="settings-screen__model-row">
        <div>
          <span className="settings-screen__radio-title">
            {entry.label}, {MODEL_TAGLINES[entry.id]}
          </span>
          <span className="settings-screen__radio-desc">
            {progress?.state === 'error' && installed
              ? 'Installed'
              : modelStateLabel(progress?.state ?? 'idle')}{' '}
            · ~{formatBytes(totalDiskNeeded)} on disk
            {busy && pct !== null ? ` · ${pct}%` : ''}
          </span>
          {busy && (
            <div className="settings-screen__progress-track">
              <div className="settings-screen__progress-fill" style={{ width: `${pct ?? 8}%` }} />
            </div>
          )}
          {progress?.state === 'error' && progress.error && (
            <span
              className="settings-screen__status settings-screen__status--error"
              title={progress.detail}
            >
              {progress.error}
            </span>
          )}
          {requirements?.blockers.map((blocker) => (
            <span key={blocker} className="settings-screen__status settings-screen__status--error">
              {blocker}
            </span>
          ))}
          {requirements?.notes.map((note) => (
            <span key={note} className="settings-screen__hint">
              {note}
            </span>
          ))}
        </div>
        <div className="settings-screen__model-actions">
          {!installed && !busy && (
            <button
              type="button"
              disabled={blocked}
              title={blocked ? requirements?.blockers.join(' ') : undefined}
              onClick={(e) => {
                e.preventDefault()
                models.download(entry.id)
              }}
            >
              Download
            </button>
          )}
          {busy && (
            <button
              type="button"
              onClick={(e) => {
                e.preventDefault()
                models.cancelDownload(entry.id)
              }}
            >
              Cancel
            </button>
          )}
          {installed && !busy && (
            <button
              type="button"
              onClick={(e) => {
                e.preventDefault()
                models.remove(entry.id)
              }}
            >
              Delete
            </button>
          )}
        </div>
      </div>
    </label>
  )
}

/**
 * One labelled on/off row. The wrapping <label> is load-bearing: <button> is labelable, so clicking the row's text toggles
 * it (a <div> would shrink the hit target to the switch). `label` also goes to Toggle so the switch has its own accessible name.
 */
function SettingRow({
  label,
  checked,
  onChange
}: {
  label: string
  checked: boolean
  onChange: (checked: boolean) => void
}): React.JSX.Element {
  return (
    <label className="settings-screen__toggle-row">
      <strong>{label}</strong>
      <Toggle checked={checked} onChange={onChange} label={label} />
    </label>
  )
}

export function SettingsScreen({
  dictationPhase
}: {
  dictationPhase: DictationPhase
}): React.JSX.Element {
  const { settings, saveError, update, addVocabularyWord, removeVocabularyWord, updateHotkey } =
    useSettings()
  const updateStatus = useUpdateStatus()
  const models = useModelManager()
  const backendStatus = useBackendStatus()
  const hardware = useHardwareInfo()
  const inputDevices = useAudioInputDevices()
  const [vocabHeard, setVocabHeard] = useState('')
  const [vocabWanted, setVocabWanted] = useState('')
  /** Other spellings history has for the word just corrected - offered as a one-click follow-up, never applied on its own. */
  const [vocabAlso, setVocabAlso] = useState<{ wanted: string; words: string[] } | null>(null)
  /** Raw transcripts from history, read once on open. Raw, not cleaned: cleanup reflows, and matching needs the recogniser's exact word. */
  const [historyRaws, setHistoryRaws] = useState<string[]>([])

  useEffect(() => {
    let cancelled = false
    window.api.history
      .list()
      .then((entries) => {
        if (!cancelled) setHistoryRaws(entries.map((e) => e.rawTranscript).filter(Boolean))
      })
      // Suggestions are a convenience; losing them must not break the screen (both fields still take typed input).
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [])
  // Tokenising all of history is not cheap: do it when history loads, not on every keystroke.
  const wordSuggestions = useMemo(() => historyWordSuggestions(historyRaws), [historyRaws])
  const [hotkeyInput, setHotkeyInput] = useState(settings.hotkey)
  const [hotkeyStatus, setHotkeyStatus] = useState<HotkeyStatus>('idle')
  const [pttStatus, setPttStatus] = useState<PushToTalkStatus | null>(null)
  // Synchronous, unlike pttStatus (async, null on first render), so platform-specific copy is right on the first paint.
  const platform = window.electron.process.platform

  useEffect(() => {
    let cancelled = false
    window.api.pushToTalk.getStatus().then((status) => {
      if (!cancelled) setPttStatus(status)
    })
    return () => {
      cancelled = true
    }
  }, [])

  // Sync the hotkey field with settings changed elsewhere by adjusting during render (React's pattern for resetting state
  // on a prop change), not setState-in-effect.
  const [syncedHotkey, setSyncedHotkey] = useState(settings.hotkey)
  if (settings.hotkey !== syncedHotkey) {
    setSyncedHotkey(settings.hotkey)
    setHotkeyInput(settings.hotkey)
  }

  /**
   * Adds one correction: what Blurt writes, and what it should write instead. Two labelled fields because one box
   * could not say which word it wanted; the left is a word the user read in their own transcript, autocompleted from history.
   */
  const addCorrection = async (): Promise<void> => {
    const heard = vocabHeard.trim()
    const wanted = vocabWanted.trim()
    const entry = formatCorrection(heard, wanted)
    if (!entry) return

    // Left as typed when the save fails, so it can be tried again.
    if (!(await addVocabularyWord(entry))) return
    setVocabHeard('')
    setVocabWanted('')

    // Offered, never applied. Searching from the confirmed-wrong word is far safer than from the correct spelling
    // (which proposed rewriting every "proceed" for "Parakeet"), but it is still a fuzzy match the user can decline.
    const others = findMisrecognitions(heard, historyRaws).filter(
      (word) => word !== wanted.toLowerCase()
    )
    setVocabAlso({ wanted, words: others })
  }

  const acceptAlso = async (): Promise<void> => {
    if (!vocabAlso) return
    for (const heard of vocabAlso.words) {
      if (!(await addVocabularyWord(formatCorrection(heard, vocabAlso.wanted)))) return
    }
    setVocabAlso(null)
  }

  // Cleared on re-arm: two Saves inside the window left two timers, and the first cleared the second's status early.
  const hotkeyStatusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(
    () => () => {
      if (hotkeyStatusTimerRef.current) clearTimeout(hotkeyStatusTimerRef.current)
    },
    []
  )

  const saveHotkey = async (): Promise<void> => {
    const result = await updateHotkey(hotkeyInput.trim())
    setHotkeyStatus(result.ok ? 'saved' : result.saveFailed ? 'unsaved' : 'error')
    if (hotkeyStatusTimerRef.current) clearTimeout(hotkeyStatusTimerRef.current)
    hotkeyStatusTimerRef.current = setTimeout(() => {
      setHotkeyStatus('idle')
      hotkeyStatusTimerRef.current = null
    }, 2500)
  }

  /** Raises the macOS Accessibility prompt and re-arms push-to-talk if granted. Refreshes the whole status: granting can also start the hook. */
  const requestAccessibility = async (): Promise<void> => {
    const status = await window.api.pushToTalk.requestAccessibility()
    setPttStatus(status)
  }

  return (
    <section className="settings-screen">
      <h1>Settings</h1>

      {/* Pinned: this screen scrolls, and the save that failed may be far from the top. */}
      {saveError && (
        <p
          className="settings-screen__status settings-screen__status--error settings-screen__save-error"
          role="alert"
        >
          {saveError}
        </p>
      )}

      <div className="settings-screen__group">
        <h2>Model</h2>
        {/* First run: nothing else says a model download is required, and Blurt can't transcribe until it's done. */}
        {models.installed.length === 0 && (
          <p className="settings-screen__hint settings-screen__hint--callout">
            Download a model to start dictating.
          </p>
        )}
        <div className="settings-screen__radio-group">
          {MODEL_CATALOG.map((entry) => (
            <ModelRow
              key={entry.id}
              entry={entry}
              selected={settings.modelId === entry.id}
              onSelect={() => void update({ modelId: entry.id })}
              models={models}
              hardware={hardware}
            />
          ))}
        </div>
      </div>

      {/* Read-only: nothing to choose (see Accelerator in shared/types.ts). Shows only what the running engine reported, never a guess from a setting. */}
      {backendStatus.effectiveAccelerator && (
        <div className="settings-screen__group">
          {/* Plain markup, not a toggle-row: no control to label (and a <p> inside a <span> is invalid). */}
          <div className="settings-screen__engine">
            <strong>
              Running on {backendStatus.effectiveAccelerator === 'gpu' ? 'GPU' : 'CPU'}
            </strong>
            {/* Says what is true, not why: a CPU result also follows a GPU sidecar dying (see canRetryGpuFallbackOnCpu), and the fallback lasts until a restart. */}
            {backendStatus.effectiveAccelerator === 'cpu' && (
              <p className="settings-screen__hint">Restart Blurt to try the GPU again.</p>
            )}
          </div>
        </div>
      )}

      <div className="settings-screen__group">
        <h2>Microphone</h2>
        <select
          className="settings-screen__select"
          value={settings.inputDeviceId}
          onChange={(e) => void update({ inputDeviceId: e.target.value })}
        >
          <option value="">System default</option>
          {inputDevices.map((device) => (
            <option key={device.deviceId} value={device.deviceId}>
              {device.label}
            </option>
          ))}
          {/* A select with no matching option renders blank ("nothing chosen"), so keep an unplugged pinned mic as an entry. */}
          {settings.inputDeviceId &&
            !inputDevices.some((d) => d.deviceId === settings.inputDeviceId) && (
              <option value={settings.inputDeviceId}>Selected microphone (not connected)</option>
            )}
        </select>
      </div>

      {/* One group: "cleanup" is an internal name the UI never shows. */}
      <div className="settings-screen__group">
        <h2>Dictation</h2>
        <SettingRow
          label="Copy result automatically"
          checked={settings.autoCopyOnCleanup}
          onChange={(checked) => void update({ autoCopyOnCleanup: checked })}
        />

        <p className="settings-screen__field-label">Custom vocabulary</p>
        {/* The labels are the feature: naming both sides removes "which word do I type?". These never reach recognition (it gets only a WAV); they correct its output, so the left field can autocomplete from history. */}
        <p className="settings-screen__hint">Fix words Blurt gets wrong.</p>
        <div className="settings-screen__correction">
          <label>
            <span className="settings-screen__field-label">Blurt writes</span>
            <input
              type="text"
              list="vocab-history-words"
              value={vocabHeard}
              onChange={(e) => setVocabHeard(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void addCorrection()
              }}
            />
          </label>
          <span className="settings-screen__correction-arrow" aria-hidden="true">
            →
          </span>
          <label>
            <span className="settings-screen__field-label">I mean</span>
            <input
              type="text"
              value={vocabWanted}
              onChange={(e) => setVocabWanted(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void addCorrection()
              }}
            />
          </label>
          <button type="button" onClick={() => void addCorrection()}>
            Add
          </button>
        </div>
        {/* Native datalist: filters as you type, needs no state. Rarest words first - what a recogniser mangles is what it doesn't know. */}
        <datalist id="vocab-history-words">
          {wordSuggestions.map((word) => (
            <option key={word} value={word} />
          ))}
        </datalist>
        {vocabAlso && vocabAlso.words.length > 0 && (
          <p className="settings-screen__hint">
            Blurt has also written this as {vocabAlso.words.join(', ')}.{' '}
            <button
              type="button"
              className="settings-screen__logs-link"
              onClick={() => void acceptAlso()}
            >
              Fix those too
            </button>
          </p>
        )}
        <ul className="settings-screen__vocab-list">
          {settings.customVocabulary.map((word) => (
            <li key={word}>
              <span>{word}</span>
              <button
                type="button"
                onClick={() => void removeVocabularyWord(word)}
                aria-label={`Remove ${word}`}
              >
                ×
              </button>
            </li>
          ))}
          {settings.customVocabulary.length === 0 && (
            <li className="settings-screen__vocab-empty">No custom words yet.</li>
          )}
        </ul>
      </div>

      <div className="settings-screen__group">
        <h2>Push to talk</h2>
        <p className="settings-screen__hint">Hold a key anywhere to dictate.</p>

        {pttStatus && !pttStatus.available && (
          <p className="settings-screen__status settings-screen__status--error">
            Not available on this machine: {pttStatus.reason ?? 'unknown error'}.
          </p>
        )}
        {pttStatus?.isWSL && (
          <p className="settings-screen__hint">
            Under WSL, push-to-talk only sees WSLg-focused windows, not native Windows apps.
          </p>
        )}
        {pttStatus?.platform === 'linux' && pttStatus.xdotoolAvailable === false && (
          <p className="settings-screen__hint">
            <code>xdotool</code> not found - auto-paste will fail (text still lands on your
            clipboard).
          </p>
        )}
        {pttStatus?.platform === 'darwin' && pttStatus.accessibilityGranted === false && (
          <p className="settings-screen__hint">
            macOS blocks push-to-talk until Accessibility access is granted.{' '}
            <button type="button" onClick={() => void requestAccessibility()}>
              Open System Settings
            </button>
          </p>
        )}

        <SettingRow
          label="Enable push to talk"
          checked={settings.pushToTalk.enabled}
          onChange={(checked) =>
            void update({ pushToTalk: { ...settings.pushToTalk, enabled: checked } })
          }
        />

        <p className="settings-screen__field-label">Key</p>
        <div className="settings-screen__radio-group">
          {PTT_KEY_OPTIONS.map((keyId) => (
            <label key={keyId} className="settings-screen__radio">
              <input
                type="radio"
                name="ptt-key"
                checked={settings.pushToTalk.key === keyId}
                onChange={() => void update({ pushToTalk: { ...settings.pushToTalk, key: keyId } })}
              />
              <div>
                <span className="settings-screen__radio-title">{pttKeyLabel(keyId, platform)}</span>
                {/* The consequence, not the mechanism. */}
                {/* `platform`, not `pttStatus?.platform` (async, null on first paint), or the note fades in after its option. */}
                {keyId === 'AltRight' && platform === 'win32' && (
                  <span className="settings-screen__radio-desc">
                    Windows may move focus away when Alt is tapped on its own.
                  </span>
                )}
              </div>
            </label>
          ))}
        </div>

        <SettingRow
          label="Auto-paste"
          checked={settings.pushToTalk.autoPaste}
          onChange={(checked) =>
            void update({ pushToTalk: { ...settings.pushToTalk, autoPaste: checked } })
          }
        />

        <SettingRow
          label="End with a space"
          checked={settings.pushToTalk.trailingSpace}
          onChange={(checked) =>
            void update({ pushToTalk: { ...settings.pushToTalk, trailingSpace: checked } })
          }
        />
      </div>

      <div className="settings-screen__group">
        <h2>Background</h2>
        {/* Follows the toggle below (see the `close` handler in main/index.ts); say only the one that is true. */}
        <p className="settings-screen__hint">
          {settings.runInBackground
            ? `Closing the window keeps Blurt in the ${platform === 'darwin' ? 'menu bar' : 'tray'}; quit from its icon.`
            : 'Closing the window quits Blurt.'}
        </p>
        <SettingRow
          label="Keep running when closed"
          checked={settings.runInBackground}
          onChange={(checked) => void update({ runInBackground: checked })}
        />
      </div>

      <div className="settings-screen__group">
        <h2>Updates</h2>
        {/* Only what the updater has observed (see describeUpdateStatus). No "check now": a check already runs at startup and every few hours. */}
        <p className="settings-screen__hint">{describeUpdateStatus(updateStatus)}</p>
        {updateStatus.state === 'downloading' && (
          <div className="settings-screen__progress-track">
            <div
              className="settings-screen__progress-fill"
              style={{ width: `${updateStatus.percent ?? 0}%` }}
            />
          </div>
        )}
        {updateStatus.state === 'ready' && (
          <>
            {/* A shortcut (quitting applies the update anyway), held back mid-dictation: the global hotkey can start one from any tab. */}
            <button
              type="button"
              className="settings-screen__update-action"
              disabled={isDictationInProgress(dictationPhase)}
              onClick={() => void window.api.update.restartToInstall()}
            >
              Restart now
            </button>
            {/* A visible line, not a `title`: a disabled button fires no mouse events, so a tooltip never shows. */}
            {isDictationInProgress(dictationPhase) && (
              <p className="settings-screen__hint">Finish the current dictation first.</p>
            )}
          </>
        )}
      </div>

      <div className="settings-screen__group">
        <h2>Global hotkey</h2>
        <div className="settings-screen__inline-input">
          <input
            type="text"
            value={hotkeyInput}
            placeholder={platform === 'darwin' ? 'e.g. Cmd+Shift+Space' : 'e.g. Ctrl+Shift+Space'}
            onChange={(e) => setHotkeyInput(e.target.value)}
          />
          <button type="button" onClick={() => void saveHotkey()}>
            Save
          </button>
        </div>
        {hotkeyStatus === 'saved' && (
          <p className="settings-screen__status settings-screen__status--ok">Saved.</p>
        )}
        {hotkeyStatus === 'error' && (
          <p className="settings-screen__status settings-screen__status--error">
            Could not register - it may already be in use.
          </p>
        )}
        {hotkeyStatus === 'unsaved' && (
          <p className="settings-screen__status settings-screen__status--error">Not saved.</p>
        )}
      </div>
      <p>
        <button
          type="button"
          className="settings-screen__logs-link"
          onClick={() => void window.api.log.openFolder()}
        >
          Open logs folder
        </button>
      </p>
    </section>
  )
}
