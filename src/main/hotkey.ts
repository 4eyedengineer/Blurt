import { globalShortcut } from 'electron'
import { log } from './log'

/** The accelerator currently bound, or null. Only set after a successful register. */
let registered: string | null = null

/**
 * (Re-)registers the global toggle shortcut. The new accelerator is registered
 * before the old one is released, so a failure leaves the working binding intact.
 */
export function applyGlobalShortcut(accelerator: string, onTrigger: () => void): boolean {
  if (accelerator === registered) return true

  const kept = registered ? ` - keeping "${registered}"` : ''
  let ok: boolean
  try {
    ok = globalShortcut.register(accelerator, onTrigger)
  } catch (err) {
    log.error(
      `hotkey: error registering "${accelerator}": ` +
        `${err instanceof Error ? err.message : String(err)}${kept}`
    )
    return false
  }
  if (!ok) {
    // Electron returns false for another spelling of the binding we already hold
    // ("Control+" vs "Ctrl+"); it is still ours, so don't release the old string below.
    if (globalShortcut.isRegistered(accelerator)) {
      log.info(
        `hotkey: "${accelerator}" is already registered${registered ? ` as "${registered}"` : ''}`
      )
      registered = accelerator
      return true
    }
    log.error(`hotkey: failed to register "${accelerator}" (already in use by another app?)${kept}`)
    return false
  }

  if (registered) globalShortcut.unregister(registered)
  registered = accelerator
  return true
}
