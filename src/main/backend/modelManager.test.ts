import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../log', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}))

// Lets a test make the next `rmSync`/`renameSync` calls fail the way a locked Windows file does.
const faults = vi.hoisted(() => ({ rm: 0, rename: 0 }))
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>()
  return {
    ...actual,
    rmSync: (...args: Parameters<typeof actual.rmSync>) => {
      if (faults.rm-- > 0) throw new Error('EBUSY: resource busy or locked')
      return actual.rmSync(...args)
    },
    renameSync: (...args: Parameters<typeof actual.renameSync>) => {
      if (faults.rename-- > 0) throw new Error('EPERM: operation not permitted, rename')
      return actual.renameSync(...args)
    }
  }
})

import type { HardwareProbeResult } from '../../shared/hardware'
import type { ModelDownloadProgress } from '../../shared/models'
import { log } from '../log'
import { CHILD_STDERR_KEEP_CHARS, ModelManager, tailOfOutput } from './modelManager'

const MODEL = 'gemma-4-e2b' as const
const roomyMachine: HardwareProbeResult = {
  totalRamBytes: 64 * 1024 ** 3,
  freeDiskBytes: 1024 ** 4,
  gpus: []
}

/** A userData dir and a ModelManager over it, with a probe that finds plenty of room. */
function setup(probe: () => Promise<HardwareProbeResult> = async () => roomyMachine): {
  userData: string
  mm: ModelManager
  engineFile: (alias?: string) => string
} {
  const userData = mkdtempSync(join(tmpdir(), 'blurt-modelmanager-'))
  return {
    userData,
    mm: new ModelManager(userData, probe),
    engineFile: (alias = 'e2b') =>
      join(userData, 'litert-lm-home', 'models', alias, 'model.litertlm')
  }
}

/**
 * Stands in for HuggingFace: the repo listing, then the file itself, which
 * honours a Range request. `declaredLength` overrides the Content-Length to
 * simulate a body that ends before the server said it would.
 */
function stubHuggingFace(
  body: string,
  declaredLength?: number
): { fileRequests: { range: string | null; encoding: string | null }[] } {
  const fileRequests: { range: string | null; encoding: string | null }[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).includes('/api/models/')) {
        return new Response(JSON.stringify({ siblings: [{ rfilename: 'm.litertlm' }] }))
      }
      const headers = new Headers(init?.headers)
      const range = headers.get('range')
      fileRequests.push({ range, encoding: headers.get('accept-encoding') })
      const start = range ? Number(/bytes=(\d+)-/.exec(range)?.[1]) : 0
      const rest = Buffer.from(body).subarray(start)
      return new Response(rest, {
        status: range ? 206 : 200,
        headers: { 'content-length': String(declaredLength ?? rest.length) }
      })
    })
  )
  return { fileRequests }
}

