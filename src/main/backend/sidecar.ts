import { spawn, type ChildProcess } from 'child_process'
import { existsSync } from 'fs'
import { EventEmitter } from 'events'
import type { Accelerator } from '../../shared/types'
import { log } from '../log'

export type SidecarState = 'stopped' | 'starting' | 'ready' | 'restarting' | 'error'

/**
 * What a sidecar failure was about, so `BackendController` can word it. Unset when the engine itself
 * failed (the common case); named only when the cause is something else, so a missing Python
 * runtime is not reported as a model load failure. 'disk-full' comes from the recogniser download.
 */
export type SidecarFailureKind = 'missing-runtime' | 'disk-full'

/** What a full drive says on screen, wherever it surfaces - a model or recogniser download. */
export const DISK_FULL_MESSAGE = 'Not enough disk space.'

/** Whether a failure's text is a full drive (Node, Python or Windows wording); matched on text because it can arrive as a plain message. */
export function isDiskFullFailure(text: string): boolean {
  return /ENOSPC|no space left on device|not enough space on the disk/i.test(text)
}

/** The most recent 'error' state a sidecar reported - see `Sidecar.getLastFailure`. */
export interface SidecarFailure {
  message: string
  kind?: SidecarFailureKind
}

/** Matches `serve_gpu.py`'s `BLURT_EFFECTIVE_BACKEND=gpu|cpu` stdout marker. */
const EFFECTIVE_BACKEND_LINE = /^BLURT_EFFECTIVE_BACKEND=(cpu|gpu)\s*$/

/** Returns the accelerator reported by one line of the sidecar's stdout, or null if the line isn't the marker. */
export function parseEffectiveBackendLine(line: string): Accelerator | null {
  const match = line.match(EFFECTIVE_BACKEND_LINE)
  return match ? (match[1] as Accelerator) : null
}

/** Matches `serve_gpu.py`'s `BLURT_PORT=<n>` line: the port the OS gave the server (Blurt always asks for port 0). */
const PORT_LINE = /^BLURT_PORT=(\d{1,5})\s*$/

/** Returns the port reported by one line of the sidecar's stdout, or null if the line isn't the marker. */
export function parsePortLine(line: string): number | null {
  const match = line.match(PORT_LINE)
  if (!match) return null
  const port = Number(match[1])
  return port >= 1 && port <= 65535 ? port : null
}

/** Which native-library log literal corroborated a GPU backend - see `parseGpuCorroborationLine`. */
export type GpuCorroborationEvidence = 'selected-adapter' | 'main-executor-settings'

/**
 * Which of two native-library log literals (both present in the bundled library, see WINDOWS.md) a
 * line matches: "Selected adapter: ... GPU" or "MainExecutorSettings: backend: GPU". Independent of
 * the `BLURT_EFFECTIVE_BACKEND=gpu` marker, which only means engine creation did not raise. Matched
 * narrowly and case-sensitively: a false "confirmed" is worse than a false "unconfirmed".
 */
export function parseGpuCorroborationLine(line: string): GpuCorroborationEvidence | null {
  if (line.includes('MainExecutorSettings: backend: GPU')) return 'main-executor-settings'
  // "Selected adapter: " alone is not GPU-specific (a software adapter prints it too), so also
  // require GPU in the adapter description.
  if (line.includes('Selected adapter: ') && line.includes('GPU')) return 'selected-adapter'
  return null
}

/**
 * Whether a line of sidecar output says the GPU device itself is gone, not just that one request
 * failed. A lost device leaves the process alive while every later request 500s, so nothing watching
 * for a dead child ever fires. Matches Windows' `887A....` device-removal HRESULTs and the explicit
 * device-lost phrasings. Deliberately not `80070057` (E_INVALIDARG): an over-large buffer produces
 * it, the device is fine, and restarting would turn a recoverable error into an outage.
 */
export function isDeviceLostLine(line: string): boolean {
  // DXGI device-removal reasons (HUNG 887A0006, REMOVED 887A0005, RESET 887A0007,
  // DRIVER_INTERNAL_ERROR 887A0020), matched as a family: the response is the same for all.
  if (/\b887A00[0-9A-F]{2}\b/i.test(line)) return true
  if (line.includes('[Device] is lost')) return true
  if (/\bDeviceLost\b/.test(line)) return true
  if (line.includes('should re-create the device')) return true
  return false
}

