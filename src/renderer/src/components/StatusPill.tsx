import type { BackendStatus } from '@shared/backend'
import './StatusPill.css'

const LABELS: Record<BackendStatus['state'], string> = {
  starting: 'Starting…',
  ready: 'Ready',
  error: 'Error'
}

/** Only appended once the sidecar's engine truthfully reports its backend (see BackendStatus.effectiveAccelerator) - never guessed from the requested setting. */
function acceleratorSuffix(status: BackendStatus): string {
  return status.state === 'ready' && status.effectiveAccelerator
    ? ` · ${status.effectiveAccelerator.toUpperCase()}`
    : ''
}

/**
 * Splits a trailing download percentage ("Language model… 42%") from its text. The label ellipsizes
 * in the narrow sidebar, and the percentage is the part that must never be what gets cut.
 */
function splitPercent(label: string): { text: string; percent: string | null } {
  const match = /^(.*\S)\s+(\d{1,3}%)$/.exec(label)
  return match ? { text: match[1], percent: match[2] } : { text: label, percent: null }
}

export function StatusPill({ status }: { status: BackendStatus }): React.JSX.Element {
  // While starting, the engine's progress line (e.g. the speech-model download percentage) is the truthful label.
  const label =
    status.state === 'starting' && status.message
      ? status.message
      : `${LABELS[status.state]}${acceleratorSuffix(status)}`
  // The engine's own words on hover: the only place `detail` reaches the UI (elsewhere shows `message`), for debugging.
  const title = status.detail ?? status.message ?? label
  const { text, percent } = splitPercent(label)
  return (
    <div className={`status-pill status-pill--${status.state}`} title={title}>
      <span className="status-pill__dot" />
      <span className="status-pill__label">
        <span className="status-pill__text">{text}</span>
        {percent && (
          <>
            {' '}
            <span className="status-pill__percent">{percent}</span>
          </>
        )}
      </span>
    </div>
  )
}
