import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../log', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}))

import { log } from '../log'
import { RECOGNIZER_APPROX_BYTES, RECOGNIZER_FILES, RecognizerManager } from './recognizerManager'
import { isDiskFullFailure } from './sidecar'

/**
 * A response body delivered in one chunk, with the content-length the caller
 * expects - pass a larger `contentLength` than the body to simulate a
 * download that ends early.
 */
function bodyResponse(text: string, contentLength = Buffer.byteLength(text)): Response {
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text))
      controller.close()
    }
  })
  return new Response(stream, {
    status: 200,
    headers: { 'content-length': String(contentLength) }
  })
}

/** A drive with room to spare, so a test does not depend on the machine it runs on. */
const plentyOfSpace = async (): Promise<number> => Number.MAX_SAFE_INTEGER

describe('RecognizerManager', () => {
  let dir: string
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'recognizer-test-'))
    fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
    vi.unstubAllGlobals()
  })

  it('downloads every file', async () => {
    fetchMock.mockImplementation(async (url: string) =>
      bodyResponse(
        url.includes('tokenizer') ? '{"vocab":1}' : url.includes('small.en') ? 'FINAL' : 'LIVE'
      )
    )
    const manager = new RecognizerManager(dir, plentyOfSpace)
    expect(manager.isInstalled()).toBe(false)

    const paths = await manager.ensureDownloaded()

    for (const name of RECOGNIZER_FILES) {
      expect(existsSync(join(paths.modelDir, name))).toBe(true)
    }
    expect(manager.isInstalled()).toBe(true)
  })

  it('does not download again when every file is already there', async () => {
    const manager = new RecognizerManager(dir, plentyOfSpace)
    for (const name of RECOGNIZER_FILES) writeFileSync(join(manager.getPaths().modelDir, name), 'x')

    await manager.ensureDownloaded()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  /**
   * The failure this guards against is the quiet one: a download cut off
   * partway leaves a file that exists, so `isInstalled()` says yes, and the
   * recogniser then fails to load a truncated graph on every dictation with
   * nothing pointing at the download as the cause.
   */
  it('leaves nothing installed when the body ends early', async () => {
    fetchMock.mockImplementation(async () => bodyResponse('SHORT', 99999))
    const manager = new RecognizerManager(dir, plentyOfSpace)

    await expect(manager.ensureDownloaded()).rejects.toThrow(/ended early/)
    expect(manager.isInstalled()).toBe(false)
    // Only the .part, kept so the next attempt can resume it.
    expect(readdirSync(manager.getPaths().modelDir)).toEqual(['encoder-model.int8.onnx.part'])
  })

  it('resumes a .part the last attempt left, and finishes with the whole file', async () => {
    const manager = new RecognizerManager(dir, plentyOfSpace)
    const modelDir = manager.getPaths().modelDir
    writeFileSync(join(modelDir, 'encoder-model.int8.onnx.part'), 'BYT')
    fetchMock.mockImplementation(async (_url: string, init: RequestInit) =>
      new Headers(init.headers).get('range') === 'bytes=3-'
        ? new Response('ES', { status: 206, headers: { 'content-length': '2' } })
        : bodyResponse('BYTES')
    )

    await manager.ensureDownloaded()

    expect(readFileSync(join(modelDir, 'encoder-model.int8.onnx'), 'utf8')).toBe('BYTES')
  })

  /**
   * The weights are fetched first precisely so this cannot leave a lone
   * tokenizer behind - `isInstalled()` is all-or-nothing, and a half-install
   * that reported ready would be indistinguishable from a real one.
   */
  it('leaves nothing installed when a later file fails', async () => {
    // First file lands, the rest 404 - the partial-install case.
    let call = 0
    fetchMock.mockImplementation(async () =>
      ++call === 1 ? bodyResponse('BYTES') : new Response('nope', { status: 404 })
    )
    const manager = new RecognizerManager(dir, plentyOfSpace)

    await expect(manager.ensureDownloaded()).rejects.toThrow(/404/)
    expect(manager.isInstalled()).toBe(false)
  })

  it('logs a failure as one line naming the cause', async () => {
    fetchMock.mockImplementation(async () => new Response('nope', { status: 500 }))
    const manager = new RecognizerManager(dir, plentyOfSpace)

    await expect(manager.ensureDownloaded()).rejects.toThrow(/500/)
    expect(
      vi
        .mocked(log.error)
        .mock.calls.map((c) => String(c[0]))
        .join('\n')
    ).toMatch(/recognizer: download failed: Download failed \(HTTP 500\)/)
  })

  /** Two callers (a rebuild and a retry) must share one download, not race on the same .part file. */
  it('shares a single in-flight download between concurrent callers', async () => {
    fetchMock.mockImplementation(async () => bodyResponse('BYTES'))
    const manager = new RecognizerManager(dir, plentyOfSpace)

    const [a, b] = await Promise.all([manager.ensureDownloaded(), manager.ensureDownloaded()])

    expect(a).toEqual(b)
    // Each file fetched once, not once per caller.
    expect(fetchMock).toHaveBeenCalledTimes(RECOGNIZER_FILES.length)
  })

  it('reports whole-percent progress against the full set, once per change', async () => {
    // 2% of the set in the first file; the rest are token-sized.
    const firstFile = 'x'.repeat(Math.ceil(RECOGNIZER_APPROX_BYTES * 0.02))
    fetchMock.mockImplementation(async (url: string) =>
      bodyResponse(url.includes(RECOGNIZER_FILES[0]) ? firstFile : 'BYTES')
    )
    const manager = new RecognizerManager(dir, plentyOfSpace)
    const percents: number[] = []

    await manager.ensureDownloaded((percent) => percents.push(percent))

    expect(percents).toEqual([0, 2])
  })

  it('tells every caller sharing a download about its progress, and stops telling them once it ends', async () => {
    fetchMock.mockImplementation(async () => bodyResponse('BYTES'))
    const manager = new RecognizerManager(dir, plentyOfSpace)
    const first: number[] = []
    const second: number[] = []

    await Promise.all([
      manager.ensureDownloaded((p) => first.push(p)),
      manager.ensureDownloaded((p) => second.push(p))
    ])

    expect(first).toEqual([0])
    expect(second).toEqual([0])
    expect(manager.isInstalled()).toBe(true)
  })

  it('does not report progress when nothing needs downloading', async () => {
    const manager = new RecognizerManager(dir, plentyOfSpace)
    for (const name of RECOGNIZER_FILES) writeFileSync(join(manager.getPaths().modelDir, name), 'x')
    const onProgress = vi.fn()

    await manager.ensureDownloaded(onProgress)

    expect(onProgress).not.toHaveBeenCalled()
  })
  describe('disk space', () => {
    it('refuses before fetching anything when the drive cannot hold the set plus a margin', async () => {
      // Room for the files, but not for the 1 GB left spare.
      const freeBytes = async (): Promise<number> => RECOGNIZER_APPROX_BYTES + 1024 ** 3 - 1
      const manager = new RecognizerManager(dir, freeBytes)

      await expect(manager.ensureDownloaded()).rejects.toSatisfy((err: Error) =>
        isDiskFullFailure(err.message)
      )

      expect(fetchMock).not.toHaveBeenCalled()
      expect(manager.isInstalled()).toBe(false)
    })

    it('goes ahead with exactly enough room', async () => {
      fetchMock.mockImplementation(async () => bodyResponse('BYTES'))
      const freeBytes = async (): Promise<number> => RECOGNIZER_APPROX_BYTES + 1024 ** 3
      const manager = new RecognizerManager(dir, freeBytes)

      await manager.ensureDownloaded()

      expect(manager.isInstalled()).toBe(true)
    })

    it('does not count what a .part already holds towards what is still to fetch', async () => {
      const manager = new RecognizerManager(
        dir,
        async () => RECOGNIZER_APPROX_BYTES + 1024 ** 3 - 100
      )
      writeFileSync(join(dir, 'recognizer', `${RECOGNIZER_FILES[0]}.part`), 'x'.repeat(100))
      fetchMock.mockImplementation(async () => bodyResponse('BYTES'))

      await manager.ensureDownloaded()

      expect(manager.isInstalled()).toBe(true)
    })

    it('asks about the drive the recogniser is stored on', async () => {
      const freeBytes = vi.fn(async () => Number.MAX_SAFE_INTEGER)
      fetchMock.mockImplementation(async () => bodyResponse('BYTES'))

      await new RecognizerManager(dir, freeBytes).ensureDownloaded()

      expect(freeBytes).toHaveBeenCalledWith(join(dir, 'recognizer'))
    })
  })
})
