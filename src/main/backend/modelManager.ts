import {
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync
} from 'fs'
import { join } from 'path'
import { EventEmitter } from 'events'
import type { ModelId } from '../../shared/types'
import {
  MODEL_CATALOG,
  getCatalogEntry,
  type InstalledModelInfo,
  type ModelDownloadProgress,
  type ModelDownloadState
} from '../../shared/models'
import { DISK_FULL_MESSAGE, isDiskFullFailure } from './sidecar'
import { downloadFile } from './downloadFile'
import { log } from '../log'
import { probeHardware } from '../hardware/hardwareProbe'
import { checkModelRequirements } from '../../shared/modelRequirements'
import type { HardwareProbeResult } from '../../shared/hardware'

interface HfSibling {
  rfilename: string
}

interface HfModelInfo {
  siblings?: HfSibling[]
}

/** How much of a failed child process's stderr to keep - see `tailOfOutput`. */
export const CHILD_STDERR_KEEP_CHARS = 600

/** Total time `removeWithRetry` will keep trying before giving up. */
const REMOVE_RETRY_BUDGET_MS = 3000
const REMOVE_RETRY_INTERVAL_MS = 150

/** Download states in which a writer owns the model's files - `download()` refuses to start a second one. */
const ACTIVE_STATES: ReadonlySet<ModelDownloadState> = new Set(['resolving', 'downloading'])

/**
 * Deletes a file or tree, retrying briefly while it is locked: `stopAndWait` is bounded, and Windows
 * holds the memory-mapped model until the child actually exits, so a delete can still race that exit.
 * Returns false if it never succeeded, so the caller does not report a deletion that did not happen.
 */
async function removeWithRetry(path: string): Promise<boolean> {
  const deadline = Date.now() + REMOVE_RETRY_BUDGET_MS
  let lastError = ''
  for (;;) {
    try {
      rmSync(path, { recursive: true, force: true })
      log.info(`model: removed ${path}`)
      return true
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err)
      if (!existsSync(path)) return true
      if (Date.now() >= deadline) {
        log.error(`model: gave up removing ${path} after ${REMOVE_RETRY_BUDGET_MS}ms: ${lastError}`)
        return false
      }
      await new Promise((resolve) => setTimeout(resolve, REMOVE_RETRY_INTERVAL_MS))
    }
  }
}

/** The LAST `CHILD_STDERR_KEEP_CHARS` characters, not the first: a Python traceback puts what went wrong on its final line. */
export function tailOfOutput(output: string): string {
  const trimmed = output.trim()
  if (trimmed.length <= CHILD_STDERR_KEEP_CHARS) return trimmed
  return `...${trimmed.slice(-CHILD_STDERR_KEEP_CHARS)}`
}

/**
 * Downloads `.litertlm` models from the ungated `litert-community/*` HuggingFace mirrors straight to
 * where the engine reads them (`<userData>/litert-lm-home/models/<alias>/model.litertlm`), so a
 * multi-GB model is stored once and "installed" is an existence check. The repo's filename is
 * resolved via the HF API at download time, since maintainers rename files.
 */
export class ModelManager extends EventEmitter {
  private readonly modelsDir: string
  private readonly litertLmDir: string
  private readonly progress = new Map<ModelId, ModelDownloadProgress>()
  private readonly abortControllers = new Map<ModelId, AbortController>()
  /** Injectable so tests need no PowerShell or real host RAM/disk (see hardwareProbe.ts). */
  private readonly probeHardware: (modelsDir: string) => Promise<HardwareProbeResult>

  constructor(
    userDataDir: string,
    probeHardwareFn: (modelsDir: string) => Promise<HardwareProbeResult> = probeHardware
  ) {
    super()
    this.litertLmDir = join(userDataDir, 'litert-lm-home')
    this.modelsDir = join(this.litertLmDir, 'models')
    this.probeHardware = probeHardwareFn
    mkdirSync(this.modelsDir, { recursive: true })
    this.migrateLegacyModels(join(userDataDir, 'models'))
  }

