import { existsSync, mkdirSync, renameSync, rmSync, statSync, unlinkSync } from 'fs'
import { open, type FileHandle } from 'fs/promises'
import { dirname } from 'path'
import { log } from '../log'
import { isDiskFullFailure } from './sidecar'

/**
 * Minimum gap between progress callbacks; one per network chunk was ~150,000
 * IPC messages for a 2.5 GB model. The first and last calls are never
 * throttled, so a bar always starts and ends on true values.
 */
export const PROGRESS_EMIT_INTERVAL_MS = 200

/**
 * How long a download may go without a single byte arriving, before it is abandoned with a clear
 * error. A connection that goes quiet without closing (a flaky network, a sleeping laptop) would
 * otherwise leave the "Getting ... model" status frozen for ever.
 */
export const STALL_TIMEOUT_MS = 60_000

export interface DownloadFileOptions {
  url: string
  /** Final path. Bytes land in `<destination>.part` and are renamed here only once the file is complete. */
  destination: string
  signal?: AbortSignal
  /** `totalBytes` is null when the server did not say. */
  onProgress?: (receivedBytes: number, totalBytes: number | null) => void
  /**
   * The exact size the finished file must have, for a download whose size is known in advance. A
   * server that declares another length is refused before the body is fetched, and a file that
   * ends up another size is deleted rather than renamed into place.
   */
  expectedSize?: number
  /** Overrides `STALL_TIMEOUT_MS`; tests only. */
  stallTimeoutMs?: number
}

/**
 * Times the silence between bytes. `touch()` re-arms it; once `timeoutMs` pass with no touch,
 * `expired` rejects and `signal` aborts. Every wait on the network is raced against `expired`,
 * because a fetch that never answers does not necessarily honour its signal.
 */
function stallWatchdog(timeoutMs: number): {
  signal: AbortSignal
  expired: Promise<never>
  touch: () => void
  stop: () => void
} {
  const controller = new AbortController()
  let timer: NodeJS.Timeout | undefined
  let fail: (err: Error) => void = () => {}
  const expired = new Promise<never>((_, reject) => {
    fail = reject
  })
  // Not raced yet when it fires between two waits; the next race still sees the rejection.
  expired.catch(() => {})
  return {
    signal: controller.signal,
    expired,
    touch() {
      clearTimeout(timer)
      timer = setTimeout(() => {
        const err = new Error(`Download stalled (no data for ${Math.round(timeoutMs / 1000)} s)`)
        fail(err)
        controller.abort(err)
      }, timeoutMs)
    },
    stop() {
      clearTimeout(timer)
    }
  }
}

/** `identity` because Node's fetch otherwise asks for gzip, whose Content-Length is not the byte count we write. */
function request(url: string, startByte: number, signal?: AbortSignal): Promise<Response> {
  const headers: Record<string, string> = { 'Accept-Encoding': 'identity' }
  if (startByte > 0) headers.Range = `bytes=${startByte}-`
  return fetch(url, { headers, signal, redirect: 'follow' })
}

/**
 * Downloads `url` to `destination`, resuming an existing `.part` with a Range
 * request, and returns the file's size. The rename happens only once the
 * byte count matches Content-Length (and `expectedSize`, when given). A short
 * download, or one that stalls, throws and keeps the `.part` for the next
 * attempt to resume; a full drive or a wrong-sized file deletes it.
 */
