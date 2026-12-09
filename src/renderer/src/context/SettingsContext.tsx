import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { DEFAULT_SETTINGS, type Settings } from '@shared/types'
import { addVocabularyEntry, removeVocabularyEntry } from '@shared/vocabulary'
import { errorMessage } from '../lib/errorMessage'

/** How long a failed save stays on screen if nothing saves successfully first. */
const SAVE_ERROR_MS = 6000

interface SettingsContextValue {
  settings: Settings
  loading: boolean
  /** Why the last save failed, ready to show, or null. Cleared by the next successful save or after a few seconds. */
  saveError: string | null
  /** The writes below never reject: a failure is logged, put in `saveError`, and returned as `false` (or `ok: false`) so the caller can undo optimistic UI. */
  update: (patch: Partial<Settings>) => Promise<boolean>
  addVocabularyWord: (word: string) => Promise<boolean>
  removeVocabularyWord: (word: string) => Promise<boolean>
  updateHotkey: (accelerator: string) => Promise<{ ok: boolean; saveFailed?: boolean }>
}

const SettingsContext = createContext<SettingsContextValue | null>(null)

export function SettingsProvider({ children }: { children: ReactNode }): React.JSX.Element {
  const [settings, setSettings] = useState<Settings>(DEFAULT_SETTINGS)
  // Latest committed settings, so a loop of awaited vocabulary writes builds on the last one, not a stale render.
  const settingsRef = useRef<Settings>(DEFAULT_SETTINGS)
  const [loading, setLoading] = useState(true)
  const [saveError, setSaveError] = useState<string | null>(null)
  const saveErrorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const commit = useCallback((next: Settings) => {
    settingsRef.current = next
    setSettings(next)
  }, [])

  useEffect(() => {
    let cancelled = false
    window.api.settings.get().then((loaded) => {
      if (!cancelled) {
        commit(loaded)
        setLoading(false)
      }
    })
    return () => {
      cancelled = true
    }
  }, [commit])

  useEffect(
    () => () => {
      if (saveErrorTimerRef.current) clearTimeout(saveErrorTimerRef.current)
    },
    []
  )

  /** Runs one store write. Resolves with its result, or null once the failure is logged and shown (main rejects a write that missed disk; callers' `void update(...)` would otherwise leave an unhandled rejection). */
  const write = useCallback(async <T,>(what: string, run: () => Promise<T>): Promise<T | null> => {
    if (saveErrorTimerRef.current) {
      clearTimeout(saveErrorTimerRef.current)
      saveErrorTimerRef.current = null
    }
    try {
      const result = await run()
      setSaveError(null)
      return result
    } catch (err) {
      const reason = errorMessage(err)
      window.api.log.rendererError(`could not save ${what}: ${reason}`)
      setSaveError(`Could not save: ${reason}`)
      saveErrorTimerRef.current = setTimeout(() => {
        setSaveError(null)
        saveErrorTimerRef.current = null
      }, SAVE_ERROR_MS)
      return null
    }
  }, [])

  const save = useCallback(
    async (what: string, patch: Partial<Settings>) => {
      const next = await write(what, () => window.api.settings.update(patch))
      if (!next) return false
      commit(next)
      return true
    },
    [write, commit]
  )

  const update = useCallback((patch: Partial<Settings>) => save('settings', patch), [save])

  const addVocabularyWord = useCallback(
    async (word: string) => {
      const current = settingsRef.current.customVocabulary
      const next = addVocabularyEntry(current, word)
      if (next === current) return true
      return save('a vocabulary word', { customVocabulary: next })
    },
    [save]
  )

  const removeVocabularyWord = useCallback(
    (word: string) =>
      save('a vocabulary change', {
        customVocabulary: removeVocabularyEntry(settingsRef.current.customVocabulary, word)
      }),
    [save]
  )

  const updateHotkey = useCallback(
    async (accelerator: string) => {
      const result = await write('the hotkey', () => window.api.settings.updateHotkey(accelerator))
      if (!result) return { ok: false, saveFailed: true }
      if (result.ok) {
        commit({ ...settingsRef.current, hotkey: accelerator })
      }
      return result
    },
    [write, commit]
  )

  const value = useMemo<SettingsContextValue>(
    () => ({
      settings,
      loading,
      saveError,
      update,
      addVocabularyWord,
      removeVocabularyWord,
      updateHotkey
    }),
    [settings, loading, saveError, update, addVocabularyWord, removeVocabularyWord, updateHotkey]
  )

  return <SettingsContext.Provider value={value}>{children}</SettingsContext.Provider>
}

// eslint-disable-next-line react-refresh/only-export-components -- hook is intentionally colocated with its provider
export function useSettings(): SettingsContextValue {
  const ctx = useContext(SettingsContext)
  if (!ctx) throw new Error('useSettings must be used within a SettingsProvider')
  return ctx
}