export interface SidecarOptions {
  /** Absolute path to the runtime's Python interpreter - see `venvResolver.ts`. */
  pythonPath: string
  /** Absolute path to `resources/serve_gpu.py`. */
  scriptPath: string
  /** Extra environment variables merged over `process.env` for the spawned process (e.g. `LITERT_LM_DIR`, see ModelManager). */
  env?: Record<string, string>
  /** Overridable for tests; defaults below. */
  readyTimeoutMs?: number
  readyPollIntervalMs?: number
}

/**
 * How long a child has to announce its port, answer HTTP and print the effective-backend marker.
 * Covers the whole eager model load, plus ~15 s of cold GPU shader compile.
 */
const READY_TIMEOUT_MS = 90_000
const DEFAULT_READY_POLL_INTERVAL_MS = 500
const MAX_RESTARTS = 3

/**
 * How long a restarted child must stay ready before the restart budget is handed back, so a
 * long-lived tray app does not spend its restarts on unrelated blips and then give up for good.
 */
const RESTART_BUDGET_RESET_MS = 10 * 60_000

/** How long `stopAndWait` waits for a killed child to exit before carrying on without it. */
const STOP_EXIT_TIMEOUT_MS = 5000

/** Cap on one logged child-output line, so a runaway line (e.g. a native stack trace with no newlines) cannot blow up main.log. */
const MAX_LOGGED_LINE_LENGTH = 500

/** Child output lines kept in memory to surface in an error message if it exits unexpectedly. */
const LAST_OUTPUT_LINES_KEPT = 20

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Env var `serve_gpu.py`'s parent watchdog reads: the Electron main process's pid, so the wrapper
 * shuts itself down if this process dies (crash or quit) instead of orphaning the engine and its VRAM.
 */
export const PARENT_PID_ENV_VAR = 'BLURT_PARENT_PID'

/** `baseEnv` overridden by `extraEnv`, with `PARENT_PID_ENV_VAR` set last so it cannot be shadowed. */
export function buildChildEnv(
  baseEnv: NodeJS.ProcessEnv,
  extraEnv: Record<string, string> | undefined,
  parentPid: number
): NodeJS.ProcessEnv {
  return {
    ...baseEnv,
    ...(extraEnv ?? {}),
    [PARENT_PID_ENV_VAR]: String(parentPid)
  }
}

/**
 * Owns the sidecar HTTP server's lifecycle: spawn, poll until it answers, auto-restart with backoff.
 * Every spawn asks for port 0 and learns the real port from `BLURT_PORT`, so `getBaseUrl()` always
 * names the current child. Emits 'state' (SidecarState, message?, SidecarFailureKind? - only with
 * 'error'), 'log' (string) and 'effective-accelerator' (Accelerator); never throws out of handlers.
 */
export class Sidecar extends EventEmitter {
  private proc: ChildProcess | null = null
  private state: SidecarState = 'stopped'
  private restarts = 0
  private stopping = false
  /** The port the current child reported - null until it does, and again once it is gone. See `getBaseUrl`. */
  private port: number | null = null
  /** See `getEffectiveAccelerator`. Reset on every (re)spawn. */
  private effectiveAccelerator: Accelerator | null = null
  /** Holds a possibly-incomplete trailing line across stdout chunk boundaries. */
  private stdoutTail = ''
  /** Same as `stdoutTail`, for stderr. */
  private stderrTail = ''
  /** Ring buffer (see `LAST_OUTPUT_LINES_KEPT`) of the child's latest output lines, for `buildLastOutputSummary`. Reset per spawn. */
  private lastOutputLines: string[] = []
  /** Human-readable detail about the most recent unexpected spawn failure/exit, if any - surfaced by `waitUntilReady` when it notices the child is gone. */
  private lastExitDetail: string | undefined
  /** Whether this sidecar has ever reached 'ready'. Gates auto-restart - see `scheduleRestart`. */
  private hasBeenReady = false
  /**
   * Whether the one-shot GPU->CPU retry (see `start()`) has been used. Never reset: it fires at most
   * once per instance, and every later spawn keeps forcing CPU.
   */
  private gpuFallbackRetried = false
  /** Whether a native log line corroborating a real GPU selection (see `parseGpuCorroborationLine`) was seen on this child's output. Reset per spawn. */
  private sawGpuCorroboration = false
  /** Whether this child was already killed for a lost GPU device (see `noteDeviceLoss`). Reset per spawn so a fresh device can be lost again. */
  private deviceLost = false
  /** Resolves once the most recently spawned child has exited (or failed to spawn). Replaced on every (re)spawn; null before the first. See `stopAndWait`. */
  private childExited: Promise<void> | null = null
  /** Pending hand-back of the restart budget (see `RESTART_BUDGET_RESET_MS`); armed when a restarted child becomes ready, cleared when it stops being one. */
  private restartBudgetTimer: ReturnType<typeof setTimeout> | null = null
  /** Set by every 'error' state, cleared by any other - see `getLastFailure`. */
  private lastFailure: SidecarFailure | undefined

