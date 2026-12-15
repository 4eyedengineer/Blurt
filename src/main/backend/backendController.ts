import { EventEmitter } from 'events'
import type { BackendStatus, InferenceBackend } from '../../shared/backend'
import type { Accelerator } from '../../shared/types'
import type { SettingsStore } from '../store/settingsStore'
import { MODEL_ALIAS, type ModelManager } from './modelManager'
import type { RecognizerManager, RecognizerPaths } from './recognizerManager'
import { LitertBackend } from './litertBackend'
import { DISK_FULL_MESSAGE, isDiskFullFailure, Sidecar, type SidecarFailureKind } from './sidecar'
import { resolveServeGpuScriptPath } from './gpuWrapperPath'
import { log } from '../log'

/**
 * Stand-in used whenever the real backend failed to start. Promise-returning methods reject with the
 * message; `pushAudio`/`onPartialTranscript` no-op since their callers cannot catch. Keeps the app
 * honest instead of silently falling back to mocked output.
 */
class UnavailableBackend implements InferenceBackend {
  constructor(private readonly message: string) {}

  async startSession(): Promise<string> {
    throw new Error(this.message)
  }
  pushAudio(): void {
    // no-op: nothing to push to.
  }
  async endSession(): Promise<string> {
    throw new Error(this.message)
  }
  onPartialTranscript(): () => void {
    return () => {}
  }
  onTextStreamProgress(): () => void {
    return () => {}
  }
  async cleanup(): Promise<string> {
    throw new Error(this.message)
  }
  async transform(): Promise<string> {
    throw new Error(this.message)
  }
  async voiceEdit(): Promise<string> {
    throw new Error(this.message)
  }
}

/**
 * The short sentence a user sees when the backend is unusable, instead of the engine failure (which
 * goes to the log and the status pill's title - see `BackendStatus.message` vs `.detail`). All that
 * is worth saying is whether the model is there at all (its download failed, and `BackendController`
 * is trying again) or did not load; a stderr tail answers neither. Pure and exported for tests.
 */
export function describeBackendFailure(modelInstalled: boolean): string {
  if (!modelInstalled) return 'Model download failed. Retrying…'
  return 'The model could not be loaded.'
}

/**
 * The short sentence for a sidecar failure other than the model (see `SidecarFailureKind`):
 * "The model could not be loaded." would send the user to a model that was fine. The sidecar's own
 * account is the status `detail`. Pure and exported for tests.
 */
export function describeSidecarFailure(kind: SidecarFailureKind): string {
  switch (kind) {
    case 'missing-runtime':
      return 'The engine runtime is missing.'
    case 'disk-full':
      return DISK_FULL_MESSAGE
  }
}

/** What the unavailable backend says while a rebuild has stopped the old engine and not yet started the new one. */
const RESTARTING_MESSAGE = 'Restarting the engine…'
/**
 * Shown while the language model is being fetched on first run, followed by its percentage - see
 * ModelManager. Short on purpose: the status pill is ~150px wide and the percentage must fit beside it.
 */
export const MODEL_DOWNLOADING_MESSAGE = 'Language model…'
/** Shown while the speech recogniser is being fetched on first run, followed by its percentage - see RecognizerManager. */
export const RECOGNIZER_DOWNLOADING_MESSAGE = 'Speech model…'
/** Shown when it could not be fetched at all (the URL and HTTP status go to the log); `BackendController` is trying again. */
export const RECOGNIZER_FAILED_MESSAGE = 'Speech model download failed. Retrying…'

/**
 * How long to wait before trying a failed startup download again: after the first three failures,
 * then `DOWNLOAD_RETRY_STEADY_MS` for good. A drive that was full or a network that was down
 * recovers without anyone restarting a tray app, and a first retry soon enough for a blip
 * does not hammer a server that is down.
 */
export const DOWNLOAD_RETRY_DELAYS_MS = [15_000, 30_000, 60_000]
export const DOWNLOAD_RETRY_STEADY_MS = 300_000

/** The wait after `failures` consecutive failed downloads (1 for the first). Pure and exported for tests. */
export function downloadRetryDelayMs(failures: number): number {
  return DOWNLOAD_RETRY_DELAYS_MS[failures - 1] ?? DOWNLOAD_RETRY_STEADY_MS
}

/** Thrown when the recogniser could not be obtained, so `rebuild`'s catch can tell it from an engine failure. The HTTP detail rides along as the message. */
class RecognizerUnavailableError extends Error {}

/**
 * Thrown when the sidecar reports 'error' without `start()` rejecting (it resolves when a spawn is
 * refused). Carries the sidecar's message and kind for `rebuild`'s catch; also how a recogniser
 * download that ran out of disk reaches it ('disk-full').
 */
