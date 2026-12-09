import './MicLevelMeter.css'

export interface MicLevelMeterProps {
  /** Normalized 0-1 mic input level (see useAudioCapture's `level`). */
  level: number
}

/** Live bar meter from the RMS of the PCM chunks in useAudioCapture: shows the mic is delivering audio, not the silent buffer that makes LitertBackend hallucinate (see its 'no_audio' guard). */
export function MicLevelMeter({ level }: MicLevelMeterProps): React.JSX.Element {
  // Boosted: speech RMS is a small fraction of full scale, so 1:1 would look flat.
  const pct = Math.max(2, Math.min(100, level * 100 * 5))
  return (
    <div
      className="mic-level-meter"
      role="meter"
      aria-label="Microphone input level"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(pct)}
    >
      <div className="mic-level-meter__fill" style={{ width: `${pct}%` }} />
    </div>
  )
}
