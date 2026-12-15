import { existsSync, mkdirSync } from 'fs'
import { dirname, join } from 'path'
import { log } from '../log'
import { assertFreeSpace, partBytes, type FreeBytesFn } from './diskSpace'
import { downloadFile } from './downloadFile'
import { pruneLegacyModels } from './legacyModels'

/**
 * The one language model: Gemma 4 E2B from the ungated `litert-community` HuggingFace mirror. The
 * file is named exactly: the repo also holds web, NPU and phone-chip builds of the same model, and
 * a rename should fail the download loudly rather than fetch one of those.
 */
export const MODEL_REPO = 'litert-community/gemma-4-E2B-it-litert-lm'

/**
 * The commit of `MODEL_REPO` the download is pinned to, not `main`: a re-upload there would change
 * what every new install runs, unseen. It serves exactly `MODEL_BYTES` bytes, sha256
 * 181938105e0eefd105961417e8da75903eacda102c4fce9ce90f50b97139a63c (checked when pinned, not at
 * runtime). Moving to a newer build means changing this, the size, and the tests together.
 */
export const MODEL_REVISION = '0cf3bf1bda4b23e529296ca85ea8ba97807e027c'
export const MODEL_URL = `https://huggingface.co/${MODEL_REPO}/resolve/${MODEL_REVISION}/gemma-4-E2B-it.litertlm`

/**
 * Directory name under `models/` holding the file, the `BLURT_EAGER_MODEL_ID` the sidecar loads at
 * startup, and the exact `model` field sent on every `/v1/chat/completions` request.
 */
export const MODEL_ALIAS = 'e2b'

/**
 * What `MODEL_URL` serves, exactly. A download of any other length is deleted rather than
 * installed, and it is the progress denominator and the free space the download asks for. Size
 * stands in for a hash: hashing 2.6 GB at startup is not worth it, and the revision is immutable.
 */
export const MODEL_BYTES = 2_588_147_712

export interface ModelManagerOptions {
  /** Overrides `MODEL_BYTES`; tests only, so they need not serve 2.6 GB. */
  expectedBytes?: number
  /** Overrides the real free-space probe; tests only. */
  freeBytes?: FreeBytesFn
}

/**
 * Downloads the language model straight to where the engine reads it
 * (`<userData>/litert-lm-home/models/e2b/model.litertlm`), so the multi-GB file is stored once and
 * "installed" is an existence check. Like `RecognizerManager`, it is fetched once, automatically,
 * as a startup step of `BackendController.rebuild`: there is nothing for the user to choose,
 * start, or delete. `pruneLegacyModels()` clears out the model files older Blurts left behind.
 */
export class ModelManager {
  private readonly litertLmDir: string
  private readonly modelPath: string
  private readonly expectedBytes: number
  private readonly freeBytes: FreeBytesFn | undefined
  /** In-flight download, so two callers (a rebuild and a retry, say) share one fetch instead of racing on the same .part file. */
  private inFlight: Promise<void> | null = null
  /** Every caller waiting on `inFlight`, so each still hears its progress. */
  private readonly listeners = new Set<(percent: number) => void>()

  constructor(
    private readonly userDataDir: string,
    options: ModelManagerOptions = {}
  ) {
    this.litertLmDir = join(userDataDir, 'litert-lm-home')
    const modelsDir = join(this.litertLmDir, 'models')
    this.modelPath = join(modelsDir, MODEL_ALIAS, 'model.litertlm')
    this.expectedBytes = options.expectedBytes ?? MODEL_BYTES
    this.freeBytes = options.freeBytes
    mkdirSync(modelsDir, { recursive: true })
  }

  /**
   * Clears out the model files older Blurts left behind (see `pruneLegacyModels`). Called once at
   * startup, by the primary instance only, before `isInstalled` is asked: a legacy download may be
   * moved into place instead of fetched again.
   */
  pruneLegacyModels(): void {
    pruneLegacyModels({
      userDataDir: this.userDataDir,
      engineFile: this.modelPath,
      modelBytes: this.expectedBytes
    })
  }

  /** The `LITERT_LM_DIR` the sidecar is pointed at (passed to `litert-lm serve` as an env var). */
  getLitertLmDir(): string {
    return this.litertLmDir
  }

  /** The file is renamed into place only once complete (see `downloadFile`), so its existence means a whole model. */
  isInstalled(): boolean {
    return existsSync(this.modelPath)
  }

  /**
   * Downloads the model if absent; a no-op existence check otherwise. Called on every rebuild, so
   * usually instant; a fresh install fetches ~2.6 GB, which the caller reports as a startup step.
   * A partial `.part` file from an earlier attempt is resumed. Fails before fetching anything when
   * the drive cannot hold the rest plus a margin (an ENOSPC error), and deletes a file that is not
   * `MODEL_BYTES` long. `onProgress` gets the whole percent (0-100) each time it changes.
   */
  async ensureDownloaded(onProgress?: (percent: number) => void): Promise<void> {
    if (this.isInstalled()) return
    if (onProgress) this.listeners.add(onProgress)
    this.inFlight ??= this.downloadModel().finally(() => {
      this.inFlight = null
    })
    try {
      await this.inFlight
    } finally {
      if (onProgress) this.listeners.delete(onProgress)
    }
  }

  private async downloadModel(): Promise<void> {
    log.info('model: download start')
    try {
      let lastPercent = -1
      await assertFreeSpace({
        dir: dirname(this.modelPath),
        remainingBytes: this.expectedBytes - partBytes([`${this.modelPath}.part`]),
        freeBytes: this.freeBytes
      })
      await downloadFile({
        url: MODEL_URL,
        destination: this.modelPath,
        expectedSize: this.expectedBytes,
        onProgress: (received, total) => {
          const percent = Math.min(
            100,
            Math.floor((received / (total ?? this.expectedBytes)) * 100)
          )
          if (percent === lastPercent) return
          lastPercent = percent
          for (const listener of this.listeners) listener(percent)
        }
      })
      log.info('model: ready')
    } catch (err) {
      log.error(`model: download failed: ${err instanceof Error ? err.message : String(err)}`)
      throw err
    }
  }
}
