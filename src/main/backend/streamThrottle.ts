/**
 * Batches a rapidly-updating "latest full text" stream down to at most one `emit` per `intervalMs`,
 * so token-by-token streaming does not spam the renderer over IPC. The first push after an idle
 * interval emits at once; faster pushes schedule one trailing emit with the latest text. `push`
 * carries the whole text so far, since each result replaces the one before. Injectable clock for tests.
 */
export interface ThrottledTextEmitterOptions {
  /** Minimum ms between consecutive `emit` calls. */
  intervalMs: number
  /** Called with the latest pushed text, at most once per `intervalMs`. */
  emit: (text: string) => void
  /** Injectable clock, for tests. Defaults to `Date.now`. */
  now?: () => number
}

export class ThrottledTextEmitter {
  private readonly intervalMs: number
  private readonly emitFn: (text: string) => void
  private readonly now: () => number
  private latest = ''
  private lastEmitAt = -Infinity
  private timer: ReturnType<typeof setTimeout> | null = null

  constructor(options: ThrottledTextEmitterOptions) {
    this.intervalMs = options.intervalMs
    this.emitFn = options.emit
    this.now = options.now ?? Date.now
  }

  /** Records the latest text; emits at once if the window has elapsed since the last emit, else schedules one trailing emit. */
  push(text: string): void {
    this.latest = text
    if (this.timer) return // a trailing emit is already scheduled - it will pick up `latest` when it fires

    const elapsed = this.now() - this.lastEmitAt
    if (elapsed >= this.intervalMs) {
      this.emitNow()
      return
    }

    const wait = this.intervalMs - elapsed
    this.timer = setTimeout(() => {
      this.timer = null
      this.emitNow()
    }, wait)
  }

  /**
   * Cancels any pending trailing emit and emits now, so the exact final value is delivered with no
   * delay. `text`, if given, replaces the latest (the final value may differ from the last chunk,
   * e.g. after preamble-stripping).
   */
  flush(text?: string): void {
    if (text !== undefined) this.latest = text
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    this.emitNow()
  }

  /** Drops a pending trailing emit undelivered, for a stream that failed: its text is not final and would otherwise land after the failure was reported. */
  cancel(): void {
    if (!this.timer) return
    clearTimeout(this.timer)
    this.timer = null
  }

  private emitNow(): void {
    this.lastEmitAt = this.now()
    this.emitFn(this.latest)
  }
}