  constructor(private readonly options: SidecarOptions) {
    super()
  }

  /**
   * Where the current child listens, or null while there is none (before it reports its port, and
   * from its death until the next one's). Never a stale port: a freed port can go to another
   * program, and requests carry the user's audio. Read per request; do not cache across a restart.
   */
  getBaseUrl(): string | null {
    return this.port === null ? null : `http://127.0.0.1:${this.port}`
  }

  getState(): SidecarState {
    return this.state
  }

  /**
   * Why the sidecar is in the 'error' state, undefined otherwise. `start()` resolves rather than
   * rejects on a refused spawn, so this is how a later `getState()` caller learns why.
   */
  getLastFailure(): SidecarFailure | undefined {
    return this.lastFailure
  }

  /** The accelerator the engine actually ended up on, from the `BLURT_EFFECTIVE_BACKEND` marker; null until seen. Also emitted as 'effective-accelerator'. */
  getEffectiveAccelerator(): Accelerator | null {
    return this.effectiveAccelerator
  }

  /** Spawns the child and resolves once the server answers, or rejects on timeout. */
  async start(): Promise<void> {
    this.stopping = false
    this.setState('starting')

    if (!this.spawnChild()) return // setState('error', ...) already called - the runtime is missing.

    try {
      await this.waitUntilReady()
    } catch (err) {
      if (!this.canRetryGpuFallbackOnCpu()) throw err
      // One CPU retry for a GPU-forced child that died before ever becoming ready (e.g. a native
      // crash from VRAM exhaustion, which serve_gpu.py's in-process fallback cannot catch).
      // `spawnChild` keeps CPU forced on every later spawn.
      this.gpuFallbackRetried = true
      const detail = err instanceof Error ? err.message : String(err)
      log.warn(
        `sidecar: GPU-forced sidecar died before ever becoming ready (${detail}) - ` +
          'retrying once with LITERT_LM_SERVE_BACKEND=cpu'
      )
      this.setState('starting', 'Retrying on CPU…')
      if (!this.spawnChild()) return // setState('error', ...) already called - the runtime is missing.
      await this.waitUntilReady()
    }

    if (!this.stopping) {
      log.info(`sidecar: ready at ${this.getBaseUrl()}`)
      this.warnIfGpuUnconfirmed()
      this.setState('ready')
    }
  }

  /**
   * Whether the child that just failed `waitUntilReady` gets the one-shot CPU retry in `start()`:
   * once per instance, and never after the sidecar has been ready (that is `scheduleRestart`'s job).
   * A missing runtime never gets here (`spawnChild` returns false first), deliberately: it is not a
   * GPU crash, and the retry would be wasted on a case it cannot fix.
   */
  private canRetryGpuFallbackOnCpu(): boolean {
    return !this.hasBeenReady && !this.gpuFallbackRetried
  }

  /** Stops the sidecar (kills the child, if any) and suppresses further auto-restarts. Returns before the child has exited - see `stopAndWait`. */
  stop(): void {
    this.stopping = true
    this.cancelRestartBudgetReset()
    this.setState('stopped')
    if (this.proc) {
      this.proc.kill()
      this.proc = null
    }
    this.port = null
  }

