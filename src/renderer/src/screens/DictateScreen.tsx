import { canShowOriginal, type UseDictationSession } from '../hooks/useDictationSession'
import { RecordButton } from '../components/RecordButton'
import { TransformBar } from '../components/TransformBar'
import { StatsBar } from '../components/StatsBar'
import { VoiceEditBar } from '../components/VoiceEditBar'
import { MicLevelMeter } from '../components/MicLevelMeter'
import { CopyIcon } from '../components/Icons'
import { DiffReveal } from '../components/DiffReveal'
import { useBackendStatus } from '../hooks/useBackendStatus'
import './DictateScreen.css'

const STATUS_LABEL: Record<UseDictationSession['phase'], string> = {
  // idle has no label: the transcript placeholder already says to press record.
  idle: '',
  recording: 'Listening…',
  finalizing: 'Finishing up…',
  cleaning: 'Cleaning up…',
  ready: 'Ready',
  transforming: 'Transforming…',
  'command-recording': 'Listening for an edit…',
  editing: 'Applying edit…'
}

export function DictateScreen({ session }: { session: UseDictationSession }): React.JSX.Element {
  const {
    phase,
    liveText,
    displayText,
    rawTranscript,
    displayMode,
    stats,
    copyFlash,
    sessionError,
    micLevel,
    streamPreview,
    reveal,
    spokenCommand,
    canRevert,
    showingRaw,
    toggleRecording,
    toggleCommandRecording,
    applyTransform,
    applyVoiceEdit,
    revertToCleaned,
    toggleShowRaw,
    copyShownText,
    startNew
  } = session

  const backendStatus = useBackendStatus()
  /** Nothing that reaches the model is offered unless the engine is serving: a dead button says it without an error message. */
  const backendReady = backendStatus.state === 'ready'

  const recording = phase === 'recording'
  /** Capturing a spoken edit instruction - the mic is live, but the transcript is not being replaced. */
  const commandRecording = phase === 'command-recording'
  const streamingLive = phase === 'recording' || phase === 'finalizing'
  const rewriting = phase === 'cleaning' || phase === 'transforming' || phase === 'editing'
  const busy = rewriting || phase === 'finalizing'
  // Revert / Show original are off while text streams or is rewritten, as TransformBar and VoiceEditBar already are.
  const toolbarActionsDisabled = recording || commandRecording || busy
  // See canShowOriginal.
  const showOriginalAvailable = canShowOriginal({ rawTranscript, displayText })
  const showOriginalLabel = showingRaw
    ? 'Show the edited transcript'
    : 'Show the original transcript'
  // While streaming, text updates immediately with no transition; only the shimmer/caret animate.
  const shownText = streamingLive
    ? liveText
    : phase === 'cleaning'
      ? streamPreview || rawTranscript
      : phase === 'transforming' || phase === 'editing'
        ? streamPreview || displayText
        : showingRaw
          ? rawTranscript
          : displayText
  const showCaret = streamingLive || rewriting
  const placeholder = recording ? 'Listening for speech…' : 'Press record to start dictating.'

  return (
    <section className="dictate-screen">
      <header className="dictate-screen__header">
        <div>
          <h1>Dictate</h1>
          {STATUS_LABEL[phase] && <p className="dictate-screen__status">{STATUS_LABEL[phase]}</p>}
        </div>
        {displayText && phase === 'ready' && (
          <button type="button" className="dictate-screen__new" onClick={startNew}>
            New dictation
          </button>
        )}
      </header>

      <div className="dictate-screen__record">
        {/* Disabled during a spoken edit: both share one audio capture and session id, so a dictation would tear the command's session away. */}
        <RecordButton
          recording={recording}
          disabled={busy || commandRecording || (!backendReady && !recording)}
          onToggle={toggleRecording}
        />
      </div>

      {/* Shown for a spoken edit too: same microphone. */}
      {(recording || commandRecording) && <MicLevelMeter level={micLevel} />}

      {/* Why the record button is dead, in one short sentence (the engine's detail is on the status pill title and in the log).
          Hidden mid-dictation (status stale) and when sessionError is up: a failed call rejects with this same sentence, so both would render. */}
      {backendStatus.state === 'error' &&
        backendStatus.message &&
        !recording &&
        !busy &&
        !sessionError && <p className="dictate-screen__warning">{backendStatus.message}</p>}

      {sessionError && <p className="dictate-screen__warning">{sessionError}</p>}

      <div className="dictate-screen__transcript-wrap">
        <div className="dictate-screen__transcript-toolbar">
          <span>
            {showingRaw ? 'Original transcript' : recording ? 'Live transcript' : 'Transcript'}
          </span>
          <div className="dictate-screen__transcript-actions">
            {canRevert && (
              <button
                type="button"
                className="dictate-screen__toolbar-btn"
                disabled={toolbarActionsDisabled}
                onClick={() => void revertToCleaned()}
                title="Revert to the original cleaned text"
                aria-label="Revert to the original cleaned text"
              >
                Revert
              </button>
            )}
            {showOriginalAvailable && (
              <button
                type="button"
                className="dictate-screen__toolbar-btn"
                disabled={toolbarActionsDisabled}
                onClick={toggleShowRaw}
                title={showOriginalLabel}
                aria-label={showOriginalLabel}
              >
                {showingRaw ? 'Show edited' : 'Show original'}
              </button>
            )}
            <button
              type="button"
              className="dictate-screen__toolbar-btn"
              disabled={!displayText || recording}
              onClick={() => void copyShownText()}
            >
              <CopyIcon width={16} height={16} />
              {copyFlash ? 'Copied!' : 'Copy'}
            </button>
          </div>
        </div>
        <div
          className={[
            'dictate-screen__transcript',
            !shownText && !reveal && 'dictate-screen__transcript--empty',
            (phase === 'cleaning' || phase === 'transforming') &&
              !streamPreview &&
              'dictate-screen__transcript--busy'
          ]
            .filter(Boolean)
            .join(' ')}
        >
          {reveal ? (
            <DiffReveal tokens={reveal} />
          ) : shownText ? (
            <>
              {shownText}
              {showCaret && <span className="stream-caret" aria-hidden="true" />}
            </>
          ) : (
            placeholder
          )}
        </div>
      </div>

      {/* Both reach the model, so both follow the record button. */}
      <TransformBar
        activeMode={displayMode}
        disabled={!displayText || recording || commandRecording || !backendReady}
        busy={busy}
        onTransform={(mode) => void applyTransform(mode)}
      />

      <VoiceEditBar
        disabled={!displayText || recording || busy || !backendReady}
        recording={commandRecording}
        spokenCommand={spokenCommand}
        onToggleRecording={toggleCommandRecording}
        onApply={(cmd) => void applyVoiceEdit(cmd)}
      />

      <StatsBar stats={stats} />
    </section>
  )
}