  /** One-time move off the old layout (`<userData>/models/<id>.litertlm`). Delete this in a later release. */
  private migrateLegacyModels(legacyDir: string): void {
    const cleaned = (what: string): void => log.info(`model: legacy cleanup: ${what}`)
    try {
      for (const { id } of MODEL_CATALOG) {
        const legacy = join(legacyDir, `${id}.litertlm`)
        const engine = this.finalPath(id)
        if (existsSync(legacy)) {
          if (existsSync(engine) && statSync(engine).size === statSync(legacy).size) {
            unlinkSync(legacy)
            cleaned(`deleted ${legacy}, ${engine} is a full copy`)
          } else {
            mkdirSync(this.modelDir(id), { recursive: true })
            renameSync(legacy, engine)
            cleaned(`moved ${legacy} to ${engine}`)
          }
        }
        if (existsSync(`${legacy}.part`)) {
          unlinkSync(`${legacy}.part`)
          cleaned(`deleted ${legacy}.part`)
        }
      }
      if (existsSync(legacyDir) && readdirSync(legacyDir).length === 0) {
        rmdirSync(legacyDir)
        cleaned(`removed empty ${legacyDir}`)
      }
    } catch (err) {
      log.error(`model: legacy cleanup failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /** The directory model files live under; its free space is checked before a download (see `download`). */
  getModelsDir(): string {
    return this.modelsDir
  }

  /** The `LITERT_LM_DIR` the sidecar is pointed at (passed to `litert-lm serve` as an env var). */
  getLitertLmDir(): string {
    return this.litertLmDir
  }

  /** Everything the engine keeps for one model: the weights and its caches. */
  private modelDir(modelId: ModelId): string {
    return join(this.modelsDir, getCatalogEntry(modelId).alias)
  }

  private finalPath(modelId: ModelId): string {
    return join(this.modelDir(modelId), 'model.litertlm')
  }

  getInstalledModelPath(modelId: ModelId): string | null {
    const path = this.finalPath(modelId)
    return existsSync(path) ? path : null
  }

  listInstalled(): InstalledModelInfo[] {
    return MODEL_CATALOG.filter((entry) => existsSync(this.finalPath(entry.id))).map((entry) => ({
      modelId: entry.id,
      filePath: this.finalPath(entry.id),
      sizeBytes: statSync(this.finalPath(entry.id)).size
    }))
  }

  getProgress(modelId: ModelId): ModelDownloadProgress {
    const tracked = this.progress.get(modelId)
    if (tracked) return tracked
    const installed = existsSync(this.finalPath(modelId))
    return {
      modelId,
      state: installed ? 'done' : 'idle',
      receivedBytes: 0,
      totalBytes: installed ? statSync(this.finalPath(modelId)).size : null
    }
  }

  getAllProgress(): ModelDownloadProgress[] {
    return MODEL_CATALOG.map((entry) => this.getProgress(entry.id))
  }

  /** Resolves the repo's actual `.litertlm` filename via the HF API. */
  private async resolveDownloadUrl(modelId: ModelId, signal: AbortSignal): Promise<string> {
    const entry = getCatalogEntry(modelId)
    const res = await fetch(`https://huggingface.co/api/models/${entry.repo}`, { signal })
    if (!res.ok) {
      throw new Error(`Failed to look up ${entry.repo} on HuggingFace (HTTP ${res.status})`)
    }
    const info = (await res.json()) as HfModelInfo
    const file = (info.siblings ?? []).find(
      (s) => s.rfilename.endsWith('.litertlm') && !s.rfilename.includes('-web')
    )
    if (!file) {
      throw new Error(`No .litertlm file found in HuggingFace repo ${entry.repo}`)
    }
    return `https://huggingface.co/${entry.repo}/resolve/main/${file.rfilename}`
  }

  /**
   * Starts (or resumes, if a `.part` file exists - see `downloadFile`) a download straight into the
   * engine's model directory, emitting 'progress'. Runs the disk/RAM check (modelRequirements.ts)
   * first: this is the one method that writes model bytes, so the gate lives here to be
   * un-bypassable by, say, a future auto-download path.
   */
  async download(modelId: ModelId): Promise<void> {
    // 'resolving' (hardware probe, HF lookup) also owns the .part file; a second click there used
    // to start a second writer.
    if (ACTIVE_STATES.has(this.getProgress(modelId).state)) return

    // Claimed before the first await so a double-click cannot pass the guard during the probe. The
    // controller goes in with it so Cancel has something to abort, and the probe sits inside the
    // try so its failure ends in an error state.
    this.setProgress({ modelId, state: 'resolving', receivedBytes: 0, totalBytes: null })
    const controller = new AbortController()
    this.abortControllers.set(modelId, controller)

    try {
      const hardware = await this.probeHardware(this.modelsDir)
      const requirements = checkModelRequirements(getCatalogEntry(modelId), hardware)
      if (requirements.blockers.length > 0) {
        const message = requirements.blockers.join(' ')
        log.warn(`model: download blocked for ${modelId}: ${message}`)
        this.setProgress({
          modelId,
          state: 'error',
          receivedBytes: 0,
          totalBytes: null,
          error: message
        })
        return
      }

      log.info(`model: download start ${modelId}`)
      const url = await this.resolveDownloadUrl(modelId, controller.signal)
      const bytes = await downloadFile({
        url,
        destination: this.finalPath(modelId),
        signal: controller.signal,
        onProgress: (receivedBytes, totalBytes) =>
          this.setProgress({ modelId, state: 'downloading', receivedBytes, totalBytes })
      })

      this.setProgress({ modelId, state: 'done', receivedBytes: bytes, totalBytes: bytes })
      log.info(`model: download done ${modelId}`)
    } catch (err) {
      const prior = this.progress.get(modelId)
      if (controller.signal.aborted) {
        log.warn(`model: download cancelled ${modelId}`)
        this.setProgress({
          modelId,
          state: 'cancelled',
          receivedBytes: prior?.receivedBytes ?? 0,
          totalBytes: prior?.totalBytes ?? null
        })
      } else {
        const message = err instanceof Error ? err.message : String(err)
        log.error(`model: download failed ${modelId}: ${message}`)
        // A full drive is the one failure the user can act on: one line on the row, text as `detail`.
        const diskFull = isDiskFullFailure(message)
        this.setProgress({
          modelId,
          state: 'error',
          receivedBytes: prior?.receivedBytes ?? 0,
          totalBytes: prior?.totalBytes ?? null,
          error: diskFull ? DISK_FULL_MESSAGE : message,
          detail: diskFull ? message : undefined
        })
      }
    } finally {
      this.abortControllers.delete(modelId)
    }
  }

  cancelDownload(modelId: ModelId): void {
    this.abortControllers.get(modelId)?.abort()
  }

  /**
   * Deletes everything the engine keeps for the model: weights, any partial download, and caches
   * (~1 GB of shaders and weights that otherwise pile up). The caller must stop the sidecar first
   * (`BackendController.releaseModelFiles`): Windows will not delete a mapped file. A failed
   * deletion is reported, not swallowed, so Settings never says "not installed" while it is served.
   */
  async remove(modelId: ModelId): Promise<void> {
    this.cancelDownload(modelId)
    const removed = await removeWithRetry(this.modelDir(modelId))
    if (!removed) {
      this.setProgress({
        modelId,
        state: 'error',
        receivedBytes: 0,
        totalBytes: null,
        error: 'Blurt could not delete the model files. Restart Blurt and try again.'
      })
      return
    }

    this.setProgress({ modelId, state: 'idle', receivedBytes: 0, totalBytes: null })
  }

  private setProgress(progress: ModelDownloadProgress): void {
    this.progress.set(progress.modelId, progress)
    this.emit('progress', progress)
  }
}

// Re-exported for convenience so callers don't need a separate import from shared/models.
export type { ModelDownloadState }