class SidecarFailedError extends Error {
  constructor(
    message: string,
    readonly kind?: SidecarFailureKind
  ) {
    super(message)
  }
}

/**
 * Builds the active InferenceBackend: fetches the speech recogniser and the language model if
 * absent, then starts the sidecar. `rebuild()` replaces it (disposing the old sidecar). A failed
 * download is retried on its own, with backoff (see `downloadRetryDelayMs`), because Blurt is a
 * tray app and closing its window does not restart it; a sidecar that fails to load the model is
 * not, since another attempt at the same files would fail the same way. The one place that knows
 * about `LitertBackend`; everything else sees only `getBackend()`.
 */
export class BackendController extends EventEmitter {
  private backend: InferenceBackend
  private sidecar: Sidecar | null = null
  private status: BackendStatus = { state: 'starting' }
  /** Bumped on every rebuild so a slow-to-start previous attempt can detect it's stale and back off. */
  private generation = 0
  /**
   * The sidecar a rebuild has built but not yet promoted to `sidecar` (still starting). A newer
   * rebuild must stop it first: `this.sidecar` does not know it exists, and two engines would hold
   * the model and GPU at once.
   */
  private startingSidecar: Sidecar | null = null
  /** See `BackendStatus.effectiveAccelerator`. Reset at the start of every rebuild. */
  private effectiveAccelerator: Accelerator | undefined
  /** The one pending download retry, if any; see `scheduleDownloadRetry`. */
  private retryTimer: NodeJS.Timeout | null = null
  /** Downloads that have failed in a row, which sets how long the next retry waits. Reset by a rebuild that did not come from a retry, and by success. */
  private downloadFailures = 0
  /** Set by `dispose`: nothing is retried or started after it. */
  private disposed = false

  constructor(
    private readonly settingsStore: SettingsStore,
    private readonly modelManager: ModelManager,
    /** Fetches and locates the speech recogniser; `rebuild` uses it before the sidecar spawns. */
    private readonly recognizerManager: RecognizerManager,
    /**
     * The runtime's Python interpreter (see `runtime/venvResolver.ts`), resolved once at startup.
     * Existence is checked at spawn, so a missing one is reported as the failure it is.
     */
    private readonly pythonPath: string,
    /** Passed to LitertBackend as `debugAudioDir` (BLURT_DEBUG_AUDIO). Optional so tests need not care. */
    private readonly debugAudioDir?: string
  ) {
    super()
    // Replaced by the first rebuild() (main/index.ts calls it right after construction); a
    // placeholder so `backend` is never undefined.
    this.backend = new UnavailableBackend('Backend not yet initialized - call rebuild() first.')
  }

  getBackend(): InferenceBackend {
    return this.backend
  }

  getStatus(): BackendStatus {
    return this.status
  }

  /**
   * Call once at startup. Calling it again re-checks the downloads and replaces the engine. If a
   * download fails, a retry is scheduled by this controller; a call here supersedes any waiting.
   */
  async rebuild(): Promise<void> {
    this.cancelDownloadRetry()
    this.downloadFailures = 0
    return this.runRebuild()
  }

