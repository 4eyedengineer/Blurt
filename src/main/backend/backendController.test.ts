import { beforeEach, describe, expect, it, vi } from 'vitest'

// backendController pulls in electron transitively (gpuWrapperPath -> app).
// Nothing under test here touches it - see overlayController.test.ts for the
// same two lines.
vi.mock('electron', () => ({ app: { getAppPath: () => '' } }))
vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }))
vi.mock('./gpuWrapperPath', () => ({ resolveServeGpuScriptPath: () => '/resources/serve_gpu.py' }))
vi.mock('../log', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}))

/**
 * A Sidecar that records what happened to it instead of spawning anything,
 * with the one thing these tests need control over - how long `start()` and
 * the child's exit take - left in the test's hands. The ordering of those
 * events is the whole subject of the rebuild tests below.
 */
vi.mock('./sidecar', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./sidecar')>()
  const { EventEmitter } = await import('events')

  const fake = {
    events: [] as string[],
    instances: [] as FakeSidecar[],
    /** When false, `start()` stays pending until the test calls `releaseStart()`. */
    autoStart: true,
    /** How long a stopped child takes to exit. */
    exitDelayMs: 15,
    /** When set, `start()` ends in 'error' with this reason instead of 'ready' - and still resolves, as a refused spawn does. */
    startFailure: undefined as { message: string; kind?: string } | undefined,
    /** When set, `start()` resolves in this state, without a reason - the contradiction `rebuild` guards against. */
    startEndsIn: undefined as string | undefined
  }

  class FakeSidecar extends EventEmitter {
    readonly id: number
    private state = 'stopped'
    private lastFailure: { message: string; kind?: string } | undefined
    private releaseStartGate: () => void = () => {}
    private readonly startGate: Promise<void>

    /** Where this child is listening, as `Sidecar.getBaseUrl()` reports it - changed by a test to stand in for a restart on a new port. */
    private baseUrl: string | null

    constructor(readonly options: Record<string, unknown>) {
      super()
      this.id = fake.instances.length
      this.baseUrl = `http://sidecar-${this.id}`
      fake.instances.push(this)
      this.startGate = new Promise<void>((resolve) => {
        this.releaseStartGate = resolve
      })
    }

    getBaseUrl(): string | null {
      return this.baseUrl
    }
    moveTo(baseUrl: string | null): void {
      this.baseUrl = baseUrl
    }
    getState(): string {
      return this.state
    }
    getLastFailure(): { message: string; kind?: string } | undefined {
      return this.lastFailure
    }
    /** A failure after start, as a crash the sidecar could not recover from reports one. */
    fail(failure: { message: string; kind?: string }): void {
      this.state = 'error'
      this.lastFailure = failure
      this.emit('state', 'error', failure.message, failure.kind)
    }
    releaseStart(): void {
      this.releaseStartGate()
    }
    async start(): Promise<void> {
      fake.events.push(`start:${this.id}`)
      this.state = 'starting'
      if (!fake.autoStart) await this.startGate
      if (fake.startFailure && this.state === 'starting') {
        this.state = 'error'
        this.lastFailure = fake.startFailure
        this.emit('state', 'error', fake.startFailure.message, fake.startFailure.kind)
        return
      }
      if (fake.startEndsIn && this.state === 'starting') {
        this.state = fake.startEndsIn
        return
      }
      // A real start() returns once stopped, without reporting ready.
      if (this.state === 'starting') this.state = 'ready'
    }
    stop(): void {
      fake.events.push(`stop:${this.id}`)
      this.state = 'stopped'
      this.releaseStartGate()
    }
    async stopAndWait(): Promise<void> {
      fake.events.push(`stopAndWait:${this.id}`)
      this.stop()
      await new Promise((resolve) => setTimeout(resolve, fake.exitDelayMs))
      fake.events.push(`exited:${this.id}`)
    }
  }

  return { ...actual, Sidecar: FakeSidecar, __fake: fake }
})

