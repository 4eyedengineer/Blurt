import type { PushToTalkKeyId } from '../../shared/types'

/**
 * uiohook-napi keycodes (`UiohookKey`). Hardcoded because importing the
 * package dlopen()s its native addon, which can throw; plain data stays usable
 * and testable when it can't load (see uiohookLoader.ts).
 */
export const PTT_KEYCODES: Record<PushToTalkKeyId, number> = {
  AltRight: 0x0e38,
  ControlRight: 0x0e1d,
  F9: 0x0043
}

/** Holds shorter than this are accidental taps and are discarded. */
export const PTT_DEBOUNCE_MS = 250

/** Pure predicate, separate from the controller for testing. */
export function isAccidentalTap(holdMs: number): boolean {
  return holdMs < PTT_DEBOUNCE_MS
}