beforeEach(() => {
  vi.clearAllMocks()
  faults.rm = 0
  faults.rename = 0
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('tailOfOutput', () => {
  // The bug this exists for: a Python traceback's cause is on its LAST line,
  // after an identical preamble of runpy/click frames. Keeping the head threw
  // the cause away and kept the boilerplate, so a real "OSError: [Errno 22]"
  // reached the user as a wall of frames ending mid-expression.
  it('keeps the end of a long traceback, where the exception actually is', () => {
    const traceback =
      'Traceback (most recent call last):\n' +
      'x'.repeat(CHILD_STDERR_KEEP_CHARS * 2) +
      '\nOSError: [Errno 22] Invalid argument'
    const out = tailOfOutput(traceback)
    expect(out).toContain('OSError: [Errno 22] Invalid argument')
    expect(out).not.toContain('Traceback (most recent call last)')
  })

  it('marks that it dropped something, so a truncated message is not read as the whole output', () => {
    expect(tailOfOutput('y'.repeat(CHILD_STDERR_KEEP_CHARS + 50))).toMatch(/^\.\.\./)
  })

  it('leaves short output alone, with no ellipsis', () => {
    expect(tailOfOutput('  boom  ')).toBe('boom')
  })
})

describe('ModelManager.download is claimed before its first await', () => {
  /** A probe that stays pending until `settle` is called - the window the double-click lands in. */
  function pendingProbe(): {
    probe: ReturnType<typeof vi.fn>
    settle: (result: HardwareProbeResult) => void
    fail: (err: Error) => void
  } {
    let settle: (result: HardwareProbeResult) => void = () => {}
    let fail: (err: Error) => void = () => {}
    const probe = vi.fn(
      () =>
        new Promise<HardwareProbeResult>((resolve, reject) => {
          settle = resolve
          fail = reject
        })
    )
    return { probe, settle: (r) => settle(r), fail: (e) => fail(e) }
  }

  it('shows the in-progress state synchronously, so a second click is refused while the probe runs', async () => {
    const { probe, fail } = pendingProbe()
    const { mm } = setup(probe)
    const states: string[] = []
    mm.on('progress', (p: ModelDownloadProgress) => states.push(p.state))

    const first = mm.download(MODEL)
    // No await has happened since the call: the state must already be set.
    expect(mm.getProgress(MODEL).state).toBe('resolving')

    await mm.download(MODEL) // the double-click
    expect(probe).toHaveBeenCalledTimes(1)

    fail(new Error('probe gave up'))
    await first
    expect(states.filter((s) => s === 'resolving')).toHaveLength(1)
  })

  it.each(['resolving', 'downloading'] as const)(
    'refuses to start a second writer while one is %s',
    async (state) => {
      const probe = vi.fn(async () => roomyMachine)
      const { mm } = setup(probe)
      ;(mm as unknown as { setProgress: (p: ModelDownloadProgress) => void }).setProgress({
        modelId: MODEL,
        state,
        receivedBytes: 10,
        totalBytes: 100
      })

      await mm.download(MODEL)

      expect(probe).not.toHaveBeenCalled()
      expect(mm.getProgress(MODEL).state).toBe(state)
    }
  )

  it('ends in an error state, not stuck on "resolving", when the hardware probe fails', async () => {
    const { probe, fail } = pendingProbe()
    const { mm } = setup(probe)

    const download = mm.download(MODEL)
    fail(new Error('probe gave up'))
    await download

    const progress = mm.getProgress(MODEL)
    expect(progress.state).toBe('error')
    expect(progress.error).toContain('probe gave up')
    // And a retry is allowed, rather than refused as "already running".
    const again = mm.download(MODEL)
    expect(mm.getProgress(MODEL).state).toBe('resolving')
    fail(new Error('still down'))
    await again
  })

  it('lets Cancel reach a download that is still probing', async () => {
    const { probe, settle } = pendingProbe()
    const { mm } = setup(probe)
    // The lookup that follows the probe must never reach the network.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      })
    )

    const download = mm.download(MODEL)
    mm.cancelDownload(MODEL)
    settle(roomyMachine)
    await download

    expect(mm.getProgress(MODEL).state).toBe('cancelled')
  })
})

describe('ModelManager.download', () => {
  it('writes straight to where the engine reads it, leaving no second copy', async () => {
    const { userData, mm, engineFile } = setup()
    stubHuggingFace('MODEL BYTES')

    await mm.download(MODEL)

    expect(readFileSync(engineFile(), 'utf8')).toBe('MODEL BYTES')
    expect(mm.getInstalledModelPath(MODEL)).toBe(engineFile())
    expect(mm.listInstalled()).toEqual([
      { modelId: MODEL, filePath: engineFile(), sizeBytes: 'MODEL BYTES'.length }
    ])
    // No part file, no `userData/models/` copy, nothing but the one file.
    expect(readdirSync(join(userData, 'litert-lm-home', 'models', 'e2b'))).toEqual([
      'model.litertlm'
    ])
    expect(existsSync(join(userData, 'models'))).toBe(false)
    expect(mm.getProgress(MODEL)).toMatchObject({ state: 'done', totalBytes: 'MODEL BYTES'.length })
  })

  it('reports progress from resolving through to done, landing on the true total', async () => {
    const { mm } = setup()
    stubHuggingFace('MODEL BYTES')
    const seen: ModelDownloadProgress[] = []
    mm.on('progress', (p: ModelDownloadProgress) => seen.push(p))

    await mm.download(MODEL)

    expect(seen.map((p) => p.state)).toEqual(['resolving', 'downloading', 'downloading', 'done'])
    expect(seen[seen.length - 1]).toMatchObject({ receivedBytes: 11, totalBytes: 11 })
  })

  // The bug this guards: only the recogniser path compared the byte count to
  // Content-Length, so a connection cut short renamed a truncated file into
  // place and the model counted as installed - and failed to load every launch.
  it('refuses to install a download that ended early, and says why in the log', async () => {
    const { mm, engineFile } = setup()
    stubHuggingFace('SHORT', 99_999)

    await mm.download(MODEL)

    expect(mm.getProgress(MODEL).state).toBe('error')
    expect(mm.getProgress(MODEL).error).toMatch(/ended early \(5 of 99999 bytes\)/)
    expect(mm.getInstalledModelPath(MODEL)).toBeNull()
    expect(existsSync(engineFile())).toBe(false)
    expect(
      vi
        .mocked(log.error)
        .mock.calls.map((c) => String(c[0]))
        .join('\n')
    ).toMatch(/download: .* ended early/)
  })

  it('resumes a partial download with a Range request instead of starting over', async () => {
    const { mm, engineFile } = setup()
    mkdirSync(join(engineFile(), '..'), { recursive: true })
    writeFileSync(`${engineFile()}.part`, 'MODEL ')
    const { fileRequests } = stubHuggingFace('MODEL BYTES')

    await mm.download(MODEL)

    expect(fileRequests).toEqual([{ range: 'bytes=6-', encoding: 'identity' }])
    expect(readFileSync(engineFile(), 'utf8')).toBe('MODEL BYTES')
    expect(mm.getProgress(MODEL).state).toBe('done')
  })

  describe('when the drive fills up', () => {
    it('says so in one line, and keeps the failure as the detail', async () => {
      const { mm } = setup()
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => {
          if (String(url).includes('/api/models/')) {
            return new Response(JSON.stringify({ siblings: [{ rfilename: 'm.litertlm' }] }))
          }
          throw new Error('ENOSPC: no space left on device, write')
        })
      )

      await mm.download(MODEL)

      const progress = mm.getProgress(MODEL)
      expect(progress.state).toBe('error')
      expect(progress.error).toBe('Not enough disk space.')
      expect(progress.detail).toContain('no space left on device')
    })

    it('leaves any other failure as it was, with no detail', async () => {
      const { mm } = setup()
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response('nope', { status: 503 }))
      )

      await mm.download(MODEL)

      const progress = mm.getProgress(MODEL)
      expect(progress.error).toBe(
        'Failed to look up litert-community/gemma-4-E2B-it-litert-lm on HuggingFace (HTTP 503)'
      )
      expect(progress.detail).toBeUndefined()
    })

    it('covers the hardware probe running out of room too (Node ENOSPC)', async () => {
      const { mm } = setup(async () => {
        throw new Error('ENOSPC: no space left on device, write')
      })

      await mm.download(MODEL)

      expect(mm.getProgress(MODEL).error).toBe('Not enough disk space.')
    })
  })
})