vi.mock('./litertBackend', () => {
  const warmup = {
    /** When set, a warmup stays pending until it settles - a recogniser still loading. */
    gate: undefined as Promise<void> | undefined,
    calls: 0,
    /** What the most recent backend was built with. */
    lastOptions: undefined as { getBaseUrl: () => string | null } | undefined
  }
  return {
    LitertBackend: class {
      constructor(options: { getBaseUrl: () => string | null }) {
        warmup.lastOptions = options
      }
      warmup = vi.fn(async () => {
        warmup.calls++
        await warmup.gate
      })
    },
    __warmup: warmup
  }
})

const { BackendController, describeBackendFailure, describeSidecarFailure } =
  await import('./backendController')
const { LitertBackend } = await import('./litertBackend')
const warmupProbe = (
  (await import('./litertBackend')) as unknown as {
    __warmup: {
      gate: Promise<void> | undefined
      calls: number
      lastOptions: { getBaseUrl: () => string | null } | undefined
    }
  }
).__warmup
const sidecarModule = (await import('./sidecar')) as unknown as {
  __fake: {
    events: string[]
    instances: Array<{
      id: number
      options: Record<string, unknown>
      moveTo: (baseUrl: string | null) => void
      releaseStart: () => void
      getState: () => string
      fail: (failure: { message: string; kind?: string }) => void
      emit: (event: string, ...args: unknown[]) => boolean
    }>
    autoStart: boolean
    exitDelayMs: number
    startFailure: { message: string; kind?: string } | undefined
    startEndsIn: string | undefined
  }
}
const fake = sidecarModule.__fake

/**
 * What the user is told when the backend is unusable, in place of the
 * engine's own account of the failure.
 *
 * Reported from a real session: with no model installed, the status pill
 * said "Error" and the Dictate screen carried a full sentence of engine
 * diagnostics. The fix is a disabled record button plus one of these - the
 * button says "not now", these say which of three things to do about it.
 */
describe('describeBackendFailure', () => {
  it('names the missing model as the problem when none is installed', () => {
    expect(describeBackendFailure(false)).toBe('No model installed.')
  })

  it('says the model failed to load when one is installed but the engine did not come up', () => {
    expect(describeBackendFailure(true)).toBe('The model could not be loaded.')
  })

  /**
   * These are rendered inline next to a disabled button, which is the whole
   * point of them - a length check is the only thing standing between that
   * and someone pasting a stderr tail back in here later.
   */
  it('stays short enough to sit on one line', () => {
    for (const message of [describeBackendFailure(false), describeBackendFailure(true)]) {
      expect(message.length).toBeLessThanOrEqual(40)
      expect(message).not.toContain('\n')
    }
  })
})

describe('describeSidecarFailure', () => {
  it('names the runtime, not the model, when the interpreter is gone', () => {
    expect(describeSidecarFailure('missing-runtime')).toBe('The engine runtime is missing.')
  })

  it('names the disk, not the model, when it is full', () => {
    expect(describeSidecarFailure('disk-full')).toBe('Not enough disk space.')
  })

  it('stays short enough to sit on one line', () => {
    for (const message of [
      describeSidecarFailure('missing-runtime'),
      describeSidecarFailure('disk-full')
    ]) {
      expect(message.length).toBeLessThanOrEqual(40)
    }
  })
})

/**
 * `rebuild()` replaces the engine, and two engines alive at once would hold
 * the model and the GPU twice over. So the old one is stopped, and gone,
 * before the new one starts - an ordering, and the ordering is what is
 * pinned.
 */