  /**
   * `stop()`, then waits (bounded) for the child to be gone. A rebuild needs it so two engines never
   * hold the model and GPU at once, and Windows keeps the model file open until the process exits.
   * On timeout it logs and proceeds; the next child has its own port.
   */
  async stopAndWait(timeoutMs = STOP_EXIT_TIMEOUT_MS): Promise<void> {
    const exited = this.childExited
    this.stop()
    if (!exited) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const timedOut = await Promise.race([
      exited.then(() => false),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(true), timeoutMs)
      })
    ])
    clearTimeout(timer)
    if (timedOut) {
      log.warn(`sidecar: stopped child had not exited after ${timeoutMs}ms - continuing without it`)
    }
  }

  private cancelRestartBudgetReset(): void {
    if (!this.restartBudgetTimer) return
    clearTimeout(this.restartBudgetTimer)
    this.restartBudgetTimer = null
  }

  /**
   * Hands back the restart budget once a restarted child has stayed ready for `RESTART_BUDGET_RESET_MS`.
   * Cancelled when the child dies, so only an unbroken stretch counts.
   */
  private armRestartBudgetReset(): void {
    this.cancelRestartBudgetReset()
    if (this.restarts === 0) return
    const timer = setTimeout(() => {
      this.restartBudgetTimer = null
      if (this.stopping) return
      log.info(
        `sidecar: stayed ready for ${RESTART_BUDGET_RESET_MS / 60_000} minutes - ` +
          `restart budget restored (was ${this.restarts}/${MAX_RESTARTS} used)`
      )
      this.restarts = 0
    }, RESTART_BUDGET_RESET_MS)
    // A pending reset must never be the thing keeping the process alive.
    timer.unref?.()
    this.restartBudgetTimer = timer
  }

  /**
   * Spawns the engine and wires up its handlers. Returns false, with an 'error' state already set,
   * if the interpreter or wrapper script is not on disk (callers must not go on to `waitUntilReady`).
   * Always `--port 0`: the child reports the real port as `BLURT_PORT=<n>` (see `handleStdout`),
   * leaving no gap between choosing a port and holding it.
   */
  private spawnChild(): boolean {
    const { pythonPath, scriptPath } = this.options
    // Before spawn(), so a missing interpreter is named as that rather than a bare ENOENT, and
    // never mistaken for the mid-init GPU crash the CPU retry is for.
    const missing = [pythonPath, scriptPath].find((path) => !existsSync(path))
    if (missing) {
      const message = `The engine's Python runtime was not found: "${missing}".`
      log.error(`sidecar: ${message}`)
      this.setState('error', message, 'missing-runtime')
      return false
    }
    const args = [scriptPath, 'serve', '--host', '127.0.0.1', '--port', '0', '--verbose']

    // A fresh process has reported nothing; clear stale state from the previous attempt.
    this.port = null
    this.effectiveAccelerator = null
    this.stdoutTail = ''
    this.stderrTail = ''
    this.lastOutputLines = []
    this.lastExitDetail = undefined
    this.sawGpuCorroboration = false
    this.deviceLost = false

    log.info(`sidecar: spawn ${pythonPath} ${args.join(' ')}`)
    // After the one-shot CPU fallback (see `start()`), every later spawn stays on CPU too.
    const extraEnv = this.gpuFallbackRetried
      ? { ...this.options.env, LITERT_LM_SERVE_BACKEND: 'cpu' }
      : this.options.env
    const child = spawn(pythonPath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      // Console-subsystem child of a GUI-subsystem parent: without this,
      // Windows allocates a visible conhost that steals foreground focus.
      windowsHide: true,
      // Always includes PARENT_PID_ENV_VAR - see its doc comment.
      env: buildChildEnv(process.env, extraEnv, process.pid)
    })
    this.proc = child
    this.childExited = new Promise<void>((resolve) => {
      // 'error' covers a spawn that never produced a process, which has no 'exit'.
      child.once('exit', () => resolve())
      child.once('error', () => resolve())
    })

    child.stdout?.on('data', (chunk: Buffer) => this.handleStdout(chunk, child))
    child.stderr?.on('data', (chunk: Buffer) => this.handleStderr(chunk))

    child.on('error', (err) => {
      this.proc = null
      this.port = null
      this.cancelRestartBudgetReset()
      if (this.stopping) return
      const summary = this.buildLastOutputSummary()
      this.lastExitDetail = `spawn failed: ${err.message}${summary ? ` (${summary})` : ''}`
      log.error(`sidecar: ${this.lastExitDetail}`)
      this.scheduleRestart(
        `Failed to start sidecar: ${err.message}${summary ? `. ${summary}` : ''}`
      )
    })

    child.on('exit', (code, signal) => {
      this.proc = null
      this.port = null
      this.cancelRestartBudgetReset()
      if (this.stopping) return
      const summary = this.buildLastOutputSummary()
      this.lastExitDetail = `exited code=${code} signal=${signal ?? 'none'}${summary ? `; ${summary}` : ''}`
      log.warn(`sidecar: ${this.lastExitDetail}`)
      this.scheduleRestart(
        `Sidecar exited unexpectedly (code ${code}, signal ${signal ?? 'none'})${summary ? `. ${summary}` : ''}.`
      )
    })

    return true
  }

  /**
   * Called when the child is gone unasked. `failure` is what the user is told if it is not coming
   * back; a crash that will be restarted goes straight to 'restarting', since reporting 'error' for
   * a moment made the UI flash a failure for something already being fixed.
   */
  private scheduleRestart(failure: string): void {
    // Auto-restart is only for a sidecar that was working. A child that dies before ever becoming
    // ready is a configuration failure: retrying repeats it and races `waitUntilReady`, which
    // already rejects with the exit detail. (The one exception, the CPU retry, lives in `start()`.)
    if (!this.hasBeenReady) {
      log.warn('sidecar: child died before ever becoming ready - not auto-restarting')
      this.setState('error', failure)
      return
    }
    if (this.restarts >= MAX_RESTARTS) {
      log.error(`sidecar: exceeded ${MAX_RESTARTS} restart attempts, giving up`)
      this.setState('error', `Sidecar crashed ${this.restarts} times; giving up. ${failure}`)
      this.emit('fatal', new Error('Sidecar exceeded max restart attempts'))
      return
    }
    this.restarts += 1
    const backoffMs = 1000 * 2 ** (this.restarts - 1)
    log.warn(`sidecar: restarting attempt ${this.restarts}/${MAX_RESTARTS} in ${backoffMs}ms`)
    this.setState('restarting', `Restarting engine (${this.restarts}/${MAX_RESTARTS})…`)
    setTimeout(() => {
      if (this.stopping) return
      void (async () => {
        if (!this.spawnChild()) return // setState('error', ...) already called by spawnChild.
        try {
          await this.waitUntilReady()
          if (!this.stopping) {
            this.warnIfGpuUnconfirmed()
            this.setState('ready')
            this.armRestartBudgetReset()
          }
        } catch (err) {
          if (!this.stopping)
            this.setState('error', err instanceof Error ? err.message : String(err))
        }
      })()
    }, backoffMs)
  }

  /**
   * Polls until genuinely ready: our own child is alive, it has reported its port, HTTP answers
   * there, and the effective-backend marker has been seen. The port comes from the child's own
   * stdout, so a stranger answering HTTP can never be mistaken for the engine.
   */
  private async waitUntilReady(): Promise<void> {
    const timeoutMs = this.options.readyTimeoutMs ?? READY_TIMEOUT_MS
    const pollMs = this.options.readyPollIntervalMs ?? DEFAULT_READY_POLL_INTERVAL_MS
    const deadline = Date.now() + timeoutMs

    let lastHttpOk = false
    while (Date.now() < deadline) {
      if (this.stopping) return
      if (!this.proc) {
        throw new Error(
          `Sidecar process exited before becoming ready${this.lastExitDetail ? ` (${this.lastExitDetail})` : '.'}`
        )
      }
      const baseUrl = this.getBaseUrl()
      lastHttpOk = baseUrl !== null && (await this.pingOnce(baseUrl))
      if (lastHttpOk && this.effectiveAccelerator !== null) return
      await sleep(pollMs)
    }

    const baseUrl = this.getBaseUrl()
    if (baseUrl === null) {
      throw new Error(`Sidecar never reported its port within ${timeoutMs}ms.`)
    }
    if (lastHttpOk) {
      throw new Error(
        `Sidecar answered HTTP at ${baseUrl} but never printed the BLURT_EFFECTIVE_BACKEND marker within ${timeoutMs}ms - refusing to report ready without confirming which backend it's actually running on.`
      )
    }
    throw new Error(`Timed out waiting for the sidecar to respond at ${baseUrl}`)
  }

  /**
   * `GET /v1/models`: answers once the server is up, which with serve_gpu.py's eager engine
   * creation is after the model loads. A liveness check, not a promise that inference is fast.
   */
  private async pingOnce(baseUrl: string): Promise<boolean> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 2000)
    try {
      const res = await fetch(`${baseUrl}/v1/models`, { signal: controller.signal })
      return res.ok
    } catch {
      return false
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Forwards raw stdout as a 'log' event, logs each complete line to main.log, and scans lines for
   * the `BLURT_PORT` and `BLURT_EFFECTIVE_BACKEND` markers (buffered across chunks, since a pipe read
   * can split a line). Markers count only from the live child: a straggler from one that has exited
   * must not hand its freed port to this one.
   */
  private handleStdout(chunk: Buffer, child: ChildProcess): void {
    const text = chunk.toString('utf-8')
    this.emit('log', text)

    const combined = this.stdoutTail + text
    const lines = combined.split('\n')
    this.stdoutTail = lines.pop() ?? ''
    for (const line of lines) {
      this.logChildLine('out', line)
      this.noteGpuCorroboration(line)
      if (this.proc !== child) continue
      const port = parsePortLine(line)
      if (port !== null) {
        log.info(`sidecar: port=${port}`)
        this.port = port
      }
      const accelerator = parseEffectiveBackendLine(line)
      if (accelerator) {
        log.info(`sidecar: effective-backend=${accelerator}`)
        this.effectiveAccelerator = accelerator
        this.emit('effective-accelerator', accelerator)
      }
    }
  }

  /** Like `handleStdout` minus the marker scan (stderr carries diagnostics only), but still scanned for GPU corroboration: the native library's glog output goes to stderr. */
  private handleStderr(chunk: Buffer): void {
    const text = chunk.toString('utf-8')
    this.emit('log', text)

    const combined = this.stderrTail + text
    const lines = combined.split('\n')
    this.stderrTail = lines.pop() ?? ''
    for (const line of lines) {
      this.logChildLine('err', line)
      this.noteGpuCorroboration(line)
      this.noteDeviceLoss(line)
    }
  }

  /**
   * Kills the child when its GPU device is lost (see `isDeviceLostLine`) so the ordinary
   * crash-restart path, with its backoff, budget and state reporting, brings it back. Once per
   * child: a lost device prints a burst of lines that are one event.
   */
  private noteDeviceLoss(line: string): void {
    if (this.deviceLost || this.stopping) return
    if (!isDeviceLostLine(line)) return
    this.deviceLost = true
    log.error(
      `sidecar: the GPU device was lost - every request from here on would fail, ` +
        `so the sidecar is being restarted (${line.trim()})`
    )
    this.setState('restarting', 'GPU stopped responding, restarting…')
    this.proc?.kill()
  }

  /** Records the first GPU-corroboration evidence on the current child's output; logged once, not per line. */
  private noteGpuCorroboration(line: string): void {
    if (this.sawGpuCorroboration) return
    const evidence = parseGpuCorroborationLine(line)
    if (!evidence) return
    this.sawGpuCorroboration = true
    log.info(`sidecar: observed GPU corroboration (${evidence})`)
  }

  /**
   * Logs a warning (diagnostic only; the marker stays the source of truth) if the marker claimed
   * GPU but nothing in the child's output corroborated it, since the marker only means engine
   * creation did not raise.
   */
  private warnIfGpuUnconfirmed(): void {
    if (this.effectiveAccelerator !== 'gpu' || this.sawGpuCorroboration) return
    log.warn(
      'sidecar: BLURT_EFFECTIVE_BACKEND=gpu reported but unconfirmed - looked for a ' +
        '"Selected adapter: ... GPU" or "MainExecutorSettings: backend: GPU" line in the ' +
        "child's stdout/stderr and found neither; the marker only reflects that engine " +
        'creation did not raise, not confirmed GPU execution.'
    )
  }

  /**
   * Writes one complete child output line to main.log as `sidecar-out:`/`sidecar-err:` and keeps it
   * in a ring buffer (`lastOutputLines`) so an unexpected exit can surface the last few lines.
   * Blank lines are skipped and long ones capped (`MAX_LOGGED_LINE_LENGTH`).
   */
  private logChildLine(stream: 'out' | 'err', rawLine: string): void {
    const line = rawLine.replace(/\r$/, '')
    if (line.trim().length === 0) return
    const truncated =
      line.length > MAX_LOGGED_LINE_LENGTH ? `${line.slice(0, MAX_LOGGED_LINE_LENGTH)}…` : line
    log.info(`sidecar-${stream}: ${truncated}`)
    this.lastOutputLines.push(truncated)
    if (this.lastOutputLines.length > LAST_OUTPUT_LINES_KEPT) this.lastOutputLines.shift()
  }

  /** Renders `lastOutputLines` into a single capped string for an error message - `''` if nothing's been logged yet (e.g. the child died before writing anything). */
  private buildLastOutputSummary(): string {
    if (this.lastOutputLines.length === 0) return ''
    const joined = `last output: ${this.lastOutputLines.join(' | ')}`
    return joined.length > 1000 ? `${joined.slice(0, 1000)}…` : joined
  }

  private setState(state: SidecarState, message?: string, kind?: SidecarFailureKind): void {
    this.state = state
    this.lastFailure = state === 'error' && message ? { message, kind } : undefined
    if (state === 'ready') this.hasBeenReady = true
    this.emit('state', state, message, kind)
  }
}