export async function downloadFile(options: DownloadFileOptions): Promise<number> {
  const { url, destination, signal, onProgress, expectedSize } = options
  const partPath = `${destination}.part`
  mkdirSync(dirname(destination), { recursive: true })

  const stall = stallWatchdog(options.stallTimeoutMs ?? STALL_TIMEOUT_MS)
  const requestSignal = signal ? AbortSignal.any([signal, stall.signal]) : stall.signal
  let file: FileHandle | undefined
  try {
    stall.touch()
    let startByte = existsSync(partPath) ? statSync(partPath).size : 0
    let res = await Promise.race([request(url, startByte, requestSignal), stall.expired])
    if (startByte > 0 && res.status === 416) {
      log.warn(`download: ${partPath} is not resumable (HTTP 416) - starting over`)
      unlinkSync(partPath)
      startByte = 0
      res = await Promise.race([request(url, 0, requestSignal), stall.expired])
    }
    if (!res.ok) throw new Error(`Download failed (HTTP ${res.status})`)
    if (!res.body) throw new Error('Download failed (empty response)')
    if (startByte > 0 && res.status !== 206) {
      log.warn(`download: server ignored the resume request for ${url} - starting over`)
      unlinkSync(partPath)
      startByte = 0
    } else if (startByte > 0) {
      log.info(`download: resuming ${url} at ${startByte} bytes`)
    }

    const remaining = Number(res.headers.get('content-length'))
    const expectedBytes = remaining > 0 ? startByte + remaining : null
    if (expectedBytes === null) log.warn(`download: no length given for ${url} - cannot check it`)
    if (expectedSize !== undefined && expectedBytes !== null && expectedBytes !== expectedSize) {
      // Not the file we pinned: refuse it now, not after gigabytes, and drop the .part it would
      // have been appended to.
      void res.body.cancel().catch(() => {})
      if (existsSync(partPath)) unlinkSync(partPath)
      log.error(`download: ${url} is ${expectedBytes} bytes, expected ${expectedSize} - refused`)
      throw new Error(`Download is ${expectedBytes} bytes, expected ${expectedSize}`)
    }
    onProgress?.(startByte, expectedBytes)

    const reader = res.body.getReader()
    let received = startByte
    let lastEmitMs = Date.now()
    try {
      file = await open(partPath, startByte > 0 ? 'a' : 'w')
      for (;;) {
        const { value, done } = await Promise.race([reader.read(), stall.expired])
        if (done) break
        if (!value?.length) continue
        stall.touch()
        await file.writeFile(value)
        received += value.length
        const nowMs = Date.now()
        if (nowMs - lastEmitMs >= PROGRESS_EMIT_INTERVAL_MS) {
          lastEmitMs = nowMs
          onProgress?.(received, expectedBytes)
        }
      }
    } catch (err) {
      // Otherwise a failed write leaves the rest of the body streaming into nowhere. Not awaited:
      // on a stalled connection there may be nothing to answer it.
      void reader.cancel().catch(() => {})
      if (isDiskFull(err)) {
        // The bytes already written are what keeps the drive full, so they go: a retry starts from
        // nothing, once the user has made room.
        log.error(
          `download: out of disk space writing ${partPath} at ${received} bytes - deleting it`
        )
        await file?.close().catch(() => {})
        file = undefined
        rmSync(partPath, { force: true })
      }
      throw err
    }
    await file.close()
    file = undefined

    const written = statSync(partPath).size
    if (expectedBytes !== null && written !== expectedBytes) {
      log.error(`download: ${url} ended early (${written} of ${expectedBytes} bytes), kept .part`)
      throw new Error(`Download ended early (${written} of ${expectedBytes} bytes)`)
    }
    if (expectedSize !== undefined && written !== expectedSize) {
      // Complete as far as the server said, but not the file we meant: never installed.
      unlinkSync(partPath)
      log.error(`download: ${url} is ${written} bytes, expected ${expectedSize} - deleted`)
      throw new Error(`Download is ${written} bytes, expected ${expectedSize}`)
    }

    if (existsSync(destination)) unlinkSync(destination)
    renameSync(partPath, destination)
    onProgress?.(written, written)
    return written
  } finally {
    stall.stop()
    await file?.close().catch(() => {})
  }
}

function isDiskFull(err: unknown): boolean {
  if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOSPC') return true
  return isDiskFullFailure(err instanceof Error ? err.message : String(err))
}
