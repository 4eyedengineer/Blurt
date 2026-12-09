import { useCallback, useEffect, useRef, useState } from 'react'
import type { DictationEntry } from '@shared/types'
import { formatTimestamp } from '../lib/format'
import { copyToClipboard } from '../lib/clipboard'
import { errorMessage } from '../lib/errorMessage'
import { bestText, canRevertToCleaned } from '../lib/historyEntry'
import { CopyIcon, SearchIcon, TrashIcon } from '../components/Icons'
import './HistoryScreen.css'

/** How long a failed write stays on screen if nothing succeeds first. */
const ERROR_MS = 6000

interface HistoryScreenProps {
  onOpenEntry: (entry: DictationEntry) => void
}

export function HistoryScreen({ onOpenEntry }: HistoryScreenProps): React.JSX.Element {
  const [entries, setEntries] = useState<DictationEntry[]>([])
  const [query, setQuery] = useState('')
  const [loading, setLoading] = useState(true)

  const refresh = useCallback(async (q: string) => {
    const result = q.trim() ? await window.api.history.search(q) : await window.api.history.list()
    setEntries(result)
    setLoading(false)
  }, [])

  useEffect(() => {
    const handle = setTimeout(() => {
      void refresh(query)
    }, 150)
    return () => clearTimeout(handle)
  }, [query, refresh])

  // Push-to-talk dictations are written by the main process, so refresh when history changes under an open screen.
  useEffect(() => {
    return window.api.history.onChanged(() => void refresh(query))
  }, [query, refresh])

  // Main rejects a write that missed disk: logged and shown here (not an unhandled rejection), cleared by a later success or after a few seconds.
  const [error, setError] = useState<string | null>(null)
  const errorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(
    () => () => {
      if (errorTimerRef.current) clearTimeout(errorTimerRef.current)
    },
    []
  )
  const clearError = useCallback(() => {
    if (errorTimerRef.current) clearTimeout(errorTimerRef.current)
    errorTimerRef.current = null
    setError(null)
  }, [])
  const showError = useCallback(
    (action: string, err: unknown) => {
      const reason = errorMessage(err)
      window.api.log.rendererError(`could not ${action} a history entry: ${reason}`)
      clearError()
      setError(`Could not ${action}: ${reason}`)
      errorTimerRef.current = setTimeout(clearError, ERROR_MS)
    },
    [clearError]
  )

  const remove = useCallback(
    async (id: string) => {
      try {
        await window.api.history.remove(id)
      } catch (err) {
        showError('delete', err)
        return
      }
      clearError()
      setEntries((prev) => prev.filter((entry) => entry.id !== id))
    },
    [clearError, showError]
  )

  const [copiedId, setCopiedId] = useState<string | null>(null)

  const copy = useCallback(async (entry: DictationEntry) => {
    const ok = await copyToClipboard(bestText(entry))
    if (!ok) return
    setCopiedId(entry.id)
    // Another row's copy may land before this fires: only clear the flash if this row still shows it.
    setTimeout(() => setCopiedId((current) => (current === entry.id ? null : current)), 1500)
  }, [])

  // Restores the cleaned original (no model call). save() resolves with the updated row, patched into local state like `remove` above.
  const revert = useCallback(
    async (entry: DictationEntry) => {
      let updated: DictationEntry
      try {
        updated = await window.api.history.save({
          id: entry.id,
          rawTranscript: entry.rawTranscript,
          cleanedText: entry.cleanedText,
          displayText: entry.cleanedText,
          displayMode: 'none',
          wordCount: entry.wordCount,
          durationMs: entry.durationMs,
          wpm: entry.wpm
        })
      } catch (err) {
        showError('revert', err)
        return
      }
      clearError()
      setEntries((prev) => prev.map((e) => (e.id === updated.id ? updated : e)))
    },
    [clearError, showError]
  )

  return (
    <section className="history-screen">
      <header className="history-screen__header">
        <h1>History</h1>
        <div className="history-screen__search">
          <SearchIcon width={16} height={16} />
          <input
            type="text"
            placeholder="Search dictations…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
      </header>

      {error && (
        <p className="history-screen__error" role="alert">
          {error}
        </p>
      )}

      {!loading && entries.length === 0 && (
        <p className="history-screen__empty">
          {query
            ? 'No dictations match your search.'
            : 'No dictations yet - start recording to build history.'}
        </p>
      )}

      <ul className="history-screen__list">
        {entries.map((entry) => (
          <li key={entry.id} className="history-screen__item">
            {/* Spans, not <p>/<div>: a <button> may only contain phrasing content. */}
            <button
              type="button"
              className="history-screen__item-main"
              onClick={() => onOpenEntry(entry)}
            >
              <span className="history-screen__item-text">{bestText(entry)}</span>
              <span className="history-screen__item-meta">
                <span>{formatTimestamp(entry.createdAt)}</span>
                <span>{entry.wordCount} words</span>
                <span>{entry.wpm} wpm</span>
                {entry.displayMode !== 'none' && (
                  <span className="history-screen__badge">{entry.displayMode}</span>
                )}
              </span>
            </button>
            {/* Siblings of item-main, not nested: a <button> can't contain another interactive element, and a click here never bubbles through item-main's onClick, so no stopPropagation. */}
            <div className="history-screen__actions">
              <button
                type="button"
                className={
                  copiedId === entry.id
                    ? 'history-screen__action history-screen__action--copied'
                    : 'history-screen__action'
                }
                aria-label="Copy dictation"
                onClick={() => void copy(entry)}
              >
                {copiedId === entry.id ? 'Copied' : <CopyIcon width={16} height={16} />}
              </button>
              {canRevertToCleaned(entry) && (
                <button
                  type="button"
                  className="history-screen__action"
                  aria-label="Revert to original"
                  title="Revert to the original cleaned text"
                  onClick={() => void revert(entry)}
                >
                  Revert
                </button>
              )}
              <button
                type="button"
                className="history-screen__action history-screen__delete"
                aria-label="Delete dictation"
                onClick={() => void remove(entry.id)}
              >
                <TrashIcon width={16} height={16} />
              </button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  )
}
