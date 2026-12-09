import { log } from '../log'

/**
 * Runs a store write on behalf of an IPC handler. The store already logs the
 * file path when a write fails; this adds which operation it was, then
 * rethrows so the renderer's `invoke` rejects and nothing is reported as saved.
 */
export function persist<T>(operation: string, write: () => T): T {
  try {
    return write()
  } catch (err) {
    log.error(`ipc: ${operation} failed: ${err instanceof Error ? err.message : String(err)}`)
    throw err
  }
}