describe('BackendController.rebuild ordering', () => {
  function makeController(
    /**
     * Read on every call. `installed: false` makes the recogniser look absent,
     * so the rebuild reports its download; `ensureDownloaded` stands in for the
     * fetch and receives the controller's progress callback.
     */
    opts: {
      installed?: boolean
      ensureDownloaded?: (onProgress: (percent: number) => void) => Promise<{ modelDir: string }>
    } = {}
  ): {
    controller: InstanceType<typeof BackendController>
  } {
    const settingsStore = {
      get: () => ({
        modelId: 'gemma-4-e2b',
        customVocabulary: []
      })
    }
    const modelManager = {
      getInstalledModelPath: () => '/litert-lm/models/e2b/model.litertlm',
      getLitertLmDir: () => '/litert-lm'
    }
    const recognizerManager = {
      isInstalled: () => opts.installed !== false,
      ensureDownloaded: (onProgress: (percent: number) => void) =>
        (opts.ensureDownloaded ?? (async () => ({ modelDir: '/recognizer' })))(onProgress)
    }
    const controller = new BackendController(
      settingsStore as never,
      modelManager as never,
      recognizerManager as never,
      '/venv/bin/python'
    )
    return { controller }
  }

  beforeEach(() => {
    fake.events.length = 0
    fake.instances.length = 0
    fake.autoStart = true
    fake.exitDelayMs = 15
    fake.startFailure = undefined
    fake.startEndsIn = undefined
    warmupProbe.gate = undefined
  })

  it('stops the previous sidecar and waits for its exit before the new one starts', async () => {
    const { controller } = makeController()
    await controller.rebuild()
    fake.events.length = 0

    await controller.rebuild()

    // (A final `stop:0` follows `start:1`: the old sidecar is stopped again on
    // promotion, which is a no-op - not part of what is pinned here.)
    expect(fake.events.slice(0, 4)).toEqual(['stopAndWait:0', 'stop:0', 'exited:0', 'start:1'])
    expect(controller.getStatus().state).toBe('ready')
    expect(controller.getBackend()).toBeInstanceOf(LitertBackend)
  })

  it('reports the engine as unavailable, not as a backend with a dead port, while the new one starts', async () => {
    const { controller } = makeController()
    await controller.rebuild()
    fake.autoStart = false

    const rebuilding = controller.rebuild()
    await vi.waitFor(() => expect(fake.instances).toHaveLength(2))

    expect(controller.getBackend()).not.toBeInstanceOf(LitertBackend)
    await expect(controller.getBackend().startSession()).rejects.toThrow(/Restarting the engine/)

    fake.instances[1].releaseStart()
    await rebuilding
    expect(controller.getBackend()).toBeInstanceOf(LitertBackend)
  })

  it('stops a sidecar a newer rebuild has overtaken mid-start, and waits for it, before starting its own', async () => {
    const { controller } = makeController()
    await controller.rebuild() // sidecar 0 is serving
    fake.autoStart = false

    const first = controller.rebuild() // creates sidecar 1 and parks in its start()
    await vi.waitFor(() => expect(fake.instances).toHaveLength(2))
    fake.events.length = 0

    const second = controller.rebuild() // overtakes it
    await vi.waitFor(() => expect(fake.instances).toHaveLength(3))

    // Sidecar 1 was stopped and gone before sidecar 2 spawned.
    const events = fake.events
    expect(events).toContain('stopAndWait:1')
    expect(events.indexOf('exited:1')).toBeGreaterThanOrEqual(0)
    expect(events.indexOf('exited:1')).toBeLessThan(events.indexOf('start:2'))
    expect(events.indexOf('exited:0')).toBeLessThan(events.indexOf('start:2'))

    fake.instances[2].releaseStart()
    await Promise.all([first, second])

    // The overtaken rebuild did not clobber the newer one's backend or status.
    expect(controller.getStatus().state).toBe('ready')
    expect(controller.getBackend()).toBeInstanceOf(LitertBackend)
    expect(fake.instances[1].getState()).toBe('stopped')
    expect(fake.instances[2].getState()).toBe('ready')
    // And it never built a third.
    expect(fake.instances).toHaveLength(3)
  })

  it('does not start a sidecar at all for a rebuild overtaken before it got to spawn', async () => {
    fake.exitDelayMs = 40
    const { controller } = makeController()
    await controller.rebuild()
    fake.events.length = 0

    const first = controller.rebuild() // parked waiting for sidecar 0 to exit
    const second = controller.rebuild() // overtakes it while it waits
    await Promise.all([first, second])

    expect(fake.events.filter((e) => e.startsWith('start:'))).toEqual(['start:1'])
    expect(fake.instances).toHaveLength(2)
    expect(controller.getStatus().state).toBe('ready')
  })

  it('builds the sidecar from the runtime interpreter and the wrapper alone', async () => {
    const { controller } = makeController()

    await controller.rebuild()

    // No command, no mode, no port: Blurt spawns its own engine, directly.
    expect(fake.instances[0].options).toEqual({
      pythonPath: '/venv/bin/python',
      scriptPath: '/resources/serve_gpu.py',
      env: {
        LITERT_LM_DIR: '/litert-lm',
        BLURT_EAGER_MODEL_ID: 'e2b',
        BLURT_ASR_MODEL_DIR: '/recognizer'
      }
    })
  })

  /**
   * The engine restarts itself on a new port after a crash. The backend must
   * ask the sidecar where it is on every request instead of keeping the
   * address it was built with.
   */
  it("gives the backend the sidecar's current address, not the one it started with", async () => {
    const { controller } = makeController()
    await controller.rebuild()
    const getBaseUrl = warmupProbe.lastOptions!.getBaseUrl
    expect(getBaseUrl()).toBe('http://sidecar-0')

    fake.instances[0].moveTo('http://sidecar-0-after-restart') // the new child's port
    expect(getBaseUrl()).toBe('http://sidecar-0-after-restart')

    fake.instances[0].moveTo(null) // between the old child dying and the new one announcing
    expect(getBaseUrl()).toBeNull()
  })

  it('stops a sidecar that is still starting when the app quits', async () => {
    const { controller } = makeController()
    fake.autoStart = false
    const rebuilding = controller.rebuild()
    await vi.waitFor(() => expect(fake.instances).toHaveLength(1))

    controller.dispose()
    await rebuilding

    expect(fake.events).toContain('stop:0')
  })

  /**
   * A first run downloads ~661 MB of speech recogniser before the engine can
   * start. The pill used to say "Getting the speech model…" for all of it.
   */
  describe('while the speech recogniser downloads', () => {
    it('shows its percentage in the status, then drops it once the download is over', async () => {
      let report: (percent: number) => void = () => {}
      let finish: () => void = () => {}
      const { controller } = makeController({
        installed: false,
        ensureDownloaded: (onProgress) => {
          report = onProgress
          return new Promise((resolve) => (finish = () => resolve({ modelDir: '/recognizer' })))
        }
      })
      const messages: Array<string | undefined> = []
      controller.on('status', (status) => messages.push(status.message))

      const rebuilding = controller.rebuild()
      await vi.waitFor(() => expect(controller.getStatus().message).toBe('Getting speech model…'))
      report(0)
      report(42)
      expect(controller.getStatus()).toMatchObject({
        state: 'starting',
        message: 'Getting speech model… 42%'
      })

      finish()
      await vi.waitFor(() => expect(fake.instances).toHaveLength(1))
      // The percentage is not left on screen as the engine starts.
      expect(controller.getStatus().message).toBeUndefined()
      expect(messages).toContain('Getting speech model… 0%')

      fake.instances[0].releaseStart()
      await rebuilding
      expect(controller.getStatus().state).toBe('ready')
    })

    it('says nothing about a download when the recogniser is already there', async () => {
      const { controller } = makeController()
      const messages: Array<string | undefined> = []
      controller.on('status', (status) => messages.push(status.message))

      await controller.rebuild()

      expect(messages.filter((m) => m?.includes('speech model'))).toEqual([])
    })

    it('ignores progress from a rebuild that has since been overtaken', async () => {
      let report: (percent: number) => void = () => {}
      let finish: () => void = () => {}
      const { controller } = makeController({
        installed: false,
        ensureDownloaded: (onProgress) => {
          report = onProgress
          return new Promise((resolve) => (finish = () => resolve({ modelDir: '/recognizer' })))
        }
      })
      const stale = controller.rebuild()
      await vi.waitFor(() => expect(controller.getStatus().message).toBe('Getting speech model…'))
      const staleReport = report

      await controller.releaseModelFiles() // bumps the generation
      staleReport(77)

      expect(controller.getStatus().message).toBe('Updating models…')
      finish()
      await stale
    })

    it('says the disk is full, and keeps the failure as the detail', async () => {
      const detail = 'ENOSPC: no space left on device, write'
      const { controller } = makeController({
        installed: false,
        ensureDownloaded: async () => {
          throw new Error(detail)
        }
      })

      await controller.rebuild()

      expect(controller.getStatus()).toEqual({
        state: 'error',
        message: 'Not enough disk space.',
        detail
      })
      await expect(controller.getBackend().startSession()).rejects.toThrow('Not enough disk space.')
    })

    it('says there is no speech model for any other failure, with the cause as the detail', async () => {
      const detail = 'Download failed (HTTP 503)'
      const { controller } = makeController({
        installed: false,
        ensureDownloaded: async () => {
          throw new Error(detail)
        }
      })

      await controller.rebuild()

      expect(controller.getStatus()).toEqual({
        state: 'error',
        message: 'No speech model.',
        detail
      })
    })
  })

  /**
   * The recogniser loads during warmup, ~5s. Readiness is not made to wait
   * for it: a dictation started meanwhile queues behind it (see
   * LitertBackend.warmup), and a warmup that never finishes must not keep the
   * app from being usable.
   */
  it('reports ready without waiting for the warmup to finish', async () => {
    warmupProbe.calls = 0
    warmupProbe.gate = new Promise<void>(() => {}) // never settles
    const { controller } = makeController()

    await controller.rebuild()

    expect(warmupProbe.calls).toBe(1)
    expect(controller.getStatus().state).toBe('ready')
    expect(controller.getBackend()).toBeInstanceOf(LitertBackend)
  })

  /**
   * Observed on real hardware: the sidecar set 'error' with the reason,
   * `start()` resolved, and about a millisecond later the controller threw a
   * contradiction of its own and the catch replaced the status with it - so
   * the user was told the model could not be loaded, and the pill's hover
   * said "Sidecar reported "error" after start() resolved", neither of which
   * was the problem.
   */
  describe('when the sidecar refuses to start', () => {
    it("keeps the sidecar's own reason, and words the top line for a missing runtime", async () => {
      const detail = `The engine's Python runtime was not found: "C:\\gone\\python.exe".`
      fake.startFailure = { message: detail, kind: 'missing-runtime' }
      const { controller } = makeController()
      const statuses: unknown[] = []
      controller.on('status', (status) => statuses.push(status))

      await controller.rebuild()

      expect(controller.getStatus()).toEqual({
        state: 'error',
        message: 'The engine runtime is missing.',
        detail
      })
      // Not just the end state: no status along the way said anything else.
      for (const status of statuses.filter((s) => (s as { state: string }).state === 'error')) {
        expect(status).toMatchObject({ message: 'The engine runtime is missing.', detail })
      }
      await expect(controller.getBackend().startSession()).rejects.toThrow(
        'The engine runtime is missing.'
      )
    })

    it('says the model could not be loaded when the sidecar names no other cause', async () => {
      const detail = 'Sidecar exited unexpectedly (code 1, signal none). last output: boom.'
      fake.startFailure = { message: detail }
      const { controller } = makeController()

      await controller.rebuild()

      expect(controller.getStatus()).toEqual({
        state: 'error',
        message: 'The model could not be loaded.',
        detail
      })
    })

    it('still reports its own contradiction when the sidecar is not ready and has said nothing', async () => {
      fake.startEndsIn = 'starting'
      const { controller } = makeController()

      await controller.rebuild()

      expect(controller.getStatus()).toMatchObject({
        state: 'error',
        message: 'The model could not be loaded.',
        detail: expect.stringContaining('refusing to report the backend as ready')
      })
    })

    it('keeps the last failure over the generic reason when it gives up restarting', async () => {
      const { controller } = makeController()
      await controller.rebuild()
      const giveUp = 'Sidecar crashed 3 times; giving up. Sidecar exited unexpectedly (code 1).'

      fake.instances[0].fail({ message: giveUp })
      fake.instances[0].emit('fatal', new Error('Sidecar exceeded max restart attempts'))

      expect(controller.getStatus()).toEqual({
        state: 'error',
        message: 'The model could not be loaded.',
        detail: giveUp
      })
    })
  })
})

