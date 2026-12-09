/** The slice of 'uiohook-napi' we use, typed by hand so no static `import` makes the native dlopen() a hard dependency. */
export interface UiohookKeyboardEventLike {
  keycode: number
}

export interface UiohookInstanceLike {
  start(): void
  stop(): void
  on(event: 'keydown' | 'keyup', listener: (e: UiohookKeyboardEventLike) => void): unknown
  removeListener(
    event: 'keydown' | 'keyup',
    listener: (e: UiohookKeyboardEventLike) => void
  ): unknown
}

export interface UiohookModuleLike {
  uIOhook: UiohookInstanceLike
}

export type UiohookLoadResult =
  { ok: true; module: UiohookModuleLike } | { ok: false; error: string }

/**
 * Loads uiohook-napi defensively: it dlopen()s a native addon at require-time,
 * which throws when no compatible prebuild exists (e.g. old glibc). Callers
 * must treat push-to-talk as optional based on the result.
 */
export function loadUiohook(): UiohookLoadResult {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- see doc comment: must be catchable, not a static import
    const mod = require('uiohook-napi') as UiohookModuleLike
    if (!mod?.uIOhook) {
      return { ok: false, error: 'uiohook-napi loaded but did not export uIOhook' }
    }
    return { ok: true, module: mod }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}
