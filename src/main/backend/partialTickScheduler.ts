/**
 * The rule for when `LitertBackend.pushAudio` may fire the next partial tick, factored out so it is
 * unit-testable with an injectable clock. `msSinceSnapshot` keeps accruing while a tick is in
 * flight, so without `minIdleGapMs` a slow tick would be followed at once by another; counting the
 * gap from a tick's completion makes slow hardware settle at a slower, stable cadence.
 */
export interface PartialTickGateState {
  /** ms of new audio that has arrived since the currently-in-flight (or most recently completed) tick took its buffer snapshot. */
  msSinceSnapshot: number
  /** Whether a partial tick is currently in flight (never launch a second one concurrently). */
  tickInFlight: boolean
  /** Wall-clock time (per the caller's clock) the most recently completed tick finished, or null if none has ever completed. */
  lastCompletionAtMs: number | null
}

export interface PartialTickGateParams {
  /** ms of new audio required since the last snapshot before a tick is even considered. */
  intervalMs: number
  /** Minimum real-world ms required between a tick's completion and the next tick's launch. */
  minIdleGapMs: number
  /** Current wall-clock time, from the caller's (injectable, for tests) clock. */
  nowMs: number
}

/** Pure yes/no: should a new partial tick launch right now? */
export function shouldLaunchPartialTick(
  state: PartialTickGateState,
  params: PartialTickGateParams
): boolean {
  if (state.tickInFlight) return false
  if (state.msSinceSnapshot < params.intervalMs) return false
  if (
    state.lastCompletionAtMs !== null &&
    params.nowMs - state.lastCompletionAtMs < params.minIdleGapMs
  ) {
    return false
  }
  return true
}
