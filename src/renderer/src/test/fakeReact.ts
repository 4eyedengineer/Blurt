/**
 * A just-enough stand-in for React's hooks, so a hook can be rendered - and
 * re-rendered - in this suite's plain node environment, which has no DOM and
 * no renderer. It models what the hooks under test rely on: state that
 * survives between renders (keyed by call order, as in React), `useCallback`
 * and `useEffect` honouring their dependency arrays, and effect cleanups.
 *
 * Wire it in with
 *
 *   vi.mock('react', async () => (await import('../test/fakeReact')).fakeReact)
 *
 * then call `renderHook(() => useThing())`. Setting state does not re-render by
 * itself - the test calls `rerender()` - which is what lets a test say exactly
 * how many renders happened and assert on what each one did.
 */

type Deps = readonly unknown[] | undefined

interface EffectSlot {
  deps: Deps
  cleanup: (() => void) | void
}

let slots: unknown[] = []
let cursor = 0
let pendingEffects: Array<() => void> = []

const sameDeps = (a: Deps, b: Deps): boolean =>
  a !== undefined &&
  b !== undefined &&
  a.length === b.length &&
  a.every((v, i) => Object.is(v, b[i]))

function useRef<T>(initial: T): { current: T } {
  const i = cursor++
  if (!(i in slots)) slots[i] = { current: initial }
  return slots[i] as { current: T }
}

function useState<T>(initial: T): [T, (next: T | ((prev: T) => T)) => void] {
  const i = cursor++
  if (!(i in slots)) slots[i] = { value: initial }
  const slot = slots[i] as { value: T }
  return [
    slot.value,
    (next) => {
      slot.value = typeof next === 'function' ? (next as (prev: T) => T)(slot.value) : next
    }
  ]
}

function useReducer<S, A>(
  reducer: (state: S, action: A) => S,
  initial: S
): [S, (action: A) => void] {
  const i = cursor++
  if (!(i in slots)) slots[i] = { value: initial }
  const slot = slots[i] as { value: S }
  return [
    slot.value,
    (action) => {
      slot.value = reducer(slot.value, action)
    }
  ]
}

function useCallback<T>(fn: T, deps: Deps): T {
  const i = cursor++
  const slot = slots[i] as { fn: T; deps: Deps } | undefined
  if (slot && sameDeps(slot.deps, deps)) return slot.fn
  slots[i] = { fn, deps }
  return fn
}

function useEffect(effect: () => (() => void) | void, deps?: Deps): void {
  const i = cursor++
  const slot = slots[i] as EffectSlot | undefined
  if (slot && sameDeps(slot.deps, deps)) return
  const next: EffectSlot = { deps, cleanup: undefined }
  slots[i] = next
  pendingEffects.push(() => {
    slot?.cleanup?.()
    next.cleanup = effect()
  })
}

export const fakeReact = { useRef, useState, useReducer, useCallback, useEffect }

/** Renders `hook` once; `rerender()` renders it again against the same state. */
export function renderHook<T>(hook: () => T): {
  result: () => T
  rerender: () => T
  unmount: () => void
} {
  slots = []
  let latest!: T
  const render = (): T => {
    cursor = 0
    pendingEffects = []
    latest = hook()
    const effects = pendingEffects
    pendingEffects = []
    effects.forEach((run) => run())
    return latest
  }
  render()
  return {
    result: () => latest,
    rerender: render,
    unmount: () => {
      slots.forEach((slot) => (slot as Partial<EffectSlot> | undefined)?.cleanup?.())
    }
  }
}
