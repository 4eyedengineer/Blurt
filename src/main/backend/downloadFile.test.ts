import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../log', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}))

import { log } from '../log'
import { downloadFile, STALL_TIMEOUT_MS } from './downloadFile'

/** A body delivered as the given chunks, with the Content-Length the caller says (omit it for none). */
function chunked(chunks: string[], headers: Record<string, string> = {}, status = 200): Response {
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk))
      controller.close()
    }
  })
  return new Response(stream, { status, headers })
}

const lengthOf = (text: string): Record<string, string> => ({
  'content-length': String(Buffer.byteLength(text))
})

describe('downloadFile', () => {
  let dir: string
  let destination: string
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    vi.clearAllMocks()
    dir = mkdtempSync(join(tmpdir(), 'blurt-download-'))
    destination = join(dir, 'nested', 'file.bin')
    fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  const loggedErrors = (): string =>
    vi
      .mocked(log.error)
      .mock.calls.map((c) => String(c[0]))
      .join('\n')

  it('writes the file into a directory it creates, through a .part that is gone afterwards', async () => {
    fetchMock.mockResolvedValue(chunked(['HELLO ', 'WORLD'], lengthOf('HELLO WORLD')))

    const size = await downloadFile({ url: 'https://example.test/f', destination })

    expect(size).toBe(11)
    expect(readFileSync(destination, 'utf8')).toBe('HELLO WORLD')
    expect(readdirSync(join(dir, 'nested'))).toEqual(['file.bin'])
  })

  it('asks for the bytes as they are, because a gzipped body has no length that can be checked', async () => {
    fetchMock.mockResolvedValue(chunked(['x'], lengthOf('x')))

    await downloadFile({ url: 'https://example.test/f', destination })

    expect(new Headers(fetchMock.mock.calls[0][1].headers).get('accept-encoding')).toBe('identity')
  })

  // The failure this exists for: a body cut short still closes cleanly, and
  // used to be renamed into place and counted as installed.
  it('throws, logs, and installs nothing when the body ends before Content-Length', async () => {
    fetchMock.mockResolvedValue(chunked(['SHORT'], { 'content-length': '99999' }))

    await expect(downloadFile({ url: 'https://example.test/f', destination })).rejects.toThrow(
      'Download ended early (5 of 99999 bytes)'
    )

    expect(existsSync(destination)).toBe(false)
    expect(loggedErrors()).toMatch(/download: https:\/\/example\.test\/f ended early \(5 of 99999/)
  })

  it('keeps the .part of a short download, and the next attempt resumes it to completion', async () => {
    fetchMock.mockResolvedValueOnce(chunked(['HELLO '], { 'content-length': '11' }))
    await expect(downloadFile({ url: 'https://example.test/f', destination })).rejects.toThrow(
      /ended early/
    )
    expect(readFileSync(`${destination}.part`, 'utf8')).toBe('HELLO ')

    fetchMock.mockResolvedValueOnce(
      chunked(['WORLD'], { 'content-length': '5', 'content-range': 'bytes 6-10/11' }, 206)
    )
    const size = await downloadFile({ url: 'https://example.test/f', destination })

    expect(fetchMock.mock.calls[1][1].headers.Range).toBe('bytes=6-')
    expect(size).toBe(11)
    expect(readFileSync(destination, 'utf8')).toBe('HELLO WORLD')
    expect(existsSync(`${destination}.part`)).toBe(false)
  })

  it('starts over, and says so, when the server ignores the Range request', async () => {
    fetchMock.mockResolvedValueOnce(chunked(['HELLO '], { 'content-length': '11' }))
    await expect(downloadFile({ url: 'https://example.test/f', destination })).rejects.toThrow()

    // A 200 with the whole file: appending it to the old bytes would corrupt it.
    fetchMock.mockResolvedValueOnce(chunked(['HELLO WORLD'], lengthOf('HELLO WORLD')))
    await downloadFile({ url: 'https://example.test/f', destination })

    expect(readFileSync(destination, 'utf8')).toBe('HELLO WORLD')
    expect(
      vi
        .mocked(log.warn)
        .mock.calls.map((c) => String(c[0]))
        .join('\n')
    ).toMatch(/ignored the resume request/)
  })

  it('starts over, and says so, when a .part is already past the end of the file (HTTP 416)', async () => {
    mkdirSync(join(dir, 'nested'), { recursive: true })
    writeFileSync(`${destination}.part`, 'MORE THAN THE FILE')
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 416 }))
    fetchMock.mockResolvedValueOnce(chunked(['HELLO'], lengthOf('HELLO')))

    await downloadFile({ url: 'https://example.test/f', destination })

    expect(readFileSync(destination, 'utf8')).toBe('HELLO')
    expect(fetchMock.mock.calls[1][1].headers.Range).toBeUndefined()
    expect(
      vi
        .mocked(log.warn)
        .mock.calls.map((c) => String(c[0]))
        .join('\n')
    ).toMatch(/HTTP 416/)
  })

  it('rejects an HTTP error rather than writing its body', async () => {
    fetchMock.mockResolvedValue(new Response('nope', { status: 404 }))

    await expect(downloadFile({ url: 'https://example.test/f', destination })).rejects.toThrow(
      'Download failed (HTTP 404)'
    )
    expect(existsSync(`${destination}.part`)).toBe(false)
  })

  it('installs a response with no length, but logs that it could not be checked', async () => {
    fetchMock.mockResolvedValue(chunked(['UNCHECKED']))

    await downloadFile({ url: 'https://example.test/f', destination })

    expect(readFileSync(destination, 'utf8')).toBe('UNCHECKED')
    expect(
      vi
        .mocked(log.warn)
        .mock.calls.map((c) => String(c[0]))
        .join('\n')
    ).toMatch(/no length given/)
  })

  it('replaces a file that is already at the destination', async () => {
    fetchMock.mockResolvedValue(chunked(['NEW'], lengthOf('NEW')))
    await downloadFile({ url: 'https://example.test/f', destination })
    fetchMock.mockResolvedValue(chunked(['NEWER'], lengthOf('NEWER')))

    await downloadFile({ url: 'https://example.test/f', destination })

    expect(readFileSync(destination, 'utf8')).toBe('NEWER')
  })

  it('stops on abort and keeps the .part so the download can be resumed', async () => {
    const controller = new AbortController()
    let release: () => void = () => {}
    const stream = new ReadableStream({
      async start(c) {
        c.enqueue(new TextEncoder().encode('HELLO '))
        await new Promise<void>((resolve) => (release = resolve))
        c.error(new DOMException('aborted', 'AbortError'))
      }
    })
    fetchMock.mockResolvedValue(new Response(stream, { headers: { 'content-length': '11' } }))

    const pending = downloadFile({
      url: 'https://example.test/f',
      destination,
      signal: controller.signal
    })
    await vi.waitFor(() => expect(existsSync(`${destination}.part`)).toBe(true))
    controller.abort()
    release()

    await expect(pending).rejects.toThrow()
    expect(existsSync(destination)).toBe(false)
    expect(readFileSync(`${destination}.part`, 'utf8')).toBe('HELLO ')
  })

  it('logs a line of its own when the disk fills mid-write, and rethrows the original error', async () => {
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode('HELLO'))
        c.error(new Error('ENOSPC: no space left on device, write'))
      }
    })
    fetchMock.mockResolvedValue(new Response(stream, { headers: { 'content-length': '11' } }))

    await expect(downloadFile({ url: 'https://example.test/f', destination })).rejects.toThrow(
      /ENOSPC/
    )
    expect(loggedErrors()).toMatch(/download: out of disk space writing .*file\.bin\.part/)
  })

  // A drive that filled mid-download must not stay full because of the half-file this left behind.
  it('deletes the .part when the disk fills, so the drive is not left full', async () => {
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode('HELLO'))
        c.error(new Error('ENOSPC: no space left on device, write'))
      }
    })
    fetchMock.mockResolvedValue(new Response(stream, { headers: { 'content-length': '11' } }))

    await expect(downloadFile({ url: 'https://example.test/f', destination })).rejects.toThrow(
      /ENOSPC/
    )

    expect(existsSync(`${destination}.part`)).toBe(false)
    expect(existsSync(destination)).toBe(false)
  })

  it('recognises a full drive by its error code too, and deletes a resumed .part as well', async () => {
    mkdirSync(join(dir, 'nested'), { recursive: true })
    writeFileSync(`${destination}.part`, 'HELLO ')
    const stream = new ReadableStream({
      start(c) {
        c.error(Object.assign(new Error('write failed'), { code: 'ENOSPC' }))
      }
    })
    fetchMock.mockResolvedValue(
      new Response(stream, { status: 206, headers: { 'content-length': '5' } })
    )

    await expect(downloadFile({ url: 'https://example.test/f', destination })).rejects.toThrow(
      'write failed'
    )

    expect(existsSync(`${destination}.part`)).toBe(false)
  })

  it('keeps the .part for any other mid-download failure', async () => {
    // Errors on the second read, after the first chunk was delivered and written.
    let reads = 0
    const stream = new ReadableStream(
      {
        pull(c) {
          if (reads++ === 0) c.enqueue(new TextEncoder().encode('HELLO '))
          else c.error(new Error('connection reset'))
        }
      },
      { highWaterMark: 0 }
    )
    fetchMock.mockResolvedValue(new Response(stream, { headers: { 'content-length': '11' } }))

    await expect(downloadFile({ url: 'https://example.test/f', destination })).rejects.toThrow(
      'connection reset'
    )

    expect(readFileSync(`${destination}.part`, 'utf8')).toBe('HELLO ')
  })

  describe('when no bytes arrive', () => {
    it('gives up with a clear error, and keeps the .part to resume from', async () => {
      // Sends a little, then goes quiet without closing: the connection looks alive.
      const stream = new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode('HELLO '))
        }
      })
      fetchMock.mockResolvedValue(new Response(stream, { headers: { 'content-length': '11' } }))

      await expect(
        downloadFile({ url: 'https://example.test/f', destination, stallTimeoutMs: 40 })
      ).rejects.toThrow(/Download stalled \(no data for/)

      expect(readFileSync(`${destination}.part`, 'utf8')).toBe('HELLO ')
      expect(existsSync(destination)).toBe(false)
    })

    it('gives up on a server that never answers, even if fetch ignores the abort', async () => {
      fetchMock.mockImplementation(() => new Promise(() => {}))

      await expect(
        downloadFile({ url: 'https://example.test/f', destination, stallTimeoutMs: 40 })
      ).rejects.toThrow(/Download stalled/)
    })

    it('aborts the request it made, so the socket is released', async () => {
      fetchMock.mockImplementation(() => new Promise(() => {}))

      await expect(
        downloadFile({ url: 'https://example.test/f', destination, stallTimeoutMs: 40 })
      ).rejects.toThrow()

      expect((fetchMock.mock.calls[0][1] as RequestInit).signal?.aborted).toBe(true)
    })

    it('times the gap between chunks, not the whole download', async () => {
      // Five chunks 25ms apart take 125ms in all - longer than the 80ms limit, never silent for it.
      let sent = 0
      const stream = new ReadableStream(
        {
          async pull(c) {
            if (sent === 5) return c.close()
            await new Promise((resolve) => setTimeout(resolve, 25))
            sent++
            c.enqueue(new TextEncoder().encode('AB'))
          }
        },
        { highWaterMark: 0 }
      )
      fetchMock.mockResolvedValue(new Response(stream, { headers: { 'content-length': '10' } }))

      const size = await downloadFile({
        url: 'https://example.test/f',
        destination,
        stallTimeoutMs: 80
      })

      expect(size).toBe(10)
    })

    it('is a minute by default', () => {
      expect(STALL_TIMEOUT_MS).toBe(60_000)
    })
  })

  describe('expectedSize', () => {
    it('installs a file of exactly that size', async () => {
      fetchMock.mockResolvedValue(chunked(['HELLO ', 'WORLD'], lengthOf('HELLO WORLD')))

      await downloadFile({ url: 'https://example.test/f', destination, expectedSize: 11 })

      expect(readFileSync(destination, 'utf8')).toBe('HELLO WORLD')
    })

    it('refuses a server that declares another length before reading its body, and drops the .part', async () => {
      mkdirSync(join(dir, 'nested'), { recursive: true })
      writeFileSync(`${destination}.part`, 'OLD')
      const cancelled = vi.fn()
      const stream = new ReadableStream({ cancel: cancelled })
      fetchMock.mockResolvedValue(
        new Response(stream, { status: 206, headers: { 'content-length': '500' } })
      )

      await expect(
        downloadFile({ url: 'https://example.test/f', destination, expectedSize: 11 })
      ).rejects.toThrow('Download is 503 bytes, expected 11')

      expect(existsSync(`${destination}.part`)).toBe(false)
      expect(existsSync(destination)).toBe(false)
      expect(loggedErrors()).toMatch(/is 503 bytes, expected 11 - refused/)
    })

    // The case with no Content-Length to check against in advance.
    it('deletes the file and throws when the finished size is not the one expected', async () => {
      fetchMock.mockResolvedValue(chunked(['HELLO WORLD!']))

      await expect(
        downloadFile({ url: 'https://example.test/f', destination, expectedSize: 11 })
      ).rejects.toThrow('Download is 12 bytes, expected 11')

      expect(existsSync(destination)).toBe(false)
      expect(existsSync(`${destination}.part`)).toBe(false)
      expect(loggedErrors()).toMatch(/is 12 bytes, expected 11 - deleted/)
    })

    it('leaves an existing file alone when the new download is the wrong size', async () => {
      fetchMock.mockResolvedValueOnce(chunked(['GOOD FILE!!'], lengthOf('GOOD FILE!!')))
      await downloadFile({ url: 'https://example.test/f', destination, expectedSize: 11 })

      fetchMock.mockResolvedValueOnce(chunked(['BAD']))
      await expect(
        downloadFile({ url: 'https://example.test/f', destination, expectedSize: 11 })
      ).rejects.toThrow()

      expect(readFileSync(destination, 'utf8')).toBe('GOOD FILE!!')
    })

    it('counts a resumed .part towards the size', async () => {
      mkdirSync(join(dir, 'nested'), { recursive: true })
      writeFileSync(`${destination}.part`, 'HELLO ')
      fetchMock.mockResolvedValue(chunked(['WORLD'], { 'content-length': '5' }, 206))

      await downloadFile({ url: 'https://example.test/f', destination, expectedSize: 11 })

      expect(readFileSync(destination, 'utf8')).toBe('HELLO WORLD')
    })
  })

  describe('progress', () => {
    it('reports the start, then the true total at the end, and nothing between inside one interval', async () => {
      fetchMock.mockResolvedValue(chunked(['AA', 'BB', 'CC'], lengthOf('AABBCC')))
      const onProgress = vi.fn()

      await downloadFile({ url: 'https://example.test/f', destination, onProgress })

      expect(onProgress.mock.calls).toEqual([
        [0, 6],
        [6, 6]
      ])
    })

    it('reports in between at most once per interval, however many chunks arrive', async () => {
      // Each chunk arrives `gaps[i]` ms after the one before it.
      const gaps = [50, 210, 40, 10]
      let now = 1000
      vi.spyOn(Date, 'now').mockImplementation(() => now)
      let next = 0
      const stream = new ReadableStream(
        {
          pull(c) {
            if (next === gaps.length) return c.close()
            now += gaps[next++]
            c.enqueue(new TextEncoder().encode('AA'))
          }
        },
        { highWaterMark: 0 }
      )
      fetchMock.mockResolvedValue(new Response(stream, { headers: { 'content-length': '8' } }))
      const onProgress = vi.fn()

      await downloadFile({ url: 'https://example.test/f', destination, onProgress })

      // The start, one tick once 200ms had passed (after the second chunk), then the true total.
      expect(onProgress.mock.calls.map((c) => c[0])).toEqual([0, 4, 8])
    })

    it('counts what an earlier attempt already wrote when it resumes', async () => {
      mkdirSync(join(dir, 'nested'), { recursive: true })
      writeFileSync(`${destination}.part`, 'HELLO ')
      fetchMock.mockResolvedValue(chunked(['WORLD'], { 'content-length': '5' }, 206))
      const onProgress = vi.fn()

      await downloadFile({ url: 'https://example.test/f', destination, onProgress })

      expect(onProgress.mock.calls).toEqual([
        [6, 11],
        [11, 11]
      ])
    })
  })
})