describe('ModelManager.remove', () => {
  /** An installed model with the engine's caches beside it, as a real run leaves it. */
  function installWithCaches(engineFile: (alias?: string) => string, alias: string): string {
    const dir = join(engineFile(alias), '..')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'model.litertlm'), 'weights')
    writeFileSync(join(dir, 'model.litertlm.xnnpack_cache_0'), 'cache')
    writeFileSync(join(dir, 'model.litertlm_mldrift_weight_cache.bin'), 'cache')
    return dir
  }

  it("deletes the whole model directory, engine caches included, and no other model's", async () => {
    const { mm, engineFile } = setup()
    const e2b = installWithCaches(engineFile, 'e2b')
    const e4b = installWithCaches(engineFile, 'e4b')

    await mm.remove(MODEL)

    expect(existsSync(e2b)).toBe(false)
    expect(readdirSync(e4b)).toHaveLength(3)
    expect(mm.getInstalledModelPath(MODEL)).toBeNull()
    expect(mm.listInstalled().map((m) => m.modelId)).toEqual(['gemma-4-e4b'])
    expect(mm.getProgress(MODEL).state).toBe('idle')
  })

  it('keeps trying while Windows still holds a file, then succeeds', async () => {
    const { mm, engineFile } = setup()
    const dir = installWithCaches(engineFile, 'e2b')
    faults.rm = 2

    await mm.remove(MODEL)

    expect(existsSync(dir)).toBe(false)
    expect(mm.getProgress(MODEL).state).toBe('idle')
  })

  it('reports it, rather than claiming a deletion, when the files never come free', async () => {
    const { mm, engineFile } = setup()
    const dir = installWithCaches(engineFile, 'e2b')
    faults.rm = Infinity
    vi.useFakeTimers()

    const removal = mm.remove(MODEL)
    await vi.advanceTimersByTimeAsync(4000)
    await removal

    expect(existsSync(dir)).toBe(true)
    expect(mm.getProgress(MODEL)).toMatchObject({
      state: 'error',
      error: expect.stringMatching(/could not delete/)
    })
    expect(
      vi
        .mocked(log.error)
        .mock.calls.map((c) => String(c[0]))
        .join('\n')
    ).toMatch(/model: gave up removing .*e2b/)
  })
})

/**
 * Upgrading from the old layout: `userData/models/<id>.litertlm` plus the
 * copy `litert-lm import` made under litert-lm-home. Existing users would
 * otherwise keep a stale multi-GB duplicate.
 */
