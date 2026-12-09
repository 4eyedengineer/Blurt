import { existsSync, mkdirSync, renameSync, statSync, unlinkSync } from 'fs'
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

export interface DownloadFileOptions {
  url: string
  /** Final path. Bytes land in `<destination>.part` and are renamed here only once the file is complete. */
  destination: string
  signal?: AbortSignal
  /** `totalBytes` is null when the server did not say. */
  onProgress?: (receivedBytes: number, totalBytes: number | null) => void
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
 * byte count matches Content-Length; a short download throws and keeps the
 * `.part` for the next attempt to resume.
 */
export async function downloadFile(options: DownloadFileOptions): Promise<number> {
  const { url, destination, signal, onProgress } = options
  const partPath = `${destination}.part`
  mkdirSync(dirname(destination), { recursive: true })

  let startByte = existsSync(partPath) ? statSync(partPath).size : 0
  let res = await request(url, startByte, signal)
  if (startByte > 0 && res.status === 416) {
    log.warn(`download: ${partPath} is not resumable (HTTP 416) - starting over`)
    unlinkSync(partPath)
    startByte = 0
    res = await request(url, 0, signal)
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
  onProgress?.(startByte, expectedBytes)

  const reader = res.body.getReader()
  let file: FileHandle | undefined
  let received = startByte
  let lastEmitMs = Date.now()
  try {
    file = await open(partPath, startByte > 0 ? 'a' : 'w')
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      if (!value?.length) continue
      await file.writeFile(value)
      received += value.length
      const nowMs = Date.now()
      if (nowMs - lastEmitMs >= PROGRESS_EMIT_INTERVAL_MS) {
        lastEmitMs = nowMs
        onProgress?.(received, expectedBytes)
      }
    }
  } catch (err) {
    // Otherwise a failed write leaves the rest of the body streaming into nowhere.
    await reader.cancel().catch(() => {})
    if (isDiskFullFailure(err instanceof Error ? err.message : String(err))) {
      log.error(`download: out of disk space writing ${partPath} at ${received} bytes`)
    }
    throw err
  } finally {
    await file?.close()
  }

  const written = statSync(partPath).size
  if (expectedBytes !== null && written !== expectedBytes) {
    log.error(`download: ${url} ended early (${written} of ${expectedBytes} bytes), kept .part`)
    throw new Error(`Download ended early (${written} of ${expectedBytes} bytes)`)
  }

  if (existsSync(destination)) unlinkSync(destination)
  renameSync(partPath, destination)
  onProgress?.(written, written)
  return written
}
