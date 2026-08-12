import { mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { describe, expect, it, vi } from 'vitest'
import { log } from '../log'
import { DEFAULT_MANAGED_COMMAND } from '../../shared/types'
import {
  buildManagedChildEnv,
  commandReferencesServeGpuWrapper,
  describeMissingManagedBinary,
  isMissingManagedBinary,
  parseEffectiveBackendLine,
  isDeviceLostLine,
  parseGpuCorroborationLine,
  PARENT_PID_ENV_VAR,
  renderManagedCommand,
  resolveImportCli,
  describeImportFailureForUser,
  resolveManagedCliForImport,
  Sidecar,
  tokenizeCommand
} from './sidecar'

/**
 * Writes a tiny stand-in for `serve_gpu.py` (real JS, just named like the
 * wrapper so `commandReferencesServeGpuWrapper` recognizes it - that check
 * only ever looks at the basename, see its doc comment) to a fresh temp
 * dir, and returns its path. Spawned via `process.execPath <path> serve
 * --port <port>`, same shape as the real managed command template.
 *
 * Behavior, controlled entirely by env vars so one script covers every
 * scenario these tests need:
 *   - `TEST_EXIT_UNLESS_CPU=1`: exits immediately (code 7) unless
 *     `LITERT_LM_SERVE_BACKEND=cpu` is set - stands in for a native GPU
 *     crash (e.g. VRAM exhaustion) that never reaches serve_gpu.py's own
 *     `except RuntimeError` fallback.
 *   - `TEST_CORROBORATE=1`: prints a fake-but-real-shaped native
 *     "Selected adapter: ... GPU" log line before the marker.
 *   - `TEST_MARKER=gpu|cpu`: which BLURT_EFFECTIVE_BACKEND value to
 *     print (defaults to "cpu" when TEST_EXIT_UNLESS_CPU governed the
 *     backend, else "gpu").
 *   - `TEST_DEVICE_LOST_AFTER_MS=<n>`: prints a real captured device-lost
 *     line to stderr after `n` ms and then keeps running and answering
 *     requests - the failure shape where the process stays perfectly
 *     healthy-looking while its GPU is gone.
 * Always binds the given `--port` and answers 200 to any request, so
 * `Sidecar`'s `GET /v1/models` readiness check succeeds.
 */
function writeFakeServeGpuScript(): string {
  const dir = mkdtempSync(join(tmpdir(), 'blurt-sidecar-test-'))
  const scriptPath = join(dir, 'serve_gpu.py')
  writeFileSync(
    scriptPath,
    `
const http = require('http')
const args = process.argv.slice(2)
const port = Number(args[args.indexOf('--port') + 1])
const forcedCpu = (process.env.LITERT_LM_SERVE_BACKEND || '') === 'cpu'
if (process.env.TEST_EXIT_UNLESS_CPU === '1' && !forcedCpu) {
  process.exit(7)
}
if (process.env.TEST_CORROBORATE === '1') {
  console.log(
    'I0000 00:00:0.0 environment.cc:522] Selected adapter: Fake Test GPU, ' +
      'arch=test, vendor=test, backend=Direct3D 12, adapterType=Discrete GPU'
  )
}
const marker = process.env.TEST_MARKER || (forcedCpu ? 'cpu' : 'gpu')
console.log('BLURT_EFFECTIVE_BACKEND=' + marker)
if (process.env.TEST_DEVICE_LOST_AFTER_MS) {
  setTimeout(() => {
    process.stderr.write(
      '[serve_gpu] transcription failed: 887A0007 The GPU will not respond to more commands.\\n'
    )
  }, Number(process.env.TEST_DEVICE_LOST_AFTER_MS))
}
http.createServer((_req, res) => { res.writeHead(200); res.end('{}') }).listen(port, '127.0.0.1')
`
  )
  return scriptPath
}

describe('Sidecar auto-restart', () => {
  /**
   * The failure the crash-restart path could not see: the GPU device goes,
   * the process stays alive and keeps answering `GET /v1/models` normally,
   * and every request that needs the GPU returns 500 from then on. Nothing
   * dies, so nothing restarts, and the app served errors indefinitely.
   */
  it('restarts a sidecar whose GPU device was lost, even though the process is still alive', async () => {
    const scriptPath = writeFakeServeGpuScript()
    const port = 18471
    const states: string[] = []
    const sidecar = new Sidecar({
      mode: 'managed',
      externalUrl: '',
      managedCommand: '"{venvPython}" "{wrapperPath}" serve --port {port}',
      modelPath: '',
      port,
      venvPython: process.execPath,
      wrapperPath: scriptPath,
      env: { TEST_DEVICE_LOST_AFTER_MS: '150' },
      readyTimeoutMs: 3000,
      readyPollIntervalMs: 25
    })
    sidecar.on('state', (state: string) => states.push(state))

    try {
      await sidecar.start()
      expect(sidecar.getState()).toBe('ready')

      // The device-lost line lands ~150ms in; the restart then waits out one
      // backoff (1s) before respawning.
      await vi.waitFor(() => expect(states).toContain('restarting'), {
        timeout: 4000,
        interval: 25
      })
      await vi.waitFor(() => expect(sidecar.getState()).toBe('ready'), {
        timeout: 8000,
        interval: 25
      })
      // Back on a fresh child, not the wedged one.
      expect(states.filter((s) => s === 'ready')).toHaveLength(2)
    } finally {
      sidecar.stop()
    }
  }, 20000)

  it('does not restart a child that dies before ever becoming ready', async () => {
    const states: string[] = []
    const sidecar = new Sidecar({
      mode: 'managed',
      externalUrl: '',
      // A binary that cannot exist - spawn fails immediately, which is the
      // "never became ready" case.
      managedCommand: 'blurt-no-such-binary-8f3a serve --port {port}',
      modelPath: '',
      port: 65535,
      readyTimeoutMs: 400,
      readyPollIntervalMs: 50
    })
    sidecar.on('state', (state: string) => states.push(state))

    await expect(sidecar.start()).rejects.toThrow(/exited before becoming ready/)
    // 'restarting' would mean the retry storm is back: several contradictory
    // error/starting flashes in the UI for one underlying failure.
    expect(states).not.toContain('restarting')
    expect(states.filter((s) => s === 'error')).toHaveLength(1)
    sidecar.stop()
  })

  it('retries once on CPU when a GPU-forced (serve_gpu.py) sidecar dies before ever becoming ready, and succeeds', async () => {
    const scriptPath = writeFakeServeGpuScript()
    const port = 18461
    const states: string[] = []
    const warnSpy = vi.spyOn(log, 'warn')
    const sidecar = new Sidecar({
      mode: 'managed',
      externalUrl: '',
      managedCommand: '"{venvPython}" "{wrapperPath}" serve --port {port}',
      modelPath: '',
      port,
      venvPython: process.execPath,
      wrapperPath: scriptPath,
      env: { TEST_EXIT_UNLESS_CPU: '1' },
      readyTimeoutMs: 2000,
      readyPollIntervalMs: 50
    })
    sidecar.on('state', (state: string) => states.push(state))

    try {
      await sidecar.start()
      expect(sidecar.getState()).toBe('ready')
      // The truth comes from the CPU-mode child's own marker line - nothing
      // in sidecar.ts synthesizes or overrides it.
      expect(sidecar.getEffectiveAccelerator()).toBe('cpu')
      // First attempt died before ready (logged as 'error'); the retry is a
      // second 'starting', never 'restarting' (that would mean the general
      // auto-restart mechanism fired, which it must not for a pre-ready
      // failure - see the test above).
      expect(states.filter((s) => s === 'error')).toHaveLength(1)
      expect(states.filter((s) => s === 'starting')).toHaveLength(2)
      expect(states).not.toContain('restarting')
      expect(
        warnSpy.mock.calls.some(
          ([line]) =>
            typeof line === 'string' &&
            line.includes('retrying once with LITERT_LM_SERVE_BACKEND=cpu')
        )
      ).toBe(true)
    } finally {
      sidecar.stop()
      warnSpy.mockRestore()
    }
  })

  it('does not retry a second time if the CPU fallback attempt also fails', async () => {
    const states: string[] = []
    const sidecar = new Sidecar({
      mode: 'managed',
      externalUrl: '',
      // References serve_gpu.py (via {wrapperPath}) so the GPU-forced retry
      // path is eligible, but the binary itself doesn't exist - both the
      // initial attempt and the CPU retry fail identically to immediate
      // spawn error, exercising the "give up after one retry" bound.
      managedCommand: 'blurt-no-such-binary-8f3a "{wrapperPath}" serve --port {port}',
      modelPath: '',
      port: 65533,
      wrapperPath: '/fake/resources/serve_gpu.py',
      readyTimeoutMs: 400,
      readyPollIntervalMs: 50
    })
    sidecar.on('state', (state: string) => states.push(state))

    await expect(sidecar.start()).rejects.toThrow(/exited before becoming ready/)
    // Exactly two failed spawns (initial + one CPU retry), never a third.
    expect(states.filter((s) => s === 'error')).toHaveLength(2)
    expect(states.filter((s) => s === 'starting')).toHaveLength(2)
    expect(states).not.toContain('restarting')
    sidecar.stop()
  })

  it('fails fast on an absolute, nonexistent managed binary - actionable error, no GPU->CPU retry, no restart storm', async () => {
    const states: Array<{ state: string; message?: string }> = []
    const warnSpy = vi.spyOn(log, 'warn')
    // Same shape as the real incident: an absolute interpreter path that no
    // longer exists (stale after an app rename/upgrade), referencing
    // serve_gpu.py so this would be GPU-retry-eligible if the process ever
    // actually spawned - it must not get that far.
    const missingBinary =
      'C:\\Users\\testuser\\AppData\\Local\\WindowsEloquent\\venv\\Scripts\\python.exe'
    const sidecar = new Sidecar({
      mode: 'managed',
      externalUrl: '',
      managedCommand: `"${missingBinary}" "{wrapperPath}" serve --port {port}`,
      modelPath: '',
      port: 18466,
      wrapperPath: '/fake/resources/serve_gpu.py',
      readyTimeoutMs: 400,
      readyPollIntervalMs: 50
    })
    sidecar.on('state', (state: string, message?: string) => states.push({ state, message }))

    // Resolves, not rejects: spawnManaged returns false and start() reports
    // the error state directly - see spawnManaged's pre-flight check.
    await sidecar.start()

    expect(sidecar.getState()).toBe('error')
    const errorStates = states.filter((s) => s.state === 'error')
    expect(errorStates).toHaveLength(1)
    expect(errorStates[0].message).toContain(missingBinary)
    expect(errorStates[0].message).toMatch(/Settings.*Advanced/)
    // Only the initial 'starting' - no second attempt was ever spawned.
    expect(states.filter((s) => s.state === 'starting')).toHaveLength(1)
    expect(states.map((s) => s.state)).not.toContain('restarting')
    expect(
      warnSpy.mock.calls.some(
        ([line]) =>
          typeof line === 'string' &&
          line.includes('retrying once with LITERT_LM_SERVE_BACKEND=cpu')
      )
    ).toBe(false)

    sidecar.stop()
    warnSpy.mockRestore()
  })
})

describe('Sidecar GPU-corroboration diagnostic', () => {
  it('does not warn when a corroborating native log line was observed alongside the GPU marker', async () => {
    const scriptPath = writeFakeServeGpuScript()
    const port = 18462
    const warnSpy = vi.spyOn(log, 'warn')
    const sidecar = new Sidecar({
      mode: 'managed',
      externalUrl: '',
      managedCommand: '"{venvPython}" "{wrapperPath}" serve --port {port}',
      modelPath: '',
      port,
      venvPython: process.execPath,
      wrapperPath: scriptPath,
      env: { TEST_MARKER: 'gpu', TEST_CORROBORATE: '1' },
      readyTimeoutMs: 2000,
      readyPollIntervalMs: 50
    })

    try {
      await sidecar.start()
      expect(sidecar.getEffectiveAccelerator()).toBe('gpu')
      expect(
        warnSpy.mock.calls.some(
          ([line]) => typeof line === 'string' && line.includes('reported but unconfirmed')
        )
      ).toBe(false)
    } finally {
      sidecar.stop()
      warnSpy.mockRestore()
    }
  })

  it('warns when the GPU marker was printed but no corroborating native log line was ever seen', async () => {
    const scriptPath = writeFakeServeGpuScript()
    const port = 18463
    const warnSpy = vi.spyOn(log, 'warn')
    const sidecar = new Sidecar({
      mode: 'managed',
      externalUrl: '',
      managedCommand: '"{venvPython}" "{wrapperPath}" serve --port {port}',
      modelPath: '',
      port,
      venvPython: process.execPath,
      wrapperPath: scriptPath,
      env: { TEST_MARKER: 'gpu' }, // no TEST_CORROBORATE
      readyTimeoutMs: 2000,
      readyPollIntervalMs: 50
    })

    try {
      await sidecar.start()
      expect(sidecar.getEffectiveAccelerator()).toBe('gpu')
      const warning = warnSpy.mock.calls.find(
        ([line]) => typeof line === 'string' && line.includes('reported but unconfirmed')
      )
      expect(warning).toBeDefined()
      expect(warning?.[0]).toMatch(/Selected adapter/)
      expect(warning?.[0]).toMatch(/MainExecutorSettings/)
    } finally {
      sidecar.stop()
      warnSpy.mockRestore()
    }
  })

  it('does not warn for an effective backend of cpu, corroborated or not', async () => {
    const scriptPath = writeFakeServeGpuScript()
    const port = 18464
    const warnSpy = vi.spyOn(log, 'warn')
    const sidecar = new Sidecar({
      mode: 'managed',
      externalUrl: '',
      managedCommand: '"{venvPython}" "{wrapperPath}" serve --port {port}',
      modelPath: '',
      port,
      venvPython: process.execPath,
      wrapperPath: scriptPath,
      env: { TEST_MARKER: 'cpu' },
      readyTimeoutMs: 2000,
      readyPollIntervalMs: 50
    })

    try {
      await sidecar.start()
      expect(sidecar.getEffectiveAccelerator()).toBe('cpu')
      expect(
        warnSpy.mock.calls.some(
          ([line]) => typeof line === 'string' && line.includes('reported but unconfirmed')
        )
      ).toBe(false)
    } finally {
      sidecar.stop()
      warnSpy.mockRestore()
    }
  })
})

describe('parseGpuCorroborationLine', () => {
  it('matches the real captured "Selected adapter: ... GPU" example from WINDOWS.md', () => {
    expect(
      parseGpuCorroborationLine(
        'I0000 ... environment.cc:522] Selected adapter: NVIDIA GeForce RTX Laptop GPU,'
      )
    ).toBe('selected-adapter')
  })

  it('matches the real captured "MainExecutorSettings: backend: GPU" example from WINDOWS.md', () => {
    expect(parseGpuCorroborationLine('  MainExecutorSettings: backend: GPU')).toBe(
      'main-executor-settings'
    )
  })

  it('does not match a "Selected adapter: " line naming a non-GPU adapter (conservative: false "confirmed" is worse than false "unconfirmed")', () => {
    expect(
      parseGpuCorroborationLine('Selected adapter: llvmpipe (software rasterizer), adapterType=CPU')
    ).toBeNull()
  })

  it('does not match unrelated log lines, including the BLURT_EFFECTIVE_BACKEND marker itself', () => {
    expect(parseGpuCorroborationLine('BLURT_EFFECTIVE_BACKEND=gpu')).toBeNull()
    expect(parseGpuCorroborationLine('The Audio backend constraint is matched: CPU')).toBeNull()
    expect(parseGpuCorroborationLine('')).toBeNull()
  })

  it('is case-sensitive against the confirmed literals', () => {
    expect(parseGpuCorroborationLine('selected adapter: NVIDIA GPU')).toBeNull()
    expect(parseGpuCorroborationLine('mainexecutorsettings: backend: gpu')).toBeNull()
  })
})

/**
 * A lost GPU device leaves the sidecar process alive and every request it
 * serves from then on failing, which is the one failure shape nothing here
 * was watching for - the crash-restart path only ever fired on a child that
 * died. Observed on a real machine, after which the app returned 500s
 * indefinitely with no indication anything was wrong.
 *
 * The lines below are the real captured ones.
 */
describe('isDeviceLostLine', () => {
  it('matches the DXGI device-removal HRESULTs', () => {
    expect(
      isDeviceLostLine(
        "[serve_gpu] transcription failed: Fail('[ONNXRuntimeError] : 1 : FAIL : " +
          'DmlCommandRecorder.cpp(371) Exception(6) tid(2f48) 887A0007 The GPU will not ' +
          'respond to more commands, most likely because some other application submitted ' +
          "invalid commands.')"
      )
    ).toBe(true)
    expect(
      isDeviceLostLine(
        'ExecutionProvider.cpp(952) Exception(8) tid(2f48) 887A0005 The GPU device ' +
          'instance has been suspended. Use GetDeviceRemovedReason to determine the ' +
          'appropriate action.'
      )
    ).toBe(true)
  })

  it("matches the language model's own report of the same event", () => {
    expect(isDeviceLostLine('RuntimeError: INTERNAL: INTERNAL: [Device] is lost.')).toBe(true)
    expect(
      isDeviceLostLine(' - While handling unexpected error type DeviceLost when allowed errors')
    ).toBe(true)
  })

  it('matches the driver telling us in words to re-create the device', () => {
    expect(
      isDeviceLostLine('The calling application should re-create the device and continue.')
    ).toBe(true)
  })

  /**
   * The one that must not match. `80070057` is E_INVALIDARG - what an
   * over-large buffer produces (see FINAL_PASS_SEGMENT_MS). The device is
   * fine, the next request succeeds, and restarting for it would turn a
   * recoverable error into an outage every time one happened.
   */
  it('does not match an over-large-buffer failure, which leaves the device healthy', () => {
    expect(
      isDeviceLostLine(
        '[serve_gpu] transcription failed: RuntimeException("[ONNXRuntimeError] : 6 : ' +
          'RUNTIME_EXCEPTION : Non-zero status code returned while running Add node. ' +
          "Name:'/layers.0/self_attn/Add_2' Status Message: MLOperatorAuthorImpl.cpp(2818) " +
          'Exception(2) tid(2f48) 80070057 The parameter is incorrect.")'
      )
    ).toBe(false)
  })

  it('does not match ordinary output', () => {
    expect(isDeviceLostLine('')).toBe(false)
    expect(isDeviceLostLine('[asr] loaded parakeet from C:\\...\\recognizer')).toBe(false)
    expect(isDeviceLostLine('127.0.0.1 - - [12/Aug/2026] "POST /blurt/transcribe" 200 -')).toBe(
      false
    )
    expect(isDeviceLostLine('  MainExecutorSettings: backend: GPU')).toBe(false)
  })
})

describe('parseEffectiveBackendLine', () => {
  it('parses the gpu marker', () => {
    expect(parseEffectiveBackendLine('BLURT_EFFECTIVE_BACKEND=gpu')).toBe('gpu')
  })

  it('parses the cpu marker', () => {
    expect(parseEffectiveBackendLine('BLURT_EFFECTIVE_BACKEND=cpu')).toBe('cpu')
  })

  it('tolerates trailing whitespace/carriage returns', () => {
    expect(parseEffectiveBackendLine('BLURT_EFFECTIVE_BACKEND=gpu\r')).toBe('gpu')
  })

  it('returns null for unrelated log lines', () => {
    expect(
      parseEffectiveBackendLine('Starting OpenAI-compatible API server on 127.0.0.1:9379...')
    ).toBeNull()
    expect(parseEffectiveBackendLine('')).toBeNull()
    expect(parseEffectiveBackendLine('BLURT_EFFECTIVE_BACKEND=npu')).toBeNull()
  })
})

describe('buildManagedChildEnv', () => {
  it('sets PARENT_PID_ENV_VAR from parentPid on top of the base env', () => {
    const env = buildManagedChildEnv({ PATH: '/usr/bin' }, undefined, 4242)
    expect(env).toEqual({ PATH: '/usr/bin', [PARENT_PID_ENV_VAR]: '4242' })
  })

  it('merges caller-supplied extraEnv over the base env', () => {
    const env = buildManagedChildEnv({ PATH: '/usr/bin', FOO: 'base' }, { FOO: 'override' }, 1)
    expect(env.FOO).toBe('override')
    expect(env.PATH).toBe('/usr/bin')
  })

  it('never lets extraEnv shadow the parent pid, even if it sets the same key', () => {
    const env = buildManagedChildEnv({}, { [PARENT_PID_ENV_VAR]: 'bogus' }, 999)
    expect(env[PARENT_PID_ENV_VAR]).toBe('999')
  })

  it('stringifies the pid (env values must be strings)', () => {
    const env = buildManagedChildEnv({}, undefined, 12345)
    expect(env[PARENT_PID_ENV_VAR]).toBe('12345')
  })
})

describe('tokenizeCommand', () => {
  it('splits on whitespace', () => {
    expect(tokenizeCommand('litert-lm serve --port 8765')).toEqual([
      'litert-lm',
      'serve',
      '--port',
      '8765'
    ])
  })

  it('respects double-quoted segments containing spaces', () => {
    expect(tokenizeCommand('litert-lm serve --model "C:\\my models\\gemma.litertlm"')).toEqual([
      'litert-lm',
      'serve',
      '--model',
      'C:\\my models\\gemma.litertlm'
    ])
  })

  it('respects single-quoted segments', () => {
    expect(tokenizeCommand("cmd --flag 'value with spaces'")).toEqual([
      'cmd',
      '--flag',
      'value with spaces'
    ])
  })
})

describe('renderManagedCommand', () => {
  it('substitutes {modelPath} and {port} before tokenizing', () => {
    const args = renderManagedCommand('litert-lm serve --model {modelPath} --port {port}', {
      modelPath: '/models/gemma-4-e2b.litertlm',
      port: 8765
    })
    expect(args).toEqual([
      'litert-lm',
      'serve',
      '--model',
      '/models/gemma-4-e2b.litertlm',
      '--port',
      '8765'
    ])
  })

  it('substitutes a quoted {modelPath} containing spaces as one token', () => {
    const args = renderManagedCommand('litert-lm serve --model "{modelPath}" --port {port}', {
      modelPath: '/models/my model.litertlm',
      port: 9000
    })
    expect(args).toEqual([
      'litert-lm',
      'serve',
      '--model',
      '/models/my model.litertlm',
      '--port',
      '9000'
    ])
  })

  it('substitutes {wrapperPath} (used by the GPU accelerator default template)', () => {
    const args = renderManagedCommand('python "{wrapperPath}" serve --port {port}', {
      modelPath: '',
      port: 9379,
      wrapperPath: '/app/resources/serve_gpu.py'
    })
    expect(args).toEqual(['python', '/app/resources/serve_gpu.py', 'serve', '--port', '9379'])
  })

  it('substitutes {venvPython} and {litertLmCli} (used by the DEFAULT gpu/cpu templates)', () => {
    const gpuArgs = renderManagedCommand('"{venvPython}" "{wrapperPath}" serve --port {port}', {
      modelPath: '',
      port: 9379,
      wrapperPath: 'C:\\Blurt\\app\\resources\\serve_gpu.py',
      venvPython: 'C:\\Users\\testuser\\AppData\\Local\\Blurt\\venv\\Scripts\\python.exe'
    })
    expect(gpuArgs).toEqual([
      'C:\\Users\\testuser\\AppData\\Local\\Blurt\\venv\\Scripts\\python.exe',
      'C:\\Blurt\\app\\resources\\serve_gpu.py',
      'serve',
      '--port',
      '9379'
    ])

    const cpuArgs = renderManagedCommand('"{litertLmCli}" serve --port {port}', {
      modelPath: '',
      port: 9379,
      litertLmCli: 'C:\\Users\\testuser\\AppData\\Local\\Blurt\\venv\\Scripts\\litert-lm.exe'
    })
    expect(cpuArgs).toEqual([
      'C:\\Users\\testuser\\AppData\\Local\\Blurt\\venv\\Scripts\\litert-lm.exe',
      'serve',
      '--port',
      '9379'
    ])
  })

  it('substitutes {wrapperPath} with an empty string when not provided', () => {
    const args = renderManagedCommand('litert-lm serve --model {modelPath} --port {port}', {
      modelPath: '/models/gemma-4-e2b.litertlm',
      port: 8765
    })
    expect(args).toEqual([
      'litert-lm',
      'serve',
      '--model',
      '/models/gemma-4-e2b.litertlm',
      '--port',
      '8765'
    ])
  })
})

describe('commandReferencesServeGpuWrapper', () => {
  it('is true for the default template rendered with a Windows-style wrapper path', () => {
    const args = renderManagedCommand('python "{wrapperPath}" serve --port {port}', {
      modelPath: '',
      port: 9379,
      wrapperPath: 'C:\\Blurt\\app\\resources\\serve_gpu.py'
    })
    expect(commandReferencesServeGpuWrapper(args)).toBe(true)
  })

  it('is true for a posix-style wrapper path', () => {
    const args = renderManagedCommand('python "{wrapperPath}" serve --port {port}', {
      modelPath: '',
      port: 9379,
      wrapperPath: '/repo/resources/serve_gpu.py'
    })
    expect(commandReferencesServeGpuWrapper(args)).toBe(true)
  })

  it('is false for a plain `litert-lm serve` command (no wrapper at all)', () => {
    const args = renderManagedCommand('litert-lm serve --host 127.0.0.1 --port {port}', {
      modelPath: '',
      port: 9379
    })
    expect(commandReferencesServeGpuWrapper(args)).toBe(false)
  })

  it('is false when {wrapperPath} was left unsubstituted (empty string)', () => {
    const args = renderManagedCommand('python "{wrapperPath}" serve --port {port}', {
      modelPath: '',
      port: 9379
    })
    expect(commandReferencesServeGpuWrapper(args)).toBe(false)
  })
})

describe('isMissingManagedBinary', () => {
  it('flags an absolute path as missing when the injected exists-check says no', () => {
    const exists = vi.fn(() => false)
    expect(
      isMissingManagedBinary(
        'C:\\Users\\testuser\\AppData\\Local\\WindowsEloquent\\venv\\Scripts\\python.exe',
        exists
      )
    ).toBe(true)
    expect(exists).toHaveBeenCalledWith(
      'C:\\Users\\testuser\\AppData\\Local\\WindowsEloquent\\venv\\Scripts\\python.exe'
    )
  })

  it('does not flag an absolute path that the exists-check says is present', () => {
    expect(isMissingManagedBinary('/usr/bin/python3', () => true)).toBe(false)
  })

  it('does not pre-flight a bare (non-absolute) command name - PATH resolution is the OS`s job, not ours', () => {
    const exists = vi.fn(() => false)
    expect(isMissingManagedBinary('litert-lm', exists)).toBe(false)
    expect(isMissingManagedBinary('python', exists)).toBe(false)
    // Never even calls the exists-check for a name it isn't the app's place to judge.
    expect(exists).not.toHaveBeenCalled()
  })

  it('does not pre-flight a relative path either - only absolute paths are eligible', () => {
    const exists = vi.fn(() => false)
    expect(isMissingManagedBinary('venv/bin/python', exists)).toBe(false)
    expect(isMissingManagedBinary('..\\venv\\Scripts\\python.exe', exists)).toBe(false)
    expect(exists).not.toHaveBeenCalled()
  })

  it('recognizes Windows UNC paths as absolute', () => {
    const exists = vi.fn(() => false)
    expect(isMissingManagedBinary('\\\\server\\share\\venv\\python.exe', exists)).toBe(true)
    expect(exists).toHaveBeenCalled()
  })

  it('defaults to the real filesystem when no exists-check is passed', () => {
    // process.execPath is a real, currently-existing absolute path - proves
    // the default parameter actually wires up fs.existsSync.
    expect(isMissingManagedBinary(process.execPath)).toBe(false)
    expect(isMissingManagedBinary(`${process.execPath}-definitely-not-a-real-file`)).toBe(true)
  })
})

describe('describeMissingManagedBinary', () => {
  it('names the exact missing path and points at the Settings > Advanced reset', () => {
    const message = describeMissingManagedBinary('C:\\stale\\venv\\Scripts\\python.exe')
    expect(message).toContain('C:\\stale\\venv\\Scripts\\python.exe')
    expect(message).toMatch(/Settings.*Advanced/)
    expect(message).toMatch(/Reset to default/)
  })
})

describe('resolveImportCli', () => {
  it('resolves a bare litert-lm CLI as-is', () => {
    expect(resolveImportCli('litert-lm serve --host 127.0.0.1 --port {port}')).toEqual({
      ok: true,
      cli: 'litert-lm'
    })
  })

  it('resolves an absolute litert-lm CLI path (with .exe) as-is', () => {
    expect(resolveImportCli('C:\\Blurt\\venv\\Scripts\\litert-lm.exe serve --port {port}')).toEqual(
      { ok: true, cli: 'C:\\Blurt\\venv\\Scripts\\litert-lm.exe' }
    )
  })

  it('resolves the sibling litert-lm.exe from an absolute win32 venv python path', () => {
    const result = resolveImportCli(
      'C:\\Users\\testuser\\AppData\\Local\\Blurt\\venv\\Scripts\\python.exe "{wrapperPath}" serve --host 127.0.0.1 --port {port} --verbose'
    )
    expect(result).toEqual({
      ok: true,
      cli: 'C:\\Users\\testuser\\AppData\\Local\\Blurt\\venv\\Scripts\\litert-lm.exe'
    })
  })

  it('resolves the sibling bin/litert-lm from an absolute posix venv python path', () => {
    const result = resolveImportCli(
      '/home/user/.cache/blurt/venv/bin/python3.11 "{wrapperPath}" serve --port {port}'
    )
    expect(result).toEqual({
      ok: true,
      cli: '/home/user/.cache/blurt/venv/bin/litert-lm'
    })
  })

  it('resolves correctly from a full wrapper-style managed command template, ignoring the extra args', () => {
    const result = resolveImportCli(
      '"C:\\Blurt\\venv\\Scripts\\python.exe" "{wrapperPath}" serve --host 127.0.0.1 --port {port} --verbose'
    )
    expect(result).toEqual({
      ok: true,
      cli: 'C:\\Blurt\\venv\\Scripts\\litert-lm.exe'
    })
  })

  it('hard-errors on a bare "python" with no directory component (the actual bug: PATH resolution is nondeterministic)', () => {
    const result = resolveImportCli(
      'python "{wrapperPath}" serve --host 127.0.0.1 --port {port} --verbose'
    )
    expect(result.ok).toBe(false)
    expect(result.ok === false && result.error).toMatch(/bare Python interpreter/i)
    expect(result.ok === false && result.error).toMatch(/nondeterministic/i)
  })

  it('hard-errors on an unrecognized binary', () => {
    const result = resolveImportCli('my-custom-server.exe --port {port}')
    expect(result.ok).toBe(false)
    expect(result.ok === false && result.error).toMatch(/Can't derive the litert-lm import CLI/i)
  })

  it('hard-errors on an empty managed command', () => {
    const result = resolveImportCli('   ')
    expect(result.ok).toBe(false)
    expect(result.ok === false && result.error).toMatch(/empty/i)
  })

  it('hard-errors on a python interpreter path with no venv Scripts/bin ancestor', () => {
    const result = resolveImportCli('python.exe serve --port {port}')
    // Bare name (no directory) still hits the "bare interpreter" branch, not this one -
    // exercise the "has one directory level but not two" case explicitly instead.
    expect(result.ok).toBe(false)

    const shallow = resolveImportCli('C:\\python.exe serve --port {port}')
    expect(shallow.ok).toBe(false)
    expect(shallow.ok === false && shallow.error).toMatch(/venv's Scripts\/bin directory/i)
  })
})

describe('resolveManagedCliForImport', () => {
  const venvPaths = {
    litertLmExe: 'C:\\Users\\testuser\\AppData\\Local\\Blurt\\venv\\Scripts\\litert-lm.exe'
  }

  it('resolves the DEFAULT gpu template ({venvPython}/{wrapperPath}) directly from venvPaths', () => {
    const result = resolveManagedCliForImport(
      '"{venvPython}" "{wrapperPath}" serve --host 127.0.0.1 --port {port} --verbose',
      venvPaths
    )
    expect(result).toEqual({ ok: true, cli: venvPaths.litertLmExe })
  })

  it('resolves the DEFAULT cpu template ({litertLmCli}) directly from venvPaths', () => {
    const result = resolveManagedCliForImport(
      '"{litertLmCli}" serve --host 127.0.0.1 --port {port}',
      venvPaths
    )
    expect(result).toEqual({ ok: true, cli: venvPaths.litertLmExe })
  })

  it('hard-errors on a placeholder template when no venv has been resolved', () => {
    const result = resolveManagedCliForImport(
      '"{venvPython}" "{wrapperPath}" serve --port {port}',
      undefined
    )
    expect(result.ok).toBe(false)
    expect(result.ok === false && result.error).toMatch(/no runtime venv has been resolved/i)
  })

  // Binds the resolver to the command a fresh install ACTUALLY gets, rather
  // than to a copy of that string. The tests above pin the template
  // literally, so they would keep passing if DEFAULT_MANAGED_COMMAND ever
  // changed shape and stopped being resolvable.
  it('resolves the real DEFAULT_MANAGED_COMMAND a fresh install ships with', () => {
    expect(resolveManagedCliForImport(DEFAULT_MANAGED_COMMAND, venvPaths)).toEqual({
      ok: true,
      cli: venvPaths.litertLmExe
    })
  })

  // The regression this pair exists for. Settings' Download button used to
  // call the placeholder-UNaware resolveImportCli with this exact string, so
  // on a fresh install it name-sniffed the literal "{venvPython}", matched
  // nothing, and failed 100% of the time - "Can't derive the litert-lm
  // import CLI from managed command's binary "{venvPython}"". It was
  // invisible to every developer, because a settings.json with a
  // hand-edited absolute-path command resolves fine.
  //
  // Asserting the failure (rather than deleting it as a curiosity) is the
  // point: it records that resolveImportCli MUST NOT be handed a raw
  // template, so anyone reaching for it on a settings-derived command has a
  // failing test explaining why.
  it('documents why resolveImportCli must not be used on the default command', () => {
    const wrong = resolveImportCli(DEFAULT_MANAGED_COMMAND)
    expect(wrong.ok).toBe(false)
    expect(wrong.ok === false && wrong.error).toContain('{venvPython}')
  })

  it('falls through to resolveImportCli for a custom (non-placeholder) command', () => {
    const result = resolveManagedCliForImport(
      'C:\\Blurt\\venv\\Scripts\\litert-lm.exe serve --port {port}',
      undefined
    )
    expect(result).toEqual({ ok: true, cli: 'C:\\Blurt\\venv\\Scripts\\litert-lm.exe' })
  })
})

describe('describeImportFailureForUser', () => {
  // The point of this function is that a user never sees the internal
  // wording, so each case asserts BOTH that the advice is right and that the
  // jargon is gone - a mapping that quietly passed the raw string through
  // would satisfy a looser test.
  it('tells the user to restart when the runtime venv is not set up yet', () => {
    const out = describeImportFailureForUser(
      'Managed command references {venvPython}/{litertLmCli} but no runtime venv has been resolved'
    )
    expect(out).toMatch(/restart blurt/i)
    expect(out).not.toContain('{venvPython}')
    expect(out).not.toMatch(/venv/i)
  })

  it('points at Reset to default when the command has been hand-edited into something unusable', () => {
    const out = describeImportFailureForUser(
      'Can\'t derive the litert-lm import CLI from managed command\'s binary "python"'
    )
    expect(out).toMatch(/reset to default/i)
    expect(out).not.toMatch(/litert-lm|CLI/i)
  })

  it('covers the bare-interpreter case with the same advice', () => {
    const out = describeImportFailureForUser(
      'Managed command\'s binary is a bare Python interpreter ("python") with no path'
    )
    expect(out).toMatch(/reset to default/i)
  })

  it('falls back to pointing at the logs for anything unrecognized', () => {
    const out = describeImportFailureForUser('something nobody anticipated')
    expect(out).toMatch(/logs folder/i)
    expect(out).not.toContain('something nobody anticipated')
  })
})
