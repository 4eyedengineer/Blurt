import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../log', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}))

import { log } from '../log'
import { isDiskFullFailure } from './sidecar'
import {
  MODEL_ALIAS,
  MODEL_BYTES,
  MODEL_REVISION,
  MODEL_URL,
  ModelManager,
  type ModelManagerOptions
} from './modelManager'

const GB = 1024 ** 3

/** The test model: `MODEL BYTES` is 11 bytes, so the manager is told to expect exactly that. */
const TEST_BYTES = 11

/**
 * A userData dir and a ModelManager over it, expecting a `TEST_BYTES` model on a drive with room
 * to spare (so no test depends on the machine's disk or serves 2.6 GB).
 */
function setup(options: ModelManagerOptions = {}): {
  userData: string
  mm: ModelManager
  engineFile: string
} {
  const userData = mkdtempSync(join(tmpdir(), 'blurt-modelmanager-'))
  return {
    userData,
    mm: new ModelManager(userData, {
      expectedBytes: TEST_BYTES,
      freeBytes: async () => Number.MAX_SAFE_INTEGER,
      ...options
    }),
    engineFile: join(userData, 'litert-lm-home', 'models', 'e2b', 'model.litertlm')
  }
}

/**
 * Stands in for HuggingFace: the file, which honours a Range request. `declaredLength` overrides the Content-Length to
 * simulate a body that ends before the server said it would.
 */
function stubHuggingFace(
  body: string,
  declaredLength?: number
): {
  fileRequests: { range: string | null; encoding: string | null }[]
  urls: string[]
} {
  const fileRequests: { range: string | null; encoding: string | null }[] = []
  const urls: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      urls.push(String(url))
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
  return { fileRequests, urls }
}