  /** One attempt: `rebuild()`, or the retry it scheduled (which keeps counting failures). */
  private async runRebuild(): Promise<void> {
    if (this.disposed) return
    const generation = ++this.generation
    log.info('backend: rebuild start')
    const previousSidecar = this.sidecar
    // A rebuild this one overtook, caught mid-start; taken before any await. It backs off at its
    // next generation check.
    const overtakenSidecar = this.startingSidecar
    this.startingSidecar = null
    // Hoisted so the catch can stop the sidecar *this* attempt built: a failed start still owns a
    // child and restart timers.
    let sidecar: Sidecar | null = null
    // Nothing is known yet about the new sidecar's backend; drop the previous attempt's value.
    this.effectiveAccelerator = undefined

    this.setStatus({ state: 'starting' })

    // Set once a startup download is what failed, and only then: that is the failure another try can fix.
    let downloadFailed = false

    try {
      // Before the sidecar spawns: the recogniser's paths are env vars, fixed at spawn. Normally an
      // existence check; only a fresh install pays the ~661 MB fetch, reported as 'starting' so a
      // first run does not look like a hang.
      let recognizer: RecognizerPaths
      try {
        recognizer = await this.fetchIfMissing(
          generation,
          this.recognizerManager.isInstalled(),
          RECOGNIZER_DOWNLOADING_MESSAGE,
          (onProgress) => this.recognizerManager.ensureDownloaded(onProgress)
        )
      } catch (err) {
        downloadFailed = true
        // Rethrown with the short user-facing wording. Without a recogniser there is no
        // transcription, and Blurt will not hand audio to the language model instead. A full drive
        // is the one cause the user can act on, so it keeps its own wording.
        const detail = err instanceof Error ? err.message : String(err)
        throw isDiskFullFailure(detail)
          ? new SidecarFailedError(detail, 'disk-full')
          : new RecognizerUnavailableError(detail)
      }
      if (generation !== this.generation) return

      // Likewise the language model (~2.4 GB): fetched here, with no user step, so a first run is
      // one wait. A failure other than a full drive reads as `describeBackendFailure(false)` - the
      // model is not installed - and the cause rides along as the detail.
      try {
        await this.fetchIfMissing(
          generation,
          this.modelManager.isInstalled(),
          MODEL_DOWNLOADING_MESSAGE,
          (onProgress) => this.modelManager.ensureDownloaded(onProgress)
        )
      } catch (err) {
        downloadFailed = true
        const detail = err instanceof Error ? err.message : String(err)
        throw isDiskFullFailure(detail) ? new SidecarFailedError(detail, 'disk-full') : err
      }
      if (generation !== this.generation) return

      // Stop the sidecars this rebuild replaces and wait for their children to exit, so two engines
      // never hold the model and GPU at once. `overtakenSidecar` is the same problem for a rebuild
      // superseded mid-start. The engine is unavailable while the new one starts; say so.
      if (previousSidecar || overtakenSidecar) {
        log.info('backend: stopping the previous sidecar and waiting for it to exit')
        if (previousSidecar) this.setBackend(new UnavailableBackend(RESTARTING_MESSAGE))
        await Promise.all([previousSidecar?.stopAndWait(), overtakenSidecar?.stopAndWait()])
      }
      if (generation !== this.generation) return

      sidecar = new Sidecar({
        pythonPath: this.pythonPath,
        scriptPath: resolveServeGpuScriptPath(),
        env: {
          // Points `litert-lm serve` at the sandboxed model store (see ModelManager.getLitertLmDir()).
          LITERT_LM_DIR: this.modelManager.getLitertLmDir(),
          // Lets serve_gpu.py load the engine at startup, so the effective backend is known before
          // the sidecar looks ready.
          BLURT_EAGER_MODEL_ID: MODEL_ALIAS,
          // The recogniser's directory, read by serve_gpu.py's /blurt/transcribe route.
          BLURT_ASR_MODEL_DIR: recognizer.modelDir
        }
      })

      sidecar.on('state', (state, message, kind?: SidecarFailureKind) => {
        if (generation !== this.generation) return
        // Anything but 'ready' means the engine the accelerator was observed on is gone; forget it.
        if (state !== 'ready') this.effectiveAccelerator = undefined
        if (state === 'ready') this.setStatus({ state: 'ready' })
        else if (state === 'error') {
          this.setStatus({
            state: 'error',
            message: this.describeFailure(kind),
            detail: message
          })
        } else if (state === 'starting' || state === 'restarting') {
          this.setStatus({ state: 'starting', message })
        }
      })
      sidecar.on('fatal', (err: Error) => {
        if (generation !== this.generation) return
        // The 'error' state that preceded this carries the fuller account;
        // `err` is only the short reason the restarts stopped.
        this.setStatus({
          state: 'error',
          message: this.describeFailure(),
          detail: sidecar?.getLastFailure()?.message ?? err.message
        })
      })
      sidecar.on('effective-accelerator', (accelerator: Accelerator) => {
        if (generation !== this.generation) return
        this.effectiveAccelerator = accelerator
        this.setStatus({ ...this.status })
      })

      this.startingSidecar = sidecar
      try {
        await sidecar.start()
      } finally {
        if (this.startingSidecar === sidecar) this.startingSidecar = null
      }

      if (generation !== this.generation) {
        // A newer rebuild superseded us; discard this one rather than clobber its backend.
        sidecar.stop()
        return
      }

      // `start()` resolving does not prove a sidecar is serving (a rebuild once reached here having
      // spawned nothing). Ask the sidecar: anything but 'ready' is a contradiction and must fail
      // loudly. If it is in 'error' it has already said why, and that is the failure.
      if (sidecar.getState() !== 'ready') {
        const failure = sidecar.getLastFailure()
        if (failure) throw new SidecarFailedError(failure.message, failure.kind)
        throw new Error(
          `Sidecar reported "${sidecar.getState()}" after start() resolved - refusing to report the backend as ready.`
        )
      }

      this.sidecar = sidecar
      const startedSidecar = sidecar
      // The server's `model` field must be the alias directory the model sits in ("e2b"). See MODEL_ALIAS.
      const backend = new LitertBackend({
        getBaseUrl: () => startedSidecar.getBaseUrl(),
        modelId: MODEL_ALIAS,
        getVocabulary: () => this.settingsStore.get().customVocabulary,
        debugAudioDir: this.debugAudioDir
      })
      this.setBackend(backend)
      this.setStatus({ state: 'ready' })
      this.downloadFailures = 0
      log.info(`backend: ready (model=${MODEL_ALIAS})`)
      previousSidecar?.stop()
      // Fire-and-forget: loads the models now so the first utterance does not pay the cold start.
      void backend.warmup()
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      // Stop before the generation check: a superseded rebuild that fails would otherwise leak the
      // sidecar it built, which the newer rebuild cannot clean up (it knows only `this.sidecar`).
      sidecar?.stop()
      if (generation !== this.generation) {
        log.warn(`backend: superseded rebuild failed and was discarded: ${detail}`)
        return
      }
      log.error(`backend: rebuild failed: ${detail}`)
      const message =
        err instanceof RecognizerUnavailableError
          ? RECOGNIZER_FAILED_MESSAGE
          : this.describeFailure(err instanceof SidecarFailedError ? err.kind : undefined)
      this.setStatus({ state: 'error', message, detail })
      // The short sentence, not `detail`: `startSession` and friends reject with it, and it is
      // shown to the user.
      this.setBackend(new UnavailableBackend(message))
      previousSidecar?.stop()
      if (downloadFailed) this.scheduleDownloadRetry()
    }
  }