describe('BackendController.releaseModelFiles', () => {
  function makeController(opts: { ensureDownloaded?: () => Promise<{ modelDir: string }> } = {}): {
    controller: InstanceType<typeof BackendController>
  } {
    const settingsStore = {
      get: () => ({
        modelId: 'gemma-4-e2b',
        customVocabulary: []
      })
    }
    const modelManager = {
      getInstalledModelPath: () => '/litert-lm/models/e2b/model.litertlm',
      getLitertLmDir: () => '/litert-lm'
    }
    const recognizerManager = {
      isInstalled: () => true,
      ensureDownloaded: opts.ensureDownloaded ?? (async () => ({ modelDir: '/recognizer' }))
    }
    return {
      controller: new BackendController(
        settingsStore as never,
        modelManager as never,
        recognizerManager as never,
        '/venv/bin/python'
      )
    }
  }

  beforeEach(() => {
    fake.events.length = 0
    fake.instances.length = 0
    fake.autoStart = true
    fake.exitDelayMs = 15
    fake.startFailure = undefined
    fake.startEndsIn = undefined
    warmupProbe.gate = undefined
  })

  it('stops the serving sidecar and resolves only once its child has exited', async () => {
    const { controller } = makeController()
    await controller.rebuild()
    fake.events.length = 0

    await controller.releaseModelFiles()

    // `exited` is already in the log when the promise resolves: Windows keeps
    // the model file until then, not until the kill has been sent.
    expect(fake.events).toEqual(['stopAndWait:0', 'stop:0', 'exited:0'])
    expect(controller.getBackend()).not.toBeInstanceOf(LitertBackend)
    await expect(controller.getBackend().startSession()).rejects.toThrow(/Updating models/)
    expect(controller.getStatus()).toMatchObject({ state: 'starting', message: 'Updating models…' })

    // And the rebuild the caller owes afterwards brings it back.
    await controller.rebuild()
    expect(controller.getStatus().state).toBe('ready')
    expect(controller.getBackend()).toBeInstanceOf(LitertBackend)
  })

  it('also stops, and waits for, a sidecar that is still starting, and the rebuild starting it does not go on', async () => {
    const { controller } = makeController()
    fake.autoStart = false
    const rebuilding = controller.rebuild() // sidecar 0 is parked in start(); `this.sidecar` is still null
    await vi.waitFor(() => expect(fake.instances).toHaveLength(1))

    await controller.releaseModelFiles()

    expect(fake.events).toContain('stopAndWait:0')
    expect(fake.events).toContain('exited:0')

    // The retired rebuild finishes without promoting its sidecar or claiming ready.
    await rebuilding
    expect(fake.instances).toHaveLength(1)
    expect(fake.instances[0].getState()).toBe('stopped')
    expect(controller.getBackend()).not.toBeInstanceOf(LitertBackend)
    expect(controller.getStatus()).toMatchObject({ state: 'starting', message: 'Updating models…' })
  })

  it('retires a rebuild that has not reached spawn yet, so it cannot start a sidecar over the window', async () => {
    let finishDownload: () => void = () => {}
    const ensureDownloaded = vi.fn(async () => {
      await new Promise<void>((resolve) => (finishDownload = resolve))
      return { modelDir: '/recognizer' }
    })
    const { controller } = makeController({ ensureDownloaded })
    const rebuilding = controller.rebuild() // no sidecar of any kind exists yet
    await vi.waitFor(() => expect(ensureDownloaded).toHaveBeenCalled())

    await controller.releaseModelFiles()
    finishDownload()
    await rebuilding

    expect(fake.instances).toHaveLength(0)
    expect(controller.getBackend()).not.toBeInstanceOf(LitertBackend)
    expect(controller.getStatus()).toMatchObject({ state: 'starting', message: 'Updating models…' })
  })
})
