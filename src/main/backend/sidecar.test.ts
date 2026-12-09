import { mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { describe, expect, it, vi } from 'vitest'
import { log } from '../log'
import {
  buildChildEnv,
  parseEffectiveBackendLine,
  isDeviceLostLine,
  parseGpuCorroborationLine,
  parsePortLine,
  PARENT_PID_ENV_VAR,
  isDiskFullFailure,
  Sidecar,
  type SidecarOptions
} from './sidecar'

/**
 * Writes a tiny stand-in for `serve_gpu.py` (real JS, run by `node` as the
 * "interpreter") to a fresh temp dir, and returns its path. It takes the same
 * argv the real one does (`serve --host ... --port 0 --verbose`), binds the
 * port it is given, and says so the way the real one does: `BLURT_PORT=<n>`
 * once bound, then the `BLURT_EFFECTIVE_BACKEND` marker.
 *
 * Behavior, controlled entirely by env vars so one script covers every
 * scenario these tests need:
 *   - `TEST_EXIT_UNLESS_CPU=1`: exits immediately (code 7) unless
 *     `LITERT_LM_SERVE_BACKEND=cpu` is set - stands in for a native GPU
 *     crash (e.g. VRAM exhaustion) that never reaches serve_gpu.py's own
 *     `except RuntimeError` fallback.
 *   - `TEST_ALWAYS_EXIT=1`: exits immediately (code 7), whatever the backend.
 *   - `TEST_CORROBORATE=1`: prints a fake-but-real-shaped native
 *     "Selected adapter: ... GPU" log line before the marker.
 *   - `TEST_MARKER=gpu|cpu`: which BLURT_EFFECTIVE_BACKEND value to
 *     print (defaults to "cpu" when TEST_EXIT_UNLESS_CPU governed the
 *     backend, else "gpu").
 *   - `TEST_DEVICE_LOST_AFTER_MS=<n>`: prints a real captured device-lost
 *     line to stderr after `n` ms and then keeps running and answering
 *     requests - the failure shape where the process stays perfectly
 *     healthy-looking while its GPU is gone.
 *   - `TEST_EXIT_AFTER_MS=<n>`: exits (code 3) `n` ms after the marker -
 *     a crash of a child that had been serving.
 * Answers 200 to any request, so `Sidecar`'s `GET /v1/models` readiness
 * check succeeds. Prints its own argv as `ARGV=<json>` first.
 */
function writeFakeServeGpuScript(): string {
  const dir = mkdtempSync(join(tmpdir(), 'blurt-sidecar-test-'))
  const scriptPath = join(dir, 'serve_gpu.py')
  writeFileSync(
    scriptPath,
    `
const http = require('http')
const args = process.argv.slice(2)
console.log('ARGV=' + JSON.stringify(args))
const port = Number(args[args.indexOf('--port') + 1])
const forcedCpu = (process.env.LITERT_LM_SERVE_BACKEND || '') === 'cpu'
if (process.env.TEST_ALWAYS_EXIT === '1') process.exit(7)
if (process.env.TEST_EXIT_UNLESS_CPU === '1' && !forcedCpu) {
  process.exit(7)
}
const server = http.createServer((_req, res) => { res.writeHead(200); res.end('{}') })
server.listen(port, '127.0.0.1', () => {
  console.log('BLURT_PORT=' + server.address().port)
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
  if (process.env.TEST_EXIT_AFTER_MS) {
    setTimeout(() => process.exit(3), Number(process.env.TEST_EXIT_AFTER_MS))
  }
})
`
  )
  return scriptPath
}

/** A Sidecar over the fake wrapper, run by this test process's own `node`. */
function fakeSidecar(extra: Partial<SidecarOptions> = {}): Sidecar {
  return new Sidecar({
    pythonPath: process.execPath,
    scriptPath: writeFakeServeGpuScript(),
    readyTimeoutMs: 3000,
    readyPollIntervalMs: 25,
    ...extra
  })
}

/** Whether anything answers HTTP at `baseUrl` - a child that has let go of its port does not. */
async function answers(baseUrl: string): Promise<boolean> {
  try {
    await fetch(`${baseUrl}/v1/models`, { signal: AbortSignal.timeout(1000) })
    return true
  } catch {
    return false
  }
}

describe('Sidecar auto-restart', () => {
  /**
   * The failure the crash-restart path could not see: the GPU device goes,
   * the process stays alive and keeps answering `GET /v1/models` normally,
   * and every request that needs the GPU returns 500 from then on. Nothing
   * dies, so nothing restarts, and the app served errors indefinitely.
   */
  it('restarts a sidecar whose GPU device was lost, even though the process is still alive', async () => {
    const states: string[] = []
    const sidecar = fakeSidecar({ env: { TEST_DEVICE_LOST_AFTER_MS: '150' } })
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
      // Back on a fresh child, not the wedged one - and one that is
      // answering where the sidecar says it is.
      expect(states.filter((s) => s === 'ready')).toHaveLength(2)
      expect(await answers(sidecar.getBaseUrl()!)).toBe(true)
    } finally {
      sidecar.stop()
    }
  }, 20000)

  /**
   * Observed on real hardware: the exit handler reported 'error' ("The model
   * could not be loaded.") and the restart scheduler reported 'restarting'
   * about 2ms later, so the UI flashed an error for every crash that was
   * already being fixed.
   */
  it('goes straight to restarting when a serving child crashes, with no error in between', async () => {
    const states: string[] = []
    const sidecar = fakeSidecar({ env: { TEST_EXIT_AFTER_MS: '400' } })
    sidecar.on('state', (state: string) => states.push(state))

    try {
      await sidecar.start()
      await vi.waitFor(() => expect(states).toContain('restarting'), {
        timeout: 4000,
        interval: 10
      })
      expect(states.slice(0, 3)).toEqual(['starting', 'ready', 'restarting'])
      expect(states).not.toContain('error')
      expect(sidecar.getLastFailure()).toBeUndefined()
    } finally {
      sidecar.stop()
    }
  }, 20000)

  /**
   * A crash that will be restarted must not leave the old port as the
   * engine's address: it is free for any other program to take, and requests
   * carry the user's audio.
   */
  it('has no address while the child is gone, and the new one once it is back', async () => {
    const sidecar = fakeSidecar({ env: { TEST_EXIT_AFTER_MS: '400' } })
    const states: string[] = []
    sidecar.on('state', (state: string) => states.push(state))

    try {
      await sidecar.start()
      expect(sidecar.getBaseUrl()).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)

      await vi.waitFor(() => expect(states).toContain('restarting'), {
        timeout: 4000,
        interval: 10
      })
      expect(sidecar.getBaseUrl()).toBeNull()

      await vi.waitFor(() => expect(sidecar.getState()).toBe('ready'), {
        timeout: 8000,
        interval: 25
      })
      expect(await answers(sidecar.getBaseUrl()!)).toBe(true)
    } finally {
      sidecar.stop()
    }
  }, 20000)

  it('does not restart a child that dies before ever becoming ready, and retries it once on CPU', async () => {
    const states: string[] = []
    const warnSpy = vi.spyOn(log, 'warn')
    const sidecar = fakeSidecar({ env: { TEST_ALWAYS_EXIT: '1' } })
    sidecar.on('state', (state: string) => states.push(state))

    await expect(sidecar.start()).rejects.toThrow(/exited before becoming ready/)
    // 'restarting' would mean the retry storm is back: several contradictory
    // error/starting flashes in the UI for one underlying failure.
    expect(states).not.toContain('restarting')
    // Exactly two failed spawns (initial + one CPU retry), never a third.
    expect(states.filter((s) => s === 'error')).toHaveLength(2)
    expect(states.filter((s) => s === 'starting')).toHaveLength(2)
    // And it is still the reason the child died, for whoever asks afterwards.
    expect(sidecar.getLastFailure()?.message).toMatch(/Sidecar exited unexpectedly \(code 7/)
    expect(sidecar.getLastFailure()?.kind).toBeUndefined()
    expect(
      warnSpy.mock.calls.some(
        ([line]) =>
          typeof line === 'string' &&
          line.includes('retrying once with LITERT_LM_SERVE_BACKEND=cpu')
      )
    ).toBe(true)
    sidecar.stop()
    warnSpy.mockRestore()
  })

  it('retries once on CPU when a GPU-forced sidecar dies before ever becoming ready, and succeeds', async () => {
    const states: string[] = []
    const warnSpy = vi.spyOn(log, 'warn')
    const sidecar = fakeSidecar({ env: { TEST_EXIT_UNLESS_CPU: '1' } })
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

  it('fails fast on a runtime that is not on disk - named path, no GPU->CPU retry, no restart storm', async () => {
    const states: Array<{ state: string; message?: string }> = []
    const warnSpy = vi.spyOn(log, 'warn')
    const errorSpy = vi.spyOn(log, 'error')
    // Same shape as the real incident: an absolute interpreter path that no
    // longer exists. It must not be taken for a GPU crash and spend the
    // one-shot CPU retry.
    const missingPython = join(tmpdir(), 'blurt-no-such-runtime', 'Scripts', 'python.exe')
    const sidecar = fakeSidecar({ pythonPath: missingPython })
    sidecar.on('state', (state: string, message?: string) => states.push({ state, message }))

    // Resolves, not rejects: spawnChild returns false and start() reports
    // the error state directly - see spawnChild's pre-flight check.
    await sidecar.start()

    expect(sidecar.getState()).toBe('error')
    const errorStates = states.filter((s) => s.state === 'error')
    expect(errorStates).toHaveLength(1)
    expect(errorStates[0].message).toContain(missingPython)
    // The state event and the getter agree, and say what kind of failure it was.
    expect(sidecar.getLastFailure()).toEqual({
      message: errorStates[0].message,
      kind: 'missing-runtime'
    })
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
    // One greppable line in main.log.
    expect(
      errorSpy.mock.calls.filter(
        ([line]) => typeof line === 'string' && line.includes(missingPython)
      )
    ).toHaveLength(1)

    sidecar.stop()
    warnSpy.mockRestore()
    errorSpy.mockRestore()
  })

  it('also fails fast when the wrapper script is missing', async () => {
    const sidecar = fakeSidecar({ scriptPath: join(tmpdir(), 'blurt-no-such-dir', 'serve_gpu.py') })
    await sidecar.start()
    expect(sidecar.getLastFailure()?.kind).toBe('missing-runtime')
    expect(sidecar.getLastFailure()?.message).toContain('serve_gpu.py')
    sidecar.stop()
  })
})

describe('Sidecar failure reporting', () => {
  it('forgets a failure once the sidecar is no longer in error', async () => {
    const sidecar = fakeSidecar({ pythonPath: join(tmpdir(), 'blurt-no-such-python') })
    await sidecar.start()
    expect(sidecar.getLastFailure()?.kind).toBe('missing-runtime')

    sidecar.stop()

    expect(sidecar.getLastFailure()).toBeUndefined()
  })
})

describe('Sidecar spawn', () => {
  /**
   * Blurt asks for port 0 and learns the real one from the child, so there is
   * no gap between picking a port and holding it, and a stray process left on
   * an old port is irrelevant. This is the real argv, as the child saw it.
   */
  it('asks the child for port 0 and takes the port it reports', async () => {
    const logged: string[] = []
    const sidecar = fakeSidecar()
    sidecar.on('log', (chunk: string) => logged.push(chunk))

    try {
      await sidecar.start()
      const argv = JSON.parse(/ARGV=(.*)/.exec(logged.join(''))![1])
      expect(argv).toEqual(['serve', '--host', '127.0.0.1', '--port', '0', '--verbose'])

      const baseUrl = sidecar.getBaseUrl()!
      expect(baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:[1-9]\d*$/)
      expect(baseUrl).not.toMatch(/:0$/)
      expect(await answers(baseUrl)).toBe(true)
    } finally {
      sidecar.stop()
    }
  })
})

describe('Sidecar stop', () => {
  /**
   * The rebuild fix rests on this: the old engine is really gone - not just
   * told to go - before the next one starts. `stop()` alone returns while the
   * child is still dying.
   */
  it('stopAndWait resolves only once the child has exited and released its port', async () => {
    const sidecar = fakeSidecar()
    await sidecar.start()
    const baseUrl = sidecar.getBaseUrl()!
    expect(await answers(baseUrl)).toBe(true)

    await sidecar.stopAndWait()

    expect(await answers(baseUrl)).toBe(false)
    expect(sidecar.getState()).toBe('stopped')
    expect(sidecar.getBaseUrl()).toBeNull()
  }, 15000)

  it('stopAndWait resolves immediately for a sidecar that never spawned anything', async () => {
    const sidecar = fakeSidecar()
    await expect(sidecar.stopAndWait(50)).resolves.toBeUndefined()
  })

  it('stopAndWait gives up waiting after its timeout and says so', async () => {
    const warn = vi.spyOn(log, 'warn')
    const sidecar = fakeSidecar()
    await sidecar.start()
    // Hold the exit back by swallowing the kill: the child stays alive.
    const proc = (sidecar as unknown as { proc: { kill: () => boolean; pid: number } }).proc
    const realKill = proc.kill.bind(proc)
    proc.kill = () => true

    try {
      const startedAt = Date.now()
      await sidecar.stopAndWait(120)
      expect(Date.now() - startedAt).toBeLessThan(2000)
      expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(
        /had not exited after 120ms/
      )
    } finally {
      realKill()
      warn.mockRestore()
    }
  }, 15000)
})

describe('Sidecar GPU-corroboration diagnostic', () => {
  it('does not warn when a corroborating native log line was observed alongside the GPU marker', async () => {
    const warnSpy = vi.spyOn(log, 'warn')
    const sidecar = fakeSidecar({ env: { TEST_MARKER: 'gpu', TEST_CORROBORATE: '1' } })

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
    const warnSpy = vi.spyOn(log, 'warn')
    const sidecar = fakeSidecar({ env: { TEST_MARKER: 'gpu' } }) // no TEST_CORROBORATE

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
    const warnSpy = vi.spyOn(log, 'warn')
    const sidecar = fakeSidecar({ env: { TEST_MARKER: 'cpu' } })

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

describe('buildChildEnv', () => {
  it('sets PARENT_PID_ENV_VAR from parentPid on top of the base env', () => {
    const env = buildChildEnv({ PATH: '/usr/bin' }, undefined, 4242)
    expect(env).toEqual({ PATH: '/usr/bin', [PARENT_PID_ENV_VAR]: '4242' })
  })

  it('merges caller-supplied extraEnv over the base env', () => {
    const env = buildChildEnv({ PATH: '/usr/bin', FOO: 'base' }, { FOO: 'override' }, 1)
    expect(env.FOO).toBe('override')
    expect(env.PATH).toBe('/usr/bin')
  })

  it('never lets extraEnv shadow the parent pid, even if it sets the same key', () => {
    const env = buildChildEnv({}, { [PARENT_PID_ENV_VAR]: 'bogus' }, 999)
    expect(env[PARENT_PID_ENV_VAR]).toBe('999')
  })

  it('stringifies the pid (env values must be strings)', () => {
    const env = buildChildEnv({}, undefined, 12345)
    expect(env[PARENT_PID_ENV_VAR]).toBe('12345')
  })
})

describe('parsePortLine', () => {
  it('parses the port the child reports', () => {
    expect(parsePortLine('BLURT_PORT=42295')).toBe(42295)
    expect(parsePortLine('BLURT_PORT=9379\r')).toBe(9379)
  })

  it('returns null for anything that is not a usable port', () => {
    expect(parsePortLine('')).toBeNull()
    expect(parsePortLine('BLURT_PORT=')).toBeNull()
    expect(parsePortLine('BLURT_PORT=0')).toBeNull()
    expect(parsePortLine('BLURT_PORT=65536')).toBeNull()
    expect(parsePortLine('BLURT_PORT=123456')).toBeNull()
    expect(parsePortLine('BLURT_PORT=80 extra')).toBeNull()
    expect(parsePortLine('Starting OpenAI-compatible API server on 127.0.0.1:0...')).toBeNull()
  })
})

describe('isDiskFullFailure', () => {
  it.each([
    ['Node', "ENOSPC: no space left on device, write '/models/gemma-4-e2b.litertlm.part'"],
    ['Python', 'OSError: [Errno 28] No space left on device'],
    ['Windows', 'OSError: There is not enough space on the disk']
  ])('recognises the %s wording', (_source, text) => {
    expect(isDiskFullFailure(text)).toBe(true)
  })

  it('recognises it inside a longer message', () => {
    expect(
      isDiskFullFailure(
        'Download failed: ...File "shutil.py", line 260\nOSError: [Errno 28] No space left on device'
      )
    ).toBe(true)
  })

  it('leaves other failures alone', () => {
    expect(isDiskFullFailure('OSError: [Errno 22] Invalid argument')).toBe(false)
    expect(isDiskFullFailure('Download failed (HTTP 503)')).toBe(false)
  })
})