  /**
   * Arranges one more attempt after a failed download, `downloadRetryDelayMs` from now. Only ever
   * one is pending: a second call replaces the first, as does a new `rebuild()`. A rebuild that has
   * since been superseded never gets here (its catch returns first), and neither does one that
   * finishes after `dispose`.
   */
  private scheduleDownloadRetry(): void {
    if (this.disposed) return
    this.cancelDownloadRetry()
    const delayMs = downloadRetryDelayMs(++this.downloadFailures)
    log.info(
      `backend: download failed ${this.downloadFailures} time(s) in a row - trying again in ${delayMs / 1000}s`
    )
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      void this.runRebuild()
    }, delayMs)
    // A timer must not be what keeps the process alive.
    this.retryTimer.unref?.()
  }

  private cancelDownloadRetry(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.retryTimer = null
  }

  /** See `describeBackendFailure` - this only supplies the installed-model lookup, and defers to `describeSidecarFailure` when the sidecar named a cause other than the model. */
  private describeFailure(kind?: SidecarFailureKind): string {
    if (kind) return describeSidecarFailure(kind)
    return describeBackendFailure(this.modelManager.isInstalled())
  }

  /**
   * Runs one startup download (`ensure`, a manager's `ensureDownloaded`) and returns what it does.
   * When not `installed`, the fetch is reported as 'starting' with `message` and its percentage, and the
   * percentage is dropped afterwards: it is not a fact about what happens next. Progress from a
   * rebuild that has since been overtaken is ignored.
   */
  private async fetchIfMissing<T>(
    generation: number,
    installed: boolean,
    message: string,
    ensure: (onProgress: (percent: number) => void) => Promise<T>
  ): Promise<T> {
    const downloading = !installed
    if (downloading) this.setStatus({ state: 'starting', message })
    const result = await ensure((percent) => {
      if (generation !== this.generation) return
      this.setStatus({ state: 'starting', message: `${message} ${percent}%` })
    })
    if (downloading && generation === this.generation) this.setStatus({ state: 'starting' })
    return result
  }

  private setBackend(backend: InferenceBackend): void {
    this.backend = backend
    this.emit('backend-changed', backend)
  }

  /**
   * Folds in the latest `effectiveAccelerator` so call sites need not carry it, but only onto
   * 'ready': while starting nothing is running, and after an error the value belongs to a gone engine.
   */
  private setStatus(status: BackendStatus): void {
    this.status =
      status.state === 'ready'
        ? {
            ...status,
            effectiveAccelerator: status.effectiveAccelerator ?? this.effectiveAccelerator
          }
        : { ...status, effectiveAccelerator: undefined }
    this.emit('status', this.status)
  }

  /** Call on app quit. Cancels a waiting retry, and stops a rebuild still in flight from starting an engine or scheduling another. */
  dispose(): void {
    this.disposed = true
    this.cancelDownloadRetry()
    this.generation++
    this.sidecar?.stop()
    this.startingSidecar?.stop()
  }
}