beforeEach(() => {
  vi.clearAllMocks()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('ModelManager layout', () => {
  it('keeps the one model where the engine reads it, under the e2b alias', () => {
    const { userData, mm } = setup()

    expect(MODEL_ALIAS).toBe('e2b')
    expect(mm.getLitertLmDir()).toBe(join(userData, 'litert-lm-home'))
    expect(existsSync(join(userData, 'litert-lm-home', 'models'))).toBe(true)
    expect(mm.isInstalled()).toBe(false)
  })

  it('reports installed once the file is there', () => {
    const { mm, engineFile } = setup()
    mkdirSync(join(engineFile, '..'), { recursive: true })
    writeFileSync(engineFile, 'weights')

    expect(mm.isInstalled()).toBe(true)
  })
})

describe('ModelManager.ensureDownloaded', () => {
  it('writes straight to where the engine reads it, leaving no second copy', async () => {
    const { userData, mm, engineFile } = setup()
    const { urls } = stubHuggingFace('MODEL BYTES')

    await mm.ensureDownloaded()

    expect(readFileSync(engineFile, 'utf8')).toBe('MODEL BYTES')
    expect(mm.isInstalled()).toBe(true)
    // The exact desktop build at the pinned commit, never `main` and never the web/NPU/phone
    // builds that share the repo.
    expect(urls).toEqual([
      'https://huggingface.co/litert-community/gemma-4-E2B-it-litert-lm/resolve/0cf3bf1bda4b23e529296ca85ea8ba97807e027c/gemma-4-E2B-it.litertlm'
    ])
    // No part file, no `userData/models/` copy, nothing but the one file.
    expect(readdirSync(join(userData, 'litert-lm-home', 'models', 'e2b'))).toEqual([
      'model.litertlm'
    ])
    expect(existsSync(join(userData, 'models'))).toBe(false)
  })

  it('does not touch the network when the model is already there', async () => {
    const { mm, engineFile } = setup()
    mkdirSync(join(engineFile, '..'), { recursive: true })
    writeFileSync(engineFile, 'weights')
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    await mm.ensureDownloaded()

    expect(fetchMock).not.toHaveBeenCalled()
    expect(readFileSync(engineFile, 'utf8')).toBe('weights')
  })

  it('reports whole percents, landing on 100 at the true total', async () => {
    const { mm } = setup()
    stubHuggingFace('MODEL BYTES')
    const percents: number[] = []

    await mm.ensureDownloaded((percent) => percents.push(percent))

    expect(percents.length).toBeGreaterThan(0)
    expect(percents[percents.length - 1]).toBe(100)
    for (const percent of percents) expect(Number.isInteger(percent)).toBe(true)
    // Never repeats a value, so the status is not rewritten for nothing.
    expect(new Set(percents).size).toBe(percents.length)
  })

  it('shares one download between callers, and each still hears its progress', async () => {
    const { mm } = setup()
    const { fileRequests } = stubHuggingFace('MODEL BYTES')
    const first: number[] = []
    const second: number[] = []

    await Promise.all([
      mm.ensureDownloaded((percent) => first.push(percent)),
      mm.ensureDownloaded((percent) => second.push(percent))
    ])

    expect(fileRequests).toHaveLength(1)
    expect(first[first.length - 1]).toBe(100)
    expect(second[second.length - 1]).toBe(100)
  })

  // The bug this guards: a connection cut short renamed a truncated file into
  // place and the model counted as installed - and failed to load every launch.
  it('refuses to install a download that ended early, and says why in the log', async () => {
    const { mm, engineFile } = setup({ expectedBytes: 99_999 })
    stubHuggingFace('SHORT', 99_999)

    await expect(mm.ensureDownloaded()).rejects.toThrow(/ended early \(5 of 99999 bytes\)/)

    expect(mm.isInstalled()).toBe(false)
    expect(existsSync(engineFile)).toBe(false)
    expect(
      vi
        .mocked(log.error)
        .mock.calls.map((c) => String(c[0]))
        .join('\n')
    ).toMatch(/download: .* ended early/)
  })

  it('resumes a partial download with a Range request instead of starting over', async () => {
    const { mm, engineFile } = setup()
    mkdirSync(join(engineFile, '..'), { recursive: true })
    writeFileSync(`${engineFile}.part`, 'MODEL ')
    const { fileRequests } = stubHuggingFace('MODEL BYTES')

    await mm.ensureDownloaded()

    expect(fileRequests).toEqual([{ range: 'bytes=6-', encoding: 'identity' }])
    expect(readFileSync(engineFile, 'utf8')).toBe('MODEL BYTES')
  })

  describe('the pinned download', () => {
    it('is pinned to a commit of the repo, not to main', () => {
      expect(MODEL_REVISION).toMatch(/^[0-9a-f]{40}$/)
      expect(MODEL_URL).toBe(
        'https://huggingface.co/litert-community/gemma-4-E2B-it-litert-lm/resolve/0cf3bf1bda4b23e529296ca85ea8ba97807e027c/gemma-4-E2B-it.litertlm'
      )
      expect(MODEL_URL).not.toContain('/main/')
    })

    it('expects exactly the bytes that commit serves', () => {
      expect(MODEL_BYTES).toBe(2_588_147_712)
    })

    // A different file at the same URL (a swapped commit, a captive portal's page) must not be
    // installed as the model: it would fail to load on every launch.
    it('deletes a download of any other size, installs nothing, and says why', async () => {
      const { mm, engineFile } = setup()
      stubHuggingFace('NOT THE MODEL AT ALL')

      await expect(mm.ensureDownloaded()).rejects.toThrow('Download is 20 bytes, expected 11')

      expect(mm.isInstalled()).toBe(false)
      expect(existsSync(engineFile)).toBe(false)
      expect(existsSync(`${engineFile}.part`)).toBe(false)
    })

    it('refuses a server that declares another length before reading the body', async () => {
      const { mm, engineFile } = setup()
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response('x', { headers: { 'content-length': '2588147713' } }))
      )

      await expect(mm.ensureDownloaded()).rejects.toThrow(/expected 11/)

      expect(existsSync(`${engineFile}.part`)).toBe(false)
    })
  })

  describe('free disk space', () => {
    it('refuses before fetching a byte when the drive cannot hold the model plus 1 GB', async () => {
      const { mm } = setup({ expectedBytes: 2 * GB, freeBytes: async () => 3 * GB - 1 })
      const fetchMock = vi.fn()
      vi.stubGlobal('fetch', fetchMock)

      const failure = mm.ensureDownloaded()

      // Worded so the same detection that reads a mid-write ENOSPC reads this: "Not enough disk space."
      await expect(failure).rejects.toSatisfy((err: Error) => isDiskFullFailure(err.message))
      expect(fetchMock).not.toHaveBeenCalled()
      expect(mm.isInstalled()).toBe(false)
    })

    it('goes ahead with exactly the model plus 1 GB', async () => {
      const { mm } = setup({ freeBytes: async () => TEST_BYTES + GB })
      stubHuggingFace('MODEL BYTES')

      await mm.ensureDownloaded()

      expect(mm.isInstalled()).toBe(true)
    })

    it('needs only what a resumed .part has not already fetched', async () => {
      const { mm, engineFile } = setup({ freeBytes: async () => 5 + GB })
      mkdirSync(join(engineFile, '..'), { recursive: true })
      writeFileSync(`${engineFile}.part`, 'MODEL ')
      stubHuggingFace('MODEL BYTES')

      await mm.ensureDownloaded()

      expect(readFileSync(engineFile, 'utf8')).toBe('MODEL BYTES')
    })

    it('asks about the drive the model is stored on', async () => {
      const freeBytes = vi.fn(async () => Number.MAX_SAFE_INTEGER)
      const { mm, userData } = setup({ freeBytes })
      stubHuggingFace('MODEL BYTES')

      await mm.ensureDownloaded()

      expect(freeBytes).toHaveBeenCalledWith(join(userData, 'litert-lm-home', 'models', 'e2b'))
    })

    it('does not check the drive when the model is already there', async () => {
      const freeBytes = vi.fn(async () => 0)
      const { mm, engineFile } = setup({ freeBytes })
      mkdirSync(join(engineFile, '..'), { recursive: true })
      writeFileSync(engineFile, 'weights')

      await mm.ensureDownloaded()

      expect(freeBytes).not.toHaveBeenCalled()
    })

    it('deletes the .part when the drive fills mid-download, so it does not stay full', async () => {
      const { mm, engineFile } = setup()
      const stream = new ReadableStream({
        start(c) {
          c.error(new Error('ENOSPC: no space left on device, write'))
        }
      })
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(stream, { headers: { 'content-length': '11' } }))
      )

      await expect(mm.ensureDownloaded()).rejects.toSatisfy((err: Error) =>
        isDiskFullFailure(err.message)
      )

      expect(existsSync(`${engineFile}.part`)).toBe(false)
    })
  })

  describe("older versions' leftovers", () => {
    it('clears out the retired models when asked to, and keeps the live one', () => {
      const userData = mkdtempSync(join(tmpdir(), 'blurt-modelmanager-'))
      const engineModels = join(userData, 'litert-lm-home', 'models')
      mkdirSync(join(engineModels, 'e4b'), { recursive: true })
      writeFileSync(join(engineModels, 'e4b', 'model.litertlm'), 'old')
      mkdirSync(join(engineModels, 'e2b'), { recursive: true })
      writeFileSync(join(engineModels, 'e2b', 'model.litertlm'), 'live')

      const mm = new ModelManager(userData)
      // Nothing is deleted just by creating one: a second instance of the app makes one too.
      expect(existsSync(join(engineModels, 'e4b'))).toBe(true)
      mm.pruneLegacyModels()

      expect(existsSync(join(engineModels, 'e4b'))).toBe(false)
      expect(mm.isInstalled()).toBe(true)
    })

    it('counts a legacy download of the right size as installed, so nothing is fetched', async () => {
      const userData = mkdtempSync(join(tmpdir(), 'blurt-modelmanager-'))
      mkdirSync(join(userData, 'models'), { recursive: true })
      writeFileSync(join(userData, 'models', 'gemma-4-e2b.litertlm'), 'MODEL BYTES')
      const fetchMock = vi.fn()
      vi.stubGlobal('fetch', fetchMock)

      const mm = new ModelManager(userData, { expectedBytes: TEST_BYTES })
      mm.pruneLegacyModels()
      await mm.ensureDownloaded()

      expect(mm.isInstalled()).toBe(true)
      expect(fetchMock).not.toHaveBeenCalled()
      expect(existsSync(join(userData, 'models'))).toBe(false)
    })
  })

  describe('when it fails', () => {
    it('rejects with the cause, so the caller can word it', async () => {
      const { mm } = setup()
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response('nope', { status: 503 }))
      )

      await expect(mm.ensureDownloaded()).rejects.toThrow('Download failed (HTTP 503)')
      expect(mm.isInstalled()).toBe(false)
    })

    it('passes a full drive through unchanged, for the caller to recognise', async () => {
      const { mm } = setup()
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => {
          throw new Error('ENOSPC: no space left on device, write')
        })
      )

      await expect(mm.ensureDownloaded()).rejects.toThrow(/no space left on device/)
    })

    it('tries again on the next call instead of staying failed', async () => {
      const { mm, engineFile } = setup()
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response('nope', { status: 503 }))
      )
      await expect(mm.ensureDownloaded()).rejects.toThrow()

      stubHuggingFace('MODEL BYTES')
      await mm.ensureDownloaded()

      expect(readFileSync(engineFile, 'utf8')).toBe('MODEL BYTES')
    })
  })
})
