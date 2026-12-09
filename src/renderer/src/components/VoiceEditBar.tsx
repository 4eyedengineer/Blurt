import { useState } from 'react'
import { MicIcon, StopIcon } from './Icons'
import './VoiceEditBar.css'

interface VoiceEditBarProps {
  disabled?: boolean
  /** True while a spoken instruction is being captured - see DictationPhase 'command-recording'. */
  recording?: boolean
  /** The spoken instruction as recognized so far, mirrored into the input as the user speaks. Empty once an edit has been applied. */
  spokenCommand?: string
  /** Starts/stops capturing a spoken instruction. When omitted, the mic button is not rendered at all. */
  onToggleRecording?: () => void
  onApply: (command: string) => void
}

/**
 * The instruction bar: type or speak an edit ("delete the last sentence") and it is applied to the transcript.
 * Spoken wording lands in the input rather than being applied: a misheard instruction rewrites the text with no way back,
 * so the user confirms (and can fix) it first.
 */
export function VoiceEditBar({
  disabled,
  recording,
  spokenCommand,
  onToggleRecording,
  onApply
}: VoiceEditBarProps): React.JSX.Element {
  const [command, setCommand] = useState('')

  // Mirror recognized speech into the input by adjusting during render (as SettingsScreen does for settings.hotkey), keyed off
  // the last value synced so a re-render can't overwrite typing and clearing upstream doesn't wipe a manual edit.
  // Seeded empty, not from the prop: seeding from it would mark a command present at mount as already synced and drop it.
  const [syncedSpoken, setSyncedSpoken] = useState('')
  const spoken = spokenCommand ?? ''
  if (spoken !== syncedSpoken) {
    setSyncedSpoken(spoken)
    if (spoken) setCommand(spoken)
  }

  const submit = (): void => {
    if (!command.trim()) return
    onApply(command.trim())
    setCommand('')
  }

  return (
    <div className="voice-edit-bar">
      <input
        type="text"
        placeholder='Voice edit command, e.g. "delete the last sentence"'
        value={command}
        // Stays typeable while recording so a half-heard instruction can be corrected without stopping.
        disabled={disabled && !recording}
        onChange={(e) => setCommand(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') submit()
        }}
      />
      {onToggleRecording && (
        <button
          type="button"
          className={`voice-edit-bar__mic${recording ? ' voice-edit-bar__mic--recording' : ''}`}
          // Must stay live while recording or there is no way to stop; `disabled` only governs the idle state.
          disabled={disabled && !recording}
          onClick={onToggleRecording}
          aria-pressed={recording ?? false}
          aria-label={recording ? 'Stop listening' : 'Speak the edit instruction'}
          title={recording ? 'Stop listening' : 'Speak the edit instruction'}
        >
          {recording ? <StopIcon width={16} height={16} /> : <MicIcon width={16} height={16} />}
        </button>
      )}
      <button type="button" disabled={disabled || !command.trim()} onClick={submit}>
        Apply
      </button>
    </div>
  )
}