describe('ModelManager legacy layout cleanup', () => {
  /** A userData dir already holding a legacy file and/or an engine copy, before the ModelManager exists. */
  function upgrade(files: { legacy?: string; engine?: string; legacyPart?: string }): {
    userData: string
    legacyFile: string
    engineFile: string
    mm: ModelManager
  } {
    const userData = mkdtempSync(join(tmpdir(), 'blurt-legacy-'))
    const legacyDir = join(userData, 'models')
    const engineDir = join(userData, 'litert-lm-home', 'models', 'e2b')
    const legacyFile = join(legacyDir, 'gemma-4-e2b.litertlm')
    const engineFile = join(engineDir, 'model.litertlm')
    mkdirSync(legacyDir, { recursive: true })
    if (files.legacy !== undefined) writeFileSync(legacyFile, files.legacy)
    if (files.legacyPart !== undefined) writeFileSync(`${legacyFile}.part`, files.legacyPart)
    if (files.engine !== undefined) {
      mkdirSync(engineDir, { recursive: true })
      writeFileSync(engineFile, files.engine)
    }
    return { userData, legacyFile, engineFile, mm: new ModelManager(userData) }
  }

  const infoLines = (): string =>
    vi
      .mocked(log.info)
      .mock.calls.map((c) => String(c[0]))
      .join('\n')

  it('deletes the legacy file when the engine already has a copy of the same size', () => {
    const { legacyFile, engineFile, userData } = upgrade({
      legacy: 'LEGACY-COPY',
      engine: 'ENGINE-COPY'
    })

    expect(existsSync(legacyFile)).toBe(false)
    expect(readFileSync(engineFile, 'utf8')).toBe('ENGINE-COPY') // the engine's copy is the one kept
    expect(existsSync(join(userData, 'models'))).toBe(false) // emptied, so removed
    expect(infoLines()).toMatch(
      /legacy cleanup: deleted .*gemma-4-e2b\.litertlm, .* is a full copy/
    )
  })

  it('moves the legacy file into the engine location when the engine has no copy', () => {
    const { legacyFile, engineFile, mm } = upgrade({ legacy: 'THE WEIGHTS' })

    expect(existsSync(legacyFile)).toBe(false)
    expect(readFileSync(engineFile, 'utf8')).toBe('THE WEIGHTS')
    expect(mm.getInstalledModelPath(MODEL)).toBe(engineFile)
    expect(infoLines()).toMatch(
      /legacy cleanup: moved .*gemma-4-e2b\.litertlm to .*model\.litertlm/
    )
  })

  it('replaces a truncated engine copy (an import that died on a full disk) with the legacy file', () => {
    const { legacyFile, engineFile } = upgrade({ legacy: 'THE WEIGHTS', engine: 'THE WE' })

    expect(existsSync(legacyFile)).toBe(false)
    expect(readFileSync(engineFile, 'utf8')).toBe('THE WEIGHTS')
  })

  it('removes a leftover legacy .part, and the directory once nothing is left in it', () => {
    const { legacyFile, userData } = upgrade({ legacyPart: 'half a download' })

    expect(existsSync(`${legacyFile}.part`)).toBe(false)
    expect(existsSync(join(userData, 'models'))).toBe(false)
    expect(infoLines()).toMatch(/legacy cleanup: deleted .*\.litertlm\.part/)
    expect(infoLines()).toMatch(/legacy cleanup: removed empty .*models/)
  })

  it('leaves a legacy directory alone when something else is in it', () => {
    const userData = mkdtempSync(join(tmpdir(), 'blurt-legacy-'))
    mkdirSync(join(userData, 'models'), { recursive: true })
    writeFileSync(join(userData, 'models', 'notes.txt'), 'not ours')

    new ModelManager(userData)

    expect(readFileSync(join(userData, 'models', 'notes.txt'), 'utf8')).toBe('not ours')
  })

  it('does nothing, and says nothing, on a fresh install', () => {
    const { userData } = setup()

    expect(existsSync(join(userData, 'models'))).toBe(false)
    expect(infoLines()).not.toMatch(/legacy cleanup/)
  })

  it('logs one error line and carries on when a move fails, so a bad file cannot stop startup', () => {
    faults.rename = 1
    const { legacyFile } = upgrade({ legacy: 'THE WEIGHTS' })

    expect(existsSync(legacyFile)).toBe(true) // left for the next launch to retry
    expect(
      vi
        .mocked(log.error)
        .mock.calls.map((c) => String(c[0]))
        .join('\n')
    ).toMatch(/model: legacy cleanup failed: EPERM/)
  })
})
