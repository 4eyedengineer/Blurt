import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'fs'
import { dirname } from 'path'
import { log } from '../log'

/** Windows reports these when a scanner or indexer briefly holds the rename target; a retry succeeds. */
const TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const RENAME_ATTEMPTS = 4
const RENAME_RETRY_MS = 50

/** Short reason for the renderer's "Could not save: " banner; Node's path-laden message goes to the log instead. */
export function describeWriteFailure(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | null)?.code
  if (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') {
    return 'the file is locked or read-only.'
  }
  if (code === 'ENOSPC') return 'the disk is full.'
  return typeof code === 'string' ? `${code}.` : 'an unexpected error.'
}

/** Blocks for `ms`: `write()` is synchronous, so its retry pause must be too. */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/** Byte-order mark some Windows tools (PowerShell 5.1 `-Encoding UTF8`) prepend; not valid JSON, safe to strip. */
const BOM = '﻿'

/** Minimal synchronous JSON-file store for the app's small local state (history, settings). */
export class JsonStore<T> {
  private cache: T | null = null

  constructor(
    private readonly filePath: string,
    private readonly defaultValue: T,
    /** Indent for humans. Off by default: history is rewritten in full on every save. */
    private readonly options: { pretty?: boolean } = {}
  ) {}

  read(): T {
    if (this.cache !== null) return this.cache

    let result: T
    try {
      if (existsSync(this.filePath)) {
        let raw = readFileSync(this.filePath, 'utf-8')
        if (raw.charCodeAt(0) === BOM.charCodeAt(0)) {
          log.info(`jsonStore: stripped a leading BOM from ${this.filePath}`)
          raw = raw.slice(1)
        }
        const parsed = JSON.parse(raw)
        if (Array.isArray(this.defaultValue)) {
          result = (Array.isArray(parsed) ? parsed : this.defaultValue) as T
        } else {
          result = { ...this.defaultValue, ...parsed }
        }
      } else {
        result = this.defaultValue
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      log.error(`jsonStore: failed to read ${this.filePath}, using default: ${reason}`)
      // Quarantine the bad file (kept as evidence) so the failure doesn't repeat every boot;
      // defaults are used for this boot either way.
      this.quarantineInvalidFile()
      result = this.defaultValue
    }

    this.cache = result
    return result
  }

  /** `renameSync`, retried while Windows reports the destination busy; the last failure is thrown. */
  private renameWithRetry(from: string, to: string): void {
    for (let attempt = 1; ; attempt++) {
      try {
        renameSync(from, to)
        return
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        if (attempt >= RENAME_ATTEMPTS || !code || !TRANSIENT_RENAME_CODES.has(code)) throw err
        log.warn(
          `jsonStore: rename onto ${to} failed (${code}), retrying (attempt ${attempt}/${RENAME_ATTEMPTS})`
        )
        sleepSync(RENAME_RETRY_MS)
      }
    }
  }

  /** Renames an unparseable file aside. Best-effort: logged, never thrown, since the caller has defaults. */
  private quarantineInvalidFile(): void {
    if (!existsSync(this.filePath)) return
    const quarantinePath = `${this.filePath}.invalid-${Date.now()}`
    try {
      renameSync(this.filePath, quarantinePath)
      log.error(
        `jsonStore: moved unreadable file to ${quarantinePath} (using defaults instead) - inspect it to see what was wrong`
      )
    } catch (renameErr) {
      const reason = renameErr instanceof Error ? renameErr.message : String(renameErr)
      log.error(`jsonStore: also failed to quarantine ${this.filePath}: ${reason}`)
    }
  }

  /**
   * Writes via temp file + atomic rename, so a crash mid-write can't leave a
   * truncated file. A failed write throws and the in-memory copy is replaced
   * only after the file is on disk. The thrown message is the short
   * `describeWriteFailure` sentence (it reaches the screen); the original is its `cause`.
   */
  write(value: T): void {
    const tempPath = `${this.filePath}.tmp`
    try {
      mkdirSync(dirname(this.filePath), { recursive: true })
      writeFileSync(
        tempPath,
        JSON.stringify(value, null, this.options.pretty ? 2 : undefined),
        'utf-8'
      )
      this.renameWithRetry(tempPath, this.filePath)
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      log.error(`jsonStore: failed to write ${this.filePath}: ${reason}`)
      // Best-effort cleanup of the orphaned temp file; the write failure is already reported.
      try {
        if (existsSync(tempPath)) unlinkSync(tempPath)
      } catch {
        // Nothing further this can do.
      }
      throw new Error(describeWriteFailure(err), { cause: err })
    }
    this.cache = value
  }
}
