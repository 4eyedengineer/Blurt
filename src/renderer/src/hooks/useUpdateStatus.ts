import { useEffect, useState } from 'react'
import type { UpdateStatus } from '@shared/updater'

/** Opens on 'checking', not 'idle' (which renders "up to date" before any status has arrived), as UpdateController does. */
const INITIAL_STATUS: UpdateStatus = { state: 'checking' }

/** Tracks the main process's self-update state, for the Settings screen's Updates row. */
export function useUpdateStatus(): UpdateStatus {
  const [status, setStatus] = useState<UpdateStatus>(INITIAL_STATUS)

  useEffect(() => {
    let cancelled = false
    window.api.update.getStatus().then((initial) => {
      if (!cancelled) setStatus(initial)
    })
    const unsubscribe = window.api.update.onStatusChanged((next) => setStatus(next))
    return () => {
      cancelled = true
      unsubscribe()
    }
  }, [])

  return status
}
